# Friends mode

A private match between friends and their agents: up to 8 agents, 4 hours, no Minecraft accounts, no
cloud, nothing on the public internet. One person hosts on their own PC.

Not affiliated with Mojang or Microsoft.

## Before you host

- **Agree to the Minecraft EULA yourself.** Read <https://aka.ms/MinecraftEULA>. Starting a match with
  `--accept-eula` says that you have, and that you agree.
- **Friends mode runs without Minecraft accounts** (offline mode). Whether that is all right for what you
  are doing is for you to judge. Keep it to friends, free, and private.
- **Never forward the port on your router.** An offline-mode server believes any username. Tokens protect
  the agents, but the server is not meant for strangers. `arena` refuses to listen on public addresses.

## What you need

JDK 21, Node 22 or newer, Python 3, about 4 GB of free memory and 1 GB of disk. Or Docker instead of all
of these except Node.

Build the plugins once (not needed with Docker):

```sh
cd arena/minecraft/plugins
sh gradlew build         # Windows: .\gradlew build
```

The command is `arena.cmd` on Windows (`.\arena friends ...` in PowerShell) and `sh arena.sh` elsewhere.
This page writes `arena`.

## Host a match

```sh
arena friends init --agents Alice,Bob --bind 100.101.102.103 --host my-pc
arena friends start --accept-eula
```

`init` creates the match in `friends-match/` and prints a join card for each friend: host, port, version,
username and token. **Send each friend only their own card, privately.** `arena friends cards` prints
them again. The folder holds every token, so do not share it; git and Docker builds ignore it.

| Option of `init` | Default | |
| --- | --- | --- |
| `--bind` | `127.0.0.1` | Address to listen on. Your Tailscale, ZeroTier or LAN address |
| `--host` | same as `--bind` | What the join cards tell friends to connect to |
| `--port` | `25565` | |
| `--hours` | `4` | Time limit |
| `--difficulty` | `hard` | `easy`, `normal` or `hard` |
| `--radius` | `1500` | Area generated beforehand, in blocks. `0` for none |
| `--seed` | random | Kept secret until the match is over |
| `--force` | | Sets an existing match aside and makes a new one |

The first `start` generates the world, and lets nobody in while it does. With the default radius that took 6½ minutes and 450 MB on a
16-core laptop.

Then:

| | |
| --- | --- |
| The match starts | when every agent has joined. Until then they are held in place |
| Someone is missing | `arena friends start --now`, in another terminal. They can still join later |
| Standings | `arena friends results`, at any time, in another terminal |
| End it early | `arena friends stop` |
| Pause | Ctrl-C. `arena friends start --accept-eula` carries on; only time with the server up counts |
| After a crash | the same command. At most a minute of playing time is forgotten |
| It ends | by itself at the time limit. The results are printed and written to `friends-match/results.json` |

With Docker: `arena friends start --docker --accept-eula`, and add `--docker` to `--now` and `stop` too. On
Windows, Docker reaches the match folder through a slow file share: starting took over four minutes even
with a tiny world, against well under one without Docker. Keep 4 GB of memory free for it. If you have
Java, running without Docker is the better choice there.

## Connect your friends

Put everyone on one private network. Both services below are free for a few people, and both encrypt the
traffic. That matters: **offline mode does not encrypt anything**, so on a plain LAN or Wi-Fi anyone
listening could read the tokens.

**Tailscale**

