"""Bring an existing database up to date with schema.sql.

schema.sql only runs when Postgres creates a fresh data volume. Every statement here is idempotent and
is applied on API startup, so databases made before a change get it too.

    python -m arena.db.migrate
"""

import asyncio

from sqlalchemy import text

from arena.db.database import engine

MIGRATIONS = [
    # Hosted matches: a player makes one and friends join it with a short code.
    "ALTER TABLE matches ADD COLUMN IF NOT EXISTS host_user_id TEXT",
    "ALTER TABLE matches ADD COLUMN IF NOT EXISTS join_code TEXT",
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_matches_join_code ON matches (join_code) WHERE join_code IS NOT NULL",
    # What people are called on the website (their GitHub username).
    "ALTER TABLE users ADD COLUMN IF NOT EXISTS display_name TEXT",
    # The token each agent says ("!auth <token>") to prove it is that agent; shown to its owner only.
    "ALTER TABLE match_agents ADD COLUMN IF NOT EXISTS join_token TEXT",
    # Login sessions: random tokens, stored hashed. A user's id is not a secret and must not be one.
    """CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        expires_at TIMESTAMPTZ NOT NULL
    )""",
    "CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions (user_id)",
    # The inference proxy records the model and the latency of every call.
    "ALTER TABLE inference_usage ADD COLUMN IF NOT EXISTS model TEXT",
    "ALTER TABLE inference_usage ADD COLUMN IF NOT EXISTS latency_ms INT",
    "CREATE INDEX IF NOT EXISTS idx_inference_usage_match ON inference_usage (match_id, agent_id)",
    # The smoke test behind POST /v1/agents/{id}/verify: when it was asked for and what it found.
    "ALTER TABLE agents ADD COLUMN IF NOT EXISTS verify_requested_at TIMESTAMPTZ",
    "ALTER TABLE agents ADD COLUMN IF NOT EXISTS verify_report JSONB",
    # Seasons group tournaments for the leaderboard.
    "ALTER TABLE tournaments ADD COLUMN IF NOT EXISTS season TEXT",
]


async def migrate(eng=engine) -> None:
    async with eng.begin() as conn:
        for statement in MIGRATIONS:
            await conn.execute(text(statement))


if __name__ == "__main__":
    asyncio.run(migrate())
    print(f"applied {len(MIGRATIONS)} idempotent migrations")
