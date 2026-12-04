"""Verify Slice 4A: initial Postgres hydration + 1 Hz coalescing of live Redis pub/sub events.

    python -m arena.gateway.smoke_gateway m_1cf04c1837fd
"""

import argparse
import asyncio
import json
import os
from datetime import datetime, timezone
from redis.asyncio import Redis
import websockets

GATEWAY_WS = os.environ.get("ARENA_GATEWAY_WS", "ws://127.0.0.1:8002")
REDIS_URL = os.environ.get("REDIS_URL", "redis://127.0.0.1:6379/0")


async def run_smoke(match_id: str) -> None:
    url = f"{GATEWAY_WS}/ws/matches/{match_id}"
    redis = Redis.from_url(REDIS_URL, decode_responses=True)
    try:
        async with websockets.connect(url) as ws:
            initial = json.loads(await asyncio.wait_for(ws.recv(), timeout=5.0))
            assert initial["type"] == "snapshot", f"Unexpected initial frame: {initial}"
            base_seq = initial["last_seq"]
            first_agent = initial["agents"][0]["agent_id"]
            print(
                f"Initial snapshot: phase={initial['phase']} seq={base_seq} "
                f"agents={len(initial['agents'])} feed={len(initial['feed'])}"
            )

            # Burst 20 telemetry + 1 dragon damage event in <50ms; gateway must coalesce into a single 1 Hz frame
            now = datetime.now(timezone.utc).isoformat()
            channel = f"arena:live:{match_id}"
            for i in range(1, 21):
                evt = {
                    "match_id": match_id,
                    "seq": base_seq + i,
                    "tick": initial["tick"] + i,
                    "ts": now,
                    "type": "agent.telemetry",
                    "agent_id": first_agent,
                    "data": {"pos": {"world": "world", "x": 10 + i, "y": 64, "z": -5}, "health": 19.5, "food": 20, "xp_level": 3, "dead": False},
                }
                await redis.publish(channel, json.dumps(evt))

            hit = {
                "match_id": match_id,
                "seq": base_seq + 21,
                "tick": initial["tick"] + 21,
                "ts": now,
                "type": "entity.damage",
                "agent_id": first_agent,
                "data": {"target": "ender_dragon", "amount": 25.0, "health_before": 200.0, "health_after": 175.0, "dragon": "test-dragon"},
            }
            await redis.publish(channel, json.dumps(hit))

            coalesced = json.loads(await asyncio.wait_for(ws.recv(), timeout=3.0))
            assert coalesced["type"] == "snapshot", coalesced
            assert coalesced["last_seq"] == base_seq + 21, f"Expected coalesced seq {base_seq + 21}, got {coalesced['last_seq']}"
            assert coalesced["dragon"]["health"] == 175.0, coalesced["dragon"]
            agent_row = next(a for a in coalesced["agents"] if a["agent_id"] == first_agent)
            assert agent_row["pos"]["x"] == 30, agent_row["pos"]
            print(
                f"Coalesced 1 Hz frame: seq={coalesced['last_seq']} "
                f"dragon_hp={coalesced['dragon']['health']} agent_x={agent_row['pos']['x']}"
            )
            print("PASS  Slice 4A live-gateway verified!")
    finally:
        await redis.aclose()


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("match_id")
    args = parser.parse_args()
    asyncio.run(run_smoke(args.match_id))


if __name__ == "__main__":
    main()