package arena.referee;

import java.util.Collection;
import java.util.HashSet;
import java.util.Set;
import java.util.UUID;

/**
 * Who makes it from dusk to dawn. An agent counts if it was there at nightfall and neither died nor left
 * before sunrise. No Bukkit types.
 */
final class NightWatch {

    private static final int DUSK = 13000;
    private static final int DAWN = 23000;

    private boolean night;
    private final Set<UUID> watching = new HashSet<>();

    /** Call every tick. Returns the agents that have just survived a night, usually none. */
    Set<UUID> tick(long timeOfDay, Collection<UUID> alive) {
        boolean dark = timeOfDay >= DUSK && timeOfDay < DAWN;
        Set<UUID> survivors = Set.of();
        if (dark && !night) {
            watching.clear();
            watching.addAll(alive);
        } else if (!dark && night) {
            survivors = Set.copyOf(watching);
            watching.clear();
        }
        night = dark;
        return survivors;
    }

    /** Died or disconnected. */
    void lost(UUID agent) {
        watching.remove(agent);
    }
}
