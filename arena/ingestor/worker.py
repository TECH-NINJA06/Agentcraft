"""Consume referee events from Redis Streams into PostgreSQL 16.

    python -m arena.ingestor.worker m_20261203-100000-abcd
"""

import argparse
import asyncio
import json
import os
from datetime import datetime
from redis.asyncio import Redis
from redis.exceptions import ResponseError
from sqlalchemy import text

from arena.db.database import engine, ensure_match_and_partition

REDIS_URL = os.environ.get("REDIS_URL", "redis://127.0.0.1:6379/0")
GROUP = "arena-ingestors"
CONSUMER = os.environ.get("INGESTOR_CONSUMER", f"ingestor-{os.getpid()}")

LIVE_EVENT_TYPES = {
    "agent.telemetry",
    "agent.join",
    "agent.leave",
    "agent.respawn",
    "agent.death",
    "entity.kill",
    "milestone.reached",
    "dragon.spawn",
    "dragon.phase",
    "dragon.crystal_destroyed",
    "dragon.lethal_hit",
    "dragon.death",
    "rule.violation",
    "match.phase",
    "match.clock",
    "chat.message",
}


async def ensure_group(redis: Redis, stream: str) -> None:
    try:
        await redis.xgroup_create(stream, GROUP, id="0-0", mkstream=True)
    except ResponseError as exc:
        if "BUSYGROUP" not in str(exc):
            raise


async def persist_event(conn, event: dict) -> None:
    match_id = event["match_id"]
    seq = int(event["seq"])
    tick = int(event["tick"])
    ts = datetime.fromisoformat(event["ts"].replace("Z", "+00:00"))
    kind = event["type"]
    agent_id = event.get("agent_id")
    data = event.get("data") or {}
    digest = event["hash"]

    await conn.execute(
        text(
            "INSERT INTO events (match_id, seq, tick, ts, type, agent_id, data, hash) "
            "VALUES (:match_id, :seq, :tick, :ts, :type, :agent_id, CAST(:data AS jsonb), :hash) "
            "ON CONFLICT (match_id, seq) DO NOTHING"
        ),
        {
            "match_id": match_id,
            "seq": seq,
            "tick": tick,
            "ts": ts,
            "type": kind,
            "agent_id": agent_id,
            "data": json.dumps(data),
            "hash": digest,
        },
    )

    if kind == "entity.damage":
        await conn.execute(
            text(
                "INSERT INTO damage_ledger (match_id, seq, tick, target, amount, direct_type, causing_agent_id) "
                "VALUES (:match_id, :seq, :tick, :target, :amount, :direct_type, :causing_agent_id) "
                "ON CONFLICT (match_id, seq) DO NOTHING"
            ),
            {
                "match_id": match_id,
                "seq": seq,
                "tick": tick,
                "target": str(data.get("target", "")),
                "amount": float(data.get("amount") or 0.0),
                "direct_type": data.get("direct"),
                "causing_agent_id": data.get("causing_agent"),
            },
        )
    elif kind == "milestone.reached" and agent_id:
        await conn.execute(
            text(
                "INSERT INTO milestones (match_id, agent_id, milestone, tick, ts) "
                "VALUES (:match_id, :agent_id, :milestone, :tick, :ts) "
                "ON CONFLICT (match_id, agent_id, milestone) DO NOTHING"
            ),
            {
                "match_id": match_id,
                "agent_id": agent_id,
                "milestone": str(data.get("milestone", "")),
                "tick": tick,
                "ts": ts,
            },
        )
    elif kind == "match.phase":
        phase = data.get("phase")
        if phase == "LIVE":
            await conn.execute(
                text(
                    "UPDATE matches SET state = 'LIVE', started_at = COALESCE(started_at, :ts) "
                    "WHERE id = :match_id"
                ),
                {"match_id": match_id, "ts": ts},
            )
        elif phase == "ENDED":
            await conn.execute(
                text(
                    "UPDATE matches SET state = 'ENDED', ended_at = COALESCE(ended_at, :ts) "
                    "WHERE id = :match_id"
                ),
                {"match_id": match_id, "ts": ts},
            )
        elif phase:
            await conn.execute(
                text("UPDATE matches SET state = :state WHERE id = :match_id"),
                {"match_id": match_id, "state": phase},
            )
    elif kind == "log.closed":
        await conn.execute(
            text("UPDATE matches SET final_log_hash = :hash WHERE id = :match_id"),
            {"match_id": match_id, "hash": digest},
        )


async def run_ingestor(match_id: str, stop_on_close: bool = False) -> None:
    stream = f"arena:events:{match_id}"
    live_channel = f"arena:live:{match_id}"
    redis = Redis.from_url(REDIS_URL, decode_responses=True)
    try:
        async with engine.begin() as conn:
            await ensure_match_and_partition(conn, match_id)
        await ensure_group(redis, stream)

        while True:
            batches = await redis.xreadgroup(
                GROUP, CONSUMER, {stream: ">"}, count=200, block=2000
            )
            if not batches:
                continue
            ack_ids = []
            closed = False
            async with engine.begin() as conn:
                for _, entries in batches:
                    for entry_id, fields in entries:
                        event = json.loads(fields["payload"])
                        await persist_event(conn, event)
                        ack_ids.append(entry_id)
                        is_dragon_hit = (
                            event["type"] == "entity.damage"
                            and (event.get("data") or {}).get("target") == "ender_dragon"
                        )
                        if event["type"] in LIVE_EVENT_TYPES or is_dragon_hit:
                            await redis.publish(live_channel, fields["payload"])
                        if event["type"] == "log.closed":
                            closed = True
            if ack_ids:
                await redis.xack(stream, GROUP, *ack_ids)
            if closed and stop_on_close:
                break
    finally:
        await redis.aclose()


def main() -> None:
    parser = argparse.ArgumentParser(description="Ingest a match's Redis Stream into PostgreSQL.")
    parser.add_argument("match_id")
    parser.add_argument("--stop-on-close", action="store_true")
    args = parser.parse_args()
    asyncio.run(run_ingestor(args.match_id, stop_on_close=args.stop_on_close))


if __name__ == "__main__":
    main()