"""Per-match Redis pub/sub listener and 1 Hz WebSocket broadcast hub."""

import asyncio
import json
import os
import time
from fastapi import WebSocket
from redis.asyncio import Redis

from arena.gateway.state import MatchState, hydrate_match_state, release_due

REDIS_URL = os.environ.get("REDIS_URL", "redis://127.0.0.1:6379/0")
BROADCAST_INTERVAL_S = float(os.environ.get("ARENA_GATEWAY_INTERVAL_S", "1.0"))
HEARTBEAT_INTERVAL_S = 15.0


class MatchHub:
    def __init__(self, match_id: str):
        self.match_id = match_id
        self.state: MatchState | None = None
        self.clients: set[WebSocket] = set()
        self._dirty = False
        self._stop = asyncio.Event()
        self._redis: Redis | None = None
        self._pubsub = None
        self._sub_task: asyncio.Task | None = None
        self._tick_task: asyncio.Task | None = None

    async def start(self) -> bool:
        # Subscribe before hydrating from Postgres so events during hydration are never missed.
        self._redis = Redis.from_url(REDIS_URL, decode_responses=True)
        self._pubsub = self._redis.pubsub(ignore_subscribe_messages=True)
        await self._pubsub.subscribe(f"arena:live:{self.match_id}")

        state = await hydrate_match_state(self.match_id)
        if state is None:
            await self.close()
            return False

        self.state = state
        self._sub_task = asyncio.create_task(self._consume_redis(), name=f"gw-sub-{self.match_id}")
        self._tick_task = asyncio.create_task(self._broadcast_loop(), name=f"gw-1hz-{self.match_id}")
        return True

    async def close(self) -> None:
        self._stop.set()
        for task in (self._sub_task, self._tick_task):
            if task and not task.done():
                task.cancel()
        if self._pubsub is not None:
            try:
                await self._pubsub.unsubscribe(f"arena:live:{self.match_id}")
                await self._pubsub.aclose()
            except Exception:
                pass
        if self._redis is not None:
            try:
                await self._redis.aclose()
            except Exception:
                pass

    async def register(self, ws: WebSocket) -> None:
        self.clients.add(ws)
        if self.state is not None:
            await ws.send_text(json.dumps(self.state.snapshot()))

    def unregister(self, ws: WebSocket) -> None:
        self.clients.discard(ws)

    async def _consume_redis(self) -> None:
        channel = f"arena:live:{self.match_id}"
        while not self._stop.is_set():
            try:
                msg = await self._pubsub.get_message(timeout=1.0)
                if msg and msg.get("type") == "message":
                    event = json.loads(msg["data"])
                    if self.state and self.state.delay_s:
                        self.state.held.append(event)  # shown once it is old enough
                    elif self.state and self.state.apply(event):
                        self._dirty = True
            except asyncio.CancelledError:
                break
            except Exception:
                await asyncio.sleep(1.0)
                try:
                    await self._pubsub.subscribe(channel)
                except Exception:
                    pass

    async def _broadcast_loop(self) -> None:
        last_sent = time.monotonic()
        while not self._stop.is_set():
            try:
                await asyncio.sleep(BROADCAST_INTERVAL_S)
            except asyncio.CancelledError:
                break
            if self.state is not None and release_due(self.state):
                self._dirty = True
            if not self.clients or self.state is None:
                continue

            now = time.monotonic()
            if self._dirty:
                self._dirty = False
                payload = json.dumps(self.state.snapshot())
                last_sent = now
                await self._fanout(payload)
            elif now - last_sent >= HEARTBEAT_INTERVAL_S:
                last_sent = now
                payload = json.dumps(
                    {
                        "type": "heartbeat",
                        "match_id": self.match_id,
                        "phase": self.state.phase,
                        "last_seq": self.state.last_seq,
                    }
                )
                await self._fanout(payload)

    async def _fanout(self, payload: str) -> None:
        dead: list[WebSocket] = []

        async def send_one(ws: WebSocket) -> None:
            try:
                await asyncio.wait_for(ws.send_text(payload), timeout=2.0)
            except Exception:
                dead.append(ws)

        await asyncio.gather(*(send_one(ws) for ws in list(self.clients)))
        for ws in dead:
            self.clients.discard(ws)


class GatewayManager:
    def __init__(self) -> None:
        self._hubs: dict[str, MatchHub] = {}
        self._lock = asyncio.Lock()

    async def acquire(self, match_id: str) -> MatchHub | None:
        async with self._lock:
            hub = self._hubs.get(match_id)
            if hub is not None:
                return hub
            hub = MatchHub(match_id)
            ok = await hub.start()
            if not ok:
                return None
            self._hubs[match_id] = hub
            return hub

    async def release_if_empty(self, match_id: str) -> None:
        async with self._lock:
            hub = self._hubs.get(match_id)
            if hub is not None and not hub.clients:
                self._hubs.pop(match_id, None)
                await hub.close()

    async def close_all(self) -> None:
        async with self._lock:
            for hub in list(self._hubs.values()):
                await hub.close()
            self._hubs.clear()

    def stats(self) -> dict:
        return {
            "active_matches": list(self._hubs.keys()),
            "connections": sum(len(h.clients) for h in self._hubs.values()),
        }