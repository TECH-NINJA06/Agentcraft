// Blazes, fought from a small stone box next to the spawner. In the open they shoot from every side at
// once; here they have to come to the doorway.
import { SkillError, Vec3, goals, sleep, type Agent } from "../agent.ts";
import { SCAFFOLD } from "../knowledge.ts";
import { ensureScaffold } from "./gather.ts";
import { findFortress, rest } from "./nether.ts";

const SIDES = [
  new Vec3(1, 0, 0),
  new Vec3(-1, 0, 0),
  new Vec3(0, 0, 1),
  new Vec3(0, 0, -1),
];

/** Somewhere to stand with a view of the spawner, far enough from it to build in peace. */
function vantage(a: Agent, at: Vec3): Vec3 | null {
  const spots: Vec3[] = [];
  for (let dx = -13; dx <= 13; dx++)
    for (let dz = -13; dz <= 13; dz++)
      for (let dy = -4; dy <= 2; dy++) {
        const p = at.offset(dx, dy, dz);
        const d = Math.hypot(dx, dz);
        if (
          d < 7 ||
          d > 13 ||
          !a.solid(p.offset(0, -1, 0)) ||
          !a.isAir(p) ||
          !a.isAir(p.offset(0, 1, 0)) ||
          a.touchesLava(p)
        )
          continue;
        const eye = p.offset(0.5, 1.6, 0.5);
        const middle = at.offset(0.5, 0.5, 0.5);
        const hit = a.bot.world.raycast(
          eye,
          middle.minus(eye).normalize(),
          eye.distanceTo(middle),
        ) as any;
        if (!hit || hit.position?.equals(at)) spots.push(p);
      }
  return (
    spots.sort((p, q) => p.distanceTo(a.pos) - q.distanceTo(a.pos))[0] ?? null
  );
}

/** A box around one block, open only through a doorway towards the spawner. */
class Pillbox {
  private readonly a: Agent;
  private readonly base: Vec3;
  private readonly door: Vec3;

  constructor(a: Agent, at: Vec3) {
    this.a = a;
    this.base = a.pos.floored();
    const d = at.minus(this.base);
    this.door =
      Math.abs(d.x) >= Math.abs(d.z)
        ? new Vec3(Math.sign(d.x) || 1, 0, 0)
        : new Vec3(0, 0, Math.sign(d.z));
  }

  get inside(): boolean {
    const p = this.a.pos.floored();
    return (
      p.x === this.base.x &&
      p.z === this.base.z &&
      Math.abs(this.a.pos.y - this.base.y) < 0.6
    );
  }

  get standing(): boolean {
    return this.walls().every((p) => this.a.solid(p));
  }

  private walls(): Vec3[] {
    const sides = SIDES.filter((s) => !s.equals(this.door));
    return [
      ...sides.flatMap((s) => [
        this.base.plus(s),
        this.base.plus(s).offset(0, 1, 0),
      ]),
      this.base.offset(0, 2, 0),
    ];
  }

  private doorway(): Vec3[] {
    return [
      this.base.plus(this.door),
      this.base.plus(this.door).offset(0, 1, 0),
    ];
  }

  async build(): Promise<boolean> {
    const a = this.a;
    const back = this.base.minus(this.door);
    const roof = this.base.offset(0, 2, 0);
    const supported = (p: Vec3): boolean =>
      [new Vec3(0, -1, 0), ...SIDES, new Vec3(0, 1, 0)].some((f) =>
        a.solid(p.plus(f)),
      );
    for (const s of SIDES) {
      const foot = this.base.plus(s);
      if (!supported(foot)) await a.put(foot.offset(0, -1, 0), SCAFFOLD, true);
    }

    const sealed = (): boolean =>
      this.standing && this.doorway().every((p) => a.solid(p));
    for (let i = 0; i < 6 && !sealed(); i++) {
      a.check();
      // The front first: that is where the fireballs come from.
      for (const p of [...this.doorway(), ...this.walls().slice(0, -1)]) {
        await this.swat();
        await a.put(p, SCAFFOLD, true);
      }
      // The roof hangs on a block on top of the back wall.
      if (!a.solid(roof)) {
        await a.put(back.offset(0, 2, 0), SCAFFOLD, true);
        await a.put(roof, SCAFFOLD, true);
      }
    }
    if (!this.standing) {
      const missing = this.walls()
        .filter((p) => !a.solid(p))
        .map((p) => `${p.minus(this.base)} ${a.name(p)}`);
      a.log(
        `shelter at ${this.base} (agent at ${a.pos}), doorway ${this.door}, missing: ${missing.join(" ")}`,
      );
    }
    return this.standing;
  }

  /** Hits whatever is close enough to be in the way. */
  private async swat(): Promise<void> {
    const a = this.a;
    const e = a
      .entities(["blaze", "wither_skeleton", "magma_cube"], 3)
      .find((e) => a.canSee(e));
    if (!e) return;
    await a.arm();
    a.hit(e);
    await sleep(300);
  }

  /** Shut in, so that blazes lose sight of the agent and come closer. */
  async lure(ms: number): Promise<void> {
    for (const p of this.doorway()) await this.a.put(p, SCAFFOLD, true);
    const end = Date.now() + ms;
    while (Date.now() < end) {
      this.a.check();
      await sleep(100);
    }
  }

  async open(): Promise<void> {
    await this.a.settle();
    for (const p of this.doorway().reverse())
      if (this.a.solid(p) && this.a.name(p) !== "spawner") await this.a.dig(p);
  }

