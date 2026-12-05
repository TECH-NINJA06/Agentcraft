package arena.referee;

import com.destroystokyo.paper.event.server.ServerTickStartEvent;
import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import java.io.IOException;
import java.nio.file.Path;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import net.kyori.adventure.text.Component;
import org.bukkit.Bukkit;
import org.bukkit.World;
import org.bukkit.configuration.file.FileConfiguration;
import org.bukkit.entity.Player;
import org.bukkit.event.EventHandler;
import org.bukkit.event.EventPriority;
import org.bukkit.event.Listener;
import org.bukkit.event.player.PlayerJoinEvent;

final class ManagedMode implements Listener, AutoCloseable {

    private final RefereePlugin referee;
    private final MatchClock clock;
    private final MilestoneTracker milestones;
    private final SpawnManager spawns;
    private final RuleEnforcer rules;
    private final ControlServer control;
    /** Join tokens; null when the config does not ask for them. */
    private AgentAuth auth;
    private final int podiumPlaces;
    private final int podiumRespawnTicks;
    private final int defaultSpawnRadius;

    private long lastNanos;
    private int ticks;
    private int countdownTicks = -1;
    private int verifiedKills;
    private int respawnCountdownTicks = -1;

    static ManagedMode installIfConfigured(RefereePlugin referee) throws IOException {
        String mode = referee.getConfig().getString("mode", "public").trim().toLowerCase(Locale.ROOT);
        if (!mode.equals("managed")) {
            return null;
        }
        ManagedMode m = new ManagedMode(referee);
        m.install();
        return m;
    }

    private ManagedMode(RefereePlugin referee) throws IOException {
        this.referee = referee;
        FileConfiguration c = referee.getConfig();
        long limitMs = Math.round(c.getDouble("managed.duration_minutes", 4320) * 60_000);
        this.clock = new MatchClock(limitMs);
        String matchId = referee.matchId();
        this.clock.replay(Path.of(c.getString("log_dir", "arena-logs")).resolve(matchId + ".jsonl"));
        if (clock.phase() == MatchClock.Phase.ENDED) {
            throw new IllegalArgumentException("match " + matchId + " is already ended");
        }
        this.podiumPlaces = Math.max(1, c.getInt("managed.podium_places", 3));
        this.podiumRespawnTicks = Math.max(20, c.getInt("managed.podium_respawn_seconds", 300) * 20);
        this.defaultSpawnRadius = Math.max(64, c.getInt("managed.spawn_radius", 250));

        this.milestones = new MilestoneTracker(referee, clock);
        this.spawns = new SpawnManager(referee, clock, c.getLong("managed.spawn_protection_seconds", 600) * 1000L);
        this.rules = new RuleEnforcer(
                referee,
                clock,
                c.getLong("managed.combat_log_seconds", 15) * 1000L,
                c.getLong("managed.reconnect_cooldown_seconds", 10) * 1000L);

        String bind = c.getString("control.bind", "127.0.0.1");
        int port = c.getInt("control.port", 25585);
        String secret = c.getString("control.hmac_secret", "");
        this.control = new ControlServer(referee, this, bind, port, secret);
    }

    private void install() {
        for (Listener l : new Listener[] {this, new FreezeListener(this::frozen), milestones, spawns, rules}) {
            Bukkit.getPluginManager().registerEvents(l, referee);
        }
        referee.dragons().onVerdict(this::onDragonVerdict);
        auth = AgentAuth.installIfConfigured(referee, this::welcome);
        if (clock.phase() == MatchClock.Phase.LOBBY) {
            referee.emit("match.phase", null, Json.of("phase", "LOBBY", "reason", "opened"));
        }
        referee.getLogger().info("Managed mode active, phase " + clock.phase() + ", podium places=" + podiumPlaces);
    }

    private boolean frozen(Player p) {
        return !clock.isPlaying() || (auth != null && auth.pending(p));
    }

    SpawnManager spawnManager() {
        return spawns;
    }

    void setWhitelist(Map<UUID, String> updated) {
        if (clock.phase() != MatchClock.Phase.LOBBY) {
            throw new IllegalStateException("whitelist can only change in LOBBY");
        }
        referee.agents().replaceAll(updated);
        referee.emit("match.whitelist", null, Json.of("agents", List.copyOf(updated.values())));
    }

    List<Map<String, Object>> computeSpawns(int radius) {
        World overworld = Bukkit.getWorlds().getFirst();
        List<String> ids = List.copyOf(referee.agents().all().values());
        spawns.computeFairRing(overworld, ids, radius);
        return spawns.describeAll();
    }

    void applySpawns(JsonArray arr) {
        World overworld = Bukkit.getWorlds().getFirst();
        for (JsonElement el : arr) {
            JsonObject o = el.getAsJsonObject();
            spawns.setSpawn(o.get("agent_id").getAsString(), overworld, o.get("x").getAsInt(), o.get("z").getAsInt(),
                    o.has("score") ? o.get("score").getAsDouble() : 1.0);
        }
    }

    void startCountdown(int seconds) {
        if (clock.phase() != MatchClock.Phase.LOBBY) {
            throw new IllegalStateException("cannot start countdown from " + clock.phase());
        }
        if (spawns.describeAll().isEmpty()) {
            computeSpawns(defaultSpawnRadius);
        }
        clock.startCountdown();
        countdownTicks = Math.max(1, seconds) * 20;
        referee.emit("match.phase", null, Json.of("phase", "COUNTDOWN", "seconds", seconds));
        Bukkit.broadcast(Component.text("[arena] countdown started: " + seconds + "s"));
    }

    private void goLive() {
        clock.start();
        World overworld = Bukkit.getWorlds().getFirst();
        overworld.setTime(0);
        // only agents that are in the match: with join tokens, an unproven player is not one
        spawns.deployAll(Bukkit.getOnlinePlayers().stream().filter(p -> referee.agents().isAgent(p)).toList());
        referee.emit("match.phase", null, Json.of("phase", "LIVE", "reason", "countdown_complete"));
        Bukkit.broadcast(Component.text("[arena] match is live"));
        for (Player p : Bukkit.getOnlinePlayers()) {
            if (referee.agents().isAgent(p)) {
                milestones.inspect(p);
            }
        }
    }

    private void onDragonVerdict(DragonReferee.KillSummary summary) {
        if (!clock.isPlaying() || summary.verdict().status() != DragonCase.Status.VERIFIED) {
            return;
        }
        verifiedKills++;
        if (verifiedKills >= podiumPlaces) {
            endMatch("podium_complete");
            return;
        }
        if (clock.phase() == MatchClock.Phase.LIVE) {
            clock.enterPodium();
            referee.emit("match.phase", null, Json.of(
                    "phase", "PODIUM", "verified_kills", verifiedKills, "winner", summary.agentId()));
        }
        respawnCountdownTicks = podiumRespawnTicks;
        Bukkit.broadcast(Component.text("[arena] podium place #" + verifiedKills + " claimed; next dragon respawns in "
                + (podiumRespawnTicks / 20) + "s"));
    }

    void endMatch(String reason) {
        if (clock.phase() == MatchClock.Phase.ENDED) {
            return;
        }
        referee.emit("match.clock", null, Json.of("elapsed_ms", clock.elapsedMs()));
        clock.end();
        referee.emit("match.phase", null, Json.of("phase", "ENDED", "reason", reason));
        for (Player p : List.copyOf(Bukkit.getOnlinePlayers())) {
            p.kick(Component.text("[arena] match over"));
        }
        Bukkit.getScheduler().runTaskLater(referee, Bukkit::shutdown, 20L);
    }

    Map<String, Object> status() {
        List<String> online = Bukkit.getOnlinePlayers().stream()
                .filter(p -> referee.agents().isAgent(p))
                .map(p -> referee.agents().idOf(p.getUniqueId()))
                .toList();
        // Server health, for the operator and the load test. Read on the server thread (ControlServer).
        int chunks = 0;
        for (World w : Bukkit.getWorlds()) {
            chunks += w.getLoadedChunks().length;
        }
        Runtime rt = Runtime.getRuntime();
        return Json.of(
                "match_id", referee.matchId(),
                "phase", clock.phase().name(),
                "tick", referee.tick(),
                "elapsed_ms", clock.elapsedMs(),
                "verified_kills", verifiedKills,
                "online_agents", online,
                "tps_1m", Math.round(Bukkit.getTPS()[0] * 100) / 100.0,
                "mspt", Math.round(Bukkit.getAverageTickTime() * 100) / 100.0,
                "loaded_chunks", chunks,
                "heap_used_mb", (rt.totalMemory() - rt.freeMemory()) >> 20,
                "heap_max_mb", rt.maxMemory() >> 20);
    }

    @EventHandler(priority = EventPriority.MONITOR)
    public void onJoin(PlayerJoinEvent e) {
        Player p = e.getPlayer();
        if (!referee.agents().isAgent(p)) {
            return; // with join tokens, welcome() runs once the agent has authenticated
        }
        welcome(p);
    }

    /** An agent is in: tell it where the match is. The two lines agents wait for never change. */
    private void welcome(Player p) {
        if (clock.isPlaying()) {
            p.sendMessage(Component.text(AgentAuth.LIVE));
            milestones.inspect(p);
        } else {
            p.sendMessage(Component.text(auth != null ? AgentAuth.WAITING : "[arena] waiting in lobby"));
        }
    }

    @EventHandler(priority = EventPriority.LOW)
    public void onTick(ServerTickStartEvent e) {
        long now = System.nanoTime();
        if (ticks == 0) {
            lastNanos = now;
        }
        long ms = (now - lastNanos) / 1_000_000;
        lastNanos += ms * 1_000_000;
        ticks++;

        if (clock.phase() == MatchClock.Phase.COUNTDOWN && countdownTicks >= 0) {
            if (countdownTicks == 0) {
                countdownTicks = -1;
                goLive();
            } else {
                if (countdownTicks % 200 == 0 || (countdownTicks <= 100 && countdownTicks % 20 == 0)) {
                    Bukkit.broadcast(Component.text("[arena] starting in " + (countdownTicks / 20) + "s"));
                }
                countdownTicks--;
            }
        }
        if (respawnCountdownTicks > 0 && --respawnCountdownTicks == 0) {
            World end = Bukkit.getWorlds().stream()
                    .filter(w -> w.getEnvironment() == World.Environment.THE_END)
                    .findFirst().orElse(null);
            referee.dragons().respawnDragon(end);
        }
        milestones.tick();
        if (clock.advance(ms)) {
            referee.emit("match.clock", null, Json.of("elapsed_ms", clock.elapsedMs()));
        }
        if (clock.timeUp()) {
            endMatch("time_cap");
        }
    }

    @Override
    public void close() {
        control.close();
    }
}