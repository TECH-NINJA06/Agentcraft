package arena.referee;

import com.destroystokyo.paper.event.server.ServerTickStartEvent;
import com.google.gson.GsonBuilder;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.SecureRandom;
import java.time.ZoneOffset;
import java.time.ZonedDateTime;
import java.time.format.DateTimeFormatter;
import java.util.HexFormat;
import java.util.Map;
import java.util.logging.Level;
import org.bukkit.Bukkit;
import org.bukkit.event.EventHandler;
import org.bukkit.event.EventPriority;
import org.bukkit.event.Listener;
import org.bukkit.plugin.java.JavaPlugin;

/**
 * Wires the referee together. Without a trustworthy log there is no match, so anything that stops
 * the log from working stops the server.
 */
public final class RefereePlugin extends JavaPlugin implements Listener {

    private AgentRegistry agents;
    private DamageResolver resolver;
    private AttributionMemory memory;
    private DragonReferee dragons;
    private Telemetry telemetry;
    private EventLog log;
    private Path logDir;
    private String matchId;
    /** Our own counter: it continues across restarts and changes exactly once per server tick. */
    private volatile int tick;

    @Override
    public void onEnable() {
        try {
            start();
        } catch (Exception e) {
            getLogger().log(Level.SEVERE, "Referee cannot start, stopping the server", e);
            Bukkit.shutdown();
        }
    }

    private void start() throws Exception {
        saveDefaultConfig();
        agents = AgentRegistry.fromConfig(getConfig().getMapList("agents"), Bukkit.getOnlineMode());
        matchId = getConfig().getString("match_id", "").trim();
        if (matchId.isEmpty()) {
            matchId = newMatchId();
        } else if (!matchId.matches("m_[A-Za-z0-9_-]{1,60}")) {
            throw new IllegalArgumentException("bad match_id: " + matchId);
        }
        logDir = Path.of(getConfig().getString("log_dir", "arena-logs"));
        Files.createDirectories(logDir);

        log = new EventLog(logDir.resolve(matchId + ".jsonl"), matchId, this::onLogFailure);
        EventLog.Resume resume = log.resume();
        tick = resume.lastTick() + 1;

        memory = new AttributionMemory();
        resolver = new DamageResolver(agents, memory, this::onResolverError);
        dragons = new DragonReferee(this, memory);
        telemetry = new Telemetry(this);

        emit(resume.lastSeq() == 0 ? "log.opened" : "log.resumed", null, Json.of(
                "referee", getPluginMeta().getVersion(),
                "server", Bukkit.getVersion(),
                "online_mode", Bukkit.getOnlineMode(),
                "agents", agents.size(),
                "torn_bytes", resume.tornBytes()));

        Listener[] listeners = {
            this, new MemoryListener(this, memory), dragons, new DamageLedger(this, dragons), telemetry
        };
        for (Listener l : listeners) {
            Bukkit.getPluginManager().registerEvents(l, this);
        }
        telemetry.start();
        FriendsMode.installIfConfigured(this);
        getLogger().info("Match " + matchId + ", " + agents.size() + " agents, log in " + logDir.toAbsolutePath());
    }

    @Override
    public void onDisable() {
        if (log == null) {
            return;
        }
        try {
            if (telemetry != null) {
                telemetry.stop();
            }
            emit("log.closed", null, Map.of());
            long count = log.lastSeq();
            String hash = log.close();
            String json = new GsonBuilder().setPrettyPrinting().create()
                    .toJson(Json.of("match_id", matchId, "events", count, "final_hash", hash));
            Files.writeString(logDir.resolve(matchId + ".final.json"), json + "\n");
            getLogger().info("Log closed: " + count + " events, final hash " + hash);
        } catch (Exception e) {
            getLogger().log(Level.SEVERE, "Event log did not close cleanly", e);
        }
    }

    @EventHandler(priority = EventPriority.LOWEST)
    public void onTickStart(ServerTickStartEvent e) {
        tick++;
        dragons.onTickStart();
        if (tick % 1200 == 0) {
            memory.prune(tick);
        }
    }

    private void onLogFailure(Throwable t) {
        getLogger().log(Level.SEVERE, "EVENT LOG FAILED, stopping the server", t);
        if (isEnabled()) {
            Bukkit.getScheduler().runTask(this, () -> Bukkit.shutdown());
        }
    }

    private void onResolverError(Exception e) {
        getLogger().log(Level.SEVERE, "Attribution failed, the hit is recorded as unattributed", e);
        emit("referee.error", null, Json.of("where", "attribution", "error", e.toString()));
    }

    long emit(String type, String agentId, Map<String, ?> data) {
        return log.emit(tick, type, agentId, data);
    }

    int tick() {
        return tick;
    }

    AgentRegistry agents() {
        return agents;
    }

    DamageResolver resolver() {
        return resolver;
    }

    private static String newMatchId() {
        byte[] random = new byte[4];
        new SecureRandom().nextBytes(random);
        return "m_" + DateTimeFormatter.ofPattern("yyyyMMdd-HHmmss").format(ZonedDateTime.now(ZoneOffset.UTC))
                + "-" + HexFormat.of().formatHex(random);
    }
}
