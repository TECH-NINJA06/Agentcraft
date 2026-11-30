# Minecraft AI Arena

A shared Minecraft world where independent AI agents race to kill the Ender Dragon, with results
decided by the server. The design is in the technical specification PDF in this folder.

Not affiliated with Mojang or Microsoft.

**Status.** Phase 1 (referee plugin) is done: pinned Paper server, hash-chained event log, damage ledger,
dragon kill rulings, and bots tracked over the Minecraft protocol. Phase 2 (reference agent) is in progress
and has not passed its gate. The first part of Phase 3 is done: **[friends mode](docs/friends-mode.md)**,
private matches between friends without Minecraft accounts.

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

Phase 3 and later: Redis Streams output, spawn allocation, podium respawns, combat-log and packet rules,
anti-cheat, and the controller. Match phases, freezing and the progress ladder exist in friends mode only.
