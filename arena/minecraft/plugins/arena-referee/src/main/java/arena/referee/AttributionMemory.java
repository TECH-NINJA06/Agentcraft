package arena.referee;

import java.util.HashMap;
import java.util.Map;
import java.util.UUID;

/**
 * What the referee has to remember between an agent's action and the damage it causes later.
 * Main thread only. No Bukkit types, so the rules can be unit tested directly.
 */
public final class AttributionMemory {

    /** TNT placements are remembered for 10 minutes. */
    public static final int PLACEMENT_TTL_TICKS = 10 * 60 * 20;
    /** A bed or anchor explosion belongs to whoever right-clicked it within this many ticks. */
    public static final int CLICK_WINDOW_TICKS = 5;

    public record BlockKey(UUID world, int x, int y, int z) {}

    /** The agent behind a primed TNT, and whether they lit it or merely placed it. */
    public record TntOwner(UUID agent, boolean placedOnly) {}

    private record Stamp(UUID agent, int tick) {}

    private final Map<BlockKey, Stamp> placements = new HashMap<>();
    private final Map<BlockKey, Stamp> clicks = new HashMap<>();
    private final Map<UUID, TntOwner> tnt = new HashMap<>();
    private final Map<UUID, UUID> crystals = new HashMap<>();

    public void tntPlaced(BlockKey at, UUID agent, int tick) {
        placements.put(at, new Stamp(agent, tick));
    }

    public void tntBlockGone(BlockKey at) {
        placements.remove(at);
    }

    /** Pistons move TNT. All moves of one piston stroke happen at once, so they are applied together. */
    public void tntBlocksMoved(Map<BlockKey, BlockKey> moves) {
        Map<BlockKey, Stamp> taken = new HashMap<>();
        moves.keySet().forEach(from -> taken.put(from, placements.remove(from)));
        moves.forEach((from, to) -> {
            Stamp stamp = taken.get(from);
            if (stamp == null) {
                placements.remove(to); // unknown TNT must not inherit an old placement
            } else {
                placements.put(to, stamp);
            }
        });
    }

    /**
     * A TNT block at {@code at} became the entity {@code tntId}. The igniter is captured now because
     * the server forgets it if that player logs out before the fuse burns down.
     */
    public void tntPrimed(UUID tntId, UUID igniter, BlockKey at, int tick) {
        Stamp placed = placements.remove(at);
        if (igniter != null) {
            tnt.put(tntId, new TntOwner(igniter, false));
        } else if (placed != null && tick - placed.tick <= PLACEMENT_TTL_TICKS) {
            tnt.put(tntId, new TntOwner(placed.agent, true));
        }
    }

    public TntOwner tntOwner(UUID tntId) {
        return tnt.get(tntId);
    }

    /** Unattributed damage clears the record: the last hit decides, even if nobody owns it. */
    public void crystalDamaged(UUID crystalId, UUID agentOrNull) {
        if (agentOrNull == null) {
            crystals.remove(crystalId);
        } else {
            crystals.put(crystalId, agentOrNull);
        }
    }

    public UUID crystalAttacker(UUID crystalId) {
        return crystals.get(crystalId);
    }

    public void forgetEntity(UUID id) {
        tnt.remove(id);
        crystals.remove(id);
    }

    public void respawnBlockClicked(BlockKey at, UUID agent, int tick) {
        clicks.put(at, new Stamp(agent, tick));
    }

    public UUID respawnBlockClicker(BlockKey at, int tick) {
        Stamp click = clicks.get(at);
        return click != null && tick - click.tick <= CLICK_WINDOW_TICKS ? click.agent : null;
    }

    public void prune(int tick) {
        clicks.values().removeIf(s -> tick - s.tick > CLICK_WINDOW_TICKS);
        placements.values().removeIf(s -> tick - s.tick > PLACEMENT_TTL_TICKS);
    }
}
