package arena.referee;

import io.papermc.paper.event.player.AsyncChatEvent;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.function.Consumer;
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
 * Join tokens for managed matches. In offline mode a username proves nothing, so every agent gets a secret
 * token from the platform and has a few seconds after joining to say {@code !auth <token>}. Until then it is
 * not an agent of the match: frozen, invisible, deaf, and nothing it does is logged. The same rules and
 * messages as friends mode, so the same agent code works for both.
 *
 * <p>On when the config says {@code managed.require_auth: true}; every agent then needs a token_sha256.
 */
final class AgentAuth implements Listener {

    static final String WAITING = "[arena] authenticated, waiting for the match to start";
    static final String LIVE = "[arena] match is live";

    private final RefereePlugin referee;
    private final AuthGate gate;
    private final Consumer<Player> onAdmitted;

    private AgentAuth(RefereePlugin referee, AuthGate gate, Consumer<Player> onAdmitted) {
        this.referee = referee;
        this.gate = gate;
        this.onAdmitted = onAdmitted;
    }

    /** Null when the config does not ask for it. */
    static AgentAuth installIfConfigured(RefereePlugin referee, Consumer<Player> onAdmitted) {
        FileConfiguration c = referee.getConfig();
        if (!c.getBoolean("managed.require_auth", false)) {
            return null;
        }
        Map<String, String> hashById = new HashMap<>();
        for (Map<?, ?> e : c.getMapList("agents")) {
            hashById.put(String.valueOf(e.get("agent_id")), String.valueOf(e.get("token_sha256")));
        }
        Map<UUID, String> hashes = new HashMap<>();
        referee.agents().all().forEach((uuid, id) -> {
            String hash = hashById.get(id);
            if (hash == null || !hash.matches("[0-9a-f]{64}")) {
                throw new IllegalArgumentException("agent " + id + " has no token_sha256, but managed.require_auth is on");
            }
            hashes.put(uuid, hash);
        });
        int timeout = Math.max(5, c.getInt("managed.auth_timeout_seconds", 15));
        AgentAuth auth = new AgentAuth(referee, new AuthGate(hashes, timeout * 1_000_000_000L), onAdmitted);
        referee.agents().require(auth.gate::isAuthenticated);
        Bukkit.getPluginManager().registerEvents(auth, referee);
        Bukkit.getScheduler().runTaskTimer(referee, auth::expire, 20, 20);
        referee.getLogger().info("Agents must authenticate with !auth <token> within " + timeout + " s");
        return auth;
    }

    private boolean registered(UUID id) {
        return referee.agents().isAgent(id);
    }

    /** A registered agent that has not proven who it is yet. */
    boolean pending(Player p) {
        return registered(p.getUniqueId()) && !gate.isAuthenticated(p.getUniqueId());
    }

    /** Nobody gets to log in over an agent that has proven who it is. */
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
        if (!registered(p.getUniqueId())) {
            return; // cameras look after themselves; anyone else was refused before joining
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
        // after Telemetry's handler, which still has to see the agent as present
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
            if (other != p && !pending(other) && !referee.isObserver(other.getUniqueId())) {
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
        onAdmitted.accept(p);
    }

    /** The claimed identity was not proven, so the event belongs to no agent. */
    private void refuse(Player p, String reason) {
        referee.emit("agent.auth_fail", null, Json.of(
                "claimed_agent", referee.agents().idOf(p.getUniqueId()), "reason", reason));
        p.kick(Component.text(reason.equals("timeout") ? "Not authenticated in time" : "Authentication failed"));
    }

    private void expire() {
        List<UUID> late = gate.expired(System.nanoTime());
        for (UUID id : late) {
            Player p = Bukkit.getPlayer(id);
            if (p != null) {
                refuse(p, "timeout");
            }
        }
    }
}
