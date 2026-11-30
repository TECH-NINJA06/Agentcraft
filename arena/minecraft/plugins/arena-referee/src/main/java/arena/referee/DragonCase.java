package arena.referee;

import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;

/**
 * The evidence about one dragon, and the ruling on who killed it. Main thread only, no Bukkit types.
 *
 * <p>A hit is only a candidate. Vanilla resets a flying dragon to 1 health and switches it to the
 * DYING phase on the killing blow, so a hit counts as lethal when the damage said so and the dragon
 * really started dying on that tick.
 */
public final class DragonCase {

    public enum Status { VERIFIED, DISPUTED }

    public record Hit(long seq, int tick, Attribution by, double amount, boolean predictedLethal) {}

    /** {@code agent} is null when nobody can be named. On DISPUTED it is only the leading candidate. */
    public record Verdict(Status status, UUID agent, int killTick, long lethalSeq, String reason) {}

    private final List<Hit> tickHits = new ArrayList<>();
    private final Map<UUID, Double> damageByAgent = new LinkedHashMap<>();
    private double unattributedDamage;
    private int dyingTick = -1;
    private Hit lethal;
    private boolean judged;

    /** @param healthBefore caps the credited damage, so overkill does not inflate an agent's share */
    public void hit(Hit hit, double healthBefore) {
        if (!tickHits.isEmpty() && lastHitTick() != hit.tick()) {
            if (dyingTick >= 0) {
                return; // already dying: nothing later can be the killing blow
            }
            tickHits.clear();
        }
        tickHits.add(hit);
        double credited = Math.min(hit.amount(), Math.max(0, healthBefore));
        if (hit.by().isAgent()) {
            damageByAgent.merge(hit.by().agent(), credited, Double::sum);
        } else {
            unattributedDamage += credited;
        }
    }

    /** The dragon has started dying. The most recent hit of that tick is the killing blow. */
    public void dying(int tick) {
        if (dyingTick >= 0) {
            return;
        }
        dyingTick = tick;
        if (lastHitTick() == tick) {
            lethal = tickHits.getLast();
        }
    }

    private int lastHitTick() {
        return tickHits.isEmpty() ? -1 : tickHits.getLast().tick();
    }

    /** Rules once, when the dying tick is complete (that is, at the start of a later tick). */
    public Verdict judge(int currentTick) {
        if (judged || dyingTick < 0 || currentTick <= dyingTick) {
            return null;
        }
        judged = true;
        if (lethal == null) {
            return new Verdict(Status.DISPUTED, null, dyingTick, -1, "no_damage_event");
        }
        Set<UUID> agents = new HashSet<>();
        tickHits.stream().filter(h -> h.by().isAgent()).forEach(h -> agents.add(h.by().agent()));

        String reason = null;
        if (!lethal.by().isAgent()) {
            reason = "lethal_hit_unattributed";
        } else if (agents.size() > 1) {
            reason = "multiple_agents_same_tick";
        } else if (!lethal.predictedLethal()) {
            reason = "lethality_mismatch";
        }
        Status status = reason == null ? Status.VERIFIED : Status.DISPUTED;
        return new Verdict(status, lethal.by().agent(), dyingTick, lethal.seq(), reason);
    }

    public Map<UUID, Double> damageByAgent() {
        return damageByAgent;
    }

    public double unattributedDamage() {
        return unattributedDamage;
    }
}
