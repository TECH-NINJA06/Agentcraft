import hashlib
import hmac
import json
import os
import time
import httpx

CONTROL_URL = os.environ.get("ARENA_CONTROL_URL", "http://127.0.0.1:25585")
CONTROL_SECRET = os.environ.get("ARENA_CONTROL_SECRET", "")


class ControlClient:
    def __init__(self, base_url: str = CONTROL_URL, secret: str = CONTROL_SECRET):
        if len(secret) < 32:
            raise ValueError("ARENA_CONTROL_SECRET must be at least 32 characters")
        self.base_url = base_url.rstrip("/")
        self.secret = secret.encode("utf-8")

    def _headers(self, method: str, path: str, body: str) -> dict[str, str]:
        ts = str(int(time.time()))
        payload = f"{method}\n{path}\n{ts}\n{body}".encode("utf-8")
        sig = hmac.new(self.secret, payload, hashlib.sha256).hexdigest()
        return {
            "Content-Type": "application/json",
            "X-Arena-Timestamp": ts,
            "X-Arena-Signature": sig,
        }

    async def _request(self, method: str, path: str, data: dict | None = None) -> dict:
        body = json.dumps(data, separators=(",", ":")) if data is not None else ""
        async with httpx.AsyncClient(timeout=60.0) as client:
            res = await client.request(
                method,
                f"{self.base_url}{path}",
                content=body.encode("utf-8") if body else None,
                headers=self._headers(method, path, body),
            )
            if res.is_error:
                raise RuntimeError(f"{method} {path} failed ({res.status_code}): {res.text}")
            return res.json()

    async def status(self) -> dict:
        return await self._request("GET", "/control/status")

    async def set_whitelist(self, agents: list[dict[str, str]]) -> dict:
        return await self._request("POST", "/control/whitelist", {"agents": agents})

    async def compute_spawns(self, radius: int = 250) -> dict:
        return await self._request("POST", "/control/spawns", {"radius": radius})

    async def apply_spawns(self, spawns: list[dict]) -> dict:
        return await self._request("POST", "/control/spawns", {"spawns": spawns})

    async def start_countdown(self, seconds: int = 60) -> dict:
        return await self._request("POST", "/control/countdown", {"seconds": seconds})

    async def end_match(self, reason: str = "orchestrator") -> dict:
        return await self._request("POST", "/control/end", {"reason": reason})