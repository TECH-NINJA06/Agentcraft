package arena.referee;

import java.awt.image.BufferedImage;
import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.DirectoryStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.util.ArrayList;
import java.util.BitSet;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.logging.Level;
import javax.imageio.ImageIO;
import org.bukkit.Bukkit;
import org.bukkit.Location;
import org.bukkit.World;
import org.bukkit.block.Biome;
import org.bukkit.entity.Player;
import org.bukkit.generator.BiomeProvider;

/**
 * Chunkbase-style biome maps for spectators, with fog of war.
 *
 * <p>The full map comes from the world's biome provider, so no chunk is generated. It is derived from
 * the seed, which stays secret until the tournament ends, so spectators of a live match only get the
 * parts that agents have been near ("explored"). Files, all under {@code <log_dir>/map/}:
 *
 * <ul>
 *   <li>{@code meta.json}: the area each dimension covers.
 *   <li>{@code full_<dim>.png}: the whole map. The platform serves it only once the match is over.
 *   <li>{@code explored_<dim>_<epoch ms>.png}: what had been explored at that time; transparent
 *       elsewhere. One every 10 seconds at most, while it changes, the newest {@value #KEEP} kept, so
 *       the platform can serve a delayed one for Sealed matches.
 *   <li>{@code explored_<dim>.bits}: the explored area itself, so a restarted server carries on.
 * </ul>
 */
final class BiomeMapRenderer {

    /** At least 40 x 10 s back, more than the 2-minute Sealed delay. */
    static final int KEEP = 40;
    private static final long FLUSH_TICKS = 200;
    private static final Set<String> CAVE_BIOMES = Set.of("lush_caves", "dripstone_caves", "deep_dark");

    /** How much of a dimension the map covers, and how far around an agent counts as explored. */
    record Dim(String name, World.Environment env, int radius, int step, int seen) {
        int size() {
            return radius * 2 / step;
        }

        int cell(double x, double z) {
            int px = (int) Math.floor((x + radius) / step);
            int pz = (int) Math.floor((z + radius) / step);
            return px < 0 || pz < 0 || px >= size() || pz >= size() ? -1 : pz * size() + px;
        }
    }

    static final List<Dim> DIMS = List.of(
            new Dim("overworld", World.Environment.NORMAL, 4096, 16, 128),
            new Dim("nether", World.Environment.NETHER, 1024, 4, 64),
            new Dim("the_end", World.Environment.THE_END, 1024, 4, 128));

    private static final Map<String, Integer> PALETTE = new HashMap<>();

    static {
        // Oceans & Rivers
        put("ocean", 0x000070);
        put("deep_ocean", 0x000030);
        put("frozen_ocean", 0x7070D6);
        put("deep_frozen_ocean", 0x404090);
        put("cold_ocean", 0x202070);
        put("deep_cold_ocean", 0x202038);
        put("lukewarm_ocean", 0x000090);
        put("deep_lukewarm_ocean", 0x000040);
        put("warm_ocean", 0x0000AC);
        put("river", 0x0000FF);
        put("frozen_river", 0xA0A0FF);
        put("beach", 0xFADE55);
        put("snowy_beach", 0xFAF0C0);
        put("stony_shore", 0xA2A284);

        // Plains, Forests & Taiga
        put("plains", 0x8DB360);
        put("sunflower_plains", 0xB5DB88);
        put("meadow", 0x8CA470);
        put("cherry_grove", 0xF7B9D7);
        put("forest", 0x056621);
        put("flower_forest", 0x2D8E49);
        put("birch_forest", 0x307444);
        put("old_growth_birch_forest", 0x589C6C);
        put("dark_forest", 0x40511A);
        put("pale_garden", 0x697067);
        put("taiga", 0x0B6659);
        put("old_growth_pine_taiga", 0x596651);
        put("old_growth_spruce_taiga", 0x818E79);
        put("snowy_taiga", 0x31554A);
        put("snowy_plains", 0xFFFFFF);
        put("ice_spikes", 0xB4DCDC);

        // Warm, Dry & Tropical
        put("desert", 0xFA9418);
        put("savanna", 0xBDB25F);
        put("savanna_plateau", 0xA79D64);
        put("windswept_savanna", 0xE5DA87);
        put("badlands", 0xD94515);
        put("wooded_badlands", 0xB09765);
        put("eroded_badlands", 0xFF6D3D);
        put("jungle", 0x537B09);
        put("sparse_jungle", 0x628B17);
        put("bamboo_jungle", 0x768E14);
        put("swamp", 0x07F9B2);
        put("mangrove_swamp", 0x67352B);
        put("mushroom_fields", 0xFF00FF);

        // Mountains & Windswept
        put("windswept_hills", 0x606060);
        put("windswept_gravelly_hills", 0x888888);
        put("windswept_forest", 0x507050);
        put("grove", 0xDFECE5);
        put("snowy_slopes", 0xD8E8E8);
        put("jagged_peaks", 0xC0C8CC);
        put("frozen_peaks", 0xB0C4DE);
        put("stony_peaks", 0x8E8E8E);

        // Caves, only where the surface sample keeps landing underground
        put("lush_caves", 0x4C7A2C);
        put("dripstone_caves", 0x7B6A58);
        put("deep_dark", 0x0F2A33);

        // Nether
        put("nether_wastes", 0xBF3B3B);
        put("crimson_forest", 0xDD0808);
        put("warped_forest", 0x49907B);
        put("soul_sand_valley", 0x5E3830);
        put("basalt_deltas", 0x403636);

        // End
        put("the_end", 0x8080FF);
        put("small_end_islands", 0x4A4A7A);
        put("end_midlands", 0xC5C57B);
        put("end_highlands", 0xE0E09A);
        put("end_barrens", 0x6A6A8E);
    }

