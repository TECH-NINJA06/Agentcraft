"""Track and control background orchestrate() match jobs for the Admin Ops API."""

import asyncio
from collections import deque
from dataclasses import dataclass, field
from datetime import datetime, timezone
import json
import os
import secrets
import socket
from typing import Any

from redis.asyncio import Redis

from arena.control_client import ControlClient
from arena.orchestrator.worker import RUNS_DIR, orchestrate

REDIS_URL = os.environ.get("REDIS_URL", "redis://127.0.0.1:6379/0")
PUBLIC_MC_HOST = os.environ.get("ARENA_PUBLIC_MC_HOST", "127.0.0.1")
# The port players connect to, if a tunnel (playit.gg, a router) maps another one to the server's.
PUBLIC_MC_PORT = int(os.environ["ARENA_PUBLIC_MC_PORT"]) if os.environ.get("ARENA_PUBLIC_MC_PORT") else None
PORT_RANGE_START = int(os.environ.get("ARENA_MC_PORT_START", "25600"))
PORT_RANGE_END = int(os.environ.get("ARENA_MC_PORT_END", "25998"))

RUNTIME_KEY_PREFIX = "arena:runtime:"
RUNNING_TTL_S = 6 * 3600
FINISHED_TTL_S = 900


def _utcnow_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _port_is_free(port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            sock.bind(("127.0.0.1", port))
            return True
        except OSError:
            return False


@dataclass
class MatchJob:
    match_id: str
    mc_port: int
    control_port: int
    hmac_secret: str
    online_mode: bool
    difficulty: str
    countdown_seconds: int
    wait_for_agents_s: int
    status: str = "starting"
    started_at: str = field(default_factory=_utcnow_iso)
    ended_at: str | None = None
    error: str | None = None
    result: dict[str, Any] | None = None
    task: asyncio.Task | None = None

    def public_runtime(self) -> dict[str, Any]:
        return {
            "match_id": self.match_id,
            "host": PUBLIC_MC_HOST,
            "mc_port": self.mc_port,
            "public_port": PUBLIC_MC_PORT or self.mc_port,
            "online_mode": self.online_mode,
            "difficulty": self.difficulty,
            "status": self.status,
            "started_at": self.started_at,
            "ended_at": self.ended_at,
            "error": self.error,
        }

    def admin_summary(self) -> dict[str, Any]:
        return {
            **self.public_runtime(),
            "control_port": self.control_port,
            "countdown_seconds": self.countdown_seconds,
            "wait_for_agents_s": self.wait_for_agents_s,
            "done": bool(self.task and self.task.done()),
        }


class MatchLauncherManager:
    def __init__(self) -> None:
        self._jobs: dict[str, MatchJob] = {}
        self._reserved_ports: set[int] = set()
        self._lock = asyncio.Lock()

    def _allocate_port_pair(self) -> tuple[int, int]:
        for mc_port in range(PORT_RANGE_START, PORT_RANGE_END, 2):
            ctrl_port = mc_port + 1
            if mc_port in self._reserved_ports or ctrl_port in self._reserved_ports:
                continue
            if _port_is_free(mc_port) and _port_is_free(ctrl_port):
                self._reserved_ports.update((mc_port, ctrl_port))
                return mc_port, ctrl_port
        raise RuntimeError("No free Minecraft/control port pairs available")

    async def _write_runtime(self, job: MatchJob, ttl: int) -> None:
        redis = Redis.from_url(REDIS_URL, decode_responses=True)
        try:
            await redis.set(
                f"{RUNTIME_KEY_PREFIX}{job.match_id}",
                json.dumps(job.public_runtime()),
                ex=ttl,
            )
        finally:
            await redis.aclose()

    async def launch(
        self,
        match_id: str,
        countdown_seconds: int = 15,
        wait_for_agents_s: int = 60,
        online_mode: bool = False,
        difficulty: str = "hard",
        mc_port: int | None = None,
        control_port: int | None = None,
    ) -> dict[str, Any]:
        async with self._lock:
            existing = self._jobs.get(match_id)
            if existing and existing.task and not existing.task.done():
                raise ValueError(f"Match {match_id} is already running on port {existing.mc_port}")

            if mc_port is None or control_port is None:
                mc_port, control_port = self._allocate_port_pair()
            else:
                if mc_port in self._reserved_ports or control_port in self._reserved_ports:
                    raise ValueError("Requested port is already reserved by another match")
                self._reserved_ports.update((mc_port, control_port))

            job = MatchJob(
                match_id=match_id,
                mc_port=mc_port,
                control_port=control_port,
                hmac_secret=secrets.token_hex(24),
                online_mode=online_mode,
                difficulty=difficulty,
                countdown_seconds=countdown_seconds,
                wait_for_agents_s=wait_for_agents_s,
            )
            self._jobs[match_id] = job
            await self._write_runtime(job, RUNNING_TTL_S)
            job.task = asyncio.create_task(self._run_job(job), name=f"match-orch-{match_id}")
            return job.admin_summary()

    async def _run_job(self, job: MatchJob) -> None:
        job.status = "running"
        await self._write_runtime(job, RUNNING_TTL_S)
        try:
            job.result = await orchestrate(
                match_id=job.match_id,
                mc_port=job.mc_port,
                control_port=job.control_port,
                countdown_seconds=job.countdown_seconds,
                wait_for_agents_s=job.wait_for_agents_s,
                online_mode=job.online_mode,
                difficulty=job.difficulty,
                hmac_secret=job.hmac_secret,
            )
            job.status = "ended"
        except asyncio.CancelledError:
            job.status = "stopped"
            raise
        except Exception as exc:
            job.status = "failed"
            job.error = str(exc)
        finally:
            job.ended_at = _utcnow_iso()
            async with self._lock:
                self._reserved_ports.discard(job.mc_port)
                self._reserved_ports.discard(job.control_port)
            try:
                await self._write_runtime(job, FINISHED_TTL_S)
            except Exception:
                pass

    async def stop(self, match_id: str, reason: str = "admin_stop") -> dict[str, Any]:
        job = self._jobs.get(match_id)
        if not job or not job.task or job.task.done():
            raise KeyError(f"No active job found for match {match_id}")

        job.status = "stopping"
        await self._write_runtime(job, RUNNING_TTL_S)
        ctrl = ControlClient(base_url=f"http://127.0.0.1:{job.control_port}", secret=job.hmac_secret)
        try:
            await asyncio.wait_for(ctrl.end_match(reason=reason), timeout=10.0)
            method = "control_end"
        except Exception:
            # Paper not yet accepting control calls; cancel task so orchestrate() finally block cleans up.
            job.task.cancel()
            method = "task_cancel"

        return {"match_id": match_id, "method": method, "status": job.status}

    async def get_job(self, match_id: str) -> dict[str, Any] | None:
        job = self._jobs.get(match_id)
        if not job:
            return None
        summary = job.admin_summary()
        if job.status in ("starting", "running"):
            ctrl = ControlClient(base_url=f"http://127.0.0.1:{job.control_port}", secret=job.hmac_secret)
            try:
                summary["control_status"] = await asyncio.wait_for(ctrl.status(), timeout=2.0)
            except Exception:
                summary["control_status"] = None
        return summary

    def list_jobs(self) -> list[dict[str, Any]]:
        return [j.admin_summary() for j in self._jobs.values()]

    async def tail_log(self, match_id: str, lines: int = 80) -> dict[str, Any]:
        log_path = RUNS_DIR / match_id / "server.log"
        if not log_path.is_file():
            return {"match_id": match_id, "exists": False, "lines": []}

        def _read_tail() -> list[str]:
            with open(log_path, "r", encoding="utf-8", errors="replace") as fp:
                return [line.rstrip("\r\n") for line in deque(fp, maxlen=lines)]

        tail = await asyncio.to_thread(_read_tail)
        return {"match_id": match_id, "exists": True, "lines": tail}

    async def shutdown_all(self) -> None:
        for job in list(self._jobs.values()):
            if job.task and not job.task.done():
                job.task.cancel()


async def read_runtime_from_redis(match_id: str) -> dict[str, Any] | None:
    redis = Redis.from_url(REDIS_URL, decode_responses=True)
    try:
        raw = await redis.get(f"{RUNTIME_KEY_PREFIX}{match_id}")
        return json.loads(raw) if raw else None
    finally:
        await redis.aclose()


launcher_manager = MatchLauncherManager()