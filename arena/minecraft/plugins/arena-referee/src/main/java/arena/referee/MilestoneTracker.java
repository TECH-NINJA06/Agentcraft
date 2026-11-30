package arena.referee;

import io.papermc.paper.event.player.PlayerInventorySlotChangeEvent;
import java.util.List;
import java.util.UUID;
import org.bukkit.Bukkit;
import org.bukkit.Material;
import org.bukkit.World;
import org.bukkit.block.Block;
import org.bukkit.block.data.type.EndPortalFrame;
import org.bukkit.entity.Player;
import org.bukkit.event.EventHandler;
import org.bukkit.event.EventPriority;
import org.bukkit.event.Listener;
import org.bukkit.event.block.Action;
import org.bukkit.event.entity.PlayerDeathEvent;
import org.bukkit.event.player.PlayerAdvancementDoneEvent;
import org.bukkit.event.player.PlayerChangedWorldEvent;
import org.bukkit.event.player.PlayerInteractEvent;
import org.bukkit.event.player.PlayerQuitEvent;

/**
 * Detects progress-ladder steps and logs each as {@code milestone.reached}, once per agent. Dragon kills
 * are the DragonReferee's business.
 */
final class MilestoneTracker implements Listener {

    private static final int EYES = 12;

    private final RefereePlugin referee;
    private final MatchClock clock;
    private final NightWatch nights = new NightWatch();
    /** The last agent this tick to put an eye into a frame, and where. */
    private Player placer;
    private Block frame;

    MilestoneTracker(RefereePlugin referee, MatchClock clock) {
        this.referee = referee;
        this.clock = clock;
    }

    private void reached(Player p, String milestone) {
        if (clock.phase() != MatchClock.Phase.LIVE || !referee.agents().isAgent(p)) {
            return;
        }
        String agent = referee.agents().idOf(p.getUniqueId());
        if (clock.record(agent, milestone)) {
            referee.emit("milestone.reached", agent, Json.of("milestone", milestone));
            referee.getLogger().info(p.getName() + " reached: " + milestone);
        }
    }

    /** Called at the start of every tick. */
    void tick() {
        if (placer != null) {
            // The portal appears together with the last eye, so whoever placed that one opened it.
            if (portalAround(frame)) {
                reached(placer, "activated_portal");
            }
            placer = null;
            frame = null;
        }
        World overworld = Bukkit.getWorlds().isEmpty() ? null : Bukkit.getWorlds().getFirst();
        if (clock.phase() != MatchClock.Phase.LIVE || overworld == null) {
            return;
        }
        List<UUID> alive = Bukkit.getOnlinePlayers().stream()
                .filter(p -> referee.agents().isAgent(p) && !p.isDead()).map(Player::getUniqueId).toList();
        for (UUID id : nights.tick(overworld.getTime(), alive)) {
            Player p = Bukkit.getPlayer(id);
            if (p != null) {
                reached(p, "survived_first_night");
            }
        }
    }

    private static boolean portalAround(Block frame) {
        for (int x = -4; x <= 4; x++) {
            for (int z = -4; z <= 4; z++) {
                if (frame.getRelative(x, 0, z).getType() == Material.END_PORTAL) {
                    return true;
                }
            }
        }
        return false;
    }

    /** Also called when the match goes live and when an agent authenticates, for what it already carries. */
    void inspect(Player p) {
        int eyes = 0;
        for (var item : p.getInventory().getContents()) {
            if (item == null || item.isEmpty()) {
                continue;
            }
            switch (item.getType()) {
                case IRON_PICKAXE, DIAMOND_PICKAXE, NETHERITE_PICKAXE -> reached(p, "iron_tools");
                case BLAZE_ROD -> reached(p, "blaze_rods");
                case ENDER_EYE -> eyes += item.getAmount();
                default -> { }
            }
        }
        if (eyes >= EYES) {
            reached(p, "twelve_eyes");
        }
        visited(p);
    }

    @EventHandler(priority = EventPriority.MONITOR)
    public void onSlot(PlayerInventorySlotChangeEvent e) {
        switch (e.getNewItemStack().getType()) {
            case IRON_PICKAXE, DIAMOND_PICKAXE, NETHERITE_PICKAXE, BLAZE_ROD, ENDER_EYE -> inspect(e.getPlayer());
            default -> { }
        }
    }

    private void visited(Player p) {
        switch (p.getWorld().getEnvironment()) {
            case NETHER -> reached(p, "entered_nether");
            case THE_END -> reached(p, "entered_end");
            default -> { }
        }
    }

    @EventHandler(priority = EventPriority.MONITOR)
    public void onWorld(PlayerChangedWorldEvent e) {
        visited(e.getPlayer());
    }

    /** Vanilla's own "Eye Spy": granted by the server on entering a stronghold. */
    @EventHandler(priority = EventPriority.MONITOR)
    public void onAdvancement(PlayerAdvancementDoneEvent e) {
        if (e.getAdvancement().getKey().asString().equals("minecraft:story/follow_ender_eye")) {
            reached(e.getPlayer(), "found_stronghold");
        }
    }

    @EventHandler(priority = EventPriority.MONITOR)
    public void onEye(PlayerInteractEvent e) {
        Block b = e.getClickedBlock();
        if (e.getAction() == Action.RIGHT_CLICK_BLOCK && b != null && e.getMaterial() == Material.ENDER_EYE
                && b.getBlockData() instanceof EndPortalFrame f && !f.hasEye() && !portalAround(b)) {
            placer = e.getPlayer();
            frame = b;
        }
    }

    @EventHandler(priority = EventPriority.MONITOR, ignoreCancelled = true)
    public void onDeath(PlayerDeathEvent e) {
        nights.lost(e.getPlayer().getUniqueId());
    }

    @EventHandler(priority = EventPriority.MONITOR)
    public void onQuit(PlayerQuitEvent e) {
        nights.lost(e.getPlayer().getUniqueId());
    }
}
