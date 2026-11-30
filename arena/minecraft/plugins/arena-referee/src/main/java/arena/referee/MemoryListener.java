package arena.referee;

import arena.referee.AttributionMemory.BlockKey;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.bukkit.Material;
import org.bukkit.block.Block;
import org.bukkit.block.BlockFace;
import org.bukkit.block.data.type.Bed;
import org.bukkit.block.data.type.RespawnAnchor;
import org.bukkit.entity.EnderCrystal;
import org.bukkit.entity.Player;
import org.bukkit.entity.TNTPrimed;
import org.bukkit.event.Event;
import org.bukkit.event.EventHandler;
import org.bukkit.event.EventPriority;
import org.bukkit.event.Listener;
import org.bukkit.event.block.Action;
import org.bukkit.event.block.BlockBreakEvent;
import org.bukkit.event.block.BlockPistonExtendEvent;
import org.bukkit.event.block.BlockPistonRetractEvent;
import org.bukkit.event.block.BlockPlaceEvent;
import org.bukkit.event.entity.EntityDamageEvent;
import org.bukkit.event.entity.EntityRemoveEvent;
import org.bukkit.event.entity.EntitySpawnEvent;
import org.bukkit.event.player.PlayerInteractEvent;

/** Feeds {@link AttributionMemory} from the game. */
public final class MemoryListener implements Listener {

    private final RefereePlugin referee;
    private final AttributionMemory memory;

    public MemoryListener(RefereePlugin referee, AttributionMemory memory) {
        this.referee = referee;
        this.memory = memory;
    }

    @EventHandler(priority = EventPriority.MONITOR, ignoreCancelled = true)
    public void onPlace(BlockPlaceEvent e) {
        if (e.getBlockPlaced().getType() != Material.TNT) {
            return;
        }
        BlockKey at = DamageResolver.key(e.getBlockPlaced());
        if (referee.agents().isAgent(e.getPlayer())) {
            memory.tntPlaced(at, e.getPlayer().getUniqueId(), referee.tick());
        } else {
            memory.tntBlockGone(at);
        }
    }

    @EventHandler(priority = EventPriority.MONITOR, ignoreCancelled = true)
    public void onBreak(BlockBreakEvent e) {
        if (e.getBlock().getType() == Material.TNT) {
            memory.tntBlockGone(DamageResolver.key(e.getBlock()));
        }
    }

    @EventHandler(priority = EventPriority.MONITOR, ignoreCancelled = true)
    public void onExtend(BlockPistonExtendEvent e) {
        moved(e.getBlocks(), e.getDirection());
    }

    @EventHandler(priority = EventPriority.MONITOR, ignoreCancelled = true)
    public void onRetract(BlockPistonRetractEvent e) {
        moved(e.getBlocks(), e.getDirection());
    }

    private void moved(List<Block> blocks, BlockFace direction) {
        Map<BlockKey, BlockKey> moves = new HashMap<>();
        for (Block b : blocks) {
            if (b.getType() == Material.TNT) {
                moves.put(DamageResolver.key(b), DamageResolver.key(b.getRelative(direction)));
            }
        }
        memory.tntBlocksMoved(moves);
    }

    @EventHandler(priority = EventPriority.MONITOR, ignoreCancelled = true)
    public void onSpawn(EntitySpawnEvent e) {
        if (e.getEntity() instanceof TNTPrimed tnt) {
            UUID igniter = referee.agents().isAgent(tnt.getSource()) ? tnt.getSource().getUniqueId() : null;
            BlockKey at = DamageResolver.key(tnt.getLocation().getBlock());
            memory.tntPrimed(tnt.getUniqueId(), igniter, at, referee.tick());
        }
    }

    /** The server fires this before the block reacts, so the click is on record when it explodes. */
    @EventHandler(priority = EventPriority.MONITOR)
    public void onInteract(PlayerInteractEvent e) {
        Block b = e.getClickedBlock();
        if (b == null || e.getAction() != Action.RIGHT_CLICK_BLOCK
                || e.useInteractedBlock() == Event.Result.DENY || !referee.agents().isAgent(e.getPlayer())) {
            return;
        }
        if (b.getBlockData() instanceof Bed bed) {
            // Either half can be clicked, but the explosion is always centred on the head.
            boolean head = bed.getPart() == Bed.Part.HEAD;
            clicked(b, e.getPlayer());
            clicked(b.getRelative(head ? bed.getFacing().getOppositeFace() : bed.getFacing()), e.getPlayer());
        } else if (b.getBlockData() instanceof RespawnAnchor) {
            clicked(b, e.getPlayer());
        }
    }

    private void clicked(Block b, Player p) {
        memory.respawnBlockClicked(DamageResolver.key(b), p.getUniqueId(), referee.tick());
    }

    @EventHandler(priority = EventPriority.MONITOR, ignoreCancelled = true)
    public void onCrystalDamage(EntityDamageEvent e) {
        if (e.getEntity() instanceof EnderCrystal) {
            Attribution by = referee.resolver().resolve(e.getDamageSource(), e.getEntity().getWorld(), referee.tick());
            memory.crystalDamaged(e.getEntity().getUniqueId(), by.agent());
        }
    }

    @EventHandler(priority = EventPriority.MONITOR)
    public void onRemove(EntityRemoveEvent e) {
        boolean tracked = e.getEntity() instanceof TNTPrimed || e.getEntity() instanceof EnderCrystal;
        if (!tracked || e.getCause() == EntityRemoveEvent.Cause.UNLOAD || !referee.isEnabled()) {
            return;
        }
        // TNT and crystals are removed first and explode afterwards, so forget them a little later.
        UUID id = e.getEntity().getUniqueId();
        referee.getServer().getScheduler().runTaskLater(referee, () -> memory.forgetEntity(id), 2);
    }
}
