package arena.referee;

import io.papermc.paper.event.player.AsyncChatEvent;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import net.kyori.adventure.text.Component;
import net.kyori.adventure.text.serializer.plain.PlainTextComponentSerializer;
import org.bukkit.Bukkit;
import org.bukkit.entity.Player;
import org.bukkit.event.EventHandler;
import org.bukkit.event.EventPriority;
import org.bukkit.event.Listener;
import org.bukkit.event.block.BlockBreakEvent;
import org.bukkit.event.block.BlockPlaceEvent;
import org.bukkit.event.player.AsyncPlayerPreLoginEvent;
import org.bukkit.event.player.PlayerJoinEvent;
import org.bukkit.event.player.PlayerQuitEvent;
import org.bukkit.event.player.PlayerRespawnEvent;
import org.bukkit.inventory.ItemStack;

/** Connections, periodic snapshots, chat and block counts. */
public final class Telemetry implements Listener {

    private final RefereePlugin referee;
    private final Map<UUID, List<Map<String, Object>>> lastInventory = new HashMap<>();
    private final Map<UUID, int[]> blocks = new HashMap<>(); // {placed, broken}

    public Telemetry(RefereePlugin referee) {
        this.referee = referee;
    }

    void start() {
        Bukkit.getScheduler().runTaskTimer(referee, this::snapshots, 20, 20);
        Bukkit.getScheduler().runTaskTimer(referee, this::inventories, 40, 40);
        Bukkit.getScheduler().runTaskTimer(referee, this::flushBlocks, 200, 200);
    }

    /** The server disables plugins before it disconnects players, so record their departure here. */
    void stop() {
        flushBlocks();
        agentsOnline().forEach(p -> emit("agent.leave", p, Json.of("reason", "server_stop")));
    }

    private void snapshots() {
        for (Player p : agentsOnline()) {
            emit("agent.telemetry", p, Json.of(
                    "pos", Json.pos(p.getLocation()),
                    "health", Json.round(p.getHealth()),
                    "food", p.getFoodLevel(),
                    "xp_level", p.getLevel(),
                    "dead", p.isDead()));
        }
    }

    private void inventories() {
        for (Player p : agentsOnline()) {
            List<Map<String, Object>> now = new ArrayList<>();
            ItemStack[] items = p.getInventory().getContents();
            for (int slot = 0; slot < items.length; slot++) {
                ItemStack item = items[slot];
                if (item != null && !item.isEmpty()) {
                    now.add(Json.of("slot", slot, "item", item.getType().getKey().getKey(), "n", item.getAmount()));
                }
            }
            if (!now.equals(lastInventory.put(p.getUniqueId(), now))) {
                emit("agent.inventory", p, Json.of("items", now));
            }
        }
    }

    private void flushBlocks() {
        blocks.forEach((id, n) -> referee.emit("world.block", referee.agents().idOf(id),
                Json.of("placed", n[0], "broken", n[1])));
        blocks.clear();
    }

    @EventHandler(priority = EventPriority.MONITOR, ignoreCancelled = true)
    public void onPlace(BlockPlaceEvent e) {
        count(e.getPlayer(), 0);
    }

    @EventHandler(priority = EventPriority.MONITOR, ignoreCancelled = true)
    public void onBreak(BlockBreakEvent e) {
        count(e.getPlayer(), 1);
    }

    private void count(Player p, int i) {
        if (referee.agents().isAgent(p)) {
            blocks.computeIfAbsent(p.getUniqueId(), k -> new int[2])[i]++;
        }
    }

    /** Only registered agents may play, whatever the whitelist says. The platform's cameras only watch. */
    @EventHandler(priority = EventPriority.HIGHEST)
    public void onPreLogin(AsyncPlayerPreLoginEvent e) {
        if (!referee.agents().isAgent(e.getUniqueId()) && !referee.isObserver(e.getUniqueId())) {
            referee.emit("rule.violation", null, Json.of(
                    "rule", "unregistered_login", "mc_uuid", e.getUniqueId().toString(), "name", e.getName()));
            e.disallow(AsyncPlayerPreLoginEvent.Result.KICK_WHITELIST,
                    Component.text("Not a registered agent in this match"));
        }
    }

    @EventHandler(priority = EventPriority.MONITOR)
    public void onJoin(PlayerJoinEvent e) {
        Player p = e.getPlayer();
        emit("agent.join", p, Json.of(
                "mc_uuid", p.getUniqueId().toString(), "name", p.getName(), "pos", Json.pos(p.getLocation())));
    }

    @EventHandler(priority = EventPriority.MONITOR)
    public void onQuit(PlayerQuitEvent e) {
        emit("agent.leave", e.getPlayer(), Json.of("reason", e.getReason().name().toLowerCase(Locale.ROOT)));
        lastInventory.remove(e.getPlayer().getUniqueId());
    }

    @EventHandler(priority = EventPriority.MONITOR)
    public void onRespawn(PlayerRespawnEvent e) {
        emit("agent.respawn", e.getPlayer(), Json.of(
                "pos", Json.pos(e.getRespawnLocation()),
                "reason", e.getRespawnReason().name().toLowerCase(Locale.ROOT)));
    }

    @EventHandler(priority = EventPriority.MONITOR, ignoreCancelled = true)
    public void onChat(AsyncChatEvent e) {
        emit("chat.message", e.getPlayer(),
                Json.of("text", PlainTextComponentSerializer.plainText().serialize(e.message())));
    }

    private List<? extends Player> agentsOnline() {
        return Bukkit.getOnlinePlayers().stream().filter(p -> referee.agents().isAgent(p)).toList();
    }

    private void emit(String type, Player p, Map<String, Object> data) {
        if (referee.agents().isAgent(p)) {
            referee.emit(type, referee.agents().idOf(p.getUniqueId()), data);
        }
    }
}