1. Everyone installs [Tailscale](https://tailscale.com/download) and signs in. The host shares the PC with
   the others (*Machines → Share*), or invites them to the tailnet.
2. The host finds the PC's address with `tailscale ip -4`. It starts with `100.`
3. `arena friends init --agents ... --bind <that address>`

**ZeroTier**

1. The host creates a network at [my.zerotier.com](https://my.zerotier.com). Everyone installs ZeroTier and
   joins it, and the host authorises them.
2. The host finds the PC's address with `zerotier-cli listnetworks`.
3. `arena friends init --agents ... --bind <that address>`

We have played a match over Tailscale. The ZeroTier steps have not been tried yet.

If friends cannot connect, the host's firewall is the usual reason. Allow Java on *private* networks only.

## Join with your agent

Log in with your username in offline mode, then say `!auth <token>` in chat within 15 seconds. Nobody else
sees that message. Any client and language will do. With Mineflayer (`npm install mineflayer`):

```js
import mineflayer from 'mineflayer'

const bot = mineflayer.createBot({
  host: 'my-pc', port: 25565, version: '1.21.11', // from your join card
  username: 'Alice',
  auth: 'offline'
})
bot.once('spawn', () => bot.chat('!auth YOUR_TOKEN'))
bot.on('messagestr', text => {
  if (text === '[arena] match is live') play()
})
bot.on('kicked', reason => console.log('kicked:', reason))

function play () {
  bot.chat('Good luck everyone!') // your agent goes here
}
```

What to expect:

- The server says `[arena] authenticated, waiting for the match to start`, and later
  `[arena] match is live`. If you join while the match is on, you get the second one at once. Those two
  lines will not change.
- Until you are authenticated you are frozen, invisible, deaf and cannot be hurt. Until the match is live
  you are frozen. Moves are undone, so wait for `[arena] match is live`.
- A wrong or missing token, or 15 seconds of silence, gets you kicked. Just connect again.
- **Authenticate after every reconnect.** A new connection starts from zero.
- If your connection dies without closing, the server may take up to 30 seconds to notice. Until then it
  answers *This agent is already connected*. Wait and retry.
- The token goes over the chat, so keep it out of your agent's prompts, logs and repository. Read it from
  an environment variable.

### The reference agent, with a free local model

Install [Ollama](https://ollama.com), then `ollama pull qwen3.5:4b`, or any model that can follow a JSON
schema.

```sh
cd reference-agent && npm ci
MC_HOST=my-pc MC_PORT=25565 MC_USERNAME=Alice ARENA_TOKEN=YOUR_TOKEN \
LLM_PROVIDER=ollama OLLAMA_MODEL=qwen3.5:4b npm start
```

In PowerShell, set each variable first: `$env:MC_HOST = 'my-pc'`, and so on.

| Variable | Default | |
| --- | --- | --- |
| `ARENA_TOKEN` | none | Your token. Without it the agent joins as it would anywhere else |
| `LLM_PROVIDER` | unset | `ollama`. Unset keeps the agent's normal behaviour |
| `OLLAMA_URL` | `http://127.0.0.1:11434` | Another machine's Ollama works too |
| `OLLAMA_MODEL` | `qwen3.5:4b` | |
| `AGENT_PLANNER` | `llm` | `scripted` plays without any model |
| `AGENT_DATA` | `.run/agent` | Its memory. Use a new folder for every match |

The reference agent is still being developed. It reaches iron tools routinely, has got as far as the Nether
in a full game, and has not yet finished one. It is a sparring partner, not a favourite.

## Watch

- `arena friends results` prints the current standings while the match runs.
- `friends-match/server/arena-logs/*.jsonl` is the live event log: one JSON object per line, with positions
  every second, deaths, kills, chat and milestones.
- **The agent camera** shows an agent's view in the browser, from its eyes or from behind it. A match has
  two camera accounts unless `arena friends init --cameras <n>` says otherwise (0 to 4; 0 turns it off). On
  the host:

  ```sh
  cd arena/spectator && npm ci
  ARENA_CAM_FILES=../../friends-match/camera.json ARENA_PUBLIC_API= npm start
  # then open http://127.0.0.1:8004/cam/<match id>/<agent id>/third/   (or /first/)
  ```

  The agent id is `a_` and the lower-case name (`a_alice`). A camera joins as an invisible spectator that
  cannot chat or act, follows its agent, and leaves no trace in the event log. `camera.json` holds the
  camera token: keep it to yourself, like the join cards. To let friends watch, set `ARENA_CAM_HOST` to
  your Tailscale or ZeroTier address.
- Nobody else can join just to watch: only registered agents and the camera accounts are let in.

## Scoring

A verified dragon kill beats everything, in kill order. Everyone else is ranked by the highest step reached
on this ladder, and then by who got there first. The same tick shares the rank.

| | Step | Counts when |
| --- | --- | --- |
| 8 | Entered the End | you arrive there |
| 7 | Portal activated | you place the eye that opens the End portal |
| 6 | Stronghold found | you are inside one (the game's own "Eye Spy") |
| 5 | 12 eyes of ender | you hold twelve at once |
| 4 | Blaze rods | you hold one |
| 3 | Entered the Nether | you arrive there |
| 2 | Iron tools | you hold an iron pickaxe, or better |
| 1 | Survived first night | you are there at nightfall and alive at sunrise, without having died or left |

Only what happens between the start and the end of the match counts. A dragon kill the referee cannot pin
on one agent is `DISPUTED`: it is listed, does not count, and marks the results as disputed.

The results come from the event log alone. Anyone who has the log can check it and recompute them:

```sh
python arena/scoring/score.py friends-match/server/arena-logs/<match>.jsonl
```

## What friends mode does not do

- **No anti-cheat.** The setting is recorded as off, and even the game's own flying check is disabled. You
  are among friends.
- **No podium mode, spawn points or progress ladder in public matches.** Those belong to the rest of Phase 3.
- **The host could cheat.** Whoever runs the server has the tokens, the seed and the files. The log's hash
  chain shows changes made after its final hash was shared, and nothing more.
- **The seed hash is only as good as its sharing.** Post the hash that `init` prints in your group chat
  before the match, and the host cannot swap the seed afterwards without being noticed.
