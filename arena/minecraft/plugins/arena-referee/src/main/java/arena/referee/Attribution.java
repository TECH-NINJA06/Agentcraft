package arena.referee;

import java.util.UUID;

/** Who is responsible for a damage event, and which rule decided it. */
public record Attribution(Kind kind, UUID agent, String method) {

    public enum Kind {
        /** A registered agent is responsible. */
        AGENT,
        /** A mob or other living non-agent is responsible. */
        MOB,
        /** Fall, lava, drowning and so on: nobody to look for. */
        ENVIRONMENT,
        /** Someone probably caused this, but no rule could say who. Flagged for review. */
        UNATTRIBUTED
    }

    public static Attribution agent(UUID agent, String method) {
        return new Attribution(Kind.AGENT, agent, method);
    }

    public static Attribution none(Kind kind) {
        return new Attribution(kind, null, null);
    }

    public boolean isAgent() {
        return kind == Kind.AGENT;
    }
}
