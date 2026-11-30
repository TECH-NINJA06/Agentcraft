package arena.pregen;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayDeque;
import java.util.Deque;
import java.util.logging.Level;
import net.kyori.adventure.text.Component;
import org.bukkit.Bukkit;
import org.bukkit.World;
import org.bukkit.event.EventHandler;
import org.bukkit.event.EventPriority;
import org.bukkit.event.Listener;
import org.bukkit.event.player.AsyncPlayerPreLoginEvent;
import org.bukkit.plugin.java.JavaPlugin;

/**
 * Generates the world around spawn, writes a marker file and stops the server. Runs on its own before a
 * match, in a server that has no other plugin and lets nobody in.
 *
 * <p>System properties: arena.pregen.overworld and arena.pregen.nether (radius in blocks),
 * arena.pregen.marker (file to write when done).
 */
public final class PregenPlugin extends JavaPlugin implements Listener {

    /** Chunks requested at once. Enough to keep every generator thread busy without flooding memory. */
    private static final int IN_FLIGHT = 128;

    private record Job(World world, int x, int z) {}

    private final Deque<Job> todo = new ArrayDeque<>();
    private int total;
    private int done;
    private int inFlight;
    private boolean failed;
    private long started;

    @Override
    public void onEnable() {
        Bukkit.getPluginManager().registerEvents(this, this);
        // Worlds are loaded; wait for the first tick so that the server is fully up.
        Bukkit.getScheduler().runTask(this, this::begin);
    }

    /** The referee is not here to ask for a token, so nobody plays, whoever they say they are. */
    @EventHandler(priority = EventPriority.HIGHEST)
    public void onLogin(AsyncPlayerPreLoginEvent e) {
        e.disallow(AsyncPlayerPreLoginEvent.Result.KICK_OTHER, Component.text("The world is still being generated"));
    }

    private void begin() {
        for (World w : Bukkit.getWorlds()) {
            switch (w.getEnvironment()) {
                case NORMAL -> queue(w, Integer.getInteger("arena.pregen.overworld", 0));
                case NETHER -> queue(w, Integer.getInteger("arena.pregen.nether", 0));
                default -> { }
            }
        }
        total = todo.size();
        started = System.nanoTime();
        getLogger().info("PREGEN start " + total + " chunks");
        Bukkit.getScheduler().runTaskTimer(this, this::pump, 1, 1);
        Bukkit.getScheduler().runTaskTimer(this, this::report, 200, 200);
    }

    /** A square of chunks, middle first, so that an interrupted run leaves a useful world. */
    private void queue(World w, int radius) {
        if (radius <= 0) {
            return;
        }
        int r = (radius + 15) / 16;
        int cx = w.getSpawnLocation().getBlockX() >> 4;
        int cz = w.getSpawnLocation().getBlockZ() >> 4;
        for (int ring = 0; ring <= r; ring++) {
            for (int x = -ring; x <= ring; x++) {
                for (int z = -ring; z <= ring; z++) {
                    if (Math.max(Math.abs(x), Math.abs(z)) == ring) {
                        todo.add(new Job(w, cx + x, cz + z));
                    }
                }
            }
        }
    }

    private void pump() {
        while (inFlight < IN_FLIGHT && !todo.isEmpty()) {
            Job job = todo.poll();
            inFlight++;
            job.world.getChunkAtAsync(job.x, job.z, true).whenComplete((chunk, error) -> {
                // Paper completes these on the main thread.
                inFlight--;
                done++;
                if (error != null && !failed) {
                    failed = true;
                    getLogger().log(Level.SEVERE, "PREGEN failed at chunk " + job.x + "," + job.z, error);
                }
            });
        }
        if (todo.isEmpty() && inFlight == 0) {
            finish();
        }
    }

    private void report() {
        double seconds = (System.nanoTime() - started) / 1e9;
        double rate = done / Math.max(1, seconds);
        getLogger().info(String.format("PREGEN %d/%d chunks, %.0f per second, %.0f s left",
                done, total, rate, (total - done) / Math.max(1, rate)));
    }

    private void finish() {
        Bukkit.getScheduler().cancelTasks(this);
        report();
        Bukkit.getWorlds().forEach(World::save);
        if (!failed) {
            try {
                Files.writeString(Path.of(System.getProperty("arena.pregen.marker", "pregen.done")), done + " chunks\n");
                getLogger().info("PREGEN done");
            } catch (java.io.IOException e) {
                getLogger().log(Level.SEVERE, "PREGEN could not write its marker", e);
            }
        }
        Bukkit.shutdown();
    }
}
