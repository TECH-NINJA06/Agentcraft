package arena.referee;

import java.util.LinkedHashMap;
import java.util.Map;
import org.bukkit.Location;

/** Small helpers for event payloads. */
final class Json {
    private Json() {}

    /** Ordered map from alternating keys and values. Unlike Map.of, values may be null. */
    static Map<String, Object> of(Object... kv) {
        Map<String, Object> m = new LinkedHashMap<>();
        for (int i = 0; i < kv.length; i += 2) {
            m.put((String) kv[i], kv[i + 1]);
        }
        return m;
    }

    /** Four decimals. JSON has no NaN or infinity, and either would stop the log: they become null. */
    static Double round(double v) {
        return Double.isFinite(v) ? Math.round(v * 1e4) / 1e4 : null;
    }

    static Map<String, Object> pos(Location l) {
        return of("world", l.getWorld().getKey().asString(),
                "x", round(l.getX()), "y", round(l.getY()), "z", round(l.getZ()));
    }
}
