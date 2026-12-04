// Eyes of ender, the stronghold and the End portal.
import type { Entity } from "prismarine-entity";
import { SkillError, Vec3, goals, sleep, type Agent } from "../agent.ts";
import { craft } from "./craft.ts";
import { ensurePick, ensureScaffold, surface } from "./gather.ts";

export async function craftEyes(a: Agent, n: number): Promise<void> {
  await craft(a, "ender_eye", n);
}

/** Throws an eye and watches which way it goes. */
async function throwEye(
  a: Agent,
): Promise<{ dx: number; dz: number; down: boolean }> {
  const bot = a.bot;
  let eye: Entity | null = null;
  const track: Vec3[] = [];
  const onSpawn = (e: Entity): void => {
    if (e.name === "eye_of_ender") {
      eye = e;
      track.push(e.position.clone());
    }
  };
  const onMove = (e: Entity): void => {
    if (eye && e.id === eye.id) track.push(e.position.clone());
  };
  bot.on("entitySpawn", onSpawn);
  bot.on("entityMoved", onMove);
  const from = a.pos.offset(0, 1.6, 0);
  try {
    await a.hold("ender_eye");
    await bot.look(bot.entity.yaw, 0.6, true);
    await sleep(250);
    bot.activateItem();
    const end = Date.now() + 5000;
    while (Date.now() < end) {
      a.check();
      await sleep(100);
      if (track.length > 12 && !(eye as Entity | null)?.isValid) break;
    }
  } finally {
    bot.off("entitySpawn", onSpawn);
    bot.off("entityMoved", onMove);
    bot.deactivateItem();
  }
  if (track.length < 3) throw new SkillError("the eye was not seen flying");
  const last = track.reduce(
    (m, p) => (p.xzDistanceTo(from) > m.xzDistanceTo(from) ? p : m),
    track[0]!,
  );
  const dx = last.x - from.x;
  const dz = last.z - from.z;
  const d = Math.hypot(dx, dz);
  await a.collect(20, 8000);
  return {
    dx: dx / (d || 1),
    dz: dz / (d || 1),
    down: d < 6 || (d < 14 && last.y < from.y - 1.5),
  };
}

/** Where two sight lines cross, or null if they are close to parallel. */
export function crossing(
  p: { x: number; z: number; dx: number; dz: number },
  q: { x: number; z: number; dx: number; dz: number },
): { x: number; z: number } | null {
  const det = p.dx * q.dz - p.dz * q.dx;
  if (Math.abs(det) < 0.12) return null;
  const rx = q.x - p.x;
  const rz = q.z - p.z;
  const t = (rx * q.dz - rz * q.dx) / det;
  const u = (rx * p.dz - rz * p.dx) / det;
  if (t < 0 || t > 6000 || u < 0 || u > 6000) return null;
  return { x: p.x + p.dx * t, z: p.z + p.dz * t };
}

function frames(a: Agent): Vec3[] {
  return a.find(["end_portal_frame"], 176, 12);
}

/** Follows eyes of ender until the portal room is in sight. */
export async function findStronghold(a: Agent): Promise<void> {
  if (a.dim !== "overworld")
    throw new SkillError("strongholds are in the overworld");
  if (rememberRoom(a)) return;
  const eyes = a.memory.data.eyes;
  for (let i = 0; i < 12; i++) {
    a.check();
    if (!a.has("ender_eye", 2))
      throw new SkillError("too few eyes of ender left");
    await surface(a);
    if (rememberRoom(a)) return;
    const seen = { x: a.pos.x, z: a.pos.z, ...(await throwEye(a)) };
    a.log(
      `the eye flew towards ${seen.dx.toFixed(2)}, ${seen.dz.toFixed(2)}${seen.down ? " and down" : ""}`,
    );
    const previous = eyes.at(-1);
    eyes.push({ x: seen.x, z: seen.z, dx: seen.dx, dz: seen.dz });
    a.memory.save();
    const stop = (): boolean => frames(a).length > 0;
    if (seen.down) {
      const cx = a.pos.x;
      const cz = a.pos.z;
      for (const [ox, oz] of [
        [80, 0],
        [0, 80],
        [-80, 0],
        [0, -80],
      ] as const) {
        if (rememberRoom(a)) return;
        await a
          .travel(cx + ox, cz + oz, { near: 16, ms: 180000, stopIf: stop })
          .catch((e) => {
            if (!(e instanceof SkillError)) throw e;
            a.check();
          });
      }
      if (rememberRoom(a)) return;
      await ensureScaffold(a, 32);
      await a.goto(new goals.GoalY(0), 180000).catch((e) => {
        if (!(e instanceof SkillError)) throw e;
        a.check();
      });
      if (rememberRoom(a)) return;
      await a.explore(64);
      if (rememberRoom(a)) return;
      continue;
    }
    const meet = previous ? crossing(previous, seen) : null;
    if (meet) {
      a.log(
        `stronghold estimated at ${Math.round(meet.x)}, ${Math.round(meet.z)}`,
      );
      a.memory.remember("stronghold", a.dim, { x: meet.x, y: 30, z: meet.z });
      const far = Math.hypot(meet.x - a.pos.x, meet.z - a.pos.z);
      // Estimates from close sight lines are rough: go most of the way and look again.
      const part = far > 300 ? 0.75 : 1;
      await a
        .travel(
          a.pos.x + (meet.x - a.pos.x) * part,
          a.pos.z + (meet.z - a.pos.z) * part,
          { near: 16, ms: 1800000, stopIf: stop },
        )
        .catch((e) => {
          if (!(e instanceof SkillError)) throw e;
          a.check();
        });
    } else {
      // A step to the side, as well as forward, gives the next throw a different angle.
      const side = previous ? 0.4 : 0.8;
      await a
        .travel(
          a.pos.x + (seen.dx - seen.dz * side) * 240,
          a.pos.z + (seen.dz + seen.dx * side) * 240,
          { near: 24, ms: 900000, stopIf: stop },
        )
        .catch((e) => {
          if (!(e instanceof SkillError)) throw e;
          a.check();
        });
    }
    if (rememberRoom(a)) return;
  }
  throw new SkillError("the stronghold was not found");
}

