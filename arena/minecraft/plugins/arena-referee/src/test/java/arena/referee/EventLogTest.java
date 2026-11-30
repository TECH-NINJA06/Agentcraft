package arena.referee;

import static org.junit.jupiter.api.Assertions.*;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class EventLogTest {
    @TempDir Path dir;

    private Path file() { return dir.resolve("m.jsonl"); }

    private EventLog open() throws IOException {
        return new EventLog(file(), "m_test", t -> fail(t));
    }

    private List<String> write(int n) throws Exception {
        EventLog log = open();
        for (int i = 0; i < n; i++) {
            log.emit(i, "x", null, Map.of("text", "hé <b>\n  🐉 lone:\uD83D " + i));
        }
        log.close();
        return Files.readAllLines(file());
    }

    @Test void resumesChainAcrossRestart() throws Exception {
        write(3);
        EventLog log = open();
        assertEquals(3, log.resume().lastSeq());
        assertEquals(2, log.resume().lastTick());
        assertEquals(4, log.emit(9, "x", null, Map.of()));
        log.close();
        EventLog again = open();
        assertEquals(4, again.resume().lastSeq());
        again.close();
    }

    @Test void refusesEditedLog() throws Exception {
        List<String> lines = write(3);
        lines.set(1, lines.get(1).replace("\"tick\":1", "\"tick\":7"));
        Files.write(file(), String.join("\n", lines).concat("\n").getBytes("UTF-8"));
        assertThrows(IOException.class, this::open);
    }

    @Test void refusesDeletedLine() throws Exception {
        List<String> lines = write(3);
        lines.remove(1);
        Files.write(file(), String.join("\n", lines).concat("\n").getBytes("UTF-8"));
        assertThrows(IOException.class, this::open);
    }

    @Test void refusesAnotherMatchesLog() throws Exception {
        write(1);
        assertThrows(IOException.class, () -> new EventLog(file(), "m_other", t -> {}));
    }

    @Test void keepsTornTailAsEvidence() throws Exception {
        write(2);
        Files.writeString(file(), "{\"v\":1,\"mat", StandardOpenOption.APPEND);
        EventLog log = open();
        assertEquals(2, log.resume().lastSeq());
        assertEquals(11, log.resume().tornBytes());
        log.close();
        assertEquals("{\"v\":1,\"mat", Files.readString(dir.resolve("m.jsonl.torn-after-2")));
    }

    @Test void concurrentEmittersLoseNothing() throws Exception {
        EventLog log = open();
        Thread[] ts = new Thread[8];
        for (int t = 0; t < ts.length; t++) {
            ts[t] = new Thread(() -> {
                for (int i = 0; i < 1000; i++) log.emit(i, "x", null, Map.of());
            });
            ts[t].start();
        }
        for (Thread t : ts) t.join();
        log.close();
        EventLog again = open(); // re-verifies order and chain
        assertEquals(8000, again.resume().lastSeq());
        again.close();
    }
}
