"""Consume referee events from Redis Streams into PostgreSQL 16.

    python -m arena.ingestor.worker m_20261203-100000-abcd
"""

import argparse
import asyncio
import json
import logging
import os
from pathlib import Path
from datetime import datetime
from redis.asyncio import Redis
from redis.exceptions import ConnectionError as RedisConnectionError
from redis.exceptions import ResponseError
from redis.exceptions import TimeoutError as RedisTimeoutError
from sqlalchemy import text

from arena.db.database import engine, ensure_match_and_partition
from arena.scoring import verify_log

log = logging.getLogger("arena.ingestor")

REDIS_URL = os.environ.get("REDIS_URL", "redis://127.0.0.1:6379/0")
GROUP = "arena-ingestors"
# The same name after a restart: entries handed to a consumer that died before acknowledging them are
# still pending for that name, and are read again from "0" on start.
CONSUMER = os.environ.get("INGESTOR_CONSUMER", "ingestor")
# Entries pending this long for any other consumer are taken over.
CLAIM_IDLE_MS = int(os.environ.get("INGESTOR_CLAIM_IDLE_MS", "60000"))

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


async def _store(redis: Redis, stream: str, live_channel: str, entries) -> tuple[list[str], bool]:
    """Writes a batch in one transaction. A malformed entry is logged and acknowledged, so that one bad
    message cannot stop ingestion; the gap it leaves is filled from the log file by backfill()."""
    ack_ids, closed = [], False
    async with engine.begin() as conn:
        for entry_id, fields in entries:
            try:
                event = json.loads(fields["payload"])
                int(event["seq"])
            except (KeyError, TypeError, ValueError) as exc:
                log.error("skipping malformed entry %s in %s: %r", entry_id, stream, exc)
                ack_ids.append(entry_id)
                continue
            await persist_event(conn, event)
            ack_ids.append(entry_id)
            is_dragon_hit = event["type"] == "entity.damage" and (event.get("data") or {}).get("target") == "ender_dragon"
            if event["type"] in LIVE_EVENT_TYPES or is_dragon_hit:
                await redis.publish(live_channel, fields["payload"])
            if event["type"] == "log.closed":
                closed = True
    return ack_ids, closed


async def run_ingestor(match_id: str, stop_on_close: bool = False) -> None:
    stream = f"arena:events:{match_id}"
    live_channel = f"arena:live:{match_id}"
    redis = Redis.from_url(REDIS_URL, decode_responses=True)
    try:
        async with engine.begin() as conn:
            await ensure_match_and_partition(conn, match_id)
        await ensure_group(redis, stream)

        # First what this consumer had been given but not finished, then anything another consumer left
        # idle, then new entries.
        cursor = "0"
        claim_from = "0-0"
        while True:
            try:
                if cursor == "0":
                    batches = await redis.xreadgroup(GROUP, CONSUMER, {stream: "0"}, count=200)
                    if not batches or not batches[0][1]:
                        cursor = ">"
                        continue
                else:
                    claimed = await redis.xautoclaim(stream, GROUP, CONSUMER, CLAIM_IDLE_MS, claim_from, count=200)
                    claim_from = claimed[0] if claimed and claimed[0] else "0-0"
                    if claimed and claimed[1]:
                        batches = [(stream, claimed[1])]
                    else:
                        batches = await redis.xreadgroup(GROUP, CONSUMER, {stream: ">"}, count=200, block=2000)
                if not batches:
                    continue
                closed = False
                for _, entries in batches:
                    ack_ids, done = await _store(redis, stream, live_channel, entries)
                    if ack_ids:
                        await redis.xack(stream, GROUP, *ack_ids)
                    closed = closed or done
                if closed and stop_on_close:
                    break
            except (RedisConnectionError, RedisTimeoutError, asyncio.TimeoutError, OSError) as exc:
                # Redis hiccups (a laptop waking up, Docker's network restarting) must not end ingestion:
                # reconnect and re-read whatever this consumer had not acknowledged.
                print(f"[ingestor] {match_id}: Redis error ({exc!r}), reconnecting", flush=True)
                try:
                    await redis.aclose()
                except Exception:
                    pass
                await asyncio.sleep(2.0)
                redis = Redis.from_url(REDIS_URL, decode_responses=True)
                cursor = "0"
    finally:
        await redis.aclose()


async def backfill(match_id: str, jsonl_path: str | Path) -> dict:
    """Puts every event of the verified log file that the database lacks into it. Events reach the
    database through Redis, and Redis is allowed to lose some; the log file is the source of truth."""
    path = Path(jsonl_path)
    _, total, final_hash = await asyncio.to_thread(verify_log.verify, str(path))
    async with engine.begin() as conn:
        await ensure_match_and_partition(conn, match_id)
        have = set(
            (await conn.execute(text("SELECT seq FROM events WHERE match_id = :mid"), {"mid": match_id})).scalars().all()
        )
    added = 0
    if len(have) < total:
        async with engine.begin() as conn:
            with open(path, "rb") as fp:
                for raw in fp:
                    event = json.loads(raw)
                    if event["seq"] not in have and event["match_id"] == match_id:
                        await persist_event(conn, event)
                        added += 1
    return {"events": total, "added": added, "final_hash": final_hash}


def main() -> None:
    parser = argparse.ArgumentParser(description="Ingest a match's Redis Stream into PostgreSQL.")
    parser.add_argument("match_id")
    parser.add_argument("--stop-on-close", action="store_true")
    parser.add_argument("--backfill", metavar="LOG.jsonl", help="fill gaps from the match's log file, then exit")
    args = parser.parse_args()
    if args.backfill:
        print(json.dumps(asyncio.run(backfill(args.match_id, args.backfill))))
    else:
        asyncio.run(run_ingestor(args.match_id, stop_on_close=args.stop_on_close))


if __name__ == "__main__":
    main()