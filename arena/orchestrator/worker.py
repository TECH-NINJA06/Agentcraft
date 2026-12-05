"""Supervise a managed match end-to-end: server prep, ingestor, snapshots, and scoring.

    python -m arena.orchestrator.worker m_xxxxxxxxxxxx [--countdown 15] [--online-mode false]
"""

import argparse
import asyncio
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import secrets
import shutil
import subprocess
import time
import zipfile

from sqlalchemy import text

from arena.control_client import ControlClient
from arena.db.database import engine, ensure_match_and_partition
from arena.ingestor.worker import run_ingestor, backfill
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
# How often a crashed server is brought back before the match is given up as FAILED.
MAX_RESTARTS = int(os.environ.get("ARENA_MAX_RESTARTS", "3"))
# Agents prove who they are with a secret join token ("!auth <token>"): offline mode trusts usernames.
AGENT_AUTH = os.environ.get("ARENA_AGENT_AUTH", "1") != "0"
# Where match servers listen: 127.0.0.1 behind a tunnel on this machine (playit.gg), or 0.0.0.0 so friends
# on Tailscale can reach it. Agents still need their join token, whatever the address.
MC_BIND = os.environ.get("ARENA_MC_BIND", "127.0.0.1")

# Spectator camera accounts per match (arena/spectator): at most this many agents watched at once.
CAM_OBSERVERS = int(os.environ.get("ARENA_CAM_MAX", "4"))


def camera_observers(spec: dict, count: int = CAM_OBSERVERS) -> dict | None:
    """Accounts the spectator camera logs in with, or None. Never for a match with a Sealed agent: its
    spectators are kept 2 minutes behind, and a live camera would undo that."""
    if count <= 0 or any(a.get("division") == "sealed" for a in spec["agents"]):
        return None
    tag = secrets.token_hex(4)
    return {"names": [f"cam{tag}{i}" for i in range(count)], "token": secrets.token_urlsafe(24)}


def camera_file(match_id: str) -> Path:
    """Where the camera service finds a match's observer accounts. Never served by the API."""
    return RUNS_DIR / match_id / "camera.json"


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
    redis_enabled: bool = True,
    observers: dict | None = None,
    join_tokens: dict[str, str] | None = None,
    bind: str = "127.0.0.1",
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
        f"whitelistOnly: {json.dumps(observers['names'] if observers else [])},"
        f"properties: {{"
        f"  difficulty: {json.dumps(difficulty)},"
        f"  'level-seed': {json.dumps(spec['seed'])},"
        f"  'online-mode': {json.dumps(str(online_mode).lower())},"
        f"  'server-ip': {json.dumps(bind)},"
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
        if join_tokens:
            digest = hashlib.sha256(join_tokens[a["agent_id"]].encode("utf-8")).hexdigest()
            agent_lines.append(f"    token_sha256: {digest}")

    config_yml = "\n".join(
        [
            f"match_id: {match_id}",
            "log_dir: arena-logs",
            "mode: managed",
            "redis:",
            f"  enabled: {str(redis_enabled).lower()}",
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
            f"  require_auth: {'true' if join_tokens else 'false'}",
            "  auth_timeout_seconds: 15",
            "agents:",
            *agent_lines,
            *(
                [
                    "observers:",
                    f"  names: {json.dumps(observers['names'])}",
                    f"  token_sha256: {hashlib.sha256(observers['token'].encode('utf-8')).hexdigest()}",
                ]
                if observers
                else []
            ),
            "",
        ]
    )
    (plugin_dir / "config.yml").write_text(config_yml, encoding="utf-8")
    cam = camera_file(match_id)
    if observers:
        cam.write_text(json.dumps({
            "match_id": match_id,
            # the camera runs on this machine
            "host": bind if bind not in ("0.0.0.0", "") else "127.0.0.1",
            "port": mc_port,
            "version": spec.get("version") or "1.21.11",
            "names": observers["names"],
            "token": observers["token"],
            "agents": [{"agent_id": a["agent_id"], "mc_username": a["mc_username"]} for a in spec["agents"]],
            # the camera's HUD reads the agents' inventory and health from here
            "log": str(server_dir / "arena-logs" / f"{match_id}.jsonl"),
        }, indent=2) + "\n", encoding="utf-8")
    else:
        cam.unlink(missing_ok=True)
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


def restore_world_snapshot(server_dir: Path, snap_dir: Path) -> Path | None:
    """Puts the latest snapshot back in place of the worlds. Returns it, or None if there is none."""
    snaps = sorted(snap_dir.glob("snap_seq*.zip"), key=lambda p: p.stat().st_mtime) if snap_dir.exists() else []
    if not snaps:
        return None
    for folder_name in ("world", "world_nether", "world_the_end"):
        shutil.rmtree(server_dir / folder_name, ignore_errors=True)
    with zipfile.ZipFile(snaps[-1]) as zf:
        zf.extractall(server_dir)
    return snaps[-1]


async def launch_paper(server_dir: Path, log_fp) -> asyncio.subprocess.Process:
    """Starts a prepared server with its console on stdin (see console()) and its output in log_fp."""
    script = (
        f"import {{ launch }} from {json.dumps(SERVER_MJS.as_uri())};"
        f"const child = launch({json.dumps(str(server_dir))});"
        f"child.stdout.pipe(process.stdout);"
        f"child.stderr.pipe(process.stderr);"
        f"process.stdin.pipe(child.stdin);"
        f"child.on('exit', code => process.exit(code ?? 0));"
    )
    return await asyncio.create_subprocess_exec(
        "node", "--input-type=module", "-e", script,
        stdin=asyncio.subprocess.PIPE, stdout=log_fp, stderr=log_fp,
    )


async def stop_paper(proc: asyncio.subprocess.Process, timeout_s: float = 60.0) -> int | None:
    if proc.returncode is None:
        await console(proc, "stop")
        try:
            await asyncio.wait_for(proc.wait(), timeout=timeout_s)
        except TimeoutError:
            proc.kill()
            await proc.wait()
    return proc.returncode


async def console(proc: asyncio.subprocess.Process, line: str) -> None:
    if proc.stdin and proc.returncode is None:
        proc.stdin.write((line + "\n").encode("utf-8"))
        await proc.stdin.drain()


async def wait_for_log(log_file: Path, start: int, needle: str, timeout_s: float) -> bool:
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        with open(log_file, "rb") as fp:
            fp.seek(start)
            if needle.encode("utf-8") in fp.read():
                return True
        await asyncio.sleep(0.5)
    return False


async def consistent_snapshot(proc, log_file: Path, server_dir: Path, snap_dir: Path, seq: int) -> Path:
    """Copies the worlds while the server is not writing them: saving off, everything flushed, copy, saving on."""
    start = log_file.stat().st_size
    await console(proc, "save-off")
    await console(proc, "save-all flush")
    try:
        if not await wait_for_log(log_file, start, "Saved the game", 120):
            print("[orchestrator] the server did not confirm the save; the snapshot may be incomplete")
        return await asyncio.to_thread(take_world_snapshot, server_dir, snap_dir, seq)
    finally:
        await console(proc, "save-on")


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
    observers = None if online_mode else camera_observers(spec)
    join_tokens = {a["agent_id"]: secrets.token_hex(20) for a in spec["agents"]} if AGENT_AUTH else None
    server_dir = prepare_server_dir(
        spec, mc_port, control_port, hmac_secret, online_mode, difficulty, observers=observers,
        join_tokens=join_tokens, bind=MC_BIND,
    )
    if join_tokens:
        # Each owner reads their agent's token from the portal (GET /v1/matches/{id}/connection).
        async with engine.begin() as conn:
            for aid, tok in join_tokens.items():
                await conn.execute(
                    text("UPDATE match_agents SET join_token = :t WHERE match_id = :mid AND agent_id = :aid"),
                    {"t": tok, "mid": match_id, "aid": aid},
                )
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

    async def start_server() -> asyncio.subprocess.Process:
        return await asyncio.create_subprocess_exec(
            "node",
            "--input-type=module",
            "-e",
            launch_script,
            stdin=asyncio.subprocess.PIPE,
            stdout=log_fp,
            stderr=log_fp,
        )

    proc = await start_server()
    started_at = time.time()
    restarts = 0
    final_path = server_dir / "arena-logs" / f"{match_id}.final.json"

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
        sealed_agents = [
            {**a, "join_token": (join_tokens or {}).get(a["agent_id"])}
            for a in spec["agents"] if a.get("division") == "sealed" and a.get("image_ref")
        ]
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
        phase = "COUNTDOWN"
        while True:
            await asyncio.sleep(3.0)
            if proc.returncode is not None:
                # At the end of a match the plugin closes the log, writes final.json and stops the server
                # itself, often before this loop has seen the ENDED phase. That is not a crash.
                if phase == "ENDED" or (final_path.is_file() and final_path.stat().st_mtime >= started_at - 1):
                    break
                # A crash. The plugin resumes the match from its own log; the world comes back from the
                # last snapshot. What happened in between is lost, and the log says so (log.resumed).
                if restarts >= MAX_RESTARTS:
                    async with engine.begin() as conn:
                        await conn.execute(text("UPDATE matches SET state = 'FAILED' WHERE id = :mid"), {"mid": match_id})
                    raise RuntimeError(f"Paper crashed {restarts + 1} times (last exit code {proc.returncode}); match FAILED")
                restarts += 1
                restored = await asyncio.to_thread(restore_world_snapshot, server_dir, snap_dir)
                print(f"[orchestrator] Paper exited with {proc.returncode}; restart {restarts}/{MAX_RESTARTS}, "
                      + (f"world restored from {restored.name}" if restored else "no snapshot yet, world as saved"))
                async with engine.begin() as conn:
                    await conn.execute(
                        text("INSERT INTO audit_log (actor, action, target) VALUES ('orchestrator', 'server.restarted', :t)"),
                        {"t": f"{match_id}:{restarts}:{restored.name if restored else 'no-snapshot'}"},
                    )
                proc = await start_server()
                started_at = time.time()
                await wait_for_control(ctrl, proc)
                continue
            try:
                st = await ctrl.status()
                phase = st.get("phase") or phase
                if phase == "ENDED":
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
                await consistent_snapshot(proc, log_file, server_dir, snap_dir, int(seq))

        await asyncio.wait_for(proc.wait(), timeout=90.0)
        try:
            await asyncio.wait_for(ingestor_task, timeout=30.0)
        except Exception as exc:
            # The live pipeline is a convenience; the results come from the verified log below.
            print(f"[orchestrator] the ingestor did not finish cleanly ({exc!r}); the log fills any gap")
    finally:
        # The camera has nothing left to watch.
        camera_file(match_id).unlink(missing_ok=True)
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

    return await finalize_match(match_id, server_dir)


async def finalize_match(match_id: str, server_dir: Path | None = None) -> dict:
    """After the server has stopped: verify the log, fill the database from it, score, record the end.
    Also the way to finish a match whose orchestrator died after the server stopped (--finalize)."""
    server_dir = server_dir or RUNS_DIR / match_id / "server"
    jsonl_path = server_dir / "arena-logs" / f"{match_id}.jsonl"
    final_path = server_dir / "arena-logs" / f"{match_id}.final.json"
    if not final_path.is_file():
        raise RuntimeError(f"{final_path} is missing: the server did not close the log (still running?)")
    _, _, final_hash = verify_log.verify(str(jsonl_path))
    published = json.loads(final_path.read_text(encoding="utf-8"))
    if published["final_hash"] != final_hash:
        raise RuntimeError("Final log hash mismatch after server stop")

    # Whatever Redis dropped or the ingestor missed comes from the verified log file, so the results
    # below are computed from every event.
    filled = await backfill(match_id, jsonl_path)
    if filled["added"]:
        print(f"[orchestrator] {filled['added']} events missing from the database were restored from the log")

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
    parser.add_argument("--finalize", action="store_true",
                        help="the server has stopped but the match was not scored: verify, backfill, score")
    parser.add_argument("--mc-port", type=int, default=25565)
    parser.add_argument("--control-port", type=int, default=25585)
    parser.add_argument("--countdown", type=int, default=15)
    parser.add_argument("--wait-agents", type=int, default=60)
    parser.add_argument("--online-mode", action="store_true")
    parser.add_argument("--difficulty", default="hard")
    args = parser.parse_args()
    if args.finalize:
        print(json.dumps(asyncio.run(finalize_match(args.match_id)), indent=2, default=str))
        return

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