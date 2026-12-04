package arena.referee;

import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import java.io.BufferedReader;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Map;
import java.util.Set;

/**
 * Phase and playing time of a match. Everything it needs after a restart comes from the event log, so
 * there is no second record that could disagree with it. Time while the server is down does not count.
 */
final class MatchClock {

    enum Phase { LOBBY, COUNTDOWN, LIVE, PODIUM, ENDED }

    /** How often the playing time is logged, and so the most that a crash can lose. */
    static final long LOG_EVERY_MS = 60_000;

    private Phase phase = Phase.LOBBY;
    private long elapsedMs;
    private long loggedMs;
    private final long limitMs;
    /** agent id -> milestones already in the log. */
    private final Map<String, Set<String>> milestones = new HashMap<>();

    MatchClock(long limitMs) {
        this.limitMs = limitMs;
    }

    /** Picks up where an existing log left off. */
    void replay(Path log) throws IOException {
        if (!Files.exists(log)) {
            return;
        }
        try (BufferedReader in = Files.newBufferedReader(log, StandardCharsets.UTF_8)) {
            for (String line; (line = in.readLine()) != null; ) {
                boolean match = line.contains("\"type\":\"match.");
                if (!match && !line.contains("\"type\":\"milestone.reached\"")) {
                    continue;
                }
                JsonObject e = JsonParser.parseString(line).getAsJsonObject();
                JsonObject data = e.getAsJsonObject("data");
                switch (e.get("type").getAsString()) {
                    case "match.phase" -> phase = Phase.valueOf(data.get("phase").getAsString());
                    case "match.clock" -> elapsedMs = loggedMs = data.get("elapsed_ms").getAsLong();
                    case "milestone.reached" -> record(e.get("agent_id").getAsString(), data.get("milestone").getAsString());
                    default -> { }
                }
            }
        }
    }

    Phase phase() {
        return phase;
    }

    boolean isPlaying() {
        return phase == Phase.LIVE || phase == Phase.PODIUM;
    }

    long elapsedMs() {
        return elapsedMs;
    }

    void start() {
        phase = Phase.LIVE;
    }

    void startCountdown() {
        phase = Phase.COUNTDOWN;
    }

    void enterPodium() {
        phase = Phase.PODIUM;
    }

    void end() {
        phase = Phase.ENDED;
    }

    /** Adds playing time. Returns true when it is time to log it again. */
    boolean advance(long ms) {
        if (!isPlaying()) {
            return false;
        }
        elapsedMs += ms;
        if (elapsedMs - loggedMs < LOG_EVERY_MS) {
            return false;
        }
        loggedMs = elapsedMs;
        return true;
    }

    boolean timeUp() {
        return isPlaying() && elapsedMs >= limitMs;
    }

    /** True the first time an agent reaches a milestone. */
    boolean record(String agentId, String milestone) {
        return milestones.computeIfAbsent(agentId, k -> new HashSet<>()).add(milestone);
    }
}
