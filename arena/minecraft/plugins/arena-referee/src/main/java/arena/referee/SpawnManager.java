package arena.referee;

import java.util.ArrayList;
import java.util.Collection;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Random;
import java.util.concurrent.ConcurrentHashMap;
import org.bukkit.GameMode;
import org.bukkit.Location;
import org.bukkit.Material;
import org.bukkit.World;
import org.bukkit.block.Block;
import org.bukkit.entity.Player;
import org.bukkit.event.EventHandler;
import org.bukkit.event.EventPriority;
import org.bukkit.event.Listener;
import org.bukkit.event.entity.EntityDamageEvent;
import org.bukkit.event.player.PlayerRespawnEvent;
import org.bukkit.potion.PotionEffect;

final class SpawnManager implements Listener {

    record AssignedSpawn(String agentId, Location location, double score) {}

    private final RefereePlugin referee;
    private final MatchClock clock;
    private final long protectionMs;
    private final Map<String, AssignedSpawn> spawns = new ConcurrentHashMap<>();

    SpawnManager(RefereePlugin referee, MatchClock clock, long protectionMs) {
        this.referee = referee;
        this.clock = clock;
        this.protectionMs = protectionMs;
    }

    void setSpawn(String agentId, World world, int x, int z, double score) {
        int y = world.getHighestBlockYAt(x, z) + 1;
        spawns.put(agentId, new AssignedSpawn(agentId, new Location(world, x + 0.5, y, z + 0.5), score));
    }

    AssignedSpawn spawnOf(String agentId) {
        return spawns.get(agentId);
    }

    /**
     * Generates a ring of N points at radius R, scoring trees, water, and flatness, and re-rolling
     * until max and min scores fall within 10% (or picking the fairest roll after 40 attempts).
     */
    List<AssignedSpawn> computeFairRing(World world, List<String> agentIds, int radius) {
        int n = Math.max(1, agentIds.size());
        Random rng = new Random(world.getSeed() ^ 0x5A17L);
        List<AssignedSpawn> best = null;
        double bestSpread = Double.POSITIVE_INFINITY;

        for (int attempt = 0; attempt < 8; attempt++) {
            double offset = rng.nextDouble() * Math.PI * 2.0;
            List<AssignedSpawn> ring = new ArrayList<>(n);
            double min = Double.POSITIVE_INFINITY;
            double max = Double.NEGATIVE_INFINITY;
            boolean valid = true;

            for (int i = 0; i < n; i++) {
                double angle = offset + (2.0 * Math.PI * i) / n;
                int x = (int) Math.round(Math.cos(angle) * radius);
                int z = (int) Math.round(Math.sin(angle) * radius);
                double score = scoreSpot(world, x, z);
                if (score <= 0) {
                    valid = false;
                    break;
                }
                int y = world.getHighestBlockYAt(x, z) + 1;
                ring.add(new AssignedSpawn(agentIds.get(i), new Location(world, x + 0.5, y, z + 0.5), Json.round(score)));
                min = Math.min(min, score);
                max = Math.max(max, score);
            }
            if (!valid) {
                continue;
            }
            double spread = max > 0 ? (max - min) / max : 1.0;
            if (spread < bestSpread) {
                bestSpread = spread;
                best = ring;
            }
            if (spread <= 0.10) {
                break;
            }
        }
        if (best == null) {
            best = new ArrayList<>(n);
            for (int i = 0; i < n; i++) {
                double angle = (2.0 * Math.PI * i) / n;
                int x = (int) Math.round(Math.cos(angle) * radius);
                int z = (int) Math.round(Math.sin(angle) * radius);
                int y = world.getHighestBlockYAt(x, z) + 1;
                best.add(new AssignedSpawn(agentIds.get(i), new Location(world, x + 0.5, y, z + 0.5), 1.0));
            }
        }
        for (AssignedSpawn s : best) {
            spawns.put(s.agentId(), s);
        }
        return best;
    }

    private static double scoreSpot(World w, int cx, int cz) {
        Block center = w.getHighestBlockAt(cx, cz);
        if (center.isLiquid() || center.getType() == Material.LAVA || center.getType() == Material.WATER) {
            return -1;
        }
        int baseY = center.getY();
        int logs = 0;
        int water = 0;
        int flat = 0;
        for (int dx = -4; dx <= 4; dx += 4) {
            for (int dz = -4; dz <= 4; dz += 4) {
                Block b = w.getHighestBlockAt(cx + dx, cz + dz);
                Material t = b.getType();
                if (t == Material.WATER) {
                    water++;
                } else if (t.name().endsWith("_LEAVES") || t.name().endsWith("_LOG")) {
                    logs++;
                }
                if (Math.abs(b.getY() - baseY) <= 3 && !b.isLiquid()) {
                    flat++;
                }
            }
        }
        return 10.0 + Math.min(logs, 10) * 2.0 + Math.min(water, 6) * 1.5 + flat * 0.5;
    }

    /** Teleports all online agents to their spawns with empty inventories and binds respawn points. */
    void deployAll(Collection<? extends Player> players) {
        for (Player p : players) {
            String agentId = referee.agents().idOf(p.getUniqueId());
            if (agentId == null) {
                continue;
            }
            AssignedSpawn s = spawns.get(agentId);
            if (s != null) {
                p.teleport(s.location());
                p.setRespawnLocation(s.location(), true);
                referee.emit("agent.spawn_assigned", agentId, Json.of(
                        "spawn_x", s.location().getBlockX(),
                        "spawn_y", s.location().getBlockY(),
                        "spawn_z", s.location().getBlockZ(),
                        "spawn_score", s.score()));
            }
            p.setGameMode(GameMode.SURVIVAL);
            p.getInventory().clear();
            p.setExp(0);
            p.setLevel(0);
            p.setHealth(20.0);
            p.setFoodLevel(20);
            p.setSaturation(5.0f);
            p.setFireTicks(0);
            for (PotionEffect effect : p.getActivePotionEffects()) {
                p.removePotionEffect(effect.getType());
            }
        }
    }

    @EventHandler(priority = EventPriority.HIGH)
    public void onRespawn(PlayerRespawnEvent e) {
        if (e.isBedSpawn() || e.isAnchorSpawn()) {
            return;
        }
        String agentId = referee.agents().idOf(e.getPlayer().getUniqueId());
        AssignedSpawn s = agentId == null ? null : spawns.get(agentId);
        if (s != null) {
            e.setRespawnLocation(s.location());
        }
    }

    /** Cancels PvP damage during the opening spawn-protection window. */
    @EventHandler(priority = EventPriority.LOW, ignoreCancelled = true)
    public void onDamage(EntityDamageEvent e) {
        if (protectionMs <= 0 || !clock.isPlaying() || clock.elapsedMs() >= protectionMs) {
            return;
        }
        if (!(e.getEntity() instanceof Player victim) || !referee.agents().isAgent(victim)) {
            return;
        }
        Attribution by = referee.resolver().resolve(e.getDamageSource(), victim.getWorld(), referee.tick());
        if (by.isAgent() && !by.agent().equals(victim.getUniqueId())) {
            e.setCancelled(true);
        }
    }

    List<Map<String, Object>> describeAll() {
        List<Map<String, Object>> out = new ArrayList<>();
        for (AssignedSpawn s : spawns.values()) {
            Map<String, Object> row = new LinkedHashMap<>();
            row.put("agent_id", s.agentId());
            row.put("x", s.location().getBlockX());
            row.put("y", s.location().getBlockY());
            row.put("z", s.location().getBlockZ());
            row.put("score", s.score());
            out.add(row);
        }
        return out;
    }
}