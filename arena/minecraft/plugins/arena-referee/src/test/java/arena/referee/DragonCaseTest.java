package arena.referee;

import static org.junit.jupiter.api.Assertions.*;

import arena.referee.DragonCase.Hit;
import arena.referee.DragonCase.Status;
import arena.referee.DragonCase.Verdict;
import java.util.UUID;
import org.junit.jupiter.api.Test;

class DragonCaseTest {
    final UUID a = UUID.randomUUID(), b = UUID.randomUUID();
    final DragonCase c = new DragonCase();

    void hit(int tick, UUID by, double amount, double before) {
        Attribution at = by == null ? Attribution.none(Attribution.Kind.UNATTRIBUTED) : Attribution.agent(by, "t");
        c.hit(new Hit(tick, tick, at, amount, before - amount <= 0), before);
    }

    @Test void finalBlowWinsOverMostDamage() {
        hit(1, a, 190, 200);
        hit(2, b, 50, 10);
        c.dying(2);
        assertEquals(new Verdict(Status.VERIFIED, b, 2, 2, null), c.judge(3));
        assertEquals(190, c.damageByAgent().get(a));
        assertEquals(10, c.damageByAgent().get(b)); // overkill is not credited
    }

    @Test void waitsUntilTheKillTickIsComplete() {
        hit(5, a, 10, 1);
        c.dying(5);
        assertNull(c.judge(5));
        assertNotNull(c.judge(6));
        assertNull(c.judge(7)); // ruled once
    }

    @Test void twoAgentsOnTheKillTickIsDisputed() {
        hit(5, a, 1, 5);
        hit(5, b, 10, 4);
        c.dying(5);
        Verdict v = c.judge(6);
        assertEquals(Status.DISPUTED, v.status());
        assertEquals("multiple_agents_same_tick", v.reason());
    }

    @Test void sameAgentTwiceOnTheKillTickIsFine() {
        hit(5, a, 1, 5);
        hit(5, a, 10, 4);
        c.dying(5);
        assertEquals(Status.VERIFIED, c.judge(6).status());
    }

    @Test void anotherAgentOnAnEarlierTickIsFine() {
        hit(4, a, 1, 5);
        hit(5, b, 10, 4);
        c.dying(5);
        assertEquals(Status.VERIFIED, c.judge(6).status());
    }

    @Test void unattributedLethalHitIsDisputed() {
        hit(5, null, 10, 5);
        c.dying(5);
        assertEquals("lethal_hit_unattributed", c.judge(6).reason());
    }

    @Test void deathWithoutDamageIsDisputed() {
        hit(4, a, 1, 5);
        c.dying(5);
        assertEquals("no_damage_event", c.judge(6).reason());
    }

    @Test void dyingAfterNonLethalHitIsDisputed() {
        hit(5, a, 1, 100);
        c.dying(5);
        assertEquals("lethality_mismatch", c.judge(6).reason());
    }

    @Test void survivingDragonHasNoVerdict() {
        hit(5, a, 1, 100);
        assertNull(c.judge(6));
    }
}
