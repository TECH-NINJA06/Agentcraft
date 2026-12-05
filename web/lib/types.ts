export const MILESTONE_LADDER = [
  { key: "survived_first_night", label: "First Night" },
  { key: "iron_tools", label: "Iron Tools" },
  { key: "entered_nether", label: "Nether" },
  { key: "blaze_rods", label: "Blaze Rods" },
  { key: "twelve_eyes", label: "12 Eyes" },
  { key: "found_stronghold", label: "Stronghold" },
  { key: "activated_portal", label: "Portal Lit" },
  { key: "entered_end", label: "The End" },
] as const;

export interface AgentPos {
  world?: string;
  dim?: string;
  x: number;
  y: number;
  z: number;
}

export interface LiveAgent {
  agent_id: string;
  name: string;
  division: string;
  model_declared: string | null;
  online: boolean;
  pos: AgentPos | null;
  health: number;
  food: number;
  xp_level: number;
  dead: boolean;
  deaths: number;
  mobs_killed: number;
  agents_killed: number;
  milestones: Record<string, number>;
  highest_milestone: string | null;
  highest_milestone_tick: number | null;
  kill_tick: number | null;
  dragon_damage: number;
  spawn: { x: number; y?: number; z: number; score?: number } | null;
  rank: number | null;
}

export interface DragonState {
  id: string | null;
  alive: boolean;
  health: number;
  max_health: number;
  phase: string | null;
  crystals_destroyed: number;
  damage_by_agent: Record<string, number>;
}

export interface FeedEvent {
  seq: number;
  tick: number;
  ts: string;
  type: string;
  agent_id: string | null;
  data: Record<string, unknown>;
}

export interface MatchSnapshot {
  type: "snapshot";
  match_id: string;
  phase: string;
  tick: number;
  elapsed_ms: number;
  last_seq: number;
  verified_kills: number;
  dragon: DragonState;
  agents: LiveAgent[];
  disputes: Array<{
    seq: number;
    kill_tick: number;
    reason: string;
    leading_candidate: string | null;
  }>;
  feed: FeedEvent[];
}

export interface MatchSummary {
  id: string;
  tournament_id: string | null;
  tournament_name: string | null;
  state: string;
  started_at: string | null;
  ended_at: string | null;
  agent_count: number;
}

export interface LeaderboardRow {
  agent_id: string;
  name: string;
  division: string;
  team_name: string;
  points: number;
  matches_played: number;
  wins: number;
}

export interface ReplayRosterEntry {
  agent_id: string;
  name: string;
  division: string;
  model_declared: string | null;
  spawn_x: number | null;
  spawn_z: number | null;
  spawn_score: number | null;
}

export interface ReplayBundle {
  match_id: string;
  state: string;
  total_events: number;
  roster: ReplayRosterEntry[];
  events: FeedEvent[];
}

export interface MatchProof {
  match_id: string;
  state: string;
  verified: boolean;
  chain_valid: boolean;
  hashes_match: boolean;
  events_match: boolean;
  jsonl_available: boolean;
  final_json_available: boolean;
  jsonl_events: number | null;
  db_events: number;
  computed_hash: string | null;
  db_final_hash: string | null;
  published_final_hash: string | null;
  error: string | null;
  cli_verify_cmd: string;
  attestation_sha256?: string | null;
  attestation?: {
    attested_at: string;
    sandbox: NonNullable<AgentAttestation["sandbox"]>;
    containers: AgentAttestation[];
  } | null;
}

export interface AgentInspection {
  match_id: string;
  agent: ReplayRosterEntry;
  result: Record<string, unknown> | null;
  milestones: Array<{
    milestone: string;
    tick: number;
    ts: string;
    seq: number;
  }>;
  dragon_hits: Array<{
    seq: number;
    tick: number;
    amount: number;
    health_before: number;
    health_after: number;
    source?: string;
  }>;
  violations: Array<{
    seq: number;
    tick: number;
    ts: string;
    rule: string;
    detail: Record<string, unknown>;
  }>;
  combat: FeedEvent[];
  usage?: AgentInferenceUsage;
  attestation?: AgentAttestation | null;
  anticheat_summary?: AntiCheatSummary;
}

export interface PortalUser {
  id: string;
  email: string | null;
  github_id: string | null;
}

export interface PortalTeam {
  id: string;
  name: string;
  owner_id: string;
}

export interface PortalAgent {
  id: string;
  team_id: string;
  team_name: string;
  name: string;
  division: "open" | "sealed";
  mc_uuid: string | null;
  model_declared: string | null;
  image_ref: string | null;
  status: string | null;
  verify_report?: AgentVerifyReport | null;
}

/** What the 60-second smoke test behind "Verify" found (Sealed agents). */
export interface AgentVerifyReport {
  passed: boolean;
  platform_error?: boolean;
  reason: string;
  image_digest?: string | null;
  checks?: Array<{ name: string; ok: boolean; detail: string }>;
  log_tail?: string[];
  finished_at?: string | null;
}

export interface PortalMatch {
  id: string;
  state: string;
  tournament_id: string | null;
  tournament_name: string | null;
  version: string | null;
  started_at: string | null;
  ended_at: string | null;
}

export interface PortalMeResponse {
  user: PortalUser;
  teams: PortalTeam[];
  agents: PortalAgent[];
  matches: PortalMatch[];
}

export interface TournamentSummary {
  id: string;
  name: string;
  version: string;
  seed_hash: string;
  starts_at: string | null;
  season?: string | null;
}

export interface MatchConnectionInfo {
  match_id: string;
  state: string;
  tournament_name: string | null;
  seed_hash: string | null;
  live: boolean;
  host: string;
  port: number;
  version: string;
  spawn: { x: number | null; z: number | null };
  auth?: { command: string; timeout_s: number };
  agents: Array<{
    agent_id: string;
    mc_username: string;
    division: string;
    mc_uuid: string | null;
    spawn_x: number | null;
    spawn_z: number | null;
    /** Say "!auth <join_token>" within auth.timeout_s of joining. Null when the match has no tokens. */
    join_token: string | null;
    mineflayer_config: {
      host: string;
      port: number;
      version: string;
      username: string;
      auth: string;
    };
  }>;
}

export interface AdminRosterResponse {
  teams: PortalTeam[];
  agents: PortalAgent[];
}

export interface AdminJob {
  match_id: string;
  host: string;
  mc_port: number;
  control_port: number;
  online_mode: boolean;
  difficulty: string;
  countdown_seconds: number;
  wait_for_agents_s: number;
  status: string;
  started_at: string;
  ended_at: string | null;
  error: string | null;
  done: boolean;
}

export interface AdminLogsResponse {
  match_id: string;
  exists: boolean;
  lines: string[];
}

export interface AdminDispute {
  id: number;
  match_id: string;
  opened_by: string | null;
  reason: string;
  status: string;
  resolution: string | null;
  created_at: string | null;
}

export interface AdminAuditEntry {
  id: number;
  actor: string;
  action: string;
  target: string;
  ts?: string;
  created_at?: string;
}

export interface AgentInferenceUsage {
  requests: number;
  tokens_in: number;
  tokens_out: number;
  cost_usd: number;
  avg_latency_ms: number;
  providers: string[];
  models: string[];
}

export interface AgentAttestation {
  agent_id: string;
  agent_name: string;
  container_name: string;
  container_id: string;
  image_ref: string;
  image_digest: string;
  budget_usd: number;
  rpm_limit: number;
  attested_at?: string;
  manifest_sha256?: string | null;
  sandbox?: {
    network_mode: string;
    egress_blocked: boolean;
    read_only_rootfs: boolean;
    cpus: string;
    memory: string;
    pids_limit: number;
  };
}

export interface AntiCheatSummary {
  total_flags: number;
  checks: Array<{
    check: string;
    flags: number;
    max_vl: number;
    setbacks: number;
  }>;
}
/** GET /v1/matches/{id}/map/meta. "version" changes whenever the image does (null: nothing explored yet). */
export interface MapLayer {
  radius: number;
  step: number;
  size: number;
  version: string | null;
}

export interface MapMeta {
  match_id: string;
  available: boolean;
  mode: "full" | "explored";
  delay_s: number;
  dimensions: Partial<Record<"overworld" | "nether" | "the_end", MapLayer>>;
}

/** GET /v1/matches/{id}/camera */
export interface CameraAvailability {
  available: boolean;
  reason: "sealed" | "not_running" | null;
  url: string | null;
}

/** A match someone hosts for friends, joined with its code (/play/<code>). */
export interface RoomAgent {
  agent_id: string;
  name: string;
  division: "open" | "sealed";
  model_declared: string | null;
  team_name: string;
  owner_name: string | null;
  is_mine: boolean;
}

export interface Room {
  code: string;
  match_id: string;
  name: string;
  state: string;
  host: string | null;
  is_host: boolean;
  hours: number | null;
  difficulty: "easy" | "normal" | "hard";
  max_agents: number;
  /** Agents can still be added or taken out. */
  open: boolean;
  /** The host pressed Start and the server is booting; agents can join it. */
  starting: boolean;
  live: boolean;
  over: boolean;
  agents: RoomAgent[];
}

export interface RoomSummary {
  join_code: string;
  match_id: string;
  state: string;
  name: string;
  is_host: boolean;
}