    private static void put(String key, int rgb) {
        PALETTE.put(key, rgb);
    }

    private final RefereePlugin referee;
    private final Path dir;
    private final Map<String, BitSet> explored = new HashMap<>();
    private final Map<String, Boolean> dirty = new HashMap<>();
    /** Written once by the render thread; the colours of the whole map, ARGB. */
    private final Map<String, int[]> full = new java.util.concurrent.ConcurrentHashMap<>();
    private volatile boolean fullReady;
    private final AtomicBoolean flushing = new AtomicBoolean();
    /** The chunk each agent was last marked from, so a standing agent costs nothing. */
    private final Map<UUID, Long> lastChunk = new HashMap<>();

    private BiomeMapRenderer(RefereePlugin referee, Path dir) {
        this.referee = referee;
        this.dir = dir;
    }

    static BiomeMapRenderer start(RefereePlugin referee, Path logDir) throws IOException {
        Path dir = logDir.resolve("map");
        Files.createDirectories(dir);
        BiomeMapRenderer maps = new BiomeMapRenderer(referee, dir);
        for (Dim d : DIMS) {
            maps.explored.put(d.name(), maps.restore(d));
            maps.dirty.put(d.name(), false);
        }
        // The referee starts before the worlds are loaded; the first tick comes after.
        Bukkit.getScheduler().runTask(referee, maps::renderFullAsync);
        Bukkit.getScheduler().runTaskTimer(referee, maps::markExplored, 20, 20);
        Bukkit.getScheduler().runTaskTimer(referee, maps::flush, FLUSH_TICKS, FLUSH_TICKS);
        return maps;
    }

    private BitSet restore(Dim d) {
        Path bits = dir.resolve("explored_" + d.name() + ".bits");
        try {
            if (Files.isRegularFile(bits)) {
                return BitSet.valueOf(Files.readAllBytes(bits));
            }
        } catch (IOException e) {
            referee.getLogger().log(Level.WARNING, "Could not read " + bits + ", the explored map starts empty", e);
        }
        return new BitSet(d.size() * d.size());
    }

    private static Dim dimOf(World w) {
        for (Dim d : DIMS) {
            if (d.env() == w.getEnvironment()) {
                return d;
            }
        }
        return null;
    }

    // ---- explored area (server thread) ----------------------------------------------------------------

    private void markExplored() {
        for (Player p : Bukkit.getOnlinePlayers()) {
            if (!referee.agents().isAgent(p) || p.isDead()) {
                continue;
            }
            Location l = p.getLocation();
            Dim d = dimOf(l.getWorld());
            if (d == null) {
                continue;
            }
            long key = ((long) d.env().ordinal() << 60) ^ ((long) (l.getBlockX() >> 4) << 30) ^ (l.getBlockZ() >> 4 & 0x3FFFFFFFL);
            if (Long.valueOf(key).equals(lastChunk.put(p.getUniqueId(), key))) {
                continue;
            }
            if (mark(d, explored.get(d.name()), l.getX(), l.getZ())) {
                dirty.put(d.name(), true);
            }
        }
    }

