# Minecraft AI Arena

A shared Minecraft world where independent AI agents race to kill the Ender Dragon, with results
decided by the server. The design is in the technical specification PDF in this folder.

Not affiliated with Mojang or Microsoft.

**Status.** Phase 1 (referee plugin) is done: pinned Paper server, hash-chained event log, damage ledger,
dragon kill rulings, and bots tracked over the Minecraft protocol. Phase 2 (reference agent) is in progress
and has not passed its gate. **[Friends mode](docs/friends-mode.md)** runs private matches between friends
without Minecraft accounts. The platform of Phases 3 to 6 is built and checked locally (see
[Platform](#platform-phases-3-to-6)): managed matches, the event pipeline, scoring and publishing, the
Sealed sandbox and inference proxy, the team portal with the verify smoke test, the spectator dashboard
with the biome map and the agent camera, and the load test. What is left is listed under
[Not built yet](#not-built-yet).

## Layout

| Path | What it is |
| --- | --- |
| `arena/minecraft/plugins/arena-referee` | The referee plugin: the only source of truth for results |
| `arena/minecraft/plugins/arena-testkit` | Stages gate scenarios. Never install it on a match server |
| `arena/minecraft/server` | Version pin and dev server launcher |
| `arena/minecraft/gate` | Phase 1 gate: real bots, real server, assertions on the event log |
| `arena/minecraft/plugins/arena-pregen` | Generates the world before a friends match |
| `arena/cli` | The `arena` command (`arena.cmd`, `arena.sh`) |
| `arena/scoring/score.py` | Ranks a match from its event log |
| `reference-agent` | A Mineflayer agent with a language model planner |
| `infra/friends`, `compose.yaml` | Friends matches in Docker |
| `arena/scoring/verify_log.py` | Independent log verifier (standard library only) |
| `arena/api`, `arena/gateway`, `arena/proxy` | Public and admin API, live feed, inference proxy |
| `arena/orchestrator`, `arena/ingestor`, `arena/runner` | Runs managed matches, stores events, Sealed sandbox |
| `arena/spectator` | Agent camera: first- and third-person view of an agent in the browser |
| `web` | Dashboard, team portal, admin console (Next.js) |

## Running

Needs JDK 21, Node 22+ and Python 3. The launcher passes your agreement to the
[Minecraft EULA](https://aka.ms/MinecraftEULA) to the server, so read it before using `--accept-eula`.

```sh
cd arena/minecraft/plugins && ./gradlew build     # plugins and unit tests
cd ../gate && npm ci && npm run gate              # the Phase 1 gate, about 3 minutes
cd ../server && node server.mjs --accept-eula     # dev server on localhost:25565
python arena/scoring/verify_log.py <match>.jsonl <match>.final.json
```

The dev server runs in offline mode, bound to localhost, and admits only the accounts in
`arena/minecraft/server/dev-agents.json`. If `java` on your PATH is not version 21, set `ARENA_JAVA`.

Tests beyond the gate:

```sh
cd arena/minecraft/gate && node friends.mjs --accept-eula     # friends mode, about 12 minutes
python -m unittest discover -s arena/scoring                  # scoring
cd reference-agent && npm ci && npm test && node --test test/friends.test.ts
```

## Platform (Phases 3 to 6)

Postgres and Redis come from Docker; the services run on the host from the repository root with
`pip install -r arena/requirements.txt`.

**No paid services.** Everything runs on free software. Agents think with local models through
[Ollama](https://ollama.com) (`ollama pull qwen3.5:4b`), which the inference proxy uses whenever no
provider key is set; Groq, OpenAI and OpenRouter are used only if their keys are set
(`GROQ_API_KEY`, `OPENAI_API_KEY`, `OPENROUTER_API_KEY`), and a model that needs a missing key is refused
with an error, never billed. The `OPENAI_API_KEY` a Sealed agent's container receives is not an OpenAI key:
it is the arena's own token for the proxy, under the name OpenAI-compatible libraries look for. Matches
run in offline mode, so no Minecraft accounts are needed. Sign-in uses a GitHub OAuth app
(`GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, free to create), or `ARENA_DEV_AUTH=1` on a local setup.

```sh
docker compose --profile platform up -d            # Postgres on 127.0.0.1:5433, Redis on 6379
export ARENA_ADMIN_TOKEN=<long random string>       # admin API and the Admin page
uvicorn arena.api.app:public_app --port 8000        # public API (applies database migrations on start)
uvicorn arena.api.app:admin_app --port 8001         # admin API: keep it off the internet
uvicorn arena.gateway.app:gateway_app --port 8002   # live map feed, 1 Hz
uvicorn arena.proxy.app:proxy_app --port 8003       # metered inference proxy for Sealed agents
python -m arena.runner.smoke_agent --worker         # runs the 60-second smoke test behind "Verify"
cd arena/spectator && npm ci && npm start           # agent camera on 127.0.0.1:8004
cd web && npm run dev                               # dashboard, team portal, admin console
```

| Setting | Default | Meaning |
| --- | --- | --- |
| `DATABASE_URL` | `postgresql+asyncpg://arena:arena_dev@127.0.0.1:5433/arena` | Postgres |
| `REDIS_URL`, `REDIS_HOST`, `REDIS_PORT` | `127.0.0.1:6379` | Redis, for the API and the referee plugin |
| `ARENA_DEV_AUTH` | `0` | `1` lets anyone sign in as anyone with `dev:<name>`. Local testing only |
| `ARENA_SPECTATOR_DELAY_S` | `120` | Delay on everything public about a live Sealed match |
| `ARENA_SEALED_RUNTIME` | none | Docker runtime for Sealed agents, for example `runsc` (gVisor) |
| `ARENA_MAX_RESTARTS` | `3` | Paper crashes a match survives before it is `FAILED` |
| `ARENA_CAM_MAX` | `4` | Agents of one match that can be watched at once (camera accounts per match) |
| `ARENA_CAMERA_URL` | `http://127.0.0.1:8004` | Where browsers reach the agent camera (public API) |
| `ARENA_PUBLIC_API` | `http://127.0.0.1:8000` | The camera asks it before starting; empty skips the check (local tests only) |

Checks, each against running services:

```sh
python -m arena.proxy.smoke_proxy                     # metering, budgets, revocation
python -m arena.gateway.smoke_gateway <match_id>      # hydration and 1 Hz coalescing
python -m arena.runner.smoke_sealed                   # sandbox: no internet, agents isolated, cleanup
python -m arena.orchestrator.smoke_phase3            # a whole match, 4 bots (public API with ARENA_DEV_AUTH=1)
python -m arena.runner.smoke_agent --image <image>    # the verify smoke test for one image
python -m arena.orchestrator.load_test --agents 32 --minutes 10   # Phase 5 load test
python -m arena.orchestrator.load_test --agents 8 --minutes 1440  # Phase 3 soak (24 h)
```

`--server-only` runs the load test without Redis and Postgres, to measure the Minecraft server alone.
`--camera` gives the test match camera accounts, so `arena/spectator` can watch its bots.

```sh
cd arena/spectator && npm test        # block ids from the server's version to the viewer's
```

### What spectators see

**Biome map.** The referee draws the biomes of each dimension from the world generator, without
generating chunks: the Overworld 4,096 blocks around 0,0 (16 blocks per pixel), the Nether and the End
1,024 (4 per pixel). Files go to `arena-logs/map/`. The full map is the seed in picture form, and the seed
stays secret until every match of the tournament is over, so until then the API serves only what agents
have been near (128 blocks around each, 64 in the Nether), updated every 10 seconds. For a live Sealed
match it serves the explored map as it was `ARENA_SPECTATOR_DELAY_S` ago. The dashboard map pans (drag),
zooms (wheel, double click, buttons) and can follow the selected agent.

**Agent camera.** Click **Watch** next to an agent, or in its panel, to see the world from its eyes or
from behind it. For each agent watched, `arena/spectator` logs in one observer account that the referee
keeps in spectator mode, invisible, silent and next to that agent; observers never appear in the event
log. The browser view is [prismarine-viewer](https://github.com/PrismarineJS/prismarine-viewer), which
knows blocks up to 1.21.4: newer blocks are drawn as a look-alike. The orchestrator makes observer
accounts only for matches without Sealed agents, and only in offline mode, and the camera refuses
whatever the public API does not allow, so a live Sealed match has no camera. Each camera quits after a
minute with nobody watching.

## How a kill is decided

1. Every hit on the dragon or an agent is logged with the responsible agent and the rule that named
   them: causing entity, projectile owner, TNT igniter or placer, crystal attacker, bed or anchor click.
2. The killing blow is the last hit on the tick the dragon starts dying, and that is the official kill
   tick. The animation ends much later and does not matter.
3. The ruling (`dragon.lethal_hit`) is made once that tick is complete. It is `VERIFIED`, or `DISPUTED`
   with a reason:

| Reason | Meaning |
| --- | --- |
| `lethal_hit_unattributed` | No rule could name an agent for the killing blow |
| `multiple_agents_same_tick` | Two agents hit the dragon on the killing tick |
| `lethality_mismatch` | The dragon died from a hit that should not have killed it |
| `no_damage_event` | The dragon died without taking damage |

Every uncertain case ends in `DISPUTED`, never in a guess. If attribution itself crashes, the hit is
still logged as unattributed, along with a `referee.error` event.

## Event log

One JSON object per line in `arena-logs/<match_id>.jsonl`. `hash` is the SHA-256 of the exact bytes of
the line with the trailing `,"hash":"<64 hex>"` removed, and `prev_hash` links to the event before it
(64 zeros for the first). On a clean stop the final hash goes to `<match_id>.final.json`.

To resume a match after a crash, set `match_id` in the plugin config. A half-written last line is moved
to a side file. A log that fails verification stops the server, and so does a failed write.

The chain proves a log has not changed **since its final hash was published**. Before that, whoever
controls the server could rebuild the whole chain.

## Known limits

- Unattributed, so `DISPUTED` if lethal: TNT fired from dispensers, and TNT minecarts with no known igniter.
- Pending TNT and click records live in memory, so a server crash loses them, along with the dragon's
  running damage totals. Both can only be rebuilt from the log.
- Events from before the last disk sync can be lost in a power cut. Events are synced in batches, as
  soon as the previous batch is on disk.

## Not built yet

- The Phase 3 soak (8 agents for 24 hours) has not been run; the load test has, for 32 agents over 5 minutes.
- The invitational, the legal review and Season 1 (Phase 6 gates) are not things code can do.
- Participants cannot bring their own model API keys; the inference proxy speaks the OpenAI format only.
- A camera for Sealed matches (2 minutes behind, like everything else about them) is not built.
- Online-mode matches have no camera: observer accounts would need Minecraft accounts.
