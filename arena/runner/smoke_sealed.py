"""Verify Slice 6B sealed Docker sandbox: egress isolation, proxy metering, logs, and cleanup.

    python -m arena.runner.smoke_sealed
"""

import asyncio
import os

from fastapi import FastAPI, Request
from sqlalchemy import text
import uvicorn

from arena.db.database import SessionLocal
from arena.runner.docker_runner import SealedRunner, _run_docker, tail_agent_log

REF_IMAGE = os.environ.get("ARENA_SEALED_REF_IMAGE", "agentcraft/reference-sealed:latest")


def _build_mock_upstream() -> FastAPI:
    app = FastAPI()

    @app.post("/v1/chat/completions")
    async def mock_chat(req: Request):
        body = await req.json()
        return {
            "id": "chatcmpl-sealed-smoke",
            "object": "chat.completion",
            "model": body.get("model", "test-model"),
            "choices": [
                {
                    "index": 0,
                    "message": {
                        "role": "assistant",
                        "content": None,
                        "tool_calls": [
                            {
                                "id": "call_1",
                                "type": "function",
                                "function": {
                                    "name": "report_status",
                                    "arguments": '{"plan":"Gather wood and craft stone tools"}',
                                },
                            }
                        ],
                    },
                    "finish_reason": "tool_calls",
                }
            ],
            "usage": {"prompt_tokens": 90, "completion_tokens": 25},
        }

    return app


async def _pick_match_and_agent() -> tuple[str, str, str]:
    async with SessionLocal() as db:
        row = (
            await db.execute(
                text(
                    "SELECT ma.match_id, ma.agent_id, a.name "
                    "FROM match_agents ma JOIN agents a ON ma.agent_id = a.id "
                    "ORDER BY ma.match_id DESC LIMIT 1"
                )
            )
        ).mappings().first()
        if not row:
            raise RuntimeError("No match_agents found in Postgres.")
        return row["match_id"], row["agent_id"], row["name"]


async def _usage_count(match_id: str, agent_id: str) -> int:
    async with SessionLocal() as db:
        return int(
            (
                await db.execute(
                    text("SELECT COUNT(*) FROM inference_usage WHERE match_id = :m AND agent_id = :a"),
                    {"m": match_id, "a": agent_id},
                )
            ).scalar_one()
        )


async def run_smoke() -> None:
    match_id, agent_id, agent_name = await _pick_match_and_agent()
    before_count = await _usage_count(match_id, agent_id)
    print(f"Testing Slice 6B sandbox: match={match_id} agent={agent_id} ({agent_name})")

    mock_server = uvicorn.Server(
        uvicorn.Config(_build_mock_upstream(), host="127.0.0.1", port=8099, log_level="warning")
    )
    mock_task = asyncio.create_task(mock_server.serve())
    await asyncio.sleep(0.5)

    runner = SealedRunner(
        match_id=match_id,
        mc_port=25600,
        proxy_port=8003,
        cpus="1.0",
        memory="512m",
        budget_usd=1.0,
    )

    try:
        launched = await runner.launch_agents(
            [
                {
                    "agent_id": agent_id,
                    "name": agent_name,
                    "division": "sealed",
                    "image_ref": REF_IMAGE,
                },
                # A second agent, only to check that the two cannot reach each other.
                {
                    "agent_id": agent_id + "_rival",
                    "name": agent_name + "-rival",
                    "division": "sealed",
                    "image_ref": REF_IMAGE,
                },
            ],
            extra_env={
                "ARENA_SKIP_MC": "1",
                "ARENA_SEALED_MODEL": "mock/test-model",
                "ARENA_MAX_STEPS": "2",
                "ARENA_STEP_INTERVAL_MS": "500",
                "ARENA_HOLD_OPEN_S": "20",
            },
        )
        assert len(launched) == 2
        cname = launched[0]["container_name"]
        rival = launched[1]["container_name"]
        print(f"Launched container={cname} digest={launched[0]['image_digest'][:28]}...")

        # Wait for the agent to complete 2 tool-calling steps against the proxy
        await asyncio.sleep(3.5)

        # 1. Verify public internet egress is BLOCKED inside the sealed container
        code_net, out_net, _ = await _run_docker(
            "exec",
            cname,
            "node",
            "-e",
            "fetch('https://1.1.1.1',{signal:AbortSignal.timeout(2500)}).then(()=>process.exit(0)).catch(()=>process.exit(1))",
            check=False,
        )
        assert code_net != 0, f"SECURITY FAIL: container reached 1.1.1.1 ({out_net})"
        print("Egress block OK: https://1.1.1.1 unreachable from inside sandbox")

        # 2. Verify non-bridged host services (e.g., Postgres 5433) are BLOCKED
        code_pg, _, _ = await _run_docker(
            "exec",
            cname,
            "node",
            "-e",
            "const net=require('net');const s=net.connect(5433,'arena-gateway',()=>process.exit(0));s.on('error',()=>process.exit(1));setTimeout(()=>process.exit(1),2000);",
            check=False,
        )
        assert code_pg != 0, "SECURITY FAIL: container reached non-bridged port 5433"
        print("Port isolation OK: arena-gateway:5433 refused")

        # 2b. Verify sealed agents cannot reach each other: the rival's address does not even route.
        # A refused connection would mean the packets got there; a timeout means they did not.
        _, rival_ip, _ = await _run_docker(
            "inspect", "--format", "{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}", rival
        )
        rival_ip = rival_ip.split()[0]
        code_peer, out_peer, _ = await _run_docker(
            "exec",
            cname,
            "node",
            "-e",
            f"const net=require('net');const s=net.connect(25565,'{rival_ip}',()=>{{console.log('connected');process.exit(0)}});"
            "s.on('error',e=>{console.log(e.code);process.exit(e.code==='ECONNREFUSED'?0:1)});"
            "setTimeout(()=>{console.log('timeout');process.exit(1)},2500);",
            check=False,
        )
        assert code_peer != 0, f"SECURITY FAIL: one sealed agent reached another at {rival_ip} ({out_peer})"
        print(f"Agent isolation OK: the rival at {rival_ip} is unreachable ({out_peer.strip()})")
        code_gw, out_gw, _ = await _run_docker(
            "exec",
            cname,
            "node",
            "-e",
            "const net=require('net');const s=net.connect(8003,'arena-gateway',()=>process.exit(0));s.on('error',()=>process.exit(1));setTimeout(()=>process.exit(1),2500);",
            check=False,
        )
        assert code_gw == 0, "the bridge itself must stay reachable"
        print("Bridge OK: arena-gateway:8003 reachable")

        # 3. Verify metered inference proxy recorded the container's calls in Postgres
        after_count = await _usage_count(match_id, agent_id)
        assert after_count >= before_count + 2, f"Expected >=2 new usage rows, got {after_count - before_count}"
        print(f"Proxy metering OK: +{after_count - before_count} calls recorded in inference_usage")

        # 4. Verify agent stdout/stderr log streaming to disk
        log_tail = await tail_agent_log(match_id, agent_id, lines=20)
        assert log_tail["exists"] and any("report_status" in ln for ln in log_tail["lines"]), log_tail
        print(f"Log capture OK: {len(log_tail['lines'])} lines captured in agents/{agent_id}.log")
    finally:
        await runner.cleanup()
        mock_server.should_exit = True
        await mock_task

    # 5. Verify zero orphan containers or internal networks remain
    _, ps_out, _ = await _run_docker(
        "ps", "-a", "--filter", f"label=agentcraft.match_id={match_id}", "--format", "{{.Names}}"
    )
    _, net_out, _ = await _run_docker(
        "network", "ls", "--filter", f"label=agentcraft.match_id={match_id}", "--format", "{{.Name}}"
    )
    assert not ps_out, f"Orphan containers left behind: {ps_out}"
    assert not net_out, f"Orphan networks left behind: {net_out}"
    print("Cleanup OK: 0 orphan containers, 0 orphan networks")
    print("PASS  Slice 6B sealed container runner verified!")


if __name__ == "__main__":
    asyncio.run(run_smoke())