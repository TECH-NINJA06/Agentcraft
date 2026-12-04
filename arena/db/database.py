import os
import re
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncSession, async_sessionmaker, create_async_engine

DATABASE_URL = os.environ.get(
    "DATABASE_URL",
    "postgresql+asyncpg://arena:arena_dev@127.0.0.1:5433/arena",
)

engine = create_async_engine(DATABASE_URL, pool_pre_ping=True)
SessionLocal = async_sessionmaker(engine, expire_on_commit=False, class_=AsyncSession)

_MATCH_ID_RE = re.compile(r"^m_[A-Za-z0-9_-]{1,60}$")


async def ensure_match_and_partition(conn: AsyncConnection, match_id: str) -> None:
    if not _MATCH_ID_RE.match(match_id):
        raise ValueError(f"invalid match_id: {match_id!r}")
    part_name = "events_" + re.sub(r"[^a-zA-Z0-9_]", "_", match_id).lower()
    await conn.execute(
        text(
            f"CREATE TABLE IF NOT EXISTS {part_name} "
            f"PARTITION OF events FOR VALUES IN ('{match_id}')"
        )
    )
    await conn.execute(
        text(
            "INSERT INTO matches (id, state) VALUES (:match_id, 'CONNECTED') "
            "ON CONFLICT (id) DO NOTHING"
        ),
        {"match_id": match_id},
    )