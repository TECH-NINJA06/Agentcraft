CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT UNIQUE,
    github_id TEXT UNIQUE NOT NULL,
    display_name TEXT, -- GitHub username, shown on the website
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS teams (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    owner_id TEXT NOT NULL REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS agents (
    id TEXT PRIMARY KEY,
    team_id TEXT NOT NULL REFERENCES teams(id),
    name TEXT NOT NULL,
    division TEXT NOT NULL CHECK (division IN ('open', 'sealed')),
    mc_uuid UUID UNIQUE,
    image_ref TEXT,
    model_declared TEXT,
    -- registered -> verifying (smoke test queued) -> verified | failed
    status TEXT NOT NULL DEFAULT 'registered',
    verify_requested_at TIMESTAMPTZ,
    verify_report JSONB
);

CREATE TABLE IF NOT EXISTS tournaments (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    version TEXT NOT NULL,
    seed_hash TEXT NOT NULL,
    seed TEXT,
    rules_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    starts_at TIMESTAMPTZ,
    max_duration INTERVAL NOT NULL DEFAULT INTERVAL '72 hours',
    season TEXT
);

CREATE TABLE IF NOT EXISTS matches (
    id TEXT PRIMARY KEY,
    tournament_id TEXT REFERENCES tournaments(id),
    state TEXT NOT NULL DEFAULT 'REGISTERED',
    started_at TIMESTAMPTZ,
    ended_at TIMESTAMPTZ,
    final_log_hash TEXT,
    host_user_id TEXT, -- hosted matches: who made it on the website
    join_code TEXT     -- and the code friends join it with
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_matches_join_code ON matches (join_code) WHERE join_code IS NOT NULL;

CREATE TABLE IF NOT EXISTS match_agents (
    match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
    agent_id TEXT NOT NULL REFERENCES agents(id),
    spawn_x INT,
    spawn_z INT,
    spawn_score DOUBLE PRECISION,
    final_rank INT,
    join_token TEXT, -- "!auth <token>" after joining; shown only to the agent's owner
    PRIMARY KEY (match_id, agent_id)
);

CREATE TABLE IF NOT EXISTS events (
    match_id TEXT NOT NULL,
    seq BIGINT NOT NULL,
    tick INT NOT NULL,
    ts TIMESTAMPTZ NOT NULL,
    type TEXT NOT NULL,
    agent_id TEXT,
    data JSONB NOT NULL,
    hash TEXT NOT NULL,
    PRIMARY KEY (match_id, seq)
) PARTITION BY LIST (match_id);

CREATE INDEX IF NOT EXISTS idx_events_match_type ON events (match_id, type);
CREATE INDEX IF NOT EXISTS idx_events_match_agent ON events (match_id, agent_id);

CREATE TABLE IF NOT EXISTS damage_ledger (
    id BIGSERIAL PRIMARY KEY,
    match_id TEXT NOT NULL,
    seq BIGINT NOT NULL,
    tick INT NOT NULL,
    target TEXT NOT NULL,
    amount DOUBLE PRECISION NOT NULL,
    direct_type TEXT,
    causing_agent_id TEXT,
    UNIQUE (match_id, seq)
);

CREATE TABLE IF NOT EXISTS milestones (
    match_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    milestone TEXT NOT NULL,
    tick INT NOT NULL,
    ts TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (match_id, agent_id, milestone)
);

CREATE TABLE IF NOT EXISTS results (
    match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
    agent_id TEXT NOT NULL,
    rank INT,
    basis TEXT NOT NULL,
    kill_tick INT,
    dragon_damage DOUBLE PRECISION NOT NULL DEFAULT 0,
    season_points INT NOT NULL DEFAULT 0,
    stats_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    PRIMARY KEY (match_id, agent_id)
);

CREATE TABLE IF NOT EXISTS disputes (
    id BIGSERIAL PRIMARY KEY,
    match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
    opened_by TEXT NOT NULL,
    reason TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open',
    resolution TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS inference_usage (
    id BIGSERIAL PRIMARY KEY,
    match_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    tokens_in INT NOT NULL DEFAULT 0,
    tokens_out INT NOT NULL DEFAULT 0,
    cost_usd NUMERIC(12, 6) NOT NULL DEFAULT 0,
    model TEXT,
    latency_ms INT,
    ts TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_inference_usage_match ON inference_usage (match_id, agent_id);

-- Login sessions: random tokens, stored hashed. A user's id is not a secret and must not be one.
CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions (user_id);

CREATE TABLE IF NOT EXISTS audit_log (
    id BIGSERIAL PRIMARY KEY,
    actor TEXT NOT NULL,
    action TEXT NOT NULL,
    target TEXT NOT NULL,
    ts TIMESTAMPTZ NOT NULL DEFAULT NOW()
);