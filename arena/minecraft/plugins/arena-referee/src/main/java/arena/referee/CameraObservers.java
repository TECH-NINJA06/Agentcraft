package arena.referee;

import io.papermc.paper.event.player.AsyncChatEvent;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.HashMap;
import java.util.HexFormat;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import net.kyori.adventure.text.Component;
import net.kyori.adventure.text.serializer.plain.PlainTextComponentSerializer;
import org.bukkit.Bukkit;
import org.bukkit.GameMode;
import org.bukkit.Location;
import org.bukkit.configuration.ConfigurationSection;
import org.bukkit.entity.Player;
import org.bukkit.event.EventHandler;
import org.bukkit.event.EventPriority;
import org.bukkit.event.Listener;
import org.bukkit.event.inventory.InventoryOpenEvent;
import org.bukkit.event.player.AsyncPlayerPreLoginEvent;
import org.bukkit.event.player.PlayerCommandPreprocessEvent;
import org.bukkit.event.player.PlayerInteractEntityEvent;
import org.bukkit.event.player.PlayerInteractEvent;
import org.bukkit.event.player.PlayerJoinEvent;
import org.bukkit.event.player.PlayerQuitEvent;

/**
 * Accounts the platform's spectator camera uses to watch one agent each.
 *
 * <p>An observer is not a player of the match: it is in spectator mode, nobody can see it, it cannot
 * chat or run commands, and nothing it does goes into the match log. After joining it has a few
 * seconds to say {@code !cam <token> <agent_id>}; then it is kept near that agent, in whatever
 * dimension the agent is, so the server sends it what the agent sees.
 *
 * <p>Configured by the platform (never for live Sealed matches), offline mode only:
 *
 * <pre>
 * observers:
 *   names: [cam1a2b3c4d0, cam1a2b3c4d1]
 *   token_sha256: &lt;64 hex&gt;
 * </pre>
 */
final class CameraObservers implements Listener {

    static final String COMMAND = "!cam";
    private static final long BIND_TIMEOUT_NANOS = 15_000_000_000L;
    /** Further than this from its agent, or in another dimension, and the observer is moved. */
    private static final double FOLLOW_DISTANCE = 12;
    /** Chunks sent around the observer. The camera draws less than this. */
    private static final int SEND_VIEW_DISTANCE = 6;

    private final RefereePlugin referee;
    private final Map<UUID, String> names;
    private final byte[] tokenHash;
    private final Map<UUID, String> targets = new ConcurrentHashMap<>();
    private final Map<UUID, Long> waitingSince = new ConcurrentHashMap<>();

    private CameraObservers(RefereePlugin referee, Map<UUID, String> names, byte[] tokenHash) {
        this.referee = referee;
        this.names = Map.copyOf(names);
        this.tokenHash = tokenHash;
    }

    static CameraObservers installIfConfigured(RefereePlugin referee) {
        ConfigurationSection c = referee.getConfig().getConfigurationSection("observers");
        if (c == null || c.getStringList("names").isEmpty()) {
            return null;
        }
        String hash = c.getString("token_sha256", "").trim().toLowerCase();
        if (!hash.matches("[0-9a-f]{64}")) {
            throw new IllegalArgumentException("observers need a token_sha256");
        }
        if (Bukkit.getOnlineMode()) {
            // An observer has no Minecraft account; in online mode it could not join anyway.
            referee.getLogger().warning("Camera observers need online-mode=false; the camera is off");
            return null;
        }
        Map<UUID, String> names = new HashMap<>();
        for (String name : c.getStringList("names")) {
            if (!name.matches("[A-Za-z0-9_]{3,16}")) {
                throw new IllegalArgumentException("bad observer name: " + name);
            }
            UUID id = offlineUuid(name);
            if (referee.agents().isAgent(id) || names.put(id, name) != null) {
                throw new IllegalArgumentException("observer name is taken: " + name);
            }
        }
        CameraObservers observers = new CameraObservers(referee, names, HexFormat.of().parseHex(hash));
        Bukkit.getPluginManager().registerEvents(observers, referee);
        Bukkit.getScheduler().runTaskTimer(referee, observers::tick, 10, 10);
        referee.getLogger().info("Camera observers: " + names.size());
        return observers;
    }

    static UUID offlineUuid(String name) {
        return UUID.nameUUIDFromBytes(("OfflinePlayer:" + name).getBytes(StandardCharsets.UTF_8));
    }

    boolean isObserver(UUID id) {
        return id != null && names.containsKey(id);
    }

    boolean isObserver(Player p) {
        return p != null && isObserver(p.getUniqueId());
    }

    // ---- joining ------------------------------------------------------------------------------------

    @EventHandler(priority = EventPriority.LOWEST)
    public void onJoin(PlayerJoinEvent e) {
        Player p = e.getPlayer();
        if (!isObserver(p)) {
            // Nobody playing ever sees an observer, not even in the player list.
            for (Player other : Bukkit.getOnlinePlayers()) {
                if (other != p && isObserver(other)) {
                    p.hidePlayer(referee, other);
                }
            }
            return;
        }
        e.joinMessage(null);
        p.setGameMode(GameMode.SPECTATOR);
        try {
            p.setSendViewDistance(SEND_VIEW_DISTANCE);
        } catch (UnsupportedOperationException ignored) {
            // the server's own view distance applies
        }
        for (Player other : Bukkit.getOnlinePlayers()) {
            if (other != p) {
                other.hidePlayer(referee, p);
                if (!referee.agents().isAgent(other)) {
                    p.hidePlayer(referee, other);
                }
            }
        }
        targets.remove(p.getUniqueId());
        waitingSince.put(p.getUniqueId(), System.nanoTime());
    }

    @EventHandler(priority = EventPriority.MONITOR)
    public void onQuit(PlayerQuitEvent e) {
        if (isObserver(e.getPlayer())) {
            e.quitMessage(null);
            targets.remove(e.getPlayer().getUniqueId());
            waitingSince.remove(e.getPlayer().getUniqueId());
        }
    }

    /** Before anything else sees it: an observer's chat never reaches anyone. */
    @EventHandler(priority = EventPriority.LOWEST)
    public void onChat(AsyncChatEvent e) {
        Player p = e.getPlayer();
        if (!isObserver(p)) {
            return;
        }
        e.setCancelled(true);
        e.viewers().clear();
        String text = PlainTextComponentSerializer.plainText().serialize(e.originalMessage());
        Bukkit.getScheduler().runTask(referee, () -> bind(p, text));
    }

    private void bind(Player p, String message) {
        if (!p.isOnline() || waitingSince.remove(p.getUniqueId()) == null) {
            return; // one request per connection
        }
        String[] parts = message.strip().split("\\s+");
        boolean ok = parts.length == 3 && parts[0].equals(COMMAND)
                && MessageDigest.isEqual(tokenHash, sha256(parts[1]))
                && referee.agents().all().containsValue(parts[2]);
        if (!ok) {
            referee.getLogger().warning("Camera observer " + p.getName() + " was refused");
            p.kick(Component.text("Camera not authorised"));
            return;
        }
        targets.put(p.getUniqueId(), parts[2]);
        p.sendMessage(Component.text("[arena] camera on " + parts[2]));
        follow(p, parts[2]);
    }

    // ---- staying out of the game --------------------------------------------------------------------

    @EventHandler(priority = EventPriority.LOWEST)
    public void onCommand(PlayerCommandPreprocessEvent e) {
        if (isObserver(e.getPlayer())) {
            e.setCancelled(true);
        }
    }

    @EventHandler(priority = EventPriority.LOWEST)
    public void onInteract(PlayerInteractEvent e) {
        if (isObserver(e.getPlayer())) {
            e.setCancelled(true);
        }
    }

    @EventHandler(priority = EventPriority.LOWEST)
    public void onInteractEntity(PlayerInteractEntityEvent e) {
        if (isObserver(e.getPlayer())) {
            e.setCancelled(true);
        }
    }

    @EventHandler(priority = EventPriority.LOWEST)
    public void onOpen(InventoryOpenEvent e) {
        if (e.getPlayer() instanceof Player p && isObserver(p)) {
            e.setCancelled(true);
        }
    }

    // ---- following ----------------------------------------------------------------------------------

    private void tick() {
        long now = System.nanoTime();
        waitingSince.forEach((id, since) -> {
            if (now - since >= BIND_TIMEOUT_NANOS) {
                waitingSince.remove(id);
                Player p = Bukkit.getPlayer(id);
                if (p != null) {
                    p.kick(Component.text("Camera not authorised in time"));
                }
            }
        });
        List<? extends Player> online = List.copyOf(Bukkit.getOnlinePlayers());
        for (Player o : online) {
            if (!isObserver(o)) {
                continue;
            }
            // Agents can appear late (friends mode shows them once authenticated); nobody else is shown.
            for (Player other : online) {
                if (other == o) {
                    continue;
                }
                if (other.canSee(o)) {
                    other.hidePlayer(referee, o);
                }
                boolean show = referee.agents().isAgent(other);
                if (show != o.canSee(other)) {
                    if (show) {
                        o.showPlayer(referee, other);
                    } else {
                        o.hidePlayer(referee, other);
                    }
                }
            }
            String agent = targets.get(o.getUniqueId());
            if (agent != null) {
                follow(o, agent);
            }
        }
    }

    private void follow(Player observer, String agentId) {
        Player target = null;
        for (Player p : Bukkit.getOnlinePlayers()) {
            if (agentId.equals(referee.agents().idOf(p.getUniqueId())) && referee.agents().isAgent(p)) {
                target = p;
                break;
            }
        }
        if (target == null || target.isDead()) {
            return; // stays where it is until the agent is back
        }
        Location to = target.getLocation();
        Location at = observer.getLocation();
        if (at.getWorld() != to.getWorld() || at.distanceSquared(to) > FOLLOW_DISTANCE * FOLLOW_DISTANCE) {
            observer.teleport(to);
        }
    }

    private static byte[] sha256(String s) {
        try {
            return MessageDigest.getInstance("SHA-256").digest(s.getBytes(StandardCharsets.UTF_8));
        } catch (NoSuchAlgorithmException e) {
            throw new AssertionError(e);
        }
    }
}