function rememberRoom(a: Agent): boolean {
  const f = frames(a);
  if (!f.length) return false;
  const x = Math.round(f.reduce((s, p) => s + p.x, 0) / f.length);
  const z = Math.round(f.reduce((s, p) => s + p.z, 0) / f.length);
  if (!a.memory.place("portal_room"))
    a.log(
      `portal room in sight at ${x}, ${f[0]!.y}, ${z} (${f.length} frames)`,
    );
  a.memory.remember("portal_room", a.dim, { x, y: f[0]!.y, z });
  return true;
}

const hasEye = (a: Agent, p: Vec3): boolean =>
  String(a.block(p)?.getProperties().eye) === "true";

/** Digs to the portal room, fills the frames and opens the portal. */
export async function activatePortal(a: Agent): Promise<void> {
  const room = a.memory.place("portal_room");
  if (!room || a.dim !== "overworld")
    throw new SkillError("the portal room is not known");
  await ensurePick(a, "stone_pickaxe");
  await ensureScaffold(a, 32);
  if (a.distanceTo(room) > 48)
    await a.travel(room.x, room.z, { near: 32, ms: 900000 });
  const there = (): boolean =>
    a.distanceTo(room) <= 12 && Math.abs(a.pos.y - room.y) < 8;
  for (let i = 0; i < 6 && !there(); i++) {
    try {
      await a.goto(new goals.GoalNear(room.x, room.y + 1, room.z, 6), 240000);
    } catch (e) {
      if (!(e instanceof SkillError)) throw e;
      a.check();
      a.log(`not at the portal room yet: ${e.message}`);
      await a.explore(16);
    }
  }
  const spawner = a.find(['spawner'], 12, 1)[0]
  if (spawner) await a.breakBlock(spawner, 20000).catch(() => {})

  const fellIn = (): boolean => (a.dim as string) === "the_end";
  for (let pass = 0; pass < 6; pass++) {
    if (fellIn()) return;
    const all = frames(a);
    const open = all.filter((p) => !hasEye(a, p));
    if (a.find(["end_portal"], 16, 1).length) return;
    if (all.length === 12 && !open.length) break;
    if (a.count("ender_eye") === 0)
      throw new SkillError(`${open.length} eyes short`);
    for (const p of open) {
      if (!a.has("ender_eye") || fellIn()) break;
      try {
        if (!a.reachable(p, 4))
          await a.goto(new goals.GoalNear(p.x, p.y + 1, p.z, 2), 40000);
        await a.hold("ender_eye");
        await a.use(p);
        await sleep(350);
      } catch (e) {
        if (!(e instanceof SkillError)) throw e;
        a.check();
      }
    }
  }
  await sleep(1000);
  if (fellIn()) return;
  if (!a.find(["end_portal"], 16, 1).length)
    throw new SkillError("the portal did not open");
  a.log("the End portal is open");
}

/** Jumps into an open End portal. */
export async function enterEnd(a: Agent): Promise<void> {
  if (a.dim === "the_end") return;
  const room = a.memory.place("portal_room");
  if (room && a.distanceTo(room) > 10)
    await a.goto(new goals.GoalNear(room.x, room.y + 1, room.z, 5), 240000);
  const cells = a.find(["end_portal"], 32, 9);
  if (!cells.length) throw new SkillError("no open End portal");
  const middle = cells
    .reduce((s, p) => s.plus(p), new Vec3(0, 0, 0))
    .scaled(1 / cells.length);
  // Get up on a frame, then walk into the middle.
  const rim = a.find(["end_portal_frame"], 24, 12)[0];
  if (rim) await a.goto(new goals.GoalNear(rim.x, rim.y + 1, rim.z, 1), 40000);
  const end = Date.now() + 15000;
  while (a.dim === "overworld" && Date.now() < end) {
    a.check();
    await a.bot.lookAt(middle.offset(0.5, 1, 0.5), true);
    a.bot.setControlState("forward", true);
    a.bot.setControlState("jump", true);
    await sleep(50);
  }
  a.bot.clearControlStates();
  if ((a.dim as string) !== "the_end")
    throw new SkillError("did not fall into the portal");
  await sleep(1500);
  await a.arrived();
  a.log("in the End");
}
