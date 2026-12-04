"""Metered OpenAI-compatible inference proxy for Sealed Division agents (:8003)."""

from contextlib import asynccontextmanager
import json
import os
import time
from typing import Any

from fastapi import Depends, FastAPI, Header, HTTPException, Request
from fastapi.responses import JSONResponse, StreamingResponse
import httpx
from redis.asyncio import Redis
from sqlalchemy import text

from arena.db.database import SessionLocal
from arena.proxy.pricing import PRICE_TABLE, compute_cost_usd, resolve_upstream
from arena.proxy.tokens import REDIS_URL, add_spend, check_limits, lookup_token


class ProxyState:
    redis: Redis | None = None
    http: httpx.AsyncClient | None = None


state = ProxyState()


@asynccontextmanager
async def lifespan(_app: FastAPI):
    state.redis = Redis.from_url(REDIS_URL, decode_responses=True)
    state.http = httpx.AsyncClient(timeout=httpx.Timeout(120.0, connect=10.0))
    try:
        yield
    finally:
        if state.http:
            await state.http.aclose()
        if state.redis:
            await state.redis.aclose()


proxy_app = FastAPI(title="Agentcraft Sealed Inference Proxy", version="1.0.0", lifespan=lifespan)


async def require_agent_claim(authorization: str | None = Header(default=None)) -> dict[str, Any]:
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(status_code=401, detail="missing bearer proxy token")
    token = authorization.removeprefix("Bearer ").strip()
    assert state.redis is not None
    claim = await lookup_token(state.redis, token)
    if not claim:
        raise HTTPException(status_code=401, detail="invalid or expired proxy token")
    return claim


async def _persist_usage(
    match_id: str,
    agent_id: str,
    provider: str,
    model: str,
    tokens_in: int,
    tokens_out: int,
    cost_usd: float,
    latency_ms: int,
) -> float:
    assert state.redis is not None
    new_total = await add_spend(state.redis, match_id, agent_id, cost_usd)
    async with SessionLocal() as db:
        await db.execute(
            text(
                "INSERT INTO inference_usage "
                "(match_id, agent_id, provider, model, tokens_in, tokens_out, cost_usd, latency_ms) "
                "VALUES (:mid, :aid, :provider, :model, :tin, :tout, :cost, :lat)"
            ),
            {
                "mid": match_id,
                "aid": agent_id,
                "provider": provider,
                "model": model,
                "tin": int(tokens_in),
                "tout": int(tokens_out),
                "cost": float(cost_usd),
                "lat": int(latency_ms),
            },
        )
        await db.commit()
    return new_total


def _extract_usage(payload: dict[str, Any]) -> tuple[int, int]:
    usage = payload.get("usage") or {}
    tokens_in = int(usage.get("prompt_tokens") or usage.get("input_tokens") or 0)
    tokens_out = int(usage.get("completion_tokens") or usage.get("output_tokens") or 0)
    return tokens_in, tokens_out


@proxy_app.get("/health")
async def health():
    return {
        "ok": True,
        "providers_configured": {
            "groq": bool(os.environ.get("GROQ_API_KEY")),
            "openai": bool(os.environ.get("OPENAI_API_KEY")),
            "openrouter": bool(os.environ.get("OPENROUTER_API_KEY")),
            "ollama": True,
        },
    }


@proxy_app.get("/v1/models")
async def list_models(claim: dict[str, Any] = Depends(require_agent_claim)):
    allowed = claim.get("allowed_models") or list(PRICE_TABLE.keys())
    return {
        "object": "list",
        "data": [{"id": m, "object": "model", "owned_by": "agentcraft-proxy"} for m in allowed],
    }


