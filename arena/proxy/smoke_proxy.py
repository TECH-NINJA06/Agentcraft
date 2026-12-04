"""End-to-end verification for Slice 6A metered inference proxy.

    python -m arena.proxy.smoke_proxy
"""

import asyncio
import json
import os

from fastapi import FastAPI, Request
from fastapi.responses import StreamingResponse
import httpx
from sqlalchemy import text
import uvicorn

from arena.db.database import SessionLocal
from arena.proxy.tokens import mint_agent_token, revoke_match_tokens

PROXY_URL = os.environ.get("ARENA_PROXY_URL", "http://127.0.0.1:8003")
API_URL = os.environ.get("ARENA_API_URL", "http://127.0.0.1:8000")


def _build_mock_upstream() -> FastAPI:
    app = FastAPI()

    @app.post("/v1/chat/completions")
    async def mock_chat(req: Request):
        body = await req.json()
        if body.get("stream"):
            async def gen():
                chunk1 = {
                    "id": "chatcmpl-mock",
                    "object": "chat.completion.chunk",
                    "choices": [{"index": 0, "delta": {"content": "Mine iron next."}}],
                }
                chunk2 = {
                    "id": "chatcmpl-mock",
                    "object": "chat.completion.chunk",
                    "choices": [],
                    "usage": {"prompt_tokens": 120, "completion_tokens": 30},
                }
                yield f"data: {json.dumps(chunk1)}\n\n"
                yield f"data: {json.dumps(chunk2)}\n\n"
                yield "data: [DONE]\n\n"

            return StreamingResponse(gen(), media_type="text/event-stream")

        return {
            "id": "chatcmpl-mock",
            "object": "chat.completion",
            "model": body.get("model", "test-model"),
            "choices": [
                {"index": 0, "message": {"role": "assistant", "content": "Craft stone pickaxe."}, "finish_reason": "stop"}
            ],
            "usage": {"prompt_tokens": 100, "completion_tokens": 50},
        }

    return app


async def _pick_match_and_agent() -> tuple[str, str]:
    async with SessionLocal() as db:
        row = (
            await db.execute(
                text("SELECT match_id, agent_id FROM match_agents ORDER BY match_id DESC LIMIT 1")
            )
        ).mappings().first()
        if not row:
            raise RuntimeError("No match_agents rows found in Postgres. Create a match first.")
        return row["match_id"], row["agent_id"]


async def run_smoke() -> None:
    match_id, agent_id = await _pick_match_and_agent()
    print(f"Testing Slice 6A against match={match_id} agent={agent_id}")

    mock_server = uvicorn.Server(
        uvicorn.Config(_build_mock_upstream(), host="127.0.0.1", port=8099, log_level="warning")
    )
    server_task = asyncio.create_task(mock_server.serve())
    await asyncio.sleep(0.5)

    try:
        # Budget $0.0025: 1st call costs $0.0020 (100*$10/1M + 50*$20/1M), 2nd SSE call costs $0.0018 -> total $0.0038 > $0.0025
        claim = await mint_agent_token(
            match_id=match_id,
            agent_id=agent_id,
            budget_usd=0.0025,
            rpm_limit=20,
        )
        headers = {"Authorization": f"Bearer {claim['token']}"}

        async with httpx.AsyncClient(timeout=15.0) as client:
            # 1. Non-streaming chat completion
            r1 = await client.post(
                f"{PROXY_URL}/v1/chat/completions",
                headers=headers,
                json={"model": "mock/test-model", "messages": [{"role": "user", "content": "Next action?"}]},
            )
            assert r1.status_code == 200, f"Expected 200, got {r1.status_code}: {r1.text}"
            cost1 = float(r1.headers["X-Arena-Cost-Usd"])
            print(f"Non-streaming OK: cost=${cost1:.6f} remaining=${r1.headers['X-Arena-Budget-Remaining-Usd']}")

            # 2. Streaming SSE chat completion
            chunks = []
            async with client.stream(
                "POST",
                f"{PROXY_URL}/v1/chat/completions",
                headers=headers,
                json={"model": "mock/test-model", "stream": True, "messages": [{"role": "user", "content": "Next?"}]},
            ) as r2:
                assert r2.status_code == 200, f"Expected 200 stream, got {r2.status_code}"
                async for line in r2.aiter_lines():
                    if line:
                        chunks.append(line)
            assert any("Mine iron next." in c for c in chunks), chunks
            print(f"Streaming SSE OK: {len(chunks)} SSE lines received")

            # 3. Budget cap enforcement -> must return 429
            r3 = await client.post(
                f"{PROXY_URL}/v1/chat/completions",
                headers=headers,
                json={"model": "mock/test-model", "messages": [{"role": "user", "content": "Should fail"}]},
            )
            assert r3.status_code == 429, f"Expected 429 budget_exceeded, got {r3.status_code}: {r3.text}"
            print(f"Budget enforcement OK: HTTP 429 ({r3.json()['detail']['error']})")

            # 4. Public /usage aggregation endpoint
            usage_res = await client.get(f"{API_URL}/v1/matches/{match_id}/usage")
            assert usage_res.status_code == 200, usage_res.text
            usage_body = usage_res.json()
            assert usage_body["totals"]["requests"] >= 2, usage_body
            assert usage_body["totals"]["cost_usd"] > 0, usage_body
            print(
                f"Public usage API OK: requests={usage_body['totals']['requests']} "
                f"tokens_in={usage_body['totals']['tokens_in']} cost=${usage_body['totals']['cost_usd']:.6f}"
            )

            # 5. Revocation check -> must return 401
            revoked = await revoke_match_tokens(match_id)
            assert revoked >= 1
            r4 = await client.post(
                f"{PROXY_URL}/v1/chat/completions",
                headers=headers,
                json={"model": "mock/test-model", "messages": [{"role": "user", "content": "After revoke"}]},
            )
            assert r4.status_code == 401, f"Expected 401 after revocation, got {r4.status_code}"
            print("Token revocation OK: HTTP 401")

        print("PASS  Slice 6A inference proxy verified!")
    finally:
        mock_server.should_exit = True
        await server_task


if __name__ == "__main__":
    asyncio.run(run_smoke())