package arena.referee;

import com.google.gson.Gson;
import com.google.gson.GsonBuilder;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.ByteBuffer;
import java.nio.channels.FileChannel;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.ArrayList;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.function.Consumer;
import java.util.function.BiConsumer;

/**
 * Append-only, hash-chained event log: one JSON object per line.
 *
 * <p>The hash covers the exact bytes of the line with the trailing {@code ,"hash":"<64 hex>"} removed,
 * so verifying needs no JSON canonicalisation and can be done from any language.
 *
 * <p>{@link #emit} may be called from any thread and never blocks on disk.
 */
public final class EventLog {

    public static final String GENESIS = "0".repeat(64);
    /** Length of the {@code ,"hash":"<64 hex>"}} that ends every line. */
    private static final int SUFFIX_LENGTH = 9 + 64 + 2;

    private static final Gson GSON = new GsonBuilder().serializeNulls().disableHtmlEscaping().create();

    private record Pending(long seq, int tick, Instant ts, String type, String agentId, Map<String, ?> data) {}

    private static final Pending POISON = new Pending(-1, 0, null, null, null, null);

    /** State of an existing log, as found when it was opened. */
    public record Resume(long lastSeq, int lastTick, String lastHash, long tornBytes) {}

    private final String matchId;
    private final FileChannel channel;
    private final Consumer<Throwable> onFailure;
    private final LinkedBlockingQueue<Pending> queue = new LinkedBlockingQueue<>();
    private final Thread worker;
    private final Resume resume;

    private long nextSeq;
    private boolean closed;
    private String lastHash;
    private volatile Throwable failure;

    /** Opens or resumes a log. Throws if an existing log does not verify. */
    private final BiConsumer<Long, String> sink;

    public EventLog(Path file, String matchId, Consumer<Throwable> onFailure) throws IOException {
        this(file, matchId, onFailure, null);
    }

    public EventLog(Path file, String matchId, Consumer<Throwable> onFailure, BiConsumer<Long, String> sink) throws IOException {
        this.matchId = matchId;
        this.onFailure = onFailure;
        this.sink = sink;
        this.resume = recover(file, matchId);
        this.nextSeq = resume.lastSeq + 1;
        this.lastHash = resume.lastHash;
        this.channel = FileChannel.open(file, StandardOpenOption.CREATE, StandardOpenOption.WRITE, StandardOpenOption.APPEND);
        this.worker = new Thread(this::drain, "arena-event-log");
        this.worker.start();
    }

    public Resume resume() {
        return resume;
    }

    /** @param data must not be modified afterwards. @return the event's sequence number, -1 if closed */
    public synchronized long emit(int tick, String type, String agentId, Map<String, ?> data) {
        if (closed) {
            return -1;
        }
        long seq = nextSeq++;
        queue.add(new Pending(seq, tick, Instant.now().truncatedTo(ChronoUnit.MILLIS), type, agentId, data));
        return seq;
    }

    /** Writes everything queued and returns the final hash. */
    public String close() throws IOException, InterruptedException {
        synchronized (this) {
            closed = true;
            queue.add(POISON);
        }
        worker.join();
        channel.close();
        if (failure != null) {
            throw new IOException("event log failed before close", failure);
        }
        return lastHash;
    }

    public synchronized long lastSeq() {
        return nextSeq - 1;
    }

    private void drain() {
        try {
            List<Pending> batch = new ArrayList<>();
            List<Map.Entry<Long, String>> committed = new ArrayList<>();
            boolean done = false;
            while (!done) {
                batch.add(queue.take());
                queue.drainTo(batch);
                ByteArrayOutputStream bytes = new ByteArrayOutputStream();
                for (Pending p : batch) {
                    if (p == POISON) {
                        done = true;
                    } else {
                        byte[] line = encode(p);
                        bytes.write(line);
                        if (sink != null) {
                            committed.add(Map.entry(p.seq, new String(line, 0, line.length - 1, StandardCharsets.UTF_8)));
                        }
                    }
                }
                batch.clear();
                ByteBuffer buffer = ByteBuffer.wrap(bytes.toByteArray());
                while (buffer.hasRemaining()) {
                    channel.write(buffer);
                }
                channel.force(false);
                if (sink != null && !committed.isEmpty()) {
                    for (var item : committed) {
                        sink.accept(item.getKey(), item.getValue());
                    }
                    committed.clear();
                }
            }
        } catch (Throwable t) {
            failure = t;
            onFailure.accept(t);
        }
    }