@proxy_app.post("/v1/chat/completions")
async def chat_completions(
    request: Request,
    claim: dict[str, Any] = Depends(require_agent_claim),
):
    assert state.redis is not None and state.http is not None
    body = await request.json()
    requested_model = str(body.get("model") or "").strip()
    if not requested_model:
        raise HTTPException(status_code=400, detail="missing required field: model")

    ok, reason, spent = await check_limits(state.redis, claim, requested_model)
    if not ok:
        status_code = 403 if reason == "model_not_allowed" else 429
        raise HTTPException(
            status_code=status_code,
            detail={
                "error": reason,
                "spent_usd": round(spent, 6),
                "budget_usd": claim.get("budget_usd"),
                "rpm_limit": claim.get("rpm_limit"),
            },
        )

    try:
        route = resolve_upstream(requested_model)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    if route.provider not in ("ollama", "mock") and not route.api_key:
        raise HTTPException(
            status_code=503,
            detail=f"upstream API key not configured on proxy for provider '{route.provider}'",
        )

    forward_body = dict(body)
    forward_body["model"] = route.upstream_model
    is_stream = bool(forward_body.get("stream"))
    if is_stream:
        stream_opts = dict(forward_body.get("stream_options") or {})
        stream_opts.setdefault("include_usage", True)
        forward_body["stream_options"] = stream_opts

    headers = {"Content-Type": "application/json"}
    if route.api_key:
        headers["Authorization"] = f"Bearer {route.api_key}"

    target_url = f"{route.base_url}/chat/completions"
    t0 = time.perf_counter()

    if not is_stream:
        try:
            upstream = await state.http.post(target_url, json=forward_body, headers=headers)
        except httpx.HTTPError as exc:
            raise HTTPException(status_code=502, detail=f"upstream request failed: {exc}") from exc

        latency_ms = int((time.perf_counter() - t0) * 1000)
        if upstream.is_error:
            return JSONResponse(
                status_code=upstream.status_code,
                content={"error": "upstream_error", "upstream_body": upstream.text[:1000]},
            )

        data = upstream.json()
        tokens_in, tokens_out = _extract_usage(data)
        cost_usd = compute_cost_usd(route.provider, route.upstream_model, tokens_in, tokens_out)
        new_total = await _persist_usage(
            match_id=claim["match_id"],
            agent_id=claim["agent_id"],
            provider=route.provider,
            model=route.upstream_model,
            tokens_in=tokens_in,
            tokens_out=tokens_out,
            cost_usd=cost_usd,
            latency_ms=latency_ms,
        )
        remaining = max(0.0, float(claim.get("budget_usd", 0.0)) - new_total)
        return JSONResponse(
            content=data,
            headers={
                "X-Arena-Provider": route.provider,
                "X-Arena-Cost-Usd": f"{cost_usd:.8f}",
                "X-Arena-Budget-Remaining-Usd": f"{remaining:.6f}",
            },
        )

    # Streaming SSE mode: establish upstream response first so non-200 errors propagate cleanly
    req = state.http.build_request("POST", target_url, json=forward_body, headers=headers)
    try:
        upstream_resp = await state.http.send(req, stream=True)
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=502, detail=f"upstream stream failed: {exc}") from exc

    if upstream_resp.is_error:
        err_text = (await upstream_resp.aread()).decode("utf-8", errors="replace")
        await upstream_resp.aclose()
        return JSONResponse(
            status_code=upstream_resp.status_code,
            content={"error": "upstream_error", "upstream_body": err_text[:1000]},
        )

    async def sse_generator():
        tokens_in = 0
        tokens_out = 0
        buf = ""
        try:
            async for chunk in upstream_resp.aiter_bytes():
                yield chunk
                buf += chunk.decode("utf-8", errors="ignore")
                while "\n" in buf:
                    line, buf = buf.split("\n", 1)
                    line = line.strip()
                    if not line.startswith("data:"):
                        continue
                    payload_str = line.removeprefix("data:").strip()
                    if not payload_str or payload_str == "[DONE]":
                        continue
                    try:
                        parsed = json.loads(payload_str)
                        if parsed.get("usage"):
                            tokens_in, tokens_out = _extract_usage(parsed)
                    except json.JSONDecodeError:
                        pass
        finally:
            await upstream_resp.aclose()
            latency_ms = int((time.perf_counter() - t0) * 1000)
            cost_usd = compute_cost_usd(route.provider, route.upstream_model, tokens_in, tokens_out)
            await _persist_usage(
                match_id=claim["match_id"],
                agent_id=claim["agent_id"],
                provider=route.provider,
                model=route.upstream_model,
                tokens_in=tokens_in,
                tokens_out=tokens_out,
                cost_usd=cost_usd,
                latency_ms=latency_ms,
            )

    return StreamingResponse(
        sse_generator(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Arena-Provider": route.provider},
    )


@proxy_app.post("/v1/embeddings")
async def embeddings(
    request: Request,
    claim: dict[str, Any] = Depends(require_agent_claim),
):
    assert state.redis is not None and state.http is not None
    body = await request.json()
    requested_model = str(body.get("model") or "").strip()
    if not requested_model:
        raise HTTPException(status_code=400, detail="missing required field: model")

    ok, reason, spent = await check_limits(state.redis, claim, requested_model)
    if not ok:
        status_code = 403 if reason == "model_not_allowed" else 429
        raise HTTPException(status_code=status_code, detail={"error": reason, "spent_usd": round(spent, 6)})

    try:
        route = resolve_upstream(requested_model)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    forward_body = dict(body)
    forward_body["model"] = route.upstream_model
    headers = {"Content-Type": "application/json"}
    if route.api_key:
        headers["Authorization"] = f"Bearer {route.api_key}"

    t0 = time.perf_counter()
    try:
        upstream = await state.http.post(f"{route.base_url}/embeddings", json=forward_body, headers=headers)
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=502, detail=f"upstream request failed: {exc}") from exc

    latency_ms = int((time.perf_counter() - t0) * 1000)
    if upstream.is_error:
        return JSONResponse(
            status_code=upstream.status_code,
            content={"error": "upstream_error", "upstream_body": upstream.text[:1000]},
        )

    data = upstream.json()
    tokens_in, tokens_out = _extract_usage(data)
    cost_usd = compute_cost_usd(route.provider, route.upstream_model, tokens_in, tokens_out)
    await _persist_usage(
        match_id=claim["match_id"],
        agent_id=claim["agent_id"],
        provider=route.provider,
        model=route.upstream_model,
        tokens_in=tokens_in,
        tokens_out=tokens_out,
        cost_usd=cost_usd,
        latency_ms=latency_ms,
    )
    return JSONResponse(content=data, headers={"X-Arena-Cost-Usd": f"{cost_usd:.8f}"})