    /** Marks the circle around (x, z); true if anything was new. */
    static boolean mark(Dim d, BitSet bits, double x, double z) {
        int size = d.size();
        int cx = (int) Math.floor((x + d.radius()) / d.step());
        int cz = (int) Math.floor((z + d.radius()) / d.step());
        int r = Math.max(1, d.seen() / d.step());
        boolean changed = false;
        for (int dz = -r; dz <= r; dz++) {
            int pz = cz + dz;
            if (pz < 0 || pz >= size) {
                continue;
            }
            for (int dx = -r; dx <= r; dx++) {
                int px = cx + dx;
                if (px < 0 || px >= size || dx * dx + dz * dz > r * r) {
                    continue;
                }
                int i = pz * size + px;
                if (!bits.get(i)) {
                    bits.set(i);
                    changed = true;
                }
            }
        }
        return changed;
    }

    private void flush() {
        if (!fullReady || !dirty.containsValue(true) || !flushing.compareAndSet(false, true)) {
            return;
        }
        Map<String, BitSet> snapshot = new LinkedHashMap<>();
        for (Dim d : DIMS) {
            if (dirty.get(d.name())) {
                snapshot.put(d.name(), (BitSet) explored.get(d.name()).clone());
                dirty.put(d.name(), false);
            }
        }
        long now = System.currentTimeMillis();
        Bukkit.getScheduler().runTaskAsynchronously(referee, () -> {
            try {
                for (Dim d : DIMS) {
                    BitSet bits = snapshot.get(d.name());
                    if (bits != null) {
                        writeExplored(d, bits, now);
                    }
                }
            } catch (Exception e) {
                referee.getLogger().log(Level.WARNING, "Could not write the explored map", e);
            } finally {
                flushing.set(false);
            }
        });
    }

    // ---- files (async) --------------------------------------------------------------------------------

    private void writeExplored(Dim d, BitSet bits, long now) throws IOException {
        int[] colours = full.get(d.name());
        if (colours == null) {
            return;
        }
        int size = d.size();
        BufferedImage img = new BufferedImage(size, size, BufferedImage.TYPE_INT_ARGB);
        int[] out = new int[size * size];
        for (int i = bits.nextSetBit(0); i >= 0 && i < out.length; i = bits.nextSetBit(i + 1)) {
            out[i] = colours[i];
        }
        img.setRGB(0, 0, size, size, out, 0, size);
        writePng(img, dir.resolve("explored_" + d.name() + "_" + now + ".png"));
        writeAtomically(dir.resolve("explored_" + d.name() + ".bits"), bits.toByteArray());
        prune(d);
    }

    private void prune(Dim d) throws IOException {
        List<Path> files = new ArrayList<>();
        try (DirectoryStream<Path> s = Files.newDirectoryStream(dir, "explored_" + d.name() + "_*.png")) {
            s.forEach(files::add);
        }
        if (files.size() <= KEEP) {
            return;
        }
        files.sort((a, b) -> Long.compare(stamp(a), stamp(b)));
        for (Path old : files.subList(0, files.size() - KEEP)) {
            Files.deleteIfExists(old);
        }
    }

    private static long stamp(Path p) {
        String n = p.getFileName().toString();
        try {
            return Long.parseLong(n.substring(n.lastIndexOf('_') + 1, n.length() - 4));
        } catch (NumberFormatException e) {
            return 0;
        }
    }

    private void renderFullAsync() {
        Map<String, World> worlds = new HashMap<>();
        for (World w : Bukkit.getWorlds()) {
            Dim d = dimOf(w);
            if (d != null) {
                worlds.putIfAbsent(d.name(), w);
            }
        }
        Bukkit.getScheduler().runTaskAsynchronously(referee, () -> {
            long started = System.nanoTime();
            List<String> done = new ArrayList<>();
            for (Dim d : DIMS) {
                World w = worlds.get(d.name());
                if (w == null) {
                    continue;
                }
                try {
                    int[] colours = renderColours(w, d);
                    full.put(d.name(), colours);
                    BufferedImage img = new BufferedImage(d.size(), d.size(), BufferedImage.TYPE_INT_ARGB);
                    img.setRGB(0, 0, d.size(), d.size(), colours, 0, d.size());
                    writePng(img, dir.resolve("full_" + d.name() + ".png"));
                    done.add(d.name());
                } catch (Exception e) {
                    referee.getLogger().log(Level.WARNING, "Could not render the " + d.name() + " biome map", e);
                }
            }
            try {
                writeAtomically(dir.resolve("meta.json"), meta(done).getBytes(StandardCharsets.UTF_8));
            } catch (IOException e) {
                referee.getLogger().log(Level.WARNING, "Could not write the map meta", e);
            }
            fullReady = true;
            // Whatever a restarted server restored is drawn again from the new colours.
            Bukkit.getScheduler().runTask(referee, () -> {
                for (Dim d : DIMS) {
                    if (!explored.get(d.name()).isEmpty()) {
                        dirty.put(d.name(), true);
                    }
                }
            });
            referee.getLogger().info("Biome maps " + done + " rendered in "
                    + (System.nanoTime() - started) / 1_000_000 + " ms");
        });
    }

    static String meta(List<String> rendered) {
        StringBuilder sb = new StringBuilder("{\"version\":2,\"dimensions\":{");
        boolean first = true;
        for (Dim d : DIMS) {
            if (!rendered.contains(d.name())) {
                continue;
            }
            sb.append(first ? "" : ",").append(String.format(
                    "\"%s\":{\"radius\":%d,\"step\":%d,\"size\":%d}", d.name(), d.radius(), d.step(), d.size()));
            first = false;
        }
        return sb.append("}}\n").toString();
    }

    private static int[] renderColours(World world, Dim d) {
        BiomeProvider provider = world.getBiomeProvider();
        if (provider == null) {
            provider = world.vanillaBiomeProvider();
        }
        int size = d.size();
        int[] out = new int[size * size];
        int y = d.env() == World.Environment.NETHER ? 64 : 80;
        for (int pz = 0; pz < size; pz++) {
            int wz = -d.radius() + pz * d.step() + d.step() / 2;
            for (int px = 0; px < size; px++) {
                int wx = -d.radius() + px * d.step() + d.step() / 2;
                Biome biome = provider.getBiome(world, wx, y, wz);
                // Under a mountain the sample can land in a cave; the surface is further up.
                for (int up = 140; biome != null && up <= 260 && CAVE_BIOMES.contains(key(biome)); up += 60) {
                    biome = provider.getBiome(world, wx, up, wz);
                }
                out[pz * size + px] = 0xFF000000 | colourFor(biome);
            }
        }
        return out;
    }

    private static String key(Biome biome) {
        return biome.getKey().getKey();
    }

    static int colourFor(Biome biome) {
        if (biome == null) {
            return 0x222222;
        }
        String key = key(biome);
        Integer exact = PALETTE.get(key);
        if (exact != null) {
            return exact;
        }
        if (key.contains("ocean")) {
            return 0x000070;
        }
        if (key.contains("forest")) {
            return 0x056621;
        }
        if (key.contains("snow") || key.contains("frozen")) {
            return 0xD8E8E8;
        }
        if (key.contains("nether") || key.contains("crimson")) {
            return 0xBF3B3B;
        }
        if (key.contains("end")) {
            return 0x8080FF;
        }
        return 0x4A5568;
    }

    private static void writePng(BufferedImage img, Path target) throws IOException {
        Path tmp = target.resolveSibling(target.getFileName() + ".tmp");
        File f = tmp.toFile();
        if (!ImageIO.write(img, "PNG", f)) {
            throw new IOException("no PNG writer");
        }
        move(tmp, target);
    }

    private static void writeAtomically(Path target, byte[] bytes) throws IOException {
        Path tmp = target.resolveSibling(target.getFileName() + ".tmp");
        Files.write(tmp, bytes);
        move(tmp, target);
    }

    /** Readers (the platform's API) never see half a file. */
    private static void move(Path from, Path to) throws IOException {
        try {
            Files.move(from, to, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
        } catch (java.nio.file.AtomicMoveNotSupportedException e) {
            Files.move(from, to, StandardCopyOption.REPLACE_EXISTING);
        }
    }
}
