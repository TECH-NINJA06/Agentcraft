package arena.referee;

import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import net.kyori.adventure.text.Component;
import net.kyori.adventure.text.serializer.plain.PlainTextComponentSerializer;
import org.bukkit.entity.Player;
import org.bukkit.event.EventHandler;
import org.bukkit.event.EventPriority;
import org.bukkit.event.Listener;
import org.bukkit.event.entity.EntityDamageEvent;
import org.bukkit.event.entity.PlayerDeathEvent;
import org.bukkit.event.player.AsyncPlayerPreLoginEvent;
import org.bukkit.event.player.PlayerCommandPreprocessEvent;
import org.bukkit.event.player.PlayerKickEvent;
import org.bukkit.event.player.PlayerQuitEvent;

final class RuleEnforcer implements Listener {

    private record PvPTag(String attackerId, long atMs) {}

    private final RefereePlugin referee;
    private final MatchClock clock;
    private final long combatLogMs;
    private final long reconnectCooldownMs;
    private final Map<UUID, PvPTag> lastPvp = new ConcurrentHashMap<>();
    private final Map<UUID, Long> lastQuit = new ConcurrentHashMap<>();

    RuleEnforcer(RefereePlugin referee, MatchClock clock, long combatLogMs, long reconnectCooldownMs) {
        this.referee = referee;
        this.clock = clock;
        this.combatLogMs = combatLogMs;
        this.reconnectCooldownMs = reconnectCooldownMs;
    }

    @EventHandler(priority = EventPriority.LOWEST)
    public void onCommand(PlayerCommandPreprocessEvent e) {
        Player p = e.getPlayer();
        if (!referee.agents().isAgent(p)) {
            return;
        }
        e.setCancelled(true);
        referee.emit("rule.violation", referee.agents().idOf(p.getUniqueId()), Json.of(
                "rule", "command_blocked",
                "command", e.getMessage()));
    }

    @EventHandler(priority = EventPriority.MONITOR, ignoreCancelled = true)
    public void onPvpDamage(EntityDamageEvent e) {
        if (!clock.isPlaying() || !(e.getEntity() instanceof Player victim) || !referee.agents().isAgent(victim)) {
            return;
        }
        Attribution by = referee.resolver().resolve(e.getDamageSource(), victim.getWorld(), referee.tick());
        if (by.isAgent() && !by.agent().equals(victim.getUniqueId())) {
            String attackerId = referee.agents().idOf(by.agent());
            lastPvp.put(victim.getUniqueId(), new PvPTag(attackerId, System.currentTimeMillis()));
        }
    }

    @EventHandler(priority = EventPriority.MONITOR)
    public void onDeath(PlayerDeathEvent e) {
        lastPvp.remove(e.getPlayer().getUniqueId());
    }

    @EventHandler(priority = EventPriority.LOW)
    public void onQuit(PlayerQuitEvent e) {
        Player p = e.getPlayer();
        if (!referee.agents().isAgent(p)) {
            return;
        }
        long now = System.currentTimeMillis();
        lastQuit.put(p.getUniqueId(), now);

        PvPTag tag = lastPvp.remove(p.getUniqueId());
        if (clock.isPlaying() && tag != null && !p.isDead() && (now - tag.atMs()) <= combatLogMs) {
            String agentId = referee.agents().idOf(p.getUniqueId());
            referee.emit("rule.violation", agentId, Json.of(
                    "rule", "combat_log",
                    "attacker", tag.attackerId(),
                    "ms_since_hit", now - tag.atMs()));
            p.setHealth(0.0); // drops items and triggers official agent.death
        }
    }

    @EventHandler(priority = EventPriority.HIGH, ignoreCancelled = true)
    public void onPreLogin(AsyncPlayerPreLoginEvent e) {
        if (reconnectCooldownMs <= 0 || !referee.agents().isAgent(e.getUniqueId())) {
            return;
        }
        Long quitAt = lastQuit.get(e.getUniqueId());
        if (quitAt == null) {
            return;
        }
        long elapsed = System.currentTimeMillis() - quitAt;
        if (elapsed < reconnectCooldownMs) {
            referee.emit("rule.violation", referee.agents().idOf(e.getUniqueId()), Json.of(
                    "rule", "reconnect_cooldown",
                    "remaining_ms", reconnectCooldownMs - elapsed));
            e.disallow(AsyncPlayerPreLoginEvent.Result.KICK_OTHER,
                    Component.text("Reconnect cooldown active"));
        }
    }

    @EventHandler(priority = EventPriority.MONITOR, ignoreCancelled = true)
    public void onKick(PlayerKickEvent e) {
        Player p = e.getPlayer();
        if (!referee.agents().isAgent(p)) {
            return;
        }
        String reason = PlainTextComponentSerializer.plainText().serialize(e.reason());
        String lower = reason.toLowerCase(Locale.ROOT);
        if (lower.contains("packet") || lower.contains("spam") || lower.contains("too many")) {
            referee.emit("rule.violation", referee.agents().idOf(p.getUniqueId()), Json.of(
                    "rule", "packet_limit",
                    "reason", reason));
        }
    }
}