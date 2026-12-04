package arena.referee;

import com.destroystokyo.paper.event.entity.EntityAddToWorldEvent;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.function.Consumer;
import org.bukkit.Bukkit;
import org.bukkit.Location;
import org.bukkit.World;
import org.bukkit.boss.DragonBattle;
import org.bukkit.entity.EnderCrystal;
import org.bukkit.entity.EnderDragon;
import org.bukkit.event.EventHandler;
import org.bukkit.event.EventPriority;
import org.bukkit.event.Listener;
import org.bukkit.event.entity.EnderDragonChangePhaseEvent;
import org.bukkit.event.entity.EntityDeathEvent;
import org.bukkit.event.entity.EntityRemoveEvent;

/** Watches every dragon, decides the final blow and publishes the ruling. */
public final class DragonReferee implements Listener {

    private final RefereePlugin referee;
    private final AttributionMemory memory;
    private final Map<UUID, DragonCase> cases = new HashMap<>();

    public DragonReferee(RefereePlugin referee, AttributionMemory memory) {
        this.referee = referee;
        this.memory = memory;
    }

    private DragonCase caseOf(EnderDragon dragon) {
        return cases.computeIfAbsent(dragon.getUniqueId(), k -> new DragonCase());
    }

    void hit(EnderDragon dragon, long seq, Attribution by, double amount, double healthBefore, boolean lethal) {
        caseOf(dragon).hit(new DragonCase.Hit(seq, referee.tick(), by, amount, lethal), healthBefore);
    }

    @EventHandler(priority = EventPriority.MONITOR, ignoreCancelled = true)
    public void onPhase(EnderDragonChangePhaseEvent e) {
        referee.emit("dragon.phase", null, Json.of("dragon", id(e.getEntity()), "to", String.valueOf(e.getNewPhase())));
        if (e.getNewPhase() == EnderDragon.Phase.DYING) {
            caseOf(e.getEntity()).dying(referee.tick());
        }
    }

    /** Called once at the start of every tick, when everything that happened in earlier ticks is known. */
    void onTickStart() {
        cases.forEach((id, c) -> {
            DragonCase.Verdict v = c.judge(referee.tick());
            if (v != null) {
                publish(id, c, v);
            }
        });
    }

    private void publish(UUID dragon, DragonCase c, DragonCase.Verdict v) {
        Map<String, Object> shares = new LinkedHashMap<>();
        c.damageByAgent().forEach((agent, dmg) -> shares.put(referee.agents().idOf(agent), Json.round(dmg)));
        String agent = referee.agents().idOf(v.agent());
        referee.emit("dragon.lethal_hit", agent, Json.of(
                "dragon", dragon.toString(),
                "status", v.status().name(),
                "reason", v.reason(),
                "kill_tick", v.killTick(),
                "damage_seq", v.lethalSeq(),
                "damage_by_agent", shares,
                "damage_unattributed", Json.round(c.unattributedDamage())));
        referee.getLogger().info("Dragon killed: " + v.status() + " agent=" + agent + " tick=" + v.killTick()
                + (v.reason() == null ? "" : " reason=" + v.reason()));

                if (onVerdict != null) {
            onVerdict.accept(new KillSummary(dragon, v, agent));
        }
    }

    @EventHandler(priority = EventPriority.MONITOR)
    public void onAdd(EntityAddToWorldEvent e) {
        if (e.getEntity() instanceof EnderDragon d) {
            referee.emit("dragon.spawn", null, Json.of("dragon", id(d), "health", Json.round(d.getHealth())));
        }
    }

    /**
     * Fires at the lethal hit, before the DYING phase and the death animation. A dragon killed while
     * perched never enters the DYING phase, so for that one this is the only signal.
     */
    @EventHandler(priority = EventPriority.MONITOR, ignoreCancelled = true)
    public void onDeath(EntityDeathEvent e) {
        if (e.getEntity() instanceof EnderDragon d) {
            caseOf(d).dying(referee.tick());
        }
    }

    @EventHandler(priority = EventPriority.MONITOR)
    public void onRemove(EntityRemoveEvent e) {
        if (e.getEntity() instanceof EnderDragon d && e.getCause() == EntityRemoveEvent.Cause.DEATH) {
            // The end of the animation, up to a minute after the official kill tick.
            referee.emit("dragon.death", null, Json.of("dragon", id(d)));
        } else if (e.getEntity() instanceof EnderCrystal && e.getCause() == EntityRemoveEvent.Cause.EXPLODE) {
            UUID by = memory.crystalAttacker(e.getEntity().getUniqueId());
            referee.emit("dragon.crystal_destroyed", referee.agents().idOf(by),
                    Json.of("crystal", e.getEntity().getUniqueId().toString()));
        }
    }

    private static String id(EnderDragon d) {
        return d.getUniqueId().toString();
    }

    public record KillSummary(UUID dragon, DragonCase.Verdict verdict, String agentId) {}

    private Consumer<KillSummary> onVerdict;

    void onVerdict(Consumer<KillSummary> listener) {
        this.onVerdict = listener;
    }

    /** Triggers a vanilla 4-crystal dragon respawn for podium mode. */
    boolean respawnDragon(World end) {
        if (end == null || end.getEnvironment() != World.Environment.THE_END) {
            return false;
        }
        DragonBattle battle = end.getEnderDragonBattle();
        if (battle == null || battle.getEnderDragon() != null) {
            return false;
        }
        end.setChunkForceLoaded(0, 0, true);
        Location portal = battle.getEndPortalLocation();
        if (portal == null) {
            portal = new Location(end, 0, end.getHighestBlockYAt(0, 0), 0);
        }
        int[][] offsets = {{3, 0}, {-3, 0}, {0, 3}, {0, -3}};
        List<EnderCrystal> crystals = new ArrayList<>(4);
        for (int[] o : offsets) {
            Location at = new Location(end, portal.getBlockX() + o[0] + 0.5, portal.getBlockY() + 1.0, portal.getBlockZ() + o[1] + 0.5);
            EnderCrystal c = end.spawn(at, EnderCrystal.class, crystal -> crystal.setShowingBottom(false));
            crystals.add(c);
        }
        boolean started = battle.initiateRespawn(crystals);
        referee.emit("dragon.respawn_initiated", null, Json.of("started", started));
        Bukkit.getScheduler().runTaskLater(referee, () -> end.setChunkForceLoaded(0, 0, false), 400L);
        return started;
    }
}
