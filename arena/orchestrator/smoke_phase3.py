"""End-to-end Phase 3 verification: API -> Orchestrator -> Paper -> Redis -> Ingestor -> Postgres -> Scorer."""

import asyncio
import os
import secrets
import subprocess
from pathlib import Path
import httpx
from sqlalchemy import text

from arena.control_client import ControlClient
from arena.db.database import engine
from arena.orchestrator.worker import RUNS_DIR, orchestrate

# Open agents play under their names, and a name belongs to one agent: fresh names for every run.
RUN = secrets.token_hex(2)


def bot_name(i: int) -> str:
    return f"Smoke{RUN}{i + 1}"

PUBLIC_API = os.environ.get("ARENA_PUBLIC_API", "http://127.0.0.1:8000")
ADMIN_API = os.environ.get("ARENA_ADMIN_API", "http://127.0.0.1:8001")
ADMIN_TOKEN = os.environ["ARENA_ADMIN_TOKEN"]
REF_AGENT_DIR = Path(__file__).resolve().parents[2] / "reference-agent"


async def post_json(client: httpx.AsyncClient, url: str, **kwargs) -> dict:
    res = await client.post(url, **kwargs)
    if res.is_error:
        raise RuntimeError(f"POST {url} failed ({res.status_code}): {res.text}")
    return res.json()

async def setup_match_via_api(count: int = 4) -> str:
    async with httpx.AsyncClient(timeout=15.0) as client:
        auth = await post_json(client, f"{PUBLIC_API}/v1/auth/github", json={"code": f"dev:smoke_{secrets.token_hex(4)}"})
        headers = {"Authorization": f"Bearer {auth['token']}"}

        team = await post_json(client, f"{PUBLIC_API}/v1/teams", json={"name": f"Team_{secrets.token_hex(3)}"}, headers=headers)
        agent_ids = []
        for i in range(count):
            ag = await post_json(
                client,
                f"{PUBLIC_API}/v1/agents",
                json={"team_id": team["id"], "name": bot_name(i), "division": "open", "model_declared": "scripted"},
                headers=headers,
            )
            agent_ids.append(ag["id"])

        admin_h = {"X-Admin-Token": ADMIN_TOKEN}
        tour = await post_json(
            client,
            f"{ADMIN_API}/v1/admin/tournaments",
            json={"name": "Phase3 Gate", "version": "1.21.11", "seed": "phase3-smoke-seed", "max_duration_hours": 1},
            headers=admin_h,
        )
        match = await post_json(
            client,
            f"{ADMIN_API}/v1/admin/matches",
            json={"tournament_id": tour["id"], "agent_ids": agent_ids},
            headers=admin_h,
        )
        return match["match_id"]

def spawn_mineflayer_bots(count: int, mc_port: int, tokens: dict[str, str | None]) -> list[subprocess.Popen]:
    procs = []
    for i in range(count):
        token = tokens.get(bot_name(i)) or ""
        bot_code = (
            f"import mineflayer from 'mineflayer';"
            f"const b = mineflayer.createBot({{ host: '127.0.0.1', port: {mc_port}, version: '1.21.11', username: '{bot_name(i)}', auth: 'offline' }});"
            # join tokens: prove who we are, as every agent must
            f"b.once('spawn', () => {{ if ('{token}') b.chat('!auth {token}'); }});"
            f"b.on('messagestr', m => {{ if (m === '[arena] match is live') b.chat('/gamemode creative'); }});"
            f"setInterval(() => {{}}, 1000);"
        )
        p = subprocess.Popen(
            ["node", "--input-type=module", "-e", bot_code],
            cwd=str(REF_AGENT_DIR),
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        procs.append(p)
    return procs


async def run_smoke() -> None:
    secret = secrets.token_hex(24)
    os.environ["ARENA_CONTROL_SECRET"] = secret
    mc_port = 25590
    control_port = 25591

    match_id = await setup_match_via_api(count=4)
    print(f"Created match {match_id}")

    orch_task = asyncio.create_task(
        orchestrate(
            match_id=match_id,
            mc_port=mc_port,
            control_port=control_port,
            countdown_seconds=5,
            wait_for_agents_s=25,
            online_mode=False,
            difficulty="easy",
        )
    )

    ctrl = ControlClient(base_url=f"http://127.0.0.1:{control_port}", secret=secret)
    bots: list[subprocess.Popen] = []
    try:
        for _ in range(90):
            try:
                st = await ctrl.status()
                if st.get("phase") == "LOBBY":
                    break
            except Exception:
                await asyncio.sleep(1.0)

        # Each owner would read their token from the portal; the smoke test reads them all.
        async with engine.begin() as conn:
            rows = (
                await conn.execute(
                    text(
                        "SELECT a.name, ma.join_token FROM match_agents ma JOIN agents a ON a.id = ma.agent_id "
                        "WHERE ma.match_id = :m"
                    ),
                    {"m": match_id},
                )
            ).mappings().all()
        tokens = {r["name"]: r["join_token"] for r in rows}
        print(f"join tokens issued: {sum(1 for t in tokens.values() if t)}/{len(tokens)}")
        bots = spawn_mineflayer_bots(4, mc_port, tokens)

        # Wait until LIVE + 6 seconds so bots connect, spawn, test command-block rule, and emit telemetry
        for _ in range(60):
            try:
                st = await ctrl.status()
                if st.get("phase") in ("LIVE", "PODIUM", "ENDED"):
                    break
            except Exception:
                pass
            await asyncio.sleep(1.0)
        await asyncio.sleep(6.0)
        await ctrl.end_match(reason="smoke_complete")
    finally:
        for b in bots:
            b.terminate()

    results = await orch_task
    jsonl_path = RUNS_DIR / match_id / "server" / "arena-logs" / f"{match_id}.jsonl"
    with open(jsonl_path, "rb") as fp:
        jsonl_lines = sum(1 for _ in fp)

    async with engine.begin() as conn:
        db_events = (
            await conn.execute(text("SELECT COUNT(*) FROM events WHERE match_id = :mid"), {"mid": match_id})
        ).scalar_one()
        violations = (
            await conn.execute(
                text("SELECT COUNT(*) FROM events WHERE match_id = :mid AND type = 'rule.violation'"),
                {"mid": match_id},
            )
        ).scalar_one()
        db_results = (
            await conn.execute(text("SELECT COUNT(*) FROM results WHERE match_id = :mid"), {"mid": match_id})
        ).scalar_one()

    print(f"JSONL events: {jsonl_lines} | Postgres events: {db_events} | Rule violations logged: {violations} | Ranked rows: {db_results}")
    assert jsonl_lines == db_events, f"Event count mismatch: {jsonl_lines} != {db_events}"
    assert violations >= 4, "Expected command_blocked rule.violation events from bots"
    assert db_results == 4, "Expected 4 scored rows in Postgres"
    print("PASS  Phase 3 end-to-end verification succeeded!")


if __name__ == "__main__":
    asyncio.run(run_smoke())