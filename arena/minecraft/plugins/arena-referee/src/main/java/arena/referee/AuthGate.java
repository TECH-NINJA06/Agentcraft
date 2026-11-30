package arena.referee;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HexFormat;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Who has proven to be the agent their username claims. In offline mode the name alone proves nothing.
 * Holds only hashes of the tokens. No Bukkit types, so the rules can be unit tested directly.
 */
final class AuthGate {

    enum Outcome { OK, WRONG_TOKEN, MISSING_TOKEN, NOT_WAITING }

    static final String COMMAND = "!auth";

    private final Map<UUID, byte[]> tokenHashes = new HashMap<>();
    private final long timeoutNanos;
    private final Map<UUID, Long> waitingSince = new ConcurrentHashMap<>();
    private final Set<UUID> authenticated = ConcurrentHashMap.newKeySet();

    AuthGate(Map<UUID, String> tokenSha256Hex, long timeoutNanos) {
        this.timeoutNanos = timeoutNanos;
        tokenSha256Hex.forEach((agent, hex) -> tokenHashes.put(agent, HexFormat.of().parseHex(hex)));
    }

    /** True for anything that could carry a token. Such a message must never reach other players. */
    static boolean isAuthMessage(String message) {
        return message.strip().toLowerCase(Locale.ROOT).startsWith(COMMAND);
    }

    void joined(UUID agent, long now) {
        authenticated.remove(agent);
        waitingSince.put(agent, now);
    }

    /** One attempt per connection: whatever the outcome, the agent is no longer waiting. */
    Outcome attempt(UUID agent, String message) {
        if (waitingSince.remove(agent) == null) {
            return Outcome.NOT_WAITING;
        }
        String token = message.strip().substring(COMMAND.length()).strip();
        if (token.isEmpty()) {
            return Outcome.MISSING_TOKEN;
        }
        byte[] expected = tokenHashes.getOrDefault(agent, new byte[32]);
        // MessageDigest.isEqual takes the same time however many bytes match.
        if (!MessageDigest.isEqual(expected, sha256(token))) {
            return Outcome.WRONG_TOKEN;
        }
        authenticated.add(agent);
        return Outcome.OK;
    }

    /** Agents whose time is up. They are no longer waiting afterwards. */
    List<UUID> expired(long now) {
        List<UUID> late = new ArrayList<>();
        waitingSince.forEach((agent, since) -> {
            if (now - since >= timeoutNanos) {
                late.add(agent);
            }
        });
        late.forEach(waitingSince::remove);
        return late;
    }

    void left(UUID agent) {
        waitingSince.remove(agent);
        authenticated.remove(agent);
    }

    boolean isAuthenticated(UUID agent) {
        return authenticated.contains(agent);
    }

    boolean allAuthenticated() {
        return authenticated.containsAll(tokenHashes.keySet());
    }

    private static byte[] sha256(String s) {
        try {
            return MessageDigest.getInstance("SHA-256").digest(s.getBytes(StandardCharsets.UTF_8));
        } catch (NoSuchAlgorithmException e) {
            throw new AssertionError(e);
        }
    }
}
