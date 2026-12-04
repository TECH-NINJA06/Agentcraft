package arena.referee;

import com.google.gson.Gson;
import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.time.Instant;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.Callable;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.logging.Level;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import org.bukkit.Bukkit;

final class ControlServer implements AutoCloseable {

    private static final long MAX_SKEW_SECONDS = 30;
    private static final Gson GSON = new Gson();

    private final RefereePlugin referee;
    private final ManagedMode managed;
    private final byte[] secret;
    private final HttpServer server;

    ControlServer(RefereePlugin referee, ManagedMode managed, String bindHost, int port, String hmacSecret) throws IOException {
        if (hmacSecret == null || hmacSecret.length() < 32) {
            throw new IllegalArgumentException("control.hmac_secret must be at least 32 characters");
        }
        this.referee = referee;
        this.managed = managed;
        this.secret = hmacSecret.getBytes(StandardCharsets.UTF_8);
        this.server = HttpServer.create(new InetSocketAddress(bindHost, port), 0);
        this.server.setExecutor(Executors.newFixedThreadPool(2, r -> {
            Thread t = new Thread(r, "arena-control-http");
            t.setDaemon(true);
            return t;
        }));
        server.createContext("/control/status", ex -> handle(ex, "GET", this::status));
        server.createContext("/control/whitelist", ex -> handle(ex, "POST", this::whitelist));
        server.createContext("/control/spawns", ex -> handle(ex, "POST", this::spawns));
        server.createContext("/control/countdown", ex -> handle(ex, "POST", this::countdown));
        server.createContext("/control/end", ex -> handle(ex, "POST", this::end));
        server.start();
    }

    @Override
    public void close() {
        server.stop(1);
    }

    @FunctionalInterface
    private interface Handler {
        Map<String, Object> call(JsonObject body) throws Exception;
    }

    private void handle(HttpExchange ex, String expectedMethod, Handler handler) throws IOException {
        try {
            if (!expectedMethod.equals(ex.getRequestMethod())) {
                respond(ex, 405, Json.of("error", "method_not_allowed"));
                return;
            }
            byte[] raw = ex.getRequestBody().readAllBytes();
            String bodyText = new String(raw, StandardCharsets.UTF_8);
            if (!verify(ex, bodyText)) {
                respond(ex, 401, Json.of("error", "invalid_signature"));
                return;
            }
            JsonObject body = bodyText.isBlank() ? new JsonObject() : JsonParser.parseString(bodyText).getAsJsonObject();
            Map<String, Object> result = onMainThread(() -> handler.call(body));
            respond(ex, 200, result);
        } catch (IllegalArgumentException | IllegalStateException e) {
            respond(ex, 400, Json.of("error", e.getMessage()));
        } catch (Exception e) {
            referee.getLogger().log(Level.WARNING, "Control request failed: " + ex.getRequestURI().getPath(), e);
            String msg = e.getMessage() != null ? e.getMessage() : e.getClass().getSimpleName();
            respond(ex, 500, Json.of("error", msg));
        }
    }

    private boolean verify(HttpExchange ex, String body) {
        String tsHeader = ex.getRequestHeaders().getFirst("X-Arena-Timestamp");
        String sigHeader = ex.getRequestHeaders().getFirst("X-Arena-Signature");
        if (tsHeader == null || sigHeader == null) {
            return false;
        }
        long ts;
        try {
            ts = Long.parseLong(tsHeader.trim());
        } catch (NumberFormatException e) {
            return false;
        }
        if (Math.abs(Instant.now().getEpochSecond() - ts) > MAX_SKEW_SECONDS) {
            return false;
        }
        String payload = ex.getRequestMethod() + "\n" + ex.getRequestURI().getPath() + "\n" + ts + "\n" + body;
        byte[] expected = hmacSha256(payload.getBytes(StandardCharsets.UTF_8));
        byte[] actual;
        try {
            actual = HexFormat.of().parseHex(sigHeader.trim().toLowerCase());
        } catch (IllegalArgumentException e) {
            return false;
        }
        return MessageDigest.isEqual(expected, actual);
    }

    private byte[] hmacSha256(byte[] data) {
        try {
            Mac mac = Mac.getInstance("HmacSHA256");
            mac.init(new SecretKeySpec(secret, "HmacSHA256"));
            return mac.doFinal(data);
        } catch (Exception e) {
            throw new AssertionError(e);
        }
    }

    private Map<String, Object> status(JsonObject body) {
        return managed.status();
    }

    private Map<String, Object> whitelist(JsonObject body) {
        JsonArray arr = body.getAsJsonArray("agents");
        if (arr == null) {
            throw new IllegalArgumentException("missing agents array");
        }
        Map<UUID, String> updated = new LinkedHashMap<>();
        for (JsonElement el : arr) {
            JsonObject obj = el.getAsJsonObject();
            updated.put(UUID.fromString(obj.get("mc_uuid").getAsString()), obj.get("agent_id").getAsString());
        }
        managed.setWhitelist(updated);
        return Json.of("ok", true, "count", updated.size());
    }

    private Map<String, Object> spawns(JsonObject body) {
        if (body.has("radius")) {
            return Json.of("ok", true, "spawns", managed.computeSpawns(body.get("radius").getAsInt()));
        }
        JsonArray arr = body.getAsJsonArray("spawns");
        if (arr == null) {
            throw new IllegalArgumentException("provide radius or spawns array");
        }
        managed.applySpawns(arr);
        return Json.of("ok", true, "spawns", managed.spawnManager().describeAll());
    }

    private Map<String, Object> countdown(JsonObject body) {
        int seconds = body.has("seconds") ? body.get("seconds").getAsInt() : 60;
        managed.startCountdown(seconds);
        return Json.of("ok", true, "phase", "COUNTDOWN", "seconds", seconds);
    }

    private Map<String, Object> end(JsonObject body) {
        String reason = body.has("reason") ? body.get("reason").getAsString() : "orchestrator";
        managed.endMatch(reason);
        return Json.of("ok", true, "phase", "ENDED", "reason", reason);
    }

    private <T> T onMainThread(Callable<T> task) throws Exception {
        return Bukkit.getScheduler().callSyncMethod(referee, task).get(45, TimeUnit.SECONDS);
    }

    private static void respond(HttpExchange ex, int code, Map<String, Object> payload) throws IOException {
        byte[] bytes = GSON.toJson(payload).getBytes(StandardCharsets.UTF_8);
        ex.getResponseHeaders().set("Content-Type", "application/json");
        ex.sendResponseHeaders(code, bytes.length);
        ex.getResponseBody().write(bytes);
        ex.close();
    }
}