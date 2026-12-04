"""Redis-backed ephemeral agent proxy tokens, spend tracking, and RPM rate limiting."""

import json
import os
import secrets
import time
from typing import Any

from redis.asyncio import Redis

REDIS_URL = os.environ.get("REDIS_URL", "redis://127.0.0.1:6379/0")

TOK_PREFIX = "arena:proxy:tok:"
MATCH_TOKENS_PREFIX = "arena:proxy:match_tokens:"
SPEND_PREFIX = "arena:proxy:spend:"
RPM_PREFIX = "arena:proxy:rpm:"


def _spend_key(match_id: str, agent_id: str) -> str:
    return f"{SPEND_PREFIX}{match_id}:{agent_id}"


def _rpm_key(match_id: str, agent_id: str, minute_bucket: int) -> str:
    return f"{RPM_PREFIX}{match_id}:{agent_id}:{minute_bucket}"


async def mint_agent_token(
    match_id: str,
    agent_id: str,
    budget_usd: float = 5.0,
    rpm_limit: int = 60,
    allowed_models: list[str] | None = None,
    ttl_s: int = 6 * 3600,
    redis: Redis | None = None,
) -> dict[str, Any]:
    token = f"agp_{secrets.token_urlsafe(24)}"
    claim = {
        "match_id": match_id,
        "agent_id": agent_id,
        "budget_usd": float(budget_usd),
        "rpm_limit": int(rpm_limit),
        "allowed_models": allowed_models or [],
        "issued_at": int(time.time()),
    }
    own_client = redis is None
    client = redis or Redis.from_url(REDIS_URL, decode_responses=True)
    try:
        pipe = client.pipeline()
        pipe.set(f"{TOK_PREFIX}{token}", json.dumps(claim), ex=ttl_s)
        pipe.sadd(f"{MATCH_TOKENS_PREFIX}{match_id}", token)
        pipe.expire(f"{MATCH_TOKENS_PREFIX}{match_id}", ttl_s + 300)
        await pipe.execute()
    finally:
        if own_client:
            await client.aclose()
    return {"token": token, **claim}


async def revoke_match_tokens(match_id: str, redis: Redis | None = None) -> int:
    own_client = redis is None
    client = redis or Redis.from_url(REDIS_URL, decode_responses=True)
    try:
        set_key = f"{MATCH_TOKENS_PREFIX}{match_id}"
        tokens = await client.smembers(set_key)
        if not tokens:
            return 0
        keys = [f"{TOK_PREFIX}{t}" for t in tokens] + [set_key]
        await client.delete(*keys)
        return len(tokens)
    finally:
        if own_client:
            await client.aclose()


async def lookup_token(redis: Redis, token: str) -> dict[str, Any] | None:
    raw = await redis.get(f"{TOK_PREFIX}{token}")
    return json.loads(raw) if raw else None


async def get_current_spend(redis: Redis, match_id: str, agent_id: str) -> float:
    val = await redis.get(_spend_key(match_id, agent_id))
    return float(val) if val is not None else 0.0


async def check_limits(redis: Redis, claim: dict[str, Any], requested_model: str) -> tuple[bool, str | None, float]:
    allowed = claim.get("allowed_models") or []
    if allowed and requested_model not in allowed:
        return False, "model_not_allowed", 0.0

    match_id = claim["match_id"]
    agent_id = claim["agent_id"]
    budget_usd = float(claim.get("budget_usd", 0.0))
    rpm_limit = int(claim.get("rpm_limit", 60))

    spent = await get_current_spend(redis, match_id, agent_id)
    if budget_usd > 0 and spent >= budget_usd:
        return False, "budget_exceeded", spent

    if rpm_limit > 0:
        bucket = int(time.time() // 60)
        rkey = _rpm_key(match_id, agent_id, bucket)
        count = await redis.incr(rkey)
        if count == 1:
            await redis.expire(rkey, 75)
        if count > rpm_limit:
            return False, "rpm_limit_exceeded", spent

    return True, None, spent


async def add_spend(redis: Redis, match_id: str, agent_id: str, cost_usd: float) -> float:
    skey = _spend_key(match_id, agent_id)
    total = float(await redis.incrbyfloat(skey, cost_usd))
    await redis.expire(skey, 24 * 3600)
    return total