    private byte[] encode(Pending p) {
        Map<String, Object> e = new LinkedHashMap<>();
        e.put("v", 1);
        e.put("match_id", matchId);
        e.put("seq", p.seq);
        e.put("tick", p.tick);
        e.put("ts", p.ts.toString());
        e.put("type", p.type);
        e.put("agent_id", p.agentId);
        e.put("data", p.data);
        e.put("prev_hash", lastHash);
        // Through bytes and back, so that anything UTF-8 cannot hold is replaced before hashing.
        String body = new String(GSON.toJson(e).getBytes(StandardCharsets.UTF_8), StandardCharsets.UTF_8);
        lastHash = sha256(body.getBytes(StandardCharsets.UTF_8));
        return (body.substring(0, body.length() - 1) + ",\"hash\":\"" + lastHash + "\"}\n")
                .getBytes(StandardCharsets.UTF_8);
    }

    /**
     * Verifies an existing log. A partial last line is what a crash leaves behind: it is moved to a
     * side file, so nothing is destroyed. Anything else that does not verify is refused.
     */
    private static Resume recover(Path file, String matchId) throws IOException {
        long seq = 0;
        int tick = -1;
        String hash = GENESIS;
        if (!Files.exists(file)) {
            return new Resume(seq, tick, hash, 0);
        }
        long goodBytes = 0;
        byte[] torn;
        try (InputStream in = new BufferedInputStream(Files.newInputStream(file), 1 << 16)) {
            ByteArrayOutputStream line = new ByteArrayOutputStream();
            int b;
            while ((b = in.read()) != -1) {
                if (b != '\n') {
                    line.write(b);
                    continue;
                }
                byte[] raw = line.toByteArray();
                line.reset();
                JsonObject e = verifyLine(raw, seq + 1, hash, matchId);
                seq++;
                tick = e.get("tick").getAsInt();
                hash = e.get("hash").getAsString();
                goodBytes += raw.length + 1L;
            }
            torn = line.toByteArray();
        }
        if (torn.length > 0) {
            Path side = file.resolveSibling(file.getFileName() + ".torn-after-" + seq);
            Files.write(side, torn, StandardOpenOption.CREATE, StandardOpenOption.APPEND);
            try (FileChannel c = FileChannel.open(file, StandardOpenOption.WRITE)) {
                c.truncate(goodBytes);
            }
        }
        return new Resume(seq, tick, hash, torn.length);
    }

    private static JsonObject verifyLine(byte[] raw, long seq, String prev, String matchId) throws IOException {
        try {
            JsonObject e = JsonParser.parseString(new String(raw, StandardCharsets.UTF_8)).getAsJsonObject();
            byte[] body = new byte[raw.length - SUFFIX_LENGTH + 1];
            System.arraycopy(raw, 0, body, 0, body.length - 1);
            body[body.length - 1] = '}';
            boolean ok = e.get("seq").getAsLong() == seq
                    && e.get("match_id").getAsString().equals(matchId)
                    && e.get("prev_hash").getAsString().equals(prev)
                    && e.get("hash").getAsString().equals(sha256(body));
            if (ok) {
                return e;
            }
        } catch (RuntimeException ex) {
            throw new IOException("event log is corrupt at seq " + seq, ex);
        }
        throw new IOException("event log does not verify at seq " + seq);
    }

    static String sha256(byte[] bytes) {
        try {
            return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes));
        } catch (NoSuchAlgorithmException e) {
            throw new AssertionError(e);
        }
    }
}
