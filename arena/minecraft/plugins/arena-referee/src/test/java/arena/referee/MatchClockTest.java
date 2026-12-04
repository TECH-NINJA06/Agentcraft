package arena.referee;

import static org.junit.jupiter.api.Assertions.*;

import arena.referee.MatchClock.Phase;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class MatchClockTest {
    @TempDir Path dir;

    @Test void timeOnlyCountsWhileLive() {
        MatchClock c = new MatchClock(1000);
        c.advance(5000);
        assertEquals(0, c.elapsedMs());
        assertFalse(c.timeUp());
        c.start();
        c.advance(999);
        assertFalse(c.timeUp());
        c.advance(1);
        assertTrue(c.timeUp());
        c.end();
        c.advance(5000);
        assertEquals(1000, c.elapsedMs());
        assertFalse(c.timeUp()); // ends once
    }

    @Test void logsEveryMinute() {
        MatchClock c = new MatchClock(1_000_000);
        c.start();
        assertFalse(c.advance(59_999));
        assertTrue(c.advance(1));
        assertFalse(c.advance(59_999));
        assertTrue(c.advance(1));
    }

    @Test void countdownDoesNotCountButPodiumRemainsPlaying() {
        MatchClock c = new MatchClock(500);
        c.startCountdown();
        assertFalse(c.isPlaying());
        assertFalse(c.advance(500));
        assertEquals(0, c.elapsedMs());

        c.start();
        c.enterPodium();
        assertTrue(c.isPlaying());
        c.advance(500);
        assertTrue(c.timeUp());
    }

    @Test void picksUpFromTheLogAfterARestart() throws Exception {
        Path file = dir.resolve("m.jsonl");
        EventLog log = new EventLog(file, "m_test", t -> fail(t));
        log.emit(0, "match.phase", null, Map.of("phase", "LOBBY", "reason", "opened"));
        log.emit(1, "chat.message", "a", Map.of("text", "\"type\":\"match.phase\" {broken"));
        log.emit(5, "match.phase", null, Map.of("phase", "LIVE", "reason", "host"));
        log.emit(6, "milestone.reached", "a", Map.of("milestone", "iron_tools"));
        log.emit(9, "match.clock", null, Map.of("elapsed_ms", 60_000));
        log.emit(12, "match.clock", null, Map.of("elapsed_ms", 120_000));
        log.close();
        MatchClock c = new MatchClock(130_000);
        c.replay(file);
        assertEquals(Phase.LIVE, c.phase());
        assertEquals(120_000, c.elapsedMs());
        assertFalse(c.record("a", "iron_tools")); // already logged before the restart
        assertTrue(c.record("a", "entered_nether"));
        assertTrue(c.record("b", "iron_tools"));
        c.advance(10_000);
        assertTrue(c.timeUp());
    }

    @Test void aFinishedMatchStaysFinished() throws Exception {
        Path file = dir.resolve("m.jsonl");
        EventLog log = new EventLog(file, "m_test", t -> fail(t));
        log.emit(1, "match.phase", null, Map.of("phase", "LIVE", "reason", "host"));
        log.emit(2, "match.phase", null, Map.of("phase", "ENDED", "reason", "time_cap"));
        log.close();
        MatchClock c = new MatchClock(1);
        c.replay(file);
        assertEquals(Phase.ENDED, c.phase());
    }

    @Test void noLogMeansLobby() throws Exception {
        MatchClock c = new MatchClock(1);
        c.replay(dir.resolve("missing.jsonl"));
        assertEquals(Phase.LOBBY, c.phase());
        assertTrue(Files.notExists(dir.resolve("missing.jsonl")));
    }

    // ---- the first night ---------------------------------------------------------------------------

    final UUID a = UUID.randomUUID(), b = UUID.randomUUID();

    @Test void survivorsAreThoseThereFromDuskToDawn() {
        NightWatch w = new NightWatch();
        assertEquals(Set.of(), w.tick(12_999, List.of(a, b)));
        assertEquals(Set.of(), w.tick(13_000, List.of(a, b)));
        assertEquals(Set.of(), w.tick(18_000, List.of(a, b)));
        assertEquals(Set.of(a, b), w.tick(23_000, List.of(a, b)));
        assertEquals(Set.of(), w.tick(23_001, List.of(a, b)));
    }

    @Test void theDeadAndTheAbsentDoNotCount() {
        NightWatch w = new NightWatch();
        w.tick(13_000, List.of(a, b));
        w.lost(a);
        assertEquals(Set.of(b), w.tick(23_000, List.of(a, b))); // a is back, but did not survive
    }

    @Test void arrivingDuringTheNightDoesNotCount() {
        NightWatch w = new NightWatch();
        w.tick(13_000, List.of(a));
        w.tick(20_000, List.of(a, b));
        assertEquals(Set.of(a), w.tick(23_000, List.of(a, b)));
    }

    @Test void sleepingThroughCounts() {
        NightWatch w = new NightWatch();
        w.tick(13_500, List.of(a));
        assertEquals(Set.of(a), w.tick(0, List.of(a)));
    }

    @Test void everyNightIsANewChance() {
        NightWatch w = new NightWatch();
        w.tick(13_000, List.of(a));
        w.lost(a);
        assertEquals(Set.of(), w.tick(23_500, List.of(a)));
        w.tick(13_000, List.of(a));
        assertEquals(Set.of(a), w.tick(23_500, List.of(a)));
    }
}
