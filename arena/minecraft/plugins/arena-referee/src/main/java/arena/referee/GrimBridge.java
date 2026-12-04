package arena.referee;

import org.bukkit.Bukkit;
import org.bukkit.Location;
import org.bukkit.entity.Player;
import org.bukkit.event.Event;
import org.bukkit.event.EventPriority;
import org.bukkit.event.Listener;
import org.bukkit.plugin.Plugin;

import java.lang.reflect.Method;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;

/**
 * Soft-depend bridge for GrimAC. Uses reflection so ArenaReferee builds and runs
 * cleanly whether or not GrimAC is present in plugins/.
 */
public final class GrimBridge implements Listener {

    @FunctionalInterface
    public interface ViolationSink {
        void record(UUID playerUuid, String rule, Map<String, Object> detail);
    }

    private static final String[] FLAG_EVENT_CLASSES = {
        "ac.grim.grimac.api.events.FlagEvent",
        "ac.grim.grimac.api.event.events.FlagEvent"
    };

    private GrimBridge() {}

    @SuppressWarnings("unchecked")
    public static boolean register(Plugin plugin, ViolationSink sink) {
        Plugin grim = Bukkit.getPluginManager().getPlugin("GrimAC");
        if (grim == null || !grim.isEnabled()) {
            plugin.getLogger().info("[ArenaReferee] GrimAC not detected; anti-cheat bridge inactive.");
            return false;
        }

        Class<? extends Event> eventClass = null;
        for (String name : FLAG_EVENT_CLASSES) {
            try {
                Class<?> candidate = Class.forName(name, false, grim.getClass().getClassLoader());
                if (Event.class.isAssignableFrom(candidate)) {
                    eventClass = (Class<? extends Event>) candidate;
                    break;
                }
            } catch (ClassNotFoundException ignored) {
                // Try next known GrimAC API package path
            }
        }

        if (eventClass == null) {
            plugin.getLogger().warning("[ArenaReferee] GrimAC found, but Bukkit FlagEvent class was not located.");
            return false;
        }

        final Class<? extends Event> targetEvent = eventClass;
        Bukkit.getPluginManager().registerEvent(
            targetEvent,
            new GrimBridge(),
            EventPriority.MONITOR,
            (listener, rawEvent) -> {
                if (!targetEvent.isInstance(rawEvent)) {
                    return;
                }
                handleFlagEvent(plugin, rawEvent, sink);
            },
            plugin,
            true
        );

        plugin.getLogger().info("[ArenaReferee] GrimAC bridge active (audit mode) using " + targetEvent.getName());
        return true;
    }

    private static void handleFlagEvent(Plugin plugin, Event event, ViolationSink sink) {
        try {
            Object user = invokeNoArg(event, "getUser");
            Object check = invokeNoArg(event, "getCheck");
            if (user == null || check == null) {
                return;
            }

            UUID uuid = (UUID) invokeNoArg(user, "getUniqueId");
            if (uuid == null) {
                return;
            }

            String checkName = String.valueOf(invokeNoArg(check, "getCheckName"));
            Object vlObj = invokeNoArg(event, "getViolations");
            double vl = vlObj instanceof Number ? ((Number) vlObj).doubleValue() : 1.0;
            Object setbackObj = invokeNoArg(event, "isSetback");
            boolean setback = setbackObj instanceof Boolean && (Boolean) setbackObj;

            String slug = checkName.toLowerCase(Locale.ROOT).replaceAll("[^a-z0-9_]+", "_");
            String rule = "anticheat." + slug;

            Map<String, Object> detail = new LinkedHashMap<>();
            detail.put("rule", rule);
            detail.put("engine", "grimac");
            detail.put("check", checkName);
            detail.put("vl", Math.round(vl * 100.0) / 100.0);
            detail.put("setback", setback);

            Player player = Bukkit.getPlayer(uuid);
            if (player != null) {
                Location loc = player.getLocation();
                detail.put("world", loc.getWorld() != null ? loc.getWorld().getName() : "unknown");
                detail.put("x", Math.round(loc.getX() * 10.0) / 10.0);
                detail.put("y", Math.round(loc.getY() * 10.0) / 10.0);
                detail.put("z", Math.round(loc.getZ() * 10.0) / 10.0);
            }

            sink.record(uuid, rule, detail);
        } catch (Exception ex) {
            plugin.getLogger().warning("[ArenaReferee] GrimBridge failed to inspect FlagEvent: " + ex.getMessage());
        }
    }

    private static Object invokeNoArg(Object target, String methodName) {
        try {
            Method m = target.getClass().getMethod(methodName);
            return m.invoke(target);
        } catch (Exception ignored) {
            return null;
        }
    }
}