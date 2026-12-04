"""Supervise a managed match end-to-end: server prep, ingestor, snapshots, and scoring.

    python -m arena.orchestrator.worker m_xxxxxxxxxxxx [--countdown 15] [--online-mode false]
"""

import argparse
import asyncio
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import secrets
import subprocess
import time
import zipfile

from sqlalchemy import text

from arena.control_client import ControlClient
from arena.db.database import engine, ensure_match_and_partition
from arena.ingestor.worker import run_ingestor
from arena.runner.docker_runner import SealedRunner
from arena.scoring import verify_log
from arena.scoring.db_scorer import score_match_from_db

REPO_ROOT = Path(__file__).resolve().parents[2]
SERVER_MJS = REPO_ROOT / "arena" / "minecraft" / "server" / "server.mjs"
RUNS_DIR = REPO_ROOT / ".run" / "matches"

REDIS_HOST = os.environ.get("REDIS_HOST", "127.0.0.1")
REDIS_PORT = int(os.environ.get("REDIS_PORT", "6379"))
REDIS_PASSWORD = os.environ.get("REDIS_PASSWORD", "")
SNAPSHOT_INTERVAL_S = int(os.environ.get("ARENA_SNAPSHOT_SECONDS", "1800"))


async def load_match_spec(match_id: str) -> dict:
    async with engine.begin() as conn:
        await ensure_match_and_partition(conn, match_id)
        match = (
            await conn.execute(
                text(
                    "SELECT m.id, m.tournament_id, m.state, t.seed, t.version, "
                    "EXTRACT(EPOCH FROM COALESCE(t.max_duration, INTERVAL '72 hours')) AS max_seconds "
                    "FROM matches m LEFT JOIN tournaments t ON m.tournament_id = t.id "
                    "WHERE m.id = :mid"
                ),
                {"mid": match_id},
            )
        ).mappings().first()
        if not match:
            raise RuntimeError(f"match {match_id} not found")

        roster = (
            await conn.execute(
                text(
                    "SELECT a.id AS agent_id, a.name, a.name AS mc_username, "
                    "a.mc_uuid, a.division, a.image_ref "
                    "FROM match_agents ma "
                    "JOIN agents a ON ma.agent_id = a.id "
                    "WHERE ma.match_id = :mid"
                ),
                {"mid": match_id},
            )
        ).mappings().all()
        if not roster:
            raise RuntimeError(f"match {match_id} has no registered agents")

        return {
            "match_id": match["id"],
            "seed": match["seed"] or secrets.token_hex(8),
            "version": match["version"] or "1.21.11",
            "duration_minutes": max(1.0, float(match["max_seconds"]) / 60.0),
            "agents": [dict(r) for r in roster],
        }


def prepare_server_dir(
    spec: dict,
    mc_port: int,
    control_port: int,
    hmac_secret: str,
    online_mode: bool,
    difficulty: str,
) -> Path:
    match_id = spec["match_id"]
    match_dir = RUNS_DIR / match_id
    server_dir = match_dir / "server"
    server_dir.mkdir(parents=True, exist_ok=True)

    prep_agents = [
        {
            "agent_id": a["agent_id"],
            "mc_username": a["mc_username"],
            **({"mc_uuid": str(a["mc_uuid"])} if a.get("mc_uuid") else {}),
        }
        for a in spec["agents"]
    ]

    prep_script = (
        f"import {{ prepare }} from {json.dumps(SERVER_MJS.as_uri())};"
        f"await prepare({{"
        f"dir: {json.dumps(str(server_dir))},"
        f"port: {mc_port},"
        f"acceptEula: true,"
        f"matchId: {json.dumps(match_id)},"
        f"agents: {json.dumps(prep_agents)},"
        f"properties: {{"
        f"  difficulty: {json.dumps(difficulty)},"
        f"  'level-seed': {json.dumps(spec['seed'])},"
        f"  'online-mode': {json.dumps(str(online_mode).lower())},"
        f"  'enable-rcon': 'false',"
        f"  'enable-query': 'false',"
        f"  'view-distance': 10,"
        f"  'simulation-distance': 8"
        f"}}"
        f"}});"
    )
    subprocess.run(["node", "--input-type=module", "-e", prep_script], check=True)

    # Lock ops.json empty per server hardening rules
    (server_dir / "ops.json").write_text("[]\n", encoding="utf-8")

    # Write managed ArenaReferee config.yml
    plugin_dir = server_dir / "plugins" / "ArenaReferee"
    plugin_dir.mkdir(parents=True, exist_ok=True)
    agent_lines = []
    for a in spec["agents"]:
        agent_lines.append(f"  - agent_id: {a['agent_id']}")
        if online_mode and a.get("mc_uuid"):
            agent_lines.append(f"    mc_uuid: {a['mc_uuid']}")
        else:
            agent_lines.append(f"    mc_username: {a['mc_username']}")

    config_yml = "\n".join(
        [
            f"match_id: {match_id}",
            "log_dir: arena-logs",
            "mode: managed",
            "redis:",
            "  enabled: true",
            f"  host: {json.dumps(REDIS_HOST)}",
            f"  port: {REDIS_PORT}",
            f"  password: {json.dumps(REDIS_PASSWORD)}",
            "control:",
            '  bind: "127.0.0.1"',
            f"  port: {control_port}",
            f"  hmac_secret: {json.dumps(hmac_secret)}",
            "managed:",
            f"  duration_minutes: {spec['duration_minutes']:.2f}",
            "  podium_places: 3",
            "  podium_respawn_seconds: 300",
            "  spawn_radius: 250",
            "  spawn_protection_seconds: 600",
            "  combat_log_seconds: 15",
            "  reconnect_cooldown_seconds: 10",
            "agents:",
            *agent_lines,
            "",
        ]
    )
    (plugin_dir / "config.yml").write_text(config_yml, encoding="utf-8")
    return server_dir


def take_world_snapshot(server_dir: Path, snap_dir: Path, seq: int) -> Path:
    snap_dir.mkdir(parents=True, exist_ok=True)
    ts = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    archive = snap_dir / f"snap_seq{seq}_{ts}.zip"
    with zipfile.ZipFile(archive, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for folder_name in ("world", "world_nether", "world_the_end"):
            folder = server_dir / folder_name
            if not folder.exists():
                continue
            for path in folder.rglob("*"):
                if path.is_file() and path.name != "session.lock":
                    zf.write(path, path.relative_to(server_dir))
    return archive


async def wait_for_control(ctrl: ControlClient, proc: asyncio.subprocess.Process, timeout_s: int = 120) -> dict:
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        if proc.returncode is not None:
            raise RuntimeError(f"Paper exited early with code {proc.returncode}")
        try:
            return await ctrl.status()
        except Exception:
            await asyncio.sleep(1.0)
    raise TimeoutError("Timed out waiting for ArenaReferee control server")


async def orchestrate(
    match_id: str,
    mc_port: int = 25565,
    control_port: int = 25585,
    countdown_seconds: int = 15,
    wait_for_agents_s: int = 60,
    online_mode: bool = False,
    difficulty: str = "hard",
    hmac_secret: str | None = None,
) -> dict:
    spec = await load_match_spec(match_id)
    hmac_secret = hmac_secret or os.environ.get("ARENA_CONTROL_SECRET") or secrets.token_hex(24)
    server_dir = prepare_server_dir(spec, mc_port, control_port, hmac_secret, online_mode, difficulty)
    snap_dir = RUNS_DIR / match_id / "snapshots"
    log_file = RUNS_DIR / match_id / "server.log"

    ingestor_task = asyncio.create_task(run_ingestor(match_id, stop_on_close=True))

    launch_script = (
        f"import {{ launch }} from {json.dumps(SERVER_MJS.as_uri())};"
        f"const child = launch({json.dumps(str(server_dir))});"
        f"child.stdout.pipe(process.stdout);"
        f"child.stderr.pipe(process.stderr);"
        f"process.stdin.pipe(child.stdin);"
        f"child.on('exit', code => process.exit(code ?? 0));"
    )
    log_fp = open(log_file, "ab")
    proc = await asyncio.create_subprocess_exec(
        "node",
        "--input-type=module",
        "-e",
        launch_script,
        stdin=asyncio.subprocess.PIPE,
        stdout=log_fp,
        stderr=log_fp,
    )

    ctrl = ControlClient(base_url=f"http://127.0.0.1:{control_port}", secret=hmac_secret)
    sealed_runner: SealedRunner | None = None
    try:
        await wait_for_control(ctrl, proc)
        spawn_res = await ctrl.compute_spawns(radius=250)
        async with engine.begin() as conn:
            await conn.execute(text("UPDATE matches SET state = 'CONNECTED' WHERE id = :mid"), {"mid": match_id})
            for s in spawn_res.get("spawns", []):
                await conn.execute(
                    text(
                        "UPDATE match_agents SET spawn_x = :x, spawn_z = :z, spawn_score = :score "
                        "WHERE match_id = :mid AND agent_id = :aid"
                    ),
                    {"mid": match_id, "aid": s["agent_id"], "x": s["x"], "z": s["z"], "score": s["score"]},
                )

        # Spawn any sealed-division agent containers on an isolated --internal Docker network
        sealed_agents = [a for a in spec["agents"] if a.get("division") == "sealed" and a.get("image_ref")]
        if sealed_agents:
            sealed_runner = SealedRunner(
                match_id=match_id,
                mc_port=mc_port,
                mc_version=spec.get("version") or "1.21.11",
            )
            launched = await sealed_runner.launch_agents(sealed_agents)
            attestation = {
                "match_id": match_id,
                "attested_at": datetime.now(timezone.utc).isoformat(),
                "sandbox": {
                    "network_mode": "internal_bridge",
                    "egress_blocked": True,
                    "read_only_rootfs": True,
                    "cpus": sealed_runner.cpus,
                    "memory": sealed_runner.memory,
                    "pids_limit": sealed_runner.pids_limit,
                },
                "containers": launched,
            }
            attest_path = RUNS_DIR / match_id / "attestation.json"
            attest_path.write_text(
                json.dumps(attestation, sort_keys=True, indent=2) + "\n",
                encoding="utf-8",
            )
            async with engine.begin() as conn:
                for item in launched:
                    await conn.execute(
                        text("INSERT INTO audit_log (actor, action, target) VALUES ('orchestrator', 'sealed.attested', :target)"),
                        {"target": f"{match_id}:{item['agent_id']}:{item['image_digest'][:24]}"},
                    )
        # Wait until all agents join or lobby grace window expires
        expected = len(spec["agents"])
        lobby_deadline = time.monotonic() + wait_for_agents_s
        while time.monotonic() < lobby_deadline:
            st = await ctrl.status()
            if len(st.get("online_agents", [])) >= expected:
                break
            await asyncio.sleep(1.0)

        await ctrl.start_countdown(countdown_seconds)
        async with engine.begin() as conn:
            await conn.execute(text("UPDATE matches SET state = 'COUNTDOWN' WHERE id = :mid"), {"mid": match_id})

        last_snap = time.monotonic()
        while proc.returncode is None:
            await asyncio.sleep(3.0)
            try:
                st = await ctrl.status()
                if st.get("phase") == "ENDED":
                    break
            except Exception:
                pass

            if time.monotonic() - last_snap >= SNAPSHOT_INTERVAL_S:
                last_snap = time.monotonic()
                async with engine.begin() as conn:
                    seq = (
                        await conn.execute(
                            text("SELECT COALESCE(MAX(seq), 0) FROM events WHERE match_id = :mid"),
                            {"mid": match_id},
                        )
                    ).scalar_one()
                await asyncio.to_thread(take_world_snapshot, server_dir, snap_dir, int(seq))

        await asyncio.wait_for(proc.wait(), timeout=90.0)
        await asyncio.wait_for(ingestor_task, timeout=30.0)
    finally:
        if sealed_runner is not None:
            try:
                await sealed_runner.cleanup()
            except Exception:
                pass
        if proc.returncode is None:
            if proc.stdin:
                proc.stdin.write(b"stop\n")
                await proc.stdin.drain()
            try:
                await asyncio.wait_for(proc.wait(), timeout=45.0)
            except TimeoutError:
                proc.kill()
        if not ingestor_task.done():
            ingestor_task.cancel()
        log_fp.close()

    jsonl_path = server_dir / "arena-logs" / f"{match_id}.jsonl"
    final_path = server_dir / "arena-logs" / f"{match_id}.final.json"
    _, _, final_hash = verify_log.verify(str(jsonl_path))
    published = json.loads(final_path.read_text(encoding="utf-8"))
    if published["final_hash"] != final_hash:
        raise RuntimeError("Final log hash mismatch after server stop")

    results = await score_match_from_db(match_id)
    async with engine.begin() as conn:
        state = "DISPUTED" if results["disputes"] else "ENDED"
        await conn.execute(
            text("UPDATE matches SET state = :st, final_log_hash = :h WHERE id = :mid"),
            {"st": state, "h": final_hash, "mid": match_id},
        )
    return results


def main() -> None:
    parser = argparse.ArgumentParser(description="Run a managed Minecraft AI Arena match.")
    parser.add_argument("match_id")
    parser.add_argument("--mc-port", type=int, default=25565)
    parser.add_argument("--control-port", type=int, default=25585)
    parser.add_argument("--countdown", type=int, default=15)
    parser.add_argument("--wait-agents", type=int, default=60)
    parser.add_argument("--online-mode", action="store_true")
    parser.add_argument("--difficulty", default="hard")
    args = parser.parse_args()

    res = asyncio.run(
        orchestrate(
            match_id=args.match_id,
            mc_port=args.mc_port,
            control_port=args.control_port,
            countdown_seconds=args.countdown,
            wait_for_agents_s=args.wait_agents,
            online_mode=args.online_mode,
            difficulty=args.difficulty,
        )
    )
    print(json.dumps(res, indent=2))


if __name__ == "__main__":
    main()