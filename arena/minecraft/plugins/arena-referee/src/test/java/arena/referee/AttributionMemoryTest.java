package arena.referee;

import static org.junit.jupiter.api.Assertions.*;

import arena.referee.AttributionMemory.BlockKey;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.UUID;
import org.junit.jupiter.api.Test;

class AttributionMemoryTest {
    final UUID world = UUID.randomUUID(), a = UUID.randomUUID(), b = UUID.randomUUID(), e = UUID.randomUUID();
    final AttributionMemory m = new AttributionMemory();

    BlockKey at(int x) { return new BlockKey(world, x, 64, 0); }

    @Test void clickWindowIsFiveTicksInclusive() {
        m.respawnBlockClicked(at(0), a, 100);
        assertEquals(a, m.respawnBlockClicker(at(0), 105));
        assertNull(m.respawnBlockClicker(at(0), 106));
    }

    @Test void neighbouringBedsDoNotMix() {
        m.respawnBlockClicked(at(0), a, 100);
        m.respawnBlockClicked(at(5), b, 101);
        assertEquals(a, m.respawnBlockClicker(at(0), 102));
        assertEquals(b, m.respawnBlockClicker(at(5), 102));
        assertNull(m.respawnBlockClicker(new BlockKey(UUID.randomUUID(), 0, 64, 0), 102));
    }

    @Test void lastClickWins() {
        m.respawnBlockClicked(at(0), a, 100);
        m.respawnBlockClicked(at(0), b, 101);
        assertEquals(b, m.respawnBlockClicker(at(0), 101));
    }

    @Test void igniterBeatsPlacer() {
        m.tntPlaced(at(0), a, 0);
        m.tntPrimed(e, b, at(0), 10);
        assertEquals(new AttributionMemory.TntOwner(b, false), m.tntOwner(e));
    }

    @Test void redstoneFallsBackToPlacerForTenMinutes() {
        m.tntPlaced(at(0), a, 0);
        m.tntPrimed(e, null, at(0), 12000);
        assertEquals(new AttributionMemory.TntOwner(a, true), m.tntOwner(e));
        UUID late = UUID.randomUUID();
        m.tntPlaced(at(1), a, 0);
        m.tntPrimed(late, null, at(1), 12001);
        assertNull(m.tntOwner(late));
    }

    @Test void pistonRowShiftKeepsOwners() {
        m.tntPlaced(at(0), a, 0);
        m.tntPlaced(at(1), b, 0);
        Map<BlockKey, BlockKey> moves = new LinkedHashMap<>();
        moves.put(at(0), at(1));
        moves.put(at(1), at(2));
        m.tntBlocksMoved(moves);
        m.tntPrimed(e, null, at(1), 1);
        assertEquals(a, m.tntOwner(e).agent());
        UUID e2 = UUID.randomUUID();
        m.tntPrimed(e2, null, at(2), 1);
        assertEquals(b, m.tntOwner(e2).agent());
    }

    @Test void unknownTntPushedOntoOldPlacementIsNotMisattributed() {
        m.tntPlaced(at(1), a, 0); // stale: that block is gone
        m.tntBlocksMoved(Map.of(at(0), at(1)));
        m.tntPrimed(e, null, at(1), 1);
        assertNull(m.tntOwner(e));
    }

    @Test void brokenTntIsForgotten() {
        m.tntPlaced(at(0), a, 0);
        m.tntBlockGone(at(0));
        m.tntPrimed(e, null, at(0), 1);
        assertNull(m.tntOwner(e));
    }

    @Test void lastCrystalDamageDecides() {
        m.crystalDamaged(e, a);
        m.crystalDamaged(e, b);
        assertEquals(b, m.crystalAttacker(e));
        m.crystalDamaged(e, null);
        assertNull(m.crystalAttacker(e));
    }
}
