import mineflayer from "mineflayer";

const MC_HOST = process.env.ARENA_MC_HOST || "arena-gateway";
const MC_PORT = Number(process.env.ARENA_MC_PORT || 25565);
const MC_VERSION = process.env.ARENA_MC_VERSION || "1.21.11";
const AGENT_NAME = process.env.ARENA_AGENT_NAME || "SealedRefBot";
const OPENAI_BASE_URL = (process.env.OPENAI_BASE_URL || "http://arena-gateway:8003/v1").replace(/\/$/, "");
const OPENAI_API_KEY = process.env.OPENAI_API_KEY || "";
// The planner sends tools; Ollama's llama3 rejects tool calls ("does not support tools"), qwen3.5 takes them.
const MODEL = process.env.ARENA_SEALED_MODEL || "ollama/qwen3.5:4b";
const SKIP_MC = process.env.ARENA_SKIP_MC === "1";
const MAX_STEPS = Number(process.env.ARENA_MAX_STEPS || 0);
const STEP_INTERVAL_MS = Number(process.env.ARENA_STEP_INTERVAL_MS || 5000);
const HOLD_OPEN_S = Number(process.env.ARENA_HOLD_OPEN_S || 0);

const TOOLS = [
  {
    type: "function",
    function: {
      name: "move_forward",
      description: "Walk forward briefly in Minecraft",
      parameters: {
        type: "object",
        properties: { ms: { type: "integer", minimum: 200, maximum: 2000 } },
        required: ["ms"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "jump",
      description: "Jump once in place",
      parameters: { type: "object", properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "report_status",
      description: "Log a short tactical plan",
      parameters: {
        type: "object",
        properties: { plan: { type: "string" } },
        required: ["plan"],
      },
    },
  },
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function askPlanner(stateSummary) {
  const res = await fetch(`${OPENAI_BASE_URL}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${OPENAI_API_KEY}`,
    },
    body: JSON.stringify({
      model: MODEL,
      messages: [
        {
          role: "system",
          content: "You control a Minecraft survival agent. Call one tool per turn or give a concise next step.",
        },
        { role: "user", content: stateSummary },
      ],
      tools: TOOLS,
      tool_choice: "auto",
      max_tokens: 120,
    }),
  });

  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Proxy HTTP ${res.status}: ${text.slice(0, 300)}`);
  }
  return JSON.parse(text);
}

async function executeTool(bot, name, args) {
  if (!bot) {
    console.log(`[tool:dry-run] ${name}(${JSON.stringify(args)})`);
    return;
  }
  if (name === "move_forward") {
    bot.setControlState("forward", true);
    await sleep(Math.min(2000, Math.max(200, Number(args?.ms || 600))));
    bot.setControlState("forward", false);
  } else if (name === "jump") {
    bot.setControlState("jump", true);
    await sleep(250);
    bot.setControlState("jump", false);
  } else if (name === "report_status") {
    console.log(`[plan] ${args?.plan || "scouting"}`);
  }
}

async function runLoop(bot) {
  let step = 0;
  while (MAX_STEPS === 0 || step < MAX_STEPS) {
    step += 1;
    const pos = bot?.entity?.position;
    const summary = bot
      ? `Step ${step}: hp=${bot.health ?? 20} food=${bot.food ?? 20} pos=(${Math.round(pos?.x ?? 0)}, ${Math.round(pos?.y ?? 64)}, ${Math.round(pos?.z ?? 0)})`
      : `Step ${step}: sandbox self-test (no MC world attached)`;

    try {
      const completion = await askPlanner(summary);
      const msg = completion.choices?.[0]?.message || {};
      const calls = msg.tool_calls || [];
      if (calls.length > 0) {
        for (const c of calls) {
          const parsedArgs = JSON.parse(c.function?.arguments || "{}");
          await executeTool(bot, c.function?.name, parsedArgs);
        }
      } else {
        console.log(`[step ${step}] model="${MODEL}" reply="${(msg.content || "").trim()}"`);
      }
    } catch (err) {
      console.error(`[step ${step}] planner error:`, err.message);
    }

    if (MAX_STEPS === 0 || step < MAX_STEPS) {
      await sleep(STEP_INTERVAL_MS);
    }
  }

  if (HOLD_OPEN_S > 0) {
    console.log(`[hold] keeping container alive for ${HOLD_OPEN_S}s for sandbox verification`);
    await sleep(HOLD_OPEN_S * 1000);
  }
}

async function main() {
  console.log(
    `[boot] agent=${AGENT_NAME} mc=${MC_HOST}:${MC_PORT} (${MC_VERSION}) proxy=${OPENAI_BASE_URL} model=${MODEL}`
  );

  if (SKIP_MC) {
    await runLoop(null);
    return;
  }

  for (let attempt = 1; attempt <= 12; attempt++) {
    try {
      const bot = mineflayer.createBot({
        host: MC_HOST,
        port: MC_PORT,
        username: AGENT_NAME,
        version: MC_VERSION,
        auth: "offline",
      });

      await new Promise((resolve, reject) => {
        bot.once("spawn", resolve);
        bot.once("error", reject);
        bot.once("kicked", (reason) => reject(new Error(`Kicked: ${reason}`)));
      });

      console.log(`[mc] ${AGENT_NAME} spawned in world`);
      // Managed matches with join tokens: prove who we are within 15 seconds, or be kicked.
      if (process.env.ARENA_TOKEN) bot.chat(`!auth ${process.env.ARENA_TOKEN}`);
      await runLoop(bot);
      bot.quit();
      return;
    } catch (err) {
      console.error(`[mc] connect attempt ${attempt}/12 failed: ${err.message}`);
      await sleep(3000);
    }
  }
  process.exitCode = 1;
}

main();