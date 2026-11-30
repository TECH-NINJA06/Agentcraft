package arena.referee;

import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import org.bukkit.entity.Entity;
import org.bukkit.entity.Player;

/** Which Minecraft accounts are agents in this match. Fixed at startup, so safe from any thread. */
public final class AgentRegistry {

    private final Map<UUID, String> ids = new HashMap<>();

    public static AgentRegistry fromConfig(List<Map<?, ?>> entries, boolean onlineMode) {
        AgentRegistry registry = new AgentRegistry();
        Set<String> seen = new HashSet<>();
        for (Map<?, ?> e : entries) {
            Object id = e.get("agent_id");
            Object uuid = e.get("mc_uuid");
            Object name = e.get("mc_username");
            if (id == null || (uuid == null && name == null)) {
                throw new IllegalArgumentException("agent needs agent_id and mc_uuid (or mc_username): " + e);
            }
            if (uuid == null && onlineMode) {
                throw new IllegalArgumentException("online mode needs mc_uuid for agent " + id);
            }
            UUID key = uuid != null ? UUID.fromString(uuid.toString()) : offlineUuid(name.toString());
            if (!seen.add(id.toString()) || registry.ids.put(key, id.toString()) != null) {
                throw new IllegalArgumentException("duplicate agent: " + e);
            }
        }
        return registry;
    }

    private static UUID offlineUuid(String name) {
        return UUID.nameUUIDFromBytes(("OfflinePlayer:" + name).getBytes(StandardCharsets.UTF_8));
    }

    public boolean isAgent(UUID uuid) {
        return uuid != null && ids.containsKey(uuid);
    }

    public boolean isAgent(Entity entity) {
        return entity instanceof Player && isAgent(entity.getUniqueId());
    }

    /** The platform's agent id, or null. */
    public String idOf(UUID uuid) {
        return uuid == null ? null : ids.get(uuid);
    }

    public int size() {
        return ids.size();
    }
}
