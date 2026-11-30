package arena.testkit;

import org.bukkit.Bukkit;
import org.bukkit.Location;
import org.bukkit.Material;
import org.bukkit.World;
import org.bukkit.command.Command;
import org.bukkit.command.CommandSender;
import org.bukkit.command.ConsoleCommandSender;
import org.bukkit.entity.EnderDragon;
import org.bukkit.entity.Entity;
import org.bukkit.entity.Player;
import org.bukkit.entity.TNTPrimed;
import org.bukkit.plugin.java.JavaPlugin;
import org.bukkit.util.Vector;

/** Stages situations for the gate tests. The actions being judged are still done by real clients. */
public final class TestkitPlugin extends JavaPlugin {

    /** A dragon pinned in place, so that bots with no combat skills can hit it. */
    private EnderDragon held;
    private Location holdAt;
    private EnderDragon.Phase holdPhase;

    @Override
    public void onEnable() {
        Bukkit.getScheduler().runTaskTimer(this, this::hold, 1, 1);
    }

    private void hold() {
        if (held == null || !held.isValid() || held.getHealth() <= 0 || held.getPhase() == EnderDragon.Phase.DYING) {
            return;
        }
        if (held.getPhase() != holdPhase) {
            held.setPhase(holdPhase);
        }
        held.setVelocity(new Vector());
        held.teleport(holdAt);
    }

    private static World end() {
        return Bukkit.getWorlds().stream()
                .filter(w -> w.getEnvironment() == World.Environment.THE_END).findFirst().orElseThrow();
    }

    @Override
    public boolean onCommand(CommandSender sender, Command command, String label, String[] a) {
        if (!(sender instanceof ConsoleCommandSender)) {
            return true;
        }
        try {
            run(a);
            getLogger().info("ATK ok " + String.join(" ", a));
        } catch (Exception e) {
            getLogger().info("ATK fail " + String.join(" ", a) + ": " + e);
        }
        return true;
    }

    private static double num(String s) {
        return Double.parseDouble(s);
    }

    private void pin(EnderDragon dragon, String[] a) {
        held = dragon;
        holdAt = new Location(end(), num(a[1]), num(a[2]), num(a[3]));
        holdPhase = EnderDragon.Phase.valueOf(a[5]);
        held.teleport(holdAt);
        held.setPhase(holdPhase);
        held.setHealth(num(a[4]));
    }

    private void run(String[] a) {
        World w = end();
        switch (a[0]) {
            case "arena" -> { // a clean 61x61 floor in the void between the main and outer islands
                held = null;
                for (Entity e : w.getNearbyEntities(new Location(w, 500, 70, 0), 80, 60, 80)) {
                    if (!(e instanceof Player)) {
                        e.remove();
                    }
                }
                for (int x = 470; x <= 530; x++) {
                    for (int z = -30; z <= 30; z++) {
                        for (int y = 63; y <= 84; y++) {
                            w.getBlockAt(x, y, z).setType(y == 63 ? Material.END_STONE : Material.AIR, false);
                        }
                    }
                }
            }
            // dragon <x> <y> <z> <health> <phase>
            case "dragon" -> pin(w.spawn(new Location(w, num(a[1]), num(a[2]), num(a[3])), EnderDragon.class), a);
            // battle <x> <y> <z> <health> <phase>: the real, naturally spawned dragon
            case "battle" -> pin(w.getEnderDragonBattle().getEnderDragon(), a);
            case "kill" -> held.setHealth(0); // dies without any damage event
            case "tnt" -> // tnt <x> <y> <z> <fuse>: TNT that nobody lit and nobody placed
                    w.spawn(new Location(w, num(a[1]), num(a[2]), num(a[3])), TNTPrimed.class,
                            t -> t.setFuseTicks((int) num(a[4])));
            case "sametick" -> { // sametick <player1> <player2>: both hit on one tick, the second kills
                held.damage(1, Bukkit.getPlayerExact(a[1]));
                held.setNoDamageTicks(0);
                held.damage(1000, Bukkit.getPlayerExact(a[2]));
            }
            default -> throw new IllegalArgumentException(a[0]);
        }
    }
}