  async heal(): Promise<void> {
    const a = this.a;
    for (let i = 0; i < 4 && this.doorway().some((p) => !a.solid(p)); i++) {
      await this.swat();
      for (const p of this.doorway()) await a.put(p, SCAFFOLD, true);
    }
    const end = Date.now() + 60000;
    while (a.bot.health < 18 && Date.now() < end) {
      a.check();
      if (a.bot.food < 18 && !(await a.eat())) break;
      await sleep(400);
    }
  }

  async back(): Promise<void> {
    if (this.inside) return;
    await this.a.goto(
      new goals.GoalBlock(this.base.x, this.base.y, this.base.z),
      20000,
    );
    await this.a.centre();
  }

  /** Looks out of the doorway: hits what is in reach, blocks what is about to shoot. */
  async hold(ms: number): Promise<void> {
    const a = this.a;
    const bot = a.bot;
    const end = Date.now() + ms;
    let nextSwing = 0;
    let blocking = false;
    const unblock = (): void => {
      if (blocking) bot.deactivateItem();
      blocking = false;
    };
    await a.arm();
    try {
      while (Date.now() < end) {
        a.check();
        if (bot.health < 11 || !this.inside) return;
        const neutral = (name: string): boolean =>
          /piglin/.test(name) && !a.hurtRecently;
        const near = a
          .entities(
            [
              "blaze",
              "wither_skeleton",
              "skeleton",
              "magma_cube",
              "zombified_piglin",
              "piglin",
            ],
            4.5,
          )
          .find((e) => !neutral(e.name!) && a.inReach(e) && a.canSee(e));
        if (near) {
          if (Date.now() >= nextSwing) {
            unblock();
            a.hit(near);
            nextSwing = Date.now() + 640;
          }
        } else {
          const shooter = a.shielded ? a.aboutToShoot() : undefined;
          if (shooter) {
            await bot.lookAt(shooter.position.offset(0, 0.9, 0), true);
            if (!blocking) {
              bot.activateItem(true);
              blocking = true;
            }
          } else unblock();
        }
        await sleep(50);
      }
    } finally {
      unblock();
    }
  }
}

/** Kills blazes at the spawner until there are n rods. */
export async function killBlazes(a: Agent, n: number): Promise<void> {
  if (a.dim !== "the_nether") throw new SkillError("not in the nether");
  const rods = (): number =>
    a.count("blaze_rod") + Math.ceil(a.count("blaze_powder") / 2);
  let box: Pillbox | null = null;
  let quiet = 0;
  let attempts = 0;
  let kills = 0;
  const onDead = (e: any): void => {
    if (e.name === "blaze" && e.position.distanceTo(a.pos) < 8) kills++;
  };
  a.bot.on("entityDead", onDead);
  try {
    while (rods() < n) {
      a.check();
      const spawner = a.memory.place("spawner");
      if (!spawner) {
        a.guarded = false;
        await findFortress(a);
        continue;
      }
      const at = new Vec3(spawner.x, spawner.y, spawner.z);
      if (!box) {
        a.guarded = false;
        if (a.bot.health < 14) await rest(a);
        await ensureScaffold(a, 24).catch((e) => {
          if (!(e instanceof SkillError)) throw e;
          a.check();
        });
        if (a.distanceTo(spawner) > 24)
          await a.travel(at.x, at.z, { near: 20, y: at.y });
        // From here on blazes are not a reason to drop everything: in the open there is no winning.
        a.guarded = true;
        const post = vantage(a, at);
        await a.goto(
          post
            ? new goals.GoalBlock(post.x, post.y, post.z)
            : new goals.GoalNear(at.x, at.y, at.z, 3),
          240000,
        );
        await a.centre();
        const b: Pillbox = new Pillbox(a, at);
        if (await b.build()) {
          box = b;
          a.log("shelter built at the spawner");
        } else if (++attempts > 4)
          throw new SkillError("could not build a shelter at the spawner");
        continue;
      }
      await box.back();
      if (!box.inside || !box.standing) {
        box = null;
        continue;
      }
      if (a.bot.health < 12) await box.heal();
      else await box.lure(3500);
      await box.open();
      const before = kills;
      const seen = a.entities(["blaze"], 24).length;
      await box.hold(3000);
      // They rarely come all the way to the door. In good health, go and get the nearest, then straight back.
      for (let i = 0; i < 2 && a.bot.health >= 15; i++) {
        const prey = a
          .entities(["blaze"], 6)
          .find((e) => a.canSee(e) && Math.abs(e.position.y - a.pos.y) < 3);
        if (!prey) break;
        await a.fight(prey, 4500, 7, true);
        // There is never a calm moment to come back for the rods.
        if (a.entities(["item"], 5).length) await a.collect(5, 2500);
      }
      if (a.bot.health > 13 && a.entities(["item"], 9).length)
        await a.collect(9, 5000);
      a.log(
        `at the door: ${
          a
            .entities(["blaze"], 24)
            .map(
              (e) =>
                e.position.distanceTo(a.pos).toFixed(1) +
                (a.canSee(e) ? " seen" : " hidden"),
            )
            .join(", ") || "nothing"
        }`,
      );
      if (kills > before) a.log(`${kills} blazes killed, ${rods()} rods`);
      quiet = seen || kills > before ? 0 : quiet + 1;
      if (quiet > 14) {
        a.memory.forget("spawner");
        a.giveUpOn(at, 3600000);
        throw new SkillError("no blazes came");
      }
    }
  } finally {
    a.bot.off("entityDead", onDead);
    a.guarded = false;
  }
}
