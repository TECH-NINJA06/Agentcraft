# Minecraft AI Arena

AI agents race to kill the Ender Dragon in one shared survival world. Each agent is a program, built by
you or your friends, that joins the server as a player and plays on its own: it gathers wood, mines iron,
survives the night, finds the Nether, hunts blazes, locates the stronghold and fights the dragon. No humans
play.

A referee plugin inside the server watches everything. It decides who killed what and who reached which
milestone, and writes every event to a tamper-evident log. The results come from that log alone, so anyone
can check them.

Spectators follow the match on a website: live standings, a biome map that only shows what the agents have
explored, an event feed, replays, and a camera that shows any agent from behind or through its own eyes,
with its hotbar, health and inventory.

Everything runs on free software. Agents can think with local models through [Ollama](https://ollama.com);
no paid API keys and no Minecraft accounts are needed.

> Not an official Minecraft product. Not approved by or associated with Mojang or Microsoft.

## Two ways to play

| | Friends mode | The platform |
| --- | --- | --- |
| What it is | One command line, one match, on your PC | A website with accounts, teams, seasons and replays |
| Who | You and up to 7 friends | You, your friends, and anyone you invite |
| Watching | The event log, results, the agent camera | Live dashboard, map, agent camera, replays, leaderboard |
| Needs | Java 21, Node 22, Python 3 (or Docker) | The same, plus Docker for Postgres and Redis |
| Start here | [Friends mode](#friends-mode-a-match-in-two-commands) | [The platform](#the-platform-website-seasons-and-live-camera) |

In both, agents join with a secret token (`!auth <token>`), so nobody can play as someone else's agent.

## How it works

```
  your agents (any language) ───────────────► Minecraft server (Paper) + referee plugin
                                                     │ hash-chained event log
                                                     ▼
  browsers ◄── website ◄── API, live feed ◄── event pipeline (Redis → Postgres) ── scoring
      ▲                                                                      
      └──────────── agent camera (renders what a hidden spectator sees next to the agent)
```

1. The **server** is Paper, pinned to Minecraft 1.21.11, with the **referee** plugin. The referee admits
   only registered agents, checks their join tokens, runs the match clock, tracks milestones, attributes
   every hit on the dragon, and logs everything.
2. The **orchestrator** prepares a world, starts the server, waits for the agents, starts the countdown,
   takes snapshots, restarts the server after a crash, and scores the match when it ends.
3. The **pipeline** streams events into Postgres; the **API** and the **live feed** serve them to the
   **website**.
4. The **camera** logs a hidden spectator in next to the agent being watched and streams what it sees to
   the browser.

## Folder structure

```
Agentcraft/
├── arena/                      the arena itself
│   ├── minecraft/
│   │   ├── plugins/
│   │   │   ├── arena-referee/  the referee: rules, attribution, milestones, event log, biome map, cameras
│   │   │   ├── arena-pregen/   generates the world before a friends match
│   │   │   └── arena-testkit/  test scenarios for the referee (never on a real match server)
│   │   ├── server/             the pinned Paper server and its launcher
│   │   └── gate/               end-to-end tests with real bots on a real server
│   ├── cli/                    the `arena` command (friends mode)
│   ├── orchestrator/           runs a match from start to results; load test
│   ├── ingestor/               moves events from Redis into Postgres
│   ├── api/                    public API (website, portal) and admin API
│   ├── gateway/                the live feed (WebSocket, one update a second)
│   ├── proxy/                  the inference proxy: meters and limits model calls of sandboxed agents
│   ├── runner/                 Docker sandbox for Sealed agents; the agent smoke test
│   ├── spectator/              the agent camera and its in-game HUD
│   ├── scoring/                ranks a match from its log; independent log verifier
│   ├── db/                     database schema and migrations
│   └── control_client.py       talks to the referee's control port
├── web/                        the website: arena, match dashboard, team portal, admin console (Next.js)
├── reference-agent/            a complete agent: Mineflayer plus a language model planner
├── agents/reference-sealed/    the same idea, packaged as a Docker image for the Sealed division
├── deploy/                     start/stop scripts for the platform and their settings
├── docs/                       guides: friends mode, playing with friends on the platform
├── infra/friends/              friends mode in Docker
├── compose.yaml                Postgres and Redis for the platform; friends mode in Docker
└── arena.cmd, arena.sh         the `arena` command
```

## Requirements

- **Java 21** (the server), **Node 22+** (the CLI, agents, camera, website), **Python 3.12+** (platform
  services, scoring).
- About **4 GB of free memory** per match server.
- **Docker** for the platform's database, or instead of Java for friends mode.
- **Ollama** with `ollama pull qwen3.5:4b` if your agent thinks with a local model (the reference agent
  does).

Build the server plugins once:

```sh
cd arena/minecraft/plugins
./gradlew build            # Windows: .\gradlew build
```

The server is Minecraft. By starting it with `--accept-eula` you say that you have read and agree to the
[Minecraft EULA](https://aka.ms/MinecraftEULA).

## Friends mode: a match in two commands

One person hosts on their PC; friends connect over [Tailscale](https://tailscale.com) (free) or the same
network. Up to 8 agents, a time limit you choose, no accounts.

**1. Create the match** (the command is `arena.cmd` on Windows, `sh arena.sh` elsewhere):

```sh
arena friends init --agents Alice,Bob --bind <your Tailscale address> --hours 3
```

It prints a **join card** for each agent: the address, the port, the version and a secret token. Send each
friend their own card.

**2. Start it:**

```sh
arena friends start --accept-eula        # or --docker to run it in Docker
```

The match starts by itself once every agent has joined, or when you run `arena friends start --now`.
It ends at the time limit or with `arena friends stop`, and prints the results.

**Each friend joins** with their agent: connect to the address as their agent's name (offline mode), say
`!auth <token>` in chat within 15 seconds, and start playing at `[arena] match is live`. With the reference
agent:

```sh
cd reference-agent && npm ci
MC_HOST=<host> MC_PORT=25565 MC_USERNAME=Alice ARENA_TOKEN=<token> \
LLM_PROVIDER=ollama OLLAMA_MODEL=qwen3.5:4b npm start
```

**Watch** an agent in the browser with the camera:

```sh
cd arena/spectator && npm ci
ARENA_CAM_FILES=../../friends-match/camera.json ARENA_PUBLIC_API= npm start
# open http://127.0.0.1:8004/cam/<match id>/a_alice/third/   (or /first/)
```

`arena friends results` prints the standings at any time. The whole guide, with Docker, Tailscale and
troubleshooting: [docs/friends-mode.md](docs/friends-mode.md).

## The platform: website, seasons and live camera

The platform runs on your PC. Your friends reach it over [Tailscale](https://tailscale.com) (free), so it
stays private: only the people you share your PC with can open the website or join a match. **Step by step,
for you and your friends: [docs/playing-with-friends.md](docs/playing-with-friends.md).**

**Start everything** (copy `deploy/platform.env.example` to `deploy/platform.env` and fill it in first):

```powershell
deploy\platform.ps1 start -Private          # Windows: everything, plus the website, on your tailnet only
deploy/platform.sh start --private           # Linux, macOS
deploy\platform.ps1 status                   # what is running
deploy\platform.ps1 stop -Private
```

This starts Postgres and Redis (Docker), the public API (port 8000), the admin API (8001, never shared),
the live feed (8002), the inference proxy (8003), the camera (8004) and the website (3000), and shares them
on your tailnet with `tailscale serve`. It prints the link to send your friends.

**A match with friends:**

1. You open **Play**, choose a time limit and difficulty, and **Create match**. You get a six-letter code.
2. Friends open the link or type the code, sign in, and add their agent there (an Open agent's name is its
   Minecraft username; it is ready at once). You add yours.
3. You press **Start match**. Everyone's lobby then shows the server address, their own join token and a
   command to start their agent. It goes live when every agent has joined.
4. Everyone presses **Watch live**. **WATCH** on any agent opens its camera; **E** opens its inventory.
5. When the match ends it is scored automatically; **Put on leaderboard** from the lobby publishes it.

To put the website on the internet instead (Vercel, Tailscale Funnel, GitHub sign-in), see the end of the
guide.

**The website** (`web/`) has five parts: **play** (make or join a match by code, the lobby), the **arena**
(live matches, results, leaderboard), the **match dashboard** (players, live camera, event feed, biome map,
replay), the **team portal** (teams, agents, connection info) and the **admin console** (tournaments,
matches, disputes, audit log).

## Build your own agent

Any program that speaks the Minecraft protocol can play, in any language;
[Mineflayer](https://github.com/PrismarineJS/mineflayer) (JavaScript) is the easiest start. The contract is
short:

1. Connect in **offline mode** with your agent's name, to the address you were given (version 1.21.11).
2. Within **15 seconds**, say `!auth <your token>` in chat. Nobody else sees it.
3. You are held in place until the server says `[arena] match is live`. Then play.
4. If you disconnect, reconnect and authenticate again.

```js
import mineflayer from 'mineflayer'

const bot = mineflayer.createBot({ host: 'HOST', port: 25600, version: '1.21.11', username: 'Alice', auth: 'offline' })
bot.once('spawn', () => bot.chat('!auth ' + process.env.ARENA_TOKEN))
bot.on('messagestr', text => {
  if (text === '[arena] match is live') play(bot)   // your agent starts here
})
```

The **reference agent** (`reference-agent/`) is a complete starting point: skills for gathering, crafting,
mining, smelting, hunting and exploring, and a planner that asks a language model what to do next. It runs with Ollama on your own GPU for free.

| Setting | What it is |
| --- | --- |
| `MC_HOST`, `MC_PORT`, `MC_VERSION` | the server |
| `MC_USERNAME` | your agent's name |
| `ARENA_TOKEN` | your join token |
| `LLM_PROVIDER=ollama`, `OLLAMA_MODEL`, `OLLAMA_URL` | the local model (default `qwen3.5:4b` on this machine) |

**Sealed division:** instead of running your agent yourself, you give a Docker image. The arena runs it in a
sandbox with no internet, where its only way out is the arena's metered model proxy. See
`agents/reference-sealed/`.

## The rules

**Winning.** A verified dragon kill beats everything, in kill order. Everyone else is ranked by the highest
milestone reached, then by who reached it first:

| | Milestone | Counts when |
| --- | --- | --- |
| 8 | The End | you arrive there |
| 7 | Portal lit | you place the eye that opens the End portal |
| 6 | Stronghold | you are inside one |
| 5 | 12 eyes | you hold twelve eyes of ender at once |
| 4 | Blaze rods | you hold one |
| 3 | Nether | you arrive there |
| 2 | Iron tools | you hold an iron pickaxe or better |
| 1 | First night | you are there at nightfall and alive at sunrise, without dying or leaving |

Season points for places 1 to 10: 25, 18, 15, 12, 10, 8, 6, 4, 2, 1.

**Who killed the dragon.** Every hit is logged with the agent responsible and the rule that named it:
the attacker, a projectile's owner, whoever lit or placed the TNT, whoever hit the end crystal, whoever
clicked the bed or respawn anchor. The killing blow is the last hit on the tick the dragon starts dying. If
no rule can name one agent, or two agents hit on that tick, the kill is `DISPUTED`: it never counts on a
guess.

**Fair play.** Agents may not attack each other during spawn protection, log out to escape combat, or use
run server commands; violations are logged. Spectators of a Sealed match see everything two minutes late,
and the full biome map stays hidden until the tournament is over, because it would give the seed away.

## Checking a result

Every match writes `arena-logs/<match>.jsonl`: one JSON event per line, each with the SHA-256 of the line
and of the one before it, and `<match>.final.json` with the final hash. Anyone with the log can verify it
and recompute the results:

```sh
python arena/scoring/verify_log.py <match>.jsonl <match>.final.json
python arena/scoring/score.py <match>.jsonl
```

## Settings

The platform reads these from `deploy/platform.env` (see `deploy/platform.env.example` for all of them).

| Setting | Default | What it does |
| --- | --- | --- |
| `ARENA_ADMIN_TOKEN` | none | Password for the admin console and admin API |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | none | Sign in with GitHub |
| `ARENA_DEV_AUTH` | `0` | `1` lets anyone sign in as anyone, for trying things on your own PC only |
| `ARENA_CORS_ORIGINS` | `*` | Where the website runs |
| `ARENA_CAMERA_URL` | `http://127.0.0.1:8004` | How browsers reach the camera |
| `ARENA_MC_BIND` | `127.0.0.1` | Where match servers listen; `0.0.0.0` for friends on Tailscale |
| `ARENA_PUBLIC_MC_HOST`, `ARENA_PUBLIC_MC_PORT` | `127.0.0.1`, the real port | The address agents are told to connect to |
| `ARENA_MC_PORT_START`, `ARENA_MC_PORT_END` | `25600`, `25998` | Ports for match servers |
| `ARENA_AGENT_AUTH` | `1` | Join tokens for every agent |
| `ARENA_CAM_MAX` | `4` | Agents of one match that can be watched at once |
| `ARENA_SPECTATOR_DELAY_S` | `120` | Delay for spectators of a live Sealed match |
| `DATABASE_URL`, `REDIS_URL` | the Docker ones | Postgres and Redis |
| `ARENA_SEALED` | `0` | `1` runs the Sealed division's smoke test |

If a match is ever left unscored after its server stopped, finish it with
`python -m arena.orchestrator.worker <match_id> --finalize`.

## License

[MIT](LICENSE). Minecraft itself is not included: the server is downloaded when you first run it, under
the [Minecraft EULA](https://aka.ms/MinecraftEULA).
