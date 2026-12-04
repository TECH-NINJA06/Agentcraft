import {
  DragonState,
  FeedEvent,
  LiveAgent,
  MILESTONE_LADDER,
  MatchSnapshot,
  ReplayBundle,
} from "./types";

const LADDER_KEYS: readonly string[] = MILESTONE_LADDER.map((m) => m.key);

const FEED_TYPES = new Set([
  "match.phase",
  "agent.join",
  "agent.leave",
  "agent.death",
  "entity.kill",
  "milestone.reached",
  "dragon.spawn",
  "dragon.crystal_destroyed",
  "dragon.lethal_hit",
  "dragon.death",
  "rule.violation",
  "chat.message",
]);

export interface KeyMoment {
  index: number;
  seq: number;
  tick: number;
  type: string;
  label: string;
  color: string;
}

export function extractKeyMoments(bundle: ReplayBundle): KeyMoment[] {
  const names = new Map(bundle.roster.map((r) => [r.agent_id, r.name]));
  const moments: KeyMoment[] = [];

  bundle.events.forEach((ev, index) => {
    const who = ev.agent_id ? (names.get(ev.agent_id) ?? ev.agent_id) : "";
    if (ev.type === "milestone.reached") {
      moments.push({
        index,
        seq: ev.seq,
        tick: ev.tick,
        type: ev.type,
        label: `${who}: ${String(ev.data.milestone ?? "").replaceAll("_", " ")}`,
        color: "bg-emerald-400",
      });
    } else if (ev.type === "dragon.lethal_hit" || ev.type === "dragon.death") {
      moments.push({
        index,
        seq: ev.seq,
        tick: ev.tick,
        type: ev.type,
        label: `Dragon ${ev.type === "dragon.death" ? "slain" : "lethal hit"} (${who || "check"})`,
        color: "bg-purple-400",
      });
    } else if (ev.type === "agent.death") {
      moments.push({
        index,
        seq: ev.seq,
        tick: ev.tick,
        type: ev.type,
        label: `${who} died`,
        color: "bg-red-400",
      });
    } else if (ev.type === "rule.violation") {
      moments.push({
        index,
        seq: ev.seq,
        tick: ev.tick,
        type: ev.type,
        label: `Violation: ${String(ev.data.rule ?? "")} (${who})`,
        color: "bg-amber-400",
      });
    }
  });

  return moments;
}

export function reduceSnapshotAt(bundle: ReplayBundle, uptoIndex: number): MatchSnapshot {
  const agents = new Map<string, LiveAgent>();
  const ensureAgent = (id: string): LiveAgent => {
    let a = agents.get(id);
    if (!a) {
      a = {
        agent_id: id,
        name: id,
        division: "open",
        model_declared: null,
        online: false,
        pos: null,
        health: 20,
        food: 20,
        xp_level: 0,
        dead: false,
        deaths: 0,
        mobs_killed: 0,
        agents_killed: 0,
        milestones: {},
        highest_milestone: null,
        highest_milestone_tick: null,
        kill_tick: null,
        dragon_damage: 0,
        spawn: null,
        rank: null,
      };
      agents.set(id, a);
    }
    return a;
  };

  for (const r of bundle.roster) {
    const a = ensureAgent(r.agent_id);
    a.name = r.name;
    a.division = r.division;
    a.model_declared = r.model_declared;
    if (r.spawn_x !== null && r.spawn_z !== null) {
      a.spawn = { x: r.spawn_x, z: r.spawn_z, score: r.spawn_score ?? undefined };
    }
  }

  let phase = "REGISTERED";
  let tick = 0;
  let elapsedMs = 0;
  let lastSeq = 0;
  let verifiedKills = 0;
  const disputes: MatchSnapshot["disputes"] = [];
  const feed: FeedEvent[] = [];
  const dragon: DragonState = {
    id: null,
    alive: false,
    health: 200,
    max_health: 200,
    phase: null,
    crystals_destroyed: 0,
    damage_by_agent: {},
  };

  const end = Math.min(Math.max(uptoIndex, 0), bundle.events.length - 1);
  for (let i = 0; i <= end && bundle.events.length > 0; i++) {
    const ev = bundle.events[i];
    lastSeq = ev.seq;
    if (ev.tick > tick) tick = ev.tick;
    const who = ev.agent_id;
    const data = ev.data ?? {};

    switch (ev.type) {
      case "match.phase":
        if (data.phase) phase = String(data.phase);
        break;
      case "match.clock":
        elapsedMs = Number(data.elapsed_ms ?? elapsedMs);
        break;
      case "agent.join":
      case "agent.auth_ok":
        if (who) {
          const a = ensureAgent(who);
          a.online = true;
          if (data.name) a.name = String(data.name);
          if (data.pos) a.pos = data.pos as LiveAgent["pos"];
        }
        break;
      case "agent.leave":
        if (who) ensureAgent(who).online = false;
        break;
      case "agent.spawn_assigned":
        if (who) {
          ensureAgent(who).spawn = {
            x: Number(data.spawn_x ?? 0),
            y: data.spawn_y !== undefined ? Number(data.spawn_y) : undefined,
            z: Number(data.spawn_z ?? 0),
            score: data.spawn_score !== undefined ? Number(data.spawn_score) : undefined,
          };
        }
        break;
      case "agent.telemetry":
        if (who) {
          const a = ensureAgent(who);
          a.online = true;
          if (data.pos) a.pos = data.pos as LiveAgent["pos"];
          a.health = Number(data.health ?? a.health);
          a.food = Number(data.food ?? a.food);
          a.xp_level = Number(data.xp_level ?? a.xp_level);
          a.dead = Boolean(data.dead ?? a.dead);
        }
        break;
      case "agent.death":
        if (who) {
          const a = ensureAgent(who);
          a.deaths += 1;
          a.dead = true;
          a.health = 0;
          if (data.pos) a.pos = data.pos as LiveAgent["pos"];
        }
        break;
      case "agent.respawn":
        if (who) {
          const a = ensureAgent(who);
          a.dead = false;
          a.health = 20;
          if (data.pos) a.pos = data.pos as LiveAgent["pos"];
        }
        break;
      case "entity.kill":
        if (who) {
          const a = ensureAgent(who);
          if (typeof data.victim === "string" && agents.has(data.victim)) {
            a.agents_killed += 1;
          } else {
            a.mobs_killed += 1;
          }
        }
        break;
      case "milestone.reached":
        if (who && typeof data.milestone === "string" && LADDER_KEYS.includes(data.milestone)) {
          const a = ensureAgent(who);
          if (!(data.milestone in a.milestones)) {
            a.milestones[data.milestone] = ev.tick;
          }
          let topKey: string | null = null;
          let topIdx = -1;
          for (const k of Object.keys(a.milestones)) {
            const idx = LADDER_KEYS.indexOf(k);
            if (idx > topIdx) {
              topIdx = idx;
              topKey = k;
            }
          }
          a.highest_milestone = topKey;
          a.highest_milestone_tick = topKey ? a.milestones[topKey] : null;
        }
        break;
      case "dragon.spawn":
        dragon.id = (data.dragon as string) ?? dragon.id;
        dragon.alive = true;
        dragon.health = Number(data.health ?? 200);
        dragon.phase = "CIRCLING";
        break;
      case "dragon.phase":
        dragon.phase = (data.to as string) ?? dragon.phase;
        break;
      case "dragon.crystal_destroyed":
        dragon.crystals_destroyed += 1;
        break;
      case "entity.damage":
        if (data.target === "ender_dragon") {
          const before = Number(data.health_before ?? 0);
          const amount = Number(data.amount ?? 0);
          const after = Number(data.health_after ?? Math.max(0, before - amount));
          const credited = Math.min(amount, Math.max(0, before));
          dragon.alive = after > 0;
          dragon.health = Math.round(after * 100) / 100;
          if (who) {
            const a = ensureAgent(who);
            a.dragon_damage = Math.round((a.dragon_damage + credited) * 100) / 100;
            dragon.damage_by_agent[who] = a.dragon_damage;
          }
        }
        break;
      case "dragon.lethal_hit":
        if (data.status === "VERIFIED" && who) {
          const a = ensureAgent(who);
          if (a.kill_tick === null) a.kill_tick = Number(data.kill_tick ?? ev.tick);
          verifiedKills += 1;
          dragon.alive = false;
          dragon.health = 0;
        } else {
          disputes.push({
            seq: ev.seq,
            kill_tick: Number(data.kill_tick ?? ev.tick),
            reason: String(data.reason ?? ""),
            leading_candidate: who,
          });
        }
        break;
      case "dragon.death":
        dragon.alive = false;
        dragon.health = 0;
        break;
    }

    if (FEED_TYPES.has(ev.type)) {
      feed.push(ev);
    }
  }

  // Provisional ranking matching arena/gateway/state.py
  const sortTuple = (a: LiveAgent): [number, number, number, string] => {
    if (a.kill_tick !== null) return [0, a.kill_tick, 0, a.agent_id];
    if (a.highest_milestone !== null) {
      return [1, -LADDER_KEYS.indexOf(a.highest_milestone), a.highest_milestone_tick ?? 0, a.agent_id];
    }
    return [2, 0, -a.dragon_damage, a.agent_id];
  };

  const ordered = [...agents.values()].sort((a, b) => {
    const ka = sortTuple(a);
    const kb = sortTuple(b);
    for (let i = 0; i < 3; i++) {
      if (ka[i] !== kb[i]) return (ka[i] as number) - (kb[i] as number);
    }
    return ka[3].localeCompare(kb[3]);
  });

  let rank = 0;
  let prevTier = "";
  ordered.forEach((a, idx) => {
    const k = sortTuple(a);
    const tier = `${k[0]}:${k[1]}:${k[2]}`;
    if (tier !== prevTier) {
      rank = idx + 1;
      prevTier = tier;
    }
    a.rank = rank;
  });

  return {
    type: "snapshot",
    match_id: bundle.match_id,
    phase,
    tick,
    elapsed_ms: elapsedMs,
    last_seq: lastSeq,
    verified_kills: verifiedKills,
    dragon,
    agents: ordered,
    disputes,
    feed: feed.slice(-50),
  };
}