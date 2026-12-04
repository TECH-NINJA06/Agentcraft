"""1 Hz live WebSocket gateway for Minecraft AI Arena spectators."""

from contextlib import asynccontextmanager
import os
from fastapi import FastAPI, HTTPException, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware

from arena.gateway.hub import GatewayManager
from arena.gateway.state import hydrate_match_state

manager = GatewayManager()


@asynccontextmanager
async def lifespan(_app: FastAPI):
    try:
        yield
    finally:
        await manager.close_all()


gateway_app = FastAPI(title="Minecraft AI Arena Live Gateway", version="1.0.0", lifespan=lifespan)

origins = [o.strip() for o in os.environ.get("ARENA_CORS_ORIGINS", "*").split(",") if o.strip()]
gateway_app.add_middleware(
    CORSMiddleware,
    allow_origins=origins,
    allow_credentials=False,
    allow_methods=["GET"],
    allow_headers=["*"],
)


@gateway_app.get("/health")
async def health():
    return {"ok": True, **manager.stats()}


@gateway_app.get("/v1/live/{match_id}/snapshot")
async def live_snapshot(match_id: str):
    hub = manager._hubs.get(match_id)
    if hub and hub.state:
        return hub.state.snapshot()
    state = await hydrate_match_state(match_id)
    if state is None:
        raise HTTPException(status_code=404, detail="match not found")
    return state.snapshot()


@gateway_app.websocket("/ws/matches/{match_id}")
async def match_stream(ws: WebSocket, match_id: str):
    hub = await manager.acquire(match_id)
    if hub is None:
        await ws.close(code=4404, reason="match_not_found")
        return

    await ws.accept()
    try:
        await hub.register(ws)
        while True:
            # Keep socket alive and respond to optional client pings
            msg = await ws.receive_text()
            if msg == "ping":
                await ws.send_text('{"type":"pong"}')
    except WebSocketDisconnect:
        pass
    finally:
        hub.unregister(ws)
        await manager.release_if_empty(match_id)