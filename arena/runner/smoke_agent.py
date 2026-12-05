"""The 60-second smoke test a Sealed agent passes before it is VERIFIED (spec: match lifecycle).

The image is pulled, pinned by digest and started in the same sandbox a real match uses, against a
throwaway dev server. It passes when its player joins, and the container then keeps running and stays
connected while the match is live for 60 seconds.

    # one image, no database (Redis is still needed for the proxy token)
    python -m arena.runner.smoke_agent --image arena/reference-sealed:dev --name SmokeBot

    # serve the API: tests every agent whose status is 'verifying', one at a time
    python -m arena.runner.smoke_agent --worker

Run one worker: each test boots a Paper server (about 3 GB of memory).
"""

import argparse
import asyncio
import json
import os
import re
import secrets
import shutil
import time
from datetime import datetime, timezone
from typing import Any

from sqlalchemy import text

from arena.control_client import ControlClient
from arena.orchestrator.manager import _port_is_free
from arena.orchestrator.worker import RUNS_DIR, launch_paper, prepare_server_dir, stop_paper, wait_for_control
from arena.runner.docker_runner import SealedRunner, _run_docker, resolve_image_digest, tail_agent_log

SMOKE_SECONDS = int(os.environ.get("ARENA_SMOKE_SECONDS", "60"))
JOIN_TIMEOUT_S = int(os.environ.get("ARENA_SMOKE_JOIN_TIMEOUT_S", "120"))
BOOT_TIMEOUT_S = int(os.environ.get("ARENA_SMOKE_BOOT_TIMEOUT_S", "240"))
# The referee lets a player back in 10 s after leaving; a slightly longer gap means the agent is gone.
MAX_OFFLINE_S = int(os.environ.get("ARENA_SMOKE_MAX_OFFLINE_S", "15"))
MC_VERSION = os.environ.get("ARENA_MC_VERSION", "1.21.11")
PORT_START = int(os.environ.get("ARENA_SMOKE_PORT_START", "25540"))
PORT_END = int(os.environ.get("ARENA_SMOKE_PORT_END", "25600"))
POLL_S = 2.0


class PlatformError(Exception):
    """The test could not run. Not the agent's fault, so it is not a failure of the agent."""


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _free_port_pair() -> tuple[int, int]:
    for port in range(PORT_START, PORT_END, 2):
        if _port_is_free(port) and _port_is_free(port + 1):
            return port, port + 1
    raise PlatformError(f"no free port pair between {PORT_START} and {PORT_END}")


async def _container_state(name: str) -> tuple[str, int]:
    code, out, _ = await _run_docker("inspect", "-f", "{{.State.Status}} {{.State.ExitCode}}", name, check=False)
    if code != 0:
        return "missing", -1
    status, _, exit_code = out.partition(" ")
    return status, int(exit_code or 0)


async def run_smoke(agent_id: str, name: str, image_ref: str, seconds: int = SMOKE_SECONDS) -> dict[str, Any]:
    # The referee accepts only m_[A-Za-z0-9_-]{1,60} as a match id.
    slug = re.sub(r"[^A-Za-z0-9_-]+", "-", agent_id)[:30]
    smoke_id = f"m_smoke_{slug}_{datetime.now(timezone.utc).strftime('%Y%m%d%H%M%S')}"
    report: dict[str, Any] = {
        "smoke_id": smoke_id,
        "agent_id": agent_id,
        "image_ref": image_ref,
        "image_digest": None,
        "seconds": seconds,
        "started_at": _now(),
        "finished_at": None,
        "passed": False,
        "platform_error": False,
        "reason": "",
        "checks": [],
        "log_tail": [],
    }

    def check(name_: str, ok: bool, detail: str) -> None:
        report["checks"].append({"name": name_, "ok": ok, "detail": detail})
        if not ok and not report["reason"]:
            report["reason"] = f"{name_}: {detail}"

    proc: asyncio.subprocess.Process | None = None
    runner: SealedRunner | None = None
    log_fp = None
    run_dir = RUNS_DIR / smoke_id
    try:
        # 1. The image exists and can be pinned. A registry or tag problem is the participant's to fix.
        try:
            report["image_digest"] = await resolve_image_digest(image_ref)
        except RuntimeError as exc:
            check("image", False, f"could not pull or inspect {image_ref}: {str(exc)[-300:]}")
            return report
        check("image", True, report["image_digest"])

        # 2. A throwaway dev server that knows only this agent. Events stay in its own log, not Redis.
        mc_port, control_port = _free_port_pair()
        hmac_secret = secrets.token_hex(24)
        spec = {
            "match_id": smoke_id,
            "seed": "smoke-test",
            "version": MC_VERSION,
            "duration_minutes": 15.0,
            "agents": [{"agent_id": agent_id, "mc_username": name}],
        }
        try:
            server_dir = await asyncio.to_thread(
                prepare_server_dir, spec, mc_port, control_port, hmac_secret, False, "easy", False
            )
        except Exception as exc:
            raise PlatformError(f"preparing the dev server failed: {exc}") from exc
        log_fp = open(run_dir / "server.log", "ab")
        proc = await launch_paper(server_dir, log_fp)
        ctrl = ControlClient(base_url=f"http://127.0.0.1:{control_port}", secret=hmac_secret)
        try:
            await wait_for_control(ctrl, proc, timeout_s=BOOT_TIMEOUT_S)
        except Exception as exc:
            raise PlatformError(f"the dev server did not start: {exc}") from exc
        check("server", True, f"dev server on port {mc_port}")

        # 3. The agent's container, in the match sandbox: its own internal network, the bridge, no internet.
        runner = SealedRunner(match_id=smoke_id, mc_port=mc_port, mc_version=MC_VERSION, budget_usd=0.25, rpm_limit=10)
        try:
            launched = await runner.launch_agents(
                [{"agent_id": agent_id, "name": name, "mc_username": name, "division": "sealed", "image_ref": image_ref}]
            )
        except RuntimeError as exc:
            check("start", False, f"the container did not start: {str(exc)[-300:]}")
            return report
        container = launched[0]["container_name"]

        # 4. It joins.
        started = time.monotonic()
        joined = False
        while time.monotonic() - started < JOIN_TIMEOUT_S:
            state, exit_code = await _container_state(container)
            if state != "running":
                check("join", False, f"the container stopped before joining ({state}, exit code {exit_code})")
                return report
            if agent_id in (await ctrl.status()).get("online_agents", []):
                joined = True
                break
            await asyncio.sleep(POLL_S)
        if not joined:
            check("join", False, f"the player {name} did not join within {JOIN_TIMEOUT_S} s")
            return report
        check("join", True, f"joined after {time.monotonic() - started:.0f} s")

        # 5. The match goes live and the agent keeps running and connected for the test period.
        await ctrl.start_countdown(3)
        await asyncio.sleep(3)
        live_start = time.monotonic()
        offline_since: float | None = None
        longest_offline = 0.0
        while time.monotonic() - live_start < seconds:
            state, exit_code = await _container_state(container)
            if state != "running":
                check("run", False, f"the container stopped after {time.monotonic() - live_start:.0f} s "
                                    f"({state}, exit code {exit_code})")
                return report
            online = agent_id in (await ctrl.status()).get("online_agents", [])
            now = time.monotonic()
            if online:
                offline_since = None
            else:
                offline_since = offline_since or now
                longest_offline = max(longest_offline, now - offline_since)
                if longest_offline > MAX_OFFLINE_S:
                    check("run", False, f"disconnected for more than {MAX_OFFLINE_S} s")
                    return report
            await asyncio.sleep(POLL_S)
        check("run", True, f"ran and stayed connected for {seconds} s (longest gap {longest_offline:.0f} s)")
        report["passed"] = True
        report["reason"] = "ok"
        return report
    except PlatformError as exc:
        report["platform_error"] = True
        report["reason"] = f"the smoke test could not run: {exc}"
        return report
    finally:
        # The participant may see the start of their own agent's output: this is a test, not a match.
        try:
            report["log_tail"] = (await tail_agent_log(smoke_id, agent_id, lines=40))["lines"]
        except Exception:
            pass
        if runner:
            await runner.cleanup()
        if proc:
            await stop_paper(proc)
        if log_fp:
            log_fp.close()
        # The world is thrown away; the logs stay for the operator.
        shutil.rmtree(run_dir / "server" / "world", ignore_errors=True)
        shutil.rmtree(run_dir / "server" / "world_nether", ignore_errors=True)
        shutil.rmtree(run_dir / "server" / "world_the_end", ignore_errors=True)
        report["finished_at"] = _now()


async def serve(poll_s: float = 5.0) -> None:
    """Tests agents the API marked 'verifying', oldest request first. The state lives in Postgres, so a
    restarted worker picks up where it stopped."""
    from arena.db.database import engine
    from arena.db.migrate import migrate

    await migrate()
    print(f"[smoke] waiting for agents to verify ({SMOKE_SECONDS} s test)", flush=True)
    while True:
        async with engine.begin() as conn:
            row = (
                await conn.execute(
                    text(
                        "SELECT id, name, division, image_ref FROM agents WHERE status = 'verifying' "
                        "ORDER BY verify_requested_at ASC NULLS FIRST LIMIT 1"
                    )
                )
            ).mappings().first()
        if not row:
            await asyncio.sleep(poll_s)
            continue

        print(f"[smoke] testing {row['id']} ({row['image_ref']})", flush=True)
        if row["division"] != "sealed" or not row["image_ref"]:
            report = {"passed": False, "platform_error": True, "reason": "only Sealed agents with an image are smoke tested"}
        else:
            report = await run_smoke(row["id"], row["name"], row["image_ref"])
        status = "verified" if report["passed"] else ("registered" if report.get("platform_error") else "failed")
        print(f"[smoke] {row['id']}: {status} ({report['reason']})", flush=True)
        async with engine.begin() as conn:
            # Only if the agent was not changed while it was being tested.
            await conn.execute(
                text(
                    "UPDATE agents SET status = :st, verify_report = CAST(:report AS jsonb) "
                    "WHERE id = :aid AND status = 'verifying' AND image_ref IS NOT DISTINCT FROM :img"
                ),
                {"st": status, "report": json.dumps(report), "aid": row["id"], "img": row["image_ref"]},
            )
            await conn.execute(
                text("INSERT INTO audit_log (actor, action, target) VALUES ('smoke-test', :action, :target)"),
                {"action": f"agent.{status}", "target": row["id"]},
            )


def main() -> None:
    parser = argparse.ArgumentParser(description="Smoke test Sealed agent images.")
    parser.add_argument("--worker", action="store_true", help="test agents queued by POST /v1/agents/{id}/verify")
    parser.add_argument("--image", help="test one image without the database")
    parser.add_argument("--name", default="SmokeBot", help="player name for --image")
    parser.add_argument("--seconds", type=int, default=SMOKE_SECONDS)
    args = parser.parse_args()
    if args.worker:
        asyncio.run(serve())
    elif args.image:
        report = asyncio.run(run_smoke(f"smoke_{args.name.lower()}", args.name, args.image, args.seconds))
        print(json.dumps(report, indent=2))
        raise SystemExit(0 if report["passed"] else 1)
    else:
        parser.error("pass --worker or --image")


if __name__ == "__main__":
    main()
