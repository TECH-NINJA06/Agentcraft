// Pixel-art pieces for the block-game look. All drawn here as tiny grids: no game assets.
import { MILESTONE_LADDER } from "@/lib/types";

const PALETTE: Record<string, string> = {
  K: "#111114", // outline
  W: "#f4f4f4",
  G: "#a6a6ad",
  L: "#d6d6dc",
  S: "#8d8d94",
  B: "#7a5232", // wood
  Y: "#f2c744", // gold
  O: "#f08a24",
  R: "#e0352b", // redstone red
  d: "#4a1717", // empty heart
  E: "#3fbf6b", // ender green
  C: "#5fe3dc", // diamond
  N: "#1c1c22",
  P: "#9b5de5", // amethyst / portal
  Q: "#d3a6ff",
  M: "#f7e48a", // moon
};

const ICONS: Record<string, string[]> = {
  sword: [
    "..........KK",
    ".........KWK",
    "........KWGK",
    ".......KWGK.",
    "......KWGK..",
    ".KK..KWGK...",
    ".KYKKWGK....",
    "..KYWGK.....",
    "...KYK......",
    "..KBKYK.....",
    ".KBK.KK.....",
    "KBK.........",
    "KK..........",
  ],
  pickaxe: [
    ".KKKKKKKK..",
    "KCCCCCCCCK.",
    ".KK.KBK.KK.",
    "....KBK....",
    "....KBK....",
    "....KBK....",
    "....KBK....",
    "....KBK....",
    ".....K.....",
  ],
  heart: [".KK...KK.", "KRRK.KRRK", "KRWRKRRRK", "KRRRRRRRK", "KRRRRRRRK", ".KRRRRRK.", "..KRRRK..", "...KRK...", "....K...."],
  heartHalf: [".KK...KK.", "KRRK.KddK", "KRWRKdddK", "KRRRRdddK", "KRRRRdddK", ".KRRRddK.", "..KRRdK..", "...KRK...", "....K...."],
  heartEmpty: [".KK...KK.", "KddK.KddK", "KdddKdddK", "KdddddddK", "KdddddddK", ".KdddddK.", "..KdddK..", "...KdK...", "....K...."],
  skull: [".KKKKKKK.", "KWWWWWWWK", "KWKKWKKWK", "KWKKWKKWK", "KWWWKWWWK", ".KWWWWWK.", "..KWKWK..", "..KKKKK.."],
  moon: ["..KKKK..", ".KMMMMK.", "KMMMMK..", "KMMMK...", "KMMMK...", "KMMMMK..", ".KMMMMK.", "..KKKK.."],
  ingot: ["..........", "...KKKKKK.", "..KLLLLLLK", ".KLWWWWLLK", "KLLLLLLLK.", "KGGGGGGK..", ".KKKKKK..."],
  flame: ["...K....", "..KOK...", "..KOOK..", ".KOYOK..", ".KOYYOK.", "KOYYYYOK", "KOYWWYOK", ".KOOOOK.", "..KKKK.."],
  rod: ["......KK", ".....KYK", "....KYK.", "...KYK..", "..KYK...", ".KYK....", "KYK.....", "KK......"],
  eye: ["..KKKK..", ".KEEEEK.", "KEECCEEK", "KECNNCEK", "KECNNCEK", "KEECCEEK", ".KEEEEK.", "..KKKK.."],
  castle: ["K.K.K.K.K", "KSKSKSKSK", "KSSSSSSSK", "KSSKKKSSK", "KSSKNKSSK", "KSSKNKSSK", "KKKKKKKKK"],
  portal: ["KKKKKKKK", "KPPPPPPK", "KPQPPQPK", "KPPQQPPK", "KPQPPQPK", "KPPPPPPK", "KKKKKKKK"],
  dragon: [".KK...KK..", ".KPK.KPK..", "..KNNNNK..", ".KNNNNNNK.", "KNNPNNPNNK", "KNNNNNNNNK", ".KNNNNNNK.", "..KWKKWK.."],
  play: ["K......", "KKK....", "KWWK...", "KWWWKK.", "KWWWWWK", "KWWWKK.", "KWWK...", "KKK....", "K......"],
  trophy: ["KKKKKKKK", "KYYYYYYK", "KYYWYYYK", ".KYYYYK.", "..KYYK..", "...KK...", "..KYYK..", ".KKKKKK."],
};

export const MILESTONE_ICON: Record<string, string> = {
  survived_first_night: "moon",
  iron_tools: "ingot",
  entered_nether: "flame",
  blaze_rods: "rod",
  twelve_eyes: "eye",
  found_stronghold: "castle",
  activated_portal: "portal",
  entered_end: "dragon",
};

export function PixelIcon({ name, size = 16, title, dim = false }: { name: string; size?: number; title?: string; dim?: boolean }) {
  const grid = ICONS[name] ?? ICONS.sword;
  const h = grid.length;
  const w = Math.max(...grid.map((r) => r.length));
  return (
    <svg
      width={size}
      height={(size * h) / w}
      viewBox={`0 0 ${w} ${h}`}
      shapeRendering="crispEdges"
      style={{ imageRendering: "pixelated", opacity: dim ? 0.28 : 1, filter: dim ? "grayscale(1)" : undefined }}
      role="img"
      aria-label={title ?? name}
    >
      {title && <title>{title}</title>}
      {grid.flatMap((row, y) =>
        [...row].map((c, x) => (c === "." ? null : <rect key={`${x},${y}`} x={x} y={y} width={1} height={1} fill={PALETTE[c] ?? c} />))
      )}
    </svg>
  );
}

/** Ten hearts for 20 health points, as a survival game shows them. */
export function Hearts({ health, max = 20, size = 13 }: { health: number; max?: number; size?: number }) {
  const hp = Math.max(0, Math.round(health));
  return (
    <span className="inline-flex gap-[1px]" title={`${health.toFixed(1)} / ${max} health`}>
      {Array.from({ length: max / 2 }, (_, i) => {
        const name = hp >= 2 * i + 2 ? "heart" : hp === 2 * i + 1 ? "heartHalf" : "heartEmpty";
        return <PixelIcon key={i} name={name} size={size} />;
      })}
    </span>
  );
}

/** The milestone ladder as an experience bar: one segment per milestone, the level is how many. */
export function XpBar({ milestones, compact = false }: { milestones: Record<string, number>; compact?: boolean }) {
  const reached = MILESTONE_LADDER.filter((m) => m.key in milestones).length;
  return (
    <div className="flex items-center gap-2">
      <span
        className="font-pixel text-[10px] text-[var(--color-xp)]"
        style={{ textShadow: "2px 2px 0 #000" }}
        title={`${reached} of ${MILESTONE_LADDER.length} milestones`}
      >
        {reached}
      </span>
      <div className="flex h-[10px] border-2 border-black bg-[#1a1a1a]" style={{ width: compact ? 120 : 180 }}>
        {MILESTONE_LADDER.map((m, i) => {
          const on = m.key in milestones;
          return (
            <div
              key={m.key}
              title={`${m.label}${on ? " ✓" : ""}`}
              className="h-full flex-1"
              style={{
                background: on ? "linear-gradient(#b8ff7a, #5cc22c)" : "transparent",
                borderRight: i < MILESTONE_LADDER.length - 1 ? "2px solid #000" : undefined,
              }}
            />
          );
        })}
      </div>
    </div>
  );
}

/** One icon per milestone, the reached ones in colour. */
export function MilestoneIcons({ milestones, size = 16 }: { milestones: Record<string, number>; size?: number }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      {MILESTONE_LADDER.map((m) => (
        <PixelIcon key={m.key} name={MILESTONE_ICON[m.key]} size={size} dim={!(m.key in milestones)} title={m.label} />
      ))}
    </span>
  );
}

const RANK = [
  { bg: "linear-gradient(#ffe27a, #d9a521)", fg: "#3a2700" },
  { bg: "linear-gradient(#f4f4f4, #b9b9c0)", fg: "#26262b" },
  { bg: "linear-gradient(#f2a46b, #b8642c)", fg: "#2e1606" },
];

export function RankBadge({ rank }: { rank: number | null }) {
  const style = rank && rank <= 3 ? RANK[rank - 1] : { bg: "#4a4a52", fg: "#e0e0e0" };
  return (
    <span
      className="inline-flex h-7 w-7 shrink-0 items-center justify-center border-2 border-black font-pixel text-[10px]"
      style={{ background: style.bg, color: style.fg, boxShadow: "inset 2px 2px 0 rgba(255,255,255,.35), inset -2px -2px 0 rgba(0,0,0,.3)", textShadow: "none" }}
    >
      {rank ?? "-"}
    </span>
  );
}

export const AGENT_COLORS = ["#38bdf8", "#f472b6", "#4ade80", "#facc15", "#c084fc", "#fb923c", "#2dd4bf", "#f87171"];

/** A block with the agent's initial, in the colour the map uses for it. */
export function BlockAvatar({ name, index, size = 40 }: { name: string; index: number; size?: number }) {
  const c = AGENT_COLORS[index % AGENT_COLORS.length];
  return (
    <span
      className="inline-flex shrink-0 items-center justify-center border-[3px] border-black font-pixel text-white"
      style={{
        width: size,
        height: size,
        fontSize: Math.round(size * 0.38),
        background: `linear-gradient(135deg, ${c}, ${c}aa)`,
        boxShadow: "inset 3px 3px 0 rgba(255,255,255,.35), inset -3px -3px 0 rgba(0,0,0,.35)",
      }}
    >
      {name.slice(0, 1).toUpperCase()}
    </span>
  );
}
