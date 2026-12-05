package arena.referee;

import com.destroystokyo.paper.event.server.ServerTickStartEvent;
import io.papermc.paper.event.player.AsyncChatEvent;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import net.kyori.adventure.text.Component;
import net.kyori.adventure.text.serializer.plain.PlainTextComponentSerializer;
import org.bukkit.Bukkit;
import org.bukkit.configuration.file.FileConfiguration;
import org.bukkit.entity.Player;
import org.bukkit.event.EventHandler;
import org.bukkit.event.EventPriority;
import org.bukkit.event.Listener;
import org.bukkit.event.player.AsyncPlayerPreLoginEvent;
import org.bukkit.event.player.PlayerJoinEvent;
import org.bukkit.event.player.PlayerQuitEvent;

/**
 * Private matches between friends, without Minecraft accounts. A token takes the place of the account, a
 * lobby holds everyone until all are there, and the match ends by itself.
 *
 * <p>Installed only when the config says {@code mode: friends}; otherwise none of this exists.
 */
final class FriendsMode implements Listener {

    static final int MAX_AGENTS = 8;

    /** What agents can rely on being told, word for word. */
    private static final String WAITING = "[arena] authenticated, waiting for the match to start";
    private static final String LIVE = "[arena] match is live";

    private final RefereePlugin referee;
    private final AuthGate gate;
    private final MatchClock clock;
    private final MilestoneTracker milestones;
    private final Path control = Path.of("control");
    private long lastNanos;
    private int ticks;

    static void installIfConfigured(RefereePlugin referee) throws IOException {
        String mode = referee.getConfig().getString("mode", "public").trim().toLowerCase(Locale.ROOT);
        switch (mode) {
         case "public", "managed" -> { }
         case "friends" -> new FriendsMode(referee).install();
         default -> throw new IllegalArgumentException("mode must be friends, public, or managed, not " + mode);
        }
    }

    private FriendsMode(RefereePlugin referee) throws IOException {
        this.referee = referee;
        FileConfiguration config = referee.getConfig();
        if (Bukkit.getOnlineMode()) {
            throw new IllegalArgumentException("friends mode needs online-mode=false");
        }
        String matchId = config.getString("match_id", "").trim();
        if (matchId.isEmpty()) {
            throw new IllegalArgumentException("friends mode needs a match_id");
        }
        int max = Math.min(MAX_AGENTS, config.getInt("friends.max_agents", MAX_AGENTS));
        if (referee.agents().size() == 0 || referee.agents().size() > max) {
            throw new IllegalArgumentException("friends mode needs 1 to " + max + " agents");
        }
        Map<String, String> hashById = new HashMap<>();
        for (Map<?, ?> e : config.getMapList("agents")) {
            hashById.put(String.valueOf(e.get("agent_id")), String.valueOf(e.get("token_sha256")));
        }
        Map<UUID, String> hashes = new HashMap<>();
        referee.agents().all().forEach((uuid, id) -> {
            String hash = hashById.get(id);
            if (hash == null || !hash.matches("[0-9a-f]{64}")) {
                throw new IllegalArgumentException("agent " + id + " has no token_sha256");
            }
            hashes.put(uuid, hash);
        });
        int timeout = config.getInt("friends.auth_timeout_seconds", 15);
        gate = new AuthGate(hashes, timeout * 1_000_000_000L);
        clock = new MatchClock(Math.round(config.getDouble("friends.duration_minutes", 240) * 60_000));
        clock.replay(Path.of(config.getString("log_dir", "arena-logs")).resolve(matchId + ".jsonl"));
        if (clock.phase() == MatchClock.Phase.ENDED) {
            throw new IllegalArgumentException("match " + matchId + " is over, start a new one");
        }
        milestones = new MilestoneTracker(referee, clock);
    }

    private void install() throws IOException {
        Files.createDirectories(control);
        Files.deleteIfExists(control.resolve("start"));
        Files.deleteIfExists(control.resolve("stop"));
        referee.agents().require(gate::isAuthenticated);
        for (Listener l : new Listener[] {this, new FreezeListener(this::frozen), milestones}) {
            Bukkit.getPluginManager().registerEvents(l, referee);
        }
        FileConfiguration c = referee.getConfig();
        referee.emit("match.config", null, Json.of(
                "mode", "friends",
                "agents", List.copyOf(referee.agents().all().values()),
                "duration_minutes", Json.round(c.getDouble("friends.duration_minutes", 240)),
                "anti_cheat", c.getBoolean("friends.anti_cheat", false)));
        if (clock.phase() == MatchClock.Phase.LOBBY) {
            referee.emit("match.phase", null, Json.of("phase", "LOBBY", "reason", "opened"));
        }
        referee.getLogger().info("Friends mode, " + referee.agents().size() + " agents, phase " + clock.phase());
    }

    private boolean isRegistered(Player p) {
        return referee.agents().isAgent(p.getUniqueId());
    }

    private boolean pending(Player p) {
        return !gate.isAuthenticated(p.getUniqueId());
    }

    private boolean frozen(Player p) {
        return pending(p) || clock.phase() != MatchClock.Phase.LIVE;
    }

    // ---- joining ------------------------------------------------------------------------------------

    /**
     * In offline mode the server drops a player when someone else logs in under the same name. Nobody
     * gets to do that to an agent that has proven who it is.
     */
    @EventHandler(priority = EventPriority.HIGHEST, ignoreCancelled = true)
    public void onPreLogin(AsyncPlayerPreLoginEvent e) {
        if (gate.isAuthenticated(e.getUniqueId())) {
            referee.emit("agent.auth_fail", null, Json.of(
                    "claimed_agent", referee.agents().idOf(e.getUniqueId()), "reason", "already_connected"));
            e.disallow(AsyncPlayerPreLoginEvent.Result.KICK_OTHER, Component.text("This agent is already connected"));
        }
    }

    @EventHandler(priority = EventPriority.LOWEST)
    public void onJoin(PlayerJoinEvent e) {
        Player p = e.getPlayer();
        if (referee.isObserver(p.getUniqueId())) {
            return; // a camera, not an agent: CameraObservers looks after it
        }
        gate.joined(p.getUniqueId(), System.nanoTime());
        e.joinMessage(null);
        for (Player other : Bukkit.getOnlinePlayers()) {
            if (other != p) {
                other.hidePlayer(referee, p);
                p.hidePlayer(referee, other);
            }
        }
        p.sendMessage(Component.text("[arena] authenticate with: !auth <token>"));
    }

    @EventHandler(priority = EventPriority.MONITOR)
    public void onQuit(PlayerQuitEvent e) {
        if (pending(e.getPlayer())) {
            e.quitMessage(null);
        }
        // Registered after Telemetry's handler, which still has to see the agent as present.
        gate.left(e.getPlayer().getUniqueId());
    }

    /** First in line, so that no other plugin and no other player ever sees a token. */
    @EventHandler(priority = EventPriority.LOWEST)
    public void onChat(AsyncChatEvent e) {
        Player p = e.getPlayer();
        String text = PlainTextComponentSerializer.plainText().serialize(e.originalMessage());
        boolean auth = AuthGate.isAuthMessage(text);
        if (auth || pending(p)) {
            e.setCancelled(true);
            e.viewers().clear();
        } else {
            e.viewers().removeIf(v -> v instanceof Player other && pending(other));
        }
        if (auth) {
            Bukkit.getScheduler().runTask(referee, () -> authenticate(p, text));
        }
    }

    private void authenticate(Player p, String message) {
        if (!p.isOnline()) {
            return;
        }
        AuthGate.Outcome outcome = gate.attempt(p.getUniqueId(), message);
        switch (outcome) {
            case OK -> admit(p);
            case NOT_WAITING -> { }
            default -> refuse(p, outcome.name().toLowerCase(Locale.ROOT));
        }
    }

    private void admit(Player p) {
        for (Player other : Bukkit.getOnlinePlayers()) {
            if (other != p && !pending(other)) {
                other.showPlayer(referee, p);
                p.showPlayer(referee, other);
            }
        }
        String agent = referee.agents().idOf(p.getUniqueId());
        referee.emit("agent.auth_ok", agent, Json.of("name", p.getName()));
        // From here on the agent is present; telemetry did not log its join because it was not yet.
        referee.emit("agent.join", agent, Json.of(
                "mc_uuid", p.getUniqueId().toString(), "name", p.getName(), "pos", Json.pos(p.getLocation())));
        Bukkit.broadcast(Component.text("[arena] " + p.getName() + " joined"));
        if (clock.phase() == MatchClock.Phase.LIVE) {
            p.sendMessage(Component.text(LIVE));
            milestones.inspect(p);
        } else {
            p.sendMessage(Component.text(WAITING));
        }
    }

    /** The claimed identity was not proven, so the event belongs to no agent. */
    private void refuse(Player p, String reason) {
        referee.emit("agent.auth_fail", null, Json.of(
                "claimed_agent", referee.agents().idOf(p.getUniqueId()), "reason", reason));
        p.kick(Component.text(reason.equals("timeout") ? "Not authenticated in time" : "Authentication failed"));
    }

    // ---- the match ----------------------------------------------------------------------------------

    @EventHandler(priority = EventPriority.LOW)
    public void onTick(ServerTickStartEvent e) {
        long now = System.nanoTime();
        if (ticks == 0) {
            lastNanos = now; // loading the worlds is not playing time
        }
        long ms = (now - lastNanos) / 1_000_000;
        lastNanos += ms * 1_000_000;

        for (UUID late : gate.expired(now)) {
            Player p = Bukkit.getPlayer(late);
            if (p != null) {
                refuse(p, "timeout");
            }
        }
        milestones.tick();
        if (clock.advance(ms)) {
            referee.emit("match.clock", null, Json.of("elapsed_ms", clock.elapsedMs()));
        }
        if (clock.timeUp()) {
            end("time_cap");
        }
        if (++ticks % 20 == 0) {
            everySecond();
        }
    }

    private void everySecond() {
        if (clock.phase() == MatchClock.Phase.LOBBY) {
            if (gate.allAuthenticated()) {
                start("all_authenticated");
            } else if (asked("start")) {
                start("host");
            }
        }
        if (clock.phase() != MatchClock.Phase.ENDED && asked("stop")) {
            end("host");
        }
    }

    /** The host asks by creating a file. Nothing that arrives over the network can do this. */
    private boolean asked(String what) {
        try {
            return Files.deleteIfExists(control.resolve(what));
        } catch (IOException e) {
            referee.getLogger().warning("control file " + what + ": " + e);
            return false;
        }
    }

    private void start(String reason) {
        clock.start();
        referee.emit("match.phase", null, Json.of("phase", "LIVE", "reason", reason));
        Bukkit.getWorlds().getFirst().setTime(0); // nobody chose how long the lobby took
        Bukkit.broadcast(Component.text(LIVE));
        for (Player p : Bukkit.getOnlinePlayers()) {
            if (isRegistered(p) && !pending(p)) {
                milestones.inspect(p);
            }
        }
    }

    private void end(String reason) {
        referee.emit("match.clock", null, Json.of("elapsed_ms", clock.elapsedMs()));
        clock.end();
        referee.emit("match.phase", null, Json.of("phase", "ENDED", "reason", reason));
        referee.getLogger().info("Match over: " + reason);
        for (Player p : List.copyOf(Bukkit.getOnlinePlayers())) {
            p.kick(Component.text("[arena] match over"));
        }
        Bukkit.shutdown();
    }
}
