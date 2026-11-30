package arena.referee;

import java.util.Locale;
import java.util.Map;
import org.bukkit.damage.DamageSource;
import org.bukkit.entity.EnderDragon;
import org.bukkit.entity.Entity;
import org.bukkit.entity.LivingEntity;
import org.bukkit.event.EventHandler;
import org.bukkit.event.EventPriority;
import org.bukkit.event.Listener;
import org.bukkit.event.entity.EntityDamageEvent;
import org.bukkit.event.entity.EntityDeathEvent;

/** Records who damaged and killed whom. The log itself is the ledger. */
public final class DamageLedger implements Listener {

    private final RefereePlugin referee;
    private final DragonReferee dragons;

    public DamageLedger(RefereePlugin referee, DragonReferee dragons) {
        this.referee = referee;
        this.dragons = dragons;
    }

    @EventHandler(priority = EventPriority.MONITOR, ignoreCancelled = true)
    public void onDamage(EntityDamageEvent e) {
        Entity target = e.getEntity();
        boolean dragon = target instanceof EnderDragon;
        if (!dragon && !referee.agents().isAgent(target)) {
            return;
        }
        Attribution by = referee.resolver().resolve(e.getDamageSource(), target.getWorld(), referee.tick());
        // Vanilla does this arithmetic in floats; matching it keeps the lethality prediction exact.
        float before = (float) ((LivingEntity) target).getHealth();
        float amount = (float) e.getFinalDamage();
        float after = Math.max(0, before - amount);

        Map<String, Object> data = Json.of(
                "target", dragon ? "ender_dragon" : referee.agents().idOf(target.getUniqueId()),
                "amount", Json.round(amount),
                "health_before", Json.round(before),
                "health_after", Json.round(after));
        data.putAll(source(e.getDamageSource(), by));
        if (dragon) {
            data.put("dragon", target.getUniqueId().toString());
        }
        long seq = referee.emit("entity.damage", referee.agents().idOf(by.agent()), data);
        if (dragon) {
            dragons.hit((EnderDragon) target, seq, by, amount, before, after <= 0);
        }
    }

    @EventHandler(priority = EventPriority.MONITOR, ignoreCancelled = true)
    public void onDeath(EntityDeathEvent e) {
        LivingEntity entity = e.getEntity();
        if (entity instanceof EnderDragon) {
            return; // ruled on by DragonReferee
        }
        Attribution by = referee.resolver().resolve(e.getDamageSource(), entity.getWorld(), referee.tick());
        String killer = referee.agents().idOf(by.agent());
        String victim = referee.agents().idOf(entity.getUniqueId());
        if (killer != null) {
            Map<String, Object> data = Json.of("victim", victim != null ? victim : entity.getType().getKey().getKey());
            data.putAll(source(e.getDamageSource(), by));
            referee.emit("entity.kill", killer, data);
        }
        if (victim != null) {
            Map<String, Object> data = Json.of("killer", killer, "pos", Json.pos(entity.getLocation()));
            data.putAll(source(e.getDamageSource(), by));
            referee.emit("agent.death", victim, data);
        }
    }

    private Map<String, Object> source(DamageSource s, Attribution by) {
        return Json.of(
                "cause", s.getDamageType().getKey().getKey(),
                "direct", type(s.getDirectEntity()),
                "causing_agent", referee.agents().idOf(by.agent()),
                "causing_type", type(s.getCausingEntity()),
                "attribution", by.kind().name().toLowerCase(Locale.ROOT),
                "method", by.method());
    }

    private static String type(Entity e) {
        return e == null ? null : e.getType().getKey().getKey();
    }
}
