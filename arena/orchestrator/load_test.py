"""Load test and soak: N bots in one managed match, spreading out like agents exploring apart.

Measures what the spec's scaling note is about (Paper runs the world on one thread): tick rate, tick time,
loaded chunks, heap, and whether the agents stay connected. With the pipeline on it also checks the
Phase 3 gate's "no lost events": every line of the referee's log must be in Postgres.

    python -m arena.orchestrator.load_test --agents 32 --minutes 10                 # Phase 5 gate
    python -m arena.orchestrator.load_test --agents 8 --minutes 1440                # Phase 3 gate: 24 h soak
    python -m arena.orchestrator.load_test --agents 16 --minutes 5 --server-only    # Paper only: no Redis/Postgres

Writes .run/matches/<match>/load_report.json and exits 0 when every check passed.
"""

import argparse
import asyncio
import json
import os
import secrets
import statistics
import subprocess
import time
from datetime import datetime, timezone
from pathlib import Path

from arena.control_client import ControlClient
from arena.orchestrator.worker import (
    REPO_ROOT,
    RUNS_DIR,
    camera_file,
    camera_observers,
    launch_paper,
    prepare_server_dir,
    stop_paper,
    wait_for_control,
)
from arena.scoring import verify_log

BOTS_JS = Path(__file__).with_name("load_bots.mjs")
MODULES_FROM = REPO_ROOT / "reference-agent" / "package.json"


def _pct(values: list[float], q: float) -> float:
    if not values:
        return 0.0
    ordered = sorted(values)
    return ordered[min(len(ordered) - 1, int(q * len(ordered)))]


async def run(
    agents: int,
    minutes: float,
    server_only: bool,
    mc_port: int,
    control_port: int,
    min_avg_tps: float,
    min_p05_tps: float,
    sample_s: float,
    stagger_ms: int,
    camera: bool = False,
) -> dict:
    match_id = f"m_load_{agents}a_{datetime.now(timezone.utc).strftime('%Y%m%d%H%M%S')}"
    run_dir = RUNS_DIR / match_id
    spec = {
        "match_id": match_id,
        "seed": "load-test",
        "version": "1.21.11",
        "duration_minutes": minutes + 30,
        "agents": [{"agent_id": f"load_{i + 1}", "mc_username": f"LoadBot{i + 1}"} for i in range(agents)],
    }
    secret = secrets.token_hex(24)

    ingestor_task = None
    if not server_only:
        from arena.ingestor.worker import run_ingestor

        ingestor_task = asyncio.create_task(run_ingestor(match_id, stop_on_close=True))

    # --camera: observer accounts for arena/spectator, as a real Open match gets them.
    observers = camera_observers(spec) if camera else None
    server_dir = await asyncio.to_thread(
        prepare_server_dir, spec, mc_port, control_port, secret, False, "easy", not server_only, observers
    )
    log_fp = open(run_dir / "server.log", "ab")
    proc = await launch_paper(server_dir, log_fp)
    ctrl = ControlClient(base_url=f"http://127.0.0.1:{control_port}", secret=secret)
    bots: subprocess.Popen | None = None
    samples: list[dict] = []
    crashed_at: float | None = None
    join_seconds: float | None = None
    peak_online = 0
    print(f"[load] {match_id}: {agents} bots for {minutes} min, pipeline {'off' if server_only else 'on'}", flush=True)
    try:
        await wait_for_control(ctrl, proc, timeout_s=300)
        await ctrl.compute_spawns(radius=250)

        bots_log = open(run_dir / "bots.log", "ab")
        bots = subprocess.Popen(
            ["node", str(BOTS_JS), "127.0.0.1", str(mc_port), str(agents), "LoadBot", str(MODULES_FROM), str(stagger_ms)],
            stdout=bots_log,
            stderr=subprocess.STDOUT,
        )

        join_start = time.monotonic()
        join_deadline = join_start + agents * stagger_ms / 1000 + 120
        while time.monotonic() < join_deadline:
            online = len((await ctrl.status()).get("online_agents", []))
            peak_online = max(peak_online, online)
            if online >= agents:
                join_seconds = time.monotonic() - join_start
                break
            await asyncio.sleep(2)
        print(f"[load] {peak_online}/{agents} joined" + (f" in {join_seconds:.0f} s" if join_seconds else ""), flush=True)

        await ctrl.start_countdown(5)
        await asyncio.sleep(6)
        live_start = time.monotonic()
        next_print = live_start + 60
        while time.monotonic() - live_start < minutes * 60:
            if proc.returncode is not None:
                crashed_at = time.monotonic() - live_start
                print(f"[load] Paper exited with {proc.returncode} after {crashed_at:.0f} s", flush=True)
                break
            asked = time.monotonic()
            try:
                st = await asyncio.wait_for(ctrl.status(), timeout=30)
            except Exception as exc:
                samples.append({"t": round(asked - live_start, 1), "error": str(exc)[:120]})
                await asyncio.sleep(sample_s)
                continue
            sample = {
                "t": round(asked - live_start, 1),
                "online": len(st.get("online_agents", [])),
                "tps": st.get("tps_1m"),
                "mspt": st.get("mspt"),
                "chunks": st.get("loaded_chunks"),
                "heap_mb": st.get("heap_used_mb"),
                # The status call waits for the server thread, so a slow answer is lag as well.
                "status_ms": round((time.monotonic() - asked) * 1000),
                "phase": st.get("phase"),
            }
            samples.append(sample)
            peak_online = max(peak_online, sample["online"])
            if time.monotonic() >= next_print:
                next_print += 60
                print(
                    f"[load] {sample['t'] / 60:5.1f} min  online {sample['online']:>2}  tps {sample['tps']}  "
                    f"mspt {sample['mspt']}  chunks {sample['chunks']}  heap {sample['heap_mb']} MB",
                    flush=True,
                )
            await asyncio.sleep(sample_s)

        if proc.returncode is None:
            try:
                await ctrl.end_match(reason="load_test")
            except Exception as exc:
                print(f"[load] end_match failed: {exc}", flush=True)
            await asyncio.sleep(3)
    finally:
        camera_file(match_id).unlink(missing_ok=True)
        if bots and bots.poll() is None:
            bots.terminate()
        exit_code = await stop_paper(proc)
        log_fp.close()

    # The referee's log: hash chain intact, and how many events it holds.
    jsonl = server_dir / "arena-logs" / f"{match_id}.jsonl"
    chain_ok, chain_error, log_lines = False, "", 0
    try:
        await asyncio.to_thread(verify_log.verify, str(jsonl))
        chain_ok = True
    except Exception as exc:
        chain_error = str(exc)[:200]
    if jsonl.is_file():
        with open(jsonl, "rb") as fp:
            log_lines = sum(1 for _ in fp)

    db_events = None
    if ingestor_task:
        try:
            await asyncio.wait_for(ingestor_task, timeout=120)
        except Exception as exc:
            print(f"[load] ingestor did not finish cleanly: {exc}", flush=True)
            ingestor_task.cancel()
        from sqlalchemy import text

        from arena.db.database import engine

        async with engine.begin() as conn:
            db_events = (
                await conn.execute(text("SELECT COUNT(*) FROM events WHERE match_id = :m"), {"m": match_id})
            ).scalar_one()

    good = [s for s in samples if "error" not in s and s.get("tps") is not None]
    tps = [float(s["tps"]) for s in good]
    mspt = [float(s["mspt"]) for s in good]
    online_share = statistics.mean(s["online"] / agents for s in good) if good else 0.0
    summary = {
        "samples": len(samples),
        "failed_status_calls": len(samples) - len(good),
        "tps_avg": round(statistics.mean(tps), 2) if tps else None,
        "tps_p05": round(_pct(tps, 0.05), 2) if tps else None,
        "tps_min": round(min(tps), 2) if tps else None,
        "mspt_avg": round(statistics.mean(mspt), 2) if mspt else None,
        "mspt_p95": round(_pct(mspt, 0.95), 2) if mspt else None,
        "mspt_max": round(max(mspt), 2) if mspt else None,
        "status_ms_p95": _pct([s["status_ms"] for s in good], 0.95) if good else None,
        "chunks_max": max((s["chunks"] or 0) for s in good) if good else None,
        "heap_mb_max": max((s["heap_mb"] or 0) for s in good) if good else None,
        "online_share": round(online_share, 3),
        "peak_online": peak_online,
        "join_seconds": round(join_seconds) if join_seconds else None,
        "log_events": log_lines,
        "db_events": db_events,
        "paper_exit_code": exit_code,
    }
    checks = {
        "all_agents_joined": peak_online >= agents,
        "no_crash": crashed_at is None,
        "tps_avg": bool(tps) and statistics.mean(tps) >= min_avg_tps,
        "tps_p05": bool(tps) and _pct(tps, 0.05) >= min_p05_tps,
        "agents_stayed_online": online_share >= 0.95,
        "log_chain_valid": chain_ok,
    }
    if db_events is not None:
        checks["no_lost_events"] = db_events == log_lines
    report = {
        "match_id": match_id,
        "agents": agents,
        "minutes": minutes,
        "pipeline": not server_only,
        "thresholds": {"min_avg_tps": min_avg_tps, "min_p05_tps": min_p05_tps},
        "machine": {"cpus": os.cpu_count()},
        "summary": summary,
        "checks": checks,
        "passed": all(checks.values()),
        "chain_error": chain_error,
        "crashed_after_s": crashed_at,
        "samples": samples,
    }
    (run_dir / "load_report.json").write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    return report


def main() -> None:
    parser = argparse.ArgumentParser(description="Load test or soak a managed match with bot players.")
    parser.add_argument("--agents", type=int, default=32)
    parser.add_argument("--minutes", type=float, default=10)
    parser.add_argument("--server-only", action="store_true", help="no Redis, ingestor or Postgres")
    parser.add_argument("--mc-port", type=int, default=25620)
    parser.add_argument("--control-port", type=int, default=25621)
    parser.add_argument("--min-avg-tps", type=float, default=18.0)
    parser.add_argument("--min-p05-tps", type=float, default=15.0)
    parser.add_argument("--sample-seconds", type=float, default=5.0)
    parser.add_argument("--stagger-ms", type=int, default=1500, help="time between bot joins")
    parser.add_argument("--camera", action="store_true", help="camera observer accounts for arena/spectator")
    args = parser.parse_args()
    report = asyncio.run(
        run(args.agents, args.minutes, args.server_only, args.mc_port, args.control_port,
            args.min_avg_tps, args.min_p05_tps, args.sample_seconds, args.stagger_ms, args.camera)
    )
    print(json.dumps({k: report[k] for k in ("match_id", "summary", "checks", "passed")}, indent=2))
    raise SystemExit(0 if report["passed"] else 1)


if __name__ == "__main__":
    main()
