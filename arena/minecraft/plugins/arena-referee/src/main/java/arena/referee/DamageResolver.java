package arena.referee;

import arena.referee.Attribution.Kind;
import arena.referee.AttributionMemory.BlockKey;
import arena.referee.AttributionMemory.TntOwner;
import java.util.UUID;
import java.util.function.Consumer;
import org.bukkit.Location;
import org.bukkit.World;
import org.bukkit.block.Block;
import org.bukkit.damage.DamageSource;
import org.bukkit.damage.DamageType;
import org.bukkit.entity.EnderCrystal;
import org.bukkit.entity.Entity;
import org.bukkit.entity.LivingEntity;
import org.bukkit.entity.Projectile;
import org.bukkit.entity.TNTPrimed;

/** The spec's attribution algorithm. Rules are tried in order; the first that names an agent wins. */
public final class DamageResolver {

    private final AgentRegistry agents;
    private final AttributionMemory memory;
    private final Consumer<Exception> onError;

    public DamageResolver(AgentRegistry agents, AttributionMemory memory, Consumer<Exception> onError) {
        this.agents = agents;
        this.memory = memory;
        this.onError = onError;
    }

    /**
     * Never throws: the hit must reach the log even if working out who did it fails. A failure is
     * reported and the hit is unattributed, which makes a dragon kill DISPUTED.
     *
     * @param world where the damaged entity is
     */
    public Attribution resolve(DamageSource source, World world, int tick) {
        try {
            return applyRules(source, world, tick);
        } catch (Exception e) {
            onError.accept(e);
            return new Attribution(Kind.UNATTRIBUTED, null, "referee_error");
        }
    }

    private Attribution applyRules(DamageSource source, World world, int tick) {
        Entity causing = source.getCausingEntity();
        Entity direct = source.getDirectEntity();
        DamageType type = source.getDamageType();

        // 1. The causing entity is an agent.
        if (agents.isAgent(causing)) {
            return Attribution.agent(causing.getUniqueId(), "causing_entity");
        }
        // 2. Projectile: its owner, by UUID, so it still works once the shooter has logged out.
        if (direct instanceof Projectile p && agents.isAgent(p.getOwnerUniqueId())) {
            return Attribution.agent(p.getOwnerUniqueId(), "projectile_owner");
        }
        // 3. TNT: the igniter, otherwise whoever placed the block.
        if (direct instanceof TNTPrimed) {
            TntOwner owner = memory.tntOwner(direct.getUniqueId());
            if (owner != null) {
                return Attribution.agent(owner.agent(), owner.placedOnly() ? "tnt_placer" : "tnt_igniter");
            }
        }
        // 4. End crystal: whoever damaged it last.
        if (direct instanceof EnderCrystal) {
            UUID attacker = memory.crystalAttacker(direct.getUniqueId());
            if (attacker != null) {
                return Attribution.agent(attacker, "crystal_attacker");
            }
        }
        // 5. Bed or respawn anchor: whoever right-clicked that block.
        boolean respawnBlock = type.equals(DamageType.BAD_RESPAWN_POINT);
        if (respawnBlock) {
            Location at = source.getDamageLocation() != null ? source.getDamageLocation() : source.getSourceLocation();
            // Paper leaves the world of this location unset. An explosion only hurts its own world.
            UUID clicker = at == null ? null : memory.respawnBlockClicker(
                    new BlockKey(world.getUID(), at.getBlockX(), at.getBlockY(), at.getBlockZ()), tick);
            if (clicker != null) {
                return Attribution.agent(clicker, "respawn_block_click");
            }
        }
        // 6. Nobody can be named.
        if (causing instanceof LivingEntity) {
            return Attribution.none(Kind.MOB);
        }
        boolean suspicious = respawnBlock || direct instanceof Projectile
                || type.equals(DamageType.EXPLOSION) || type.equals(DamageType.PLAYER_EXPLOSION);
        return Attribution.none(suspicious ? Kind.UNATTRIBUTED : Kind.ENVIRONMENT);
    }

    static BlockKey key(Block b) {
        return new BlockKey(b.getWorld().getUID(), b.getX(), b.getY(), b.getZ());
    }
}
