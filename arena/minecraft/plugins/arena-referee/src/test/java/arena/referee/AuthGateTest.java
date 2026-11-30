package arena.referee;

import static org.junit.jupiter.api.Assertions.*;

import arena.referee.AuthGate.Outcome;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.junit.jupiter.api.Test;

class AuthGateTest {
    static final long SECOND = 1_000_000_000L;
    final UUID a = UUID.randomUUID(), b = UUID.randomUUID(), stranger = UUID.randomUUID();
    final AuthGate gate = new AuthGate(Map.of(
            a, EventLog.sha256("token-of-a".getBytes()), b, EventLog.sha256("token-of-b".getBytes())), 15 * SECOND);

    @Test void rightTokenIsAccepted() {
        gate.joined(a, 0);
        assertFalse(gate.isAuthenticated(a));
        assertEquals(Outcome.OK, gate.attempt(a, "!auth token-of-a"));
        assertTrue(gate.isAuthenticated(a));
    }

    @Test void spacesAroundTheTokenDoNotMatter() {
        gate.joined(a, 0);
        assertEquals(Outcome.OK, gate.attempt(a, "  !auth   token-of-a  "));
    }

    @Test void wrongTokensAreRefused() {
        for (String t : List.of("token-of-b", "token-of-", "token-of-aa", "TOKEN-OF-A", "token-of-a x", "0".repeat(64))) {
            gate.joined(a, 0);
            assertEquals(Outcome.WRONG_TOKEN, gate.attempt(a, "!auth " + t), t);
            assertFalse(gate.isAuthenticated(a));
        }
    }

    @Test void theHashIsNotTheToken() {
        gate.joined(a, 0);
        assertEquals(Outcome.WRONG_TOKEN, gate.attempt(a, "!auth " + EventLog.sha256("token-of-a".getBytes())));
    }

    @Test void missingTokenIsRefused() {
        for (String m : List.of("!auth", "!auth ", "  !auth   ")) {
            gate.joined(a, 0);
            assertEquals(Outcome.MISSING_TOKEN, gate.attempt(a, m));
            assertFalse(gate.isAuthenticated(a));
        }
    }

    @Test void thereIsOneAttemptPerConnection() {
        gate.joined(a, 0);
        assertEquals(Outcome.WRONG_TOKEN, gate.attempt(a, "!auth nope"));
        assertEquals(Outcome.NOT_WAITING, gate.attempt(a, "!auth token-of-a"));
        assertFalse(gate.isAuthenticated(a));
    }

    @Test void strangersNeverGetIn() {
        gate.joined(stranger, 0);
        assertEquals(Outcome.WRONG_TOKEN, gate.attempt(stranger, "!auth token-of-a"));
        assertFalse(gate.isAuthenticated(stranger));
    }

    @Test void timeRunsOutAfterFifteenSeconds() {
        gate.joined(a, 100);
        assertEquals(List.of(), gate.expired(100 + 15 * SECOND - 1));
        assertEquals(List.of(a), gate.expired(100 + 15 * SECOND));
        assertEquals(List.of(), gate.expired(100 + 20 * SECOND)); // reported once
        assertEquals(Outcome.NOT_WAITING, gate.attempt(a, "!auth token-of-a")); // too late
    }

    @Test void authenticatedAgentsDoNotTimeOut() {
        gate.joined(a, 0);
        gate.attempt(a, "!auth token-of-a");
        assertEquals(List.of(), gate.expired(Long.MAX_VALUE));
    }

    @Test void leavingEndsTheSession() {
        gate.joined(a, 0);
        gate.attempt(a, "!auth token-of-a");
        gate.left(a);
        assertFalse(gate.isAuthenticated(a));
        gate.joined(a, 0);
        assertFalse(gate.isAuthenticated(a));
    }

    @Test void everyoneMeansEveryone() {
        gate.joined(a, 0);
        gate.attempt(a, "!auth token-of-a");
        assertFalse(gate.allAuthenticated());
        gate.joined(b, 0);
        gate.attempt(b, "!auth token-of-b");
        assertTrue(gate.allAuthenticated());
        gate.left(a);
        assertFalse(gate.allAuthenticated());
    }

    @Test void whateverMightCarryATokenIsRecognised() {
        for (String m : List.of("!auth x", "!AUTH x", "  !auth x", "!authx", "!auth")) assertTrue(AuthGate.isAuthMessage(m), m);
        for (String m : List.of("hello", "type !auth to join", "", "! auth x")) assertFalse(AuthGate.isAuthMessage(m), m);
    }
}
