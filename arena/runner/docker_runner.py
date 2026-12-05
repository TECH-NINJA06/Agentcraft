"""Network-isolated Docker runner for Sealed Division agent containers."""

import asyncio
import base64
from collections import deque
from dataclasses import dataclass, field
import json
import os
from pathlib import Path
import re
from typing import Any

from arena.proxy.tokens import mint_agent_token, revoke_match_tokens

RUNS_DIR = Path(__file__).resolve().parents[2] / ".run" / "matches"
BRIDGE_IMAGE = os.environ.get("ARENA_BRIDGE_IMAGE", "python:3.13-alpine")
DEFAULT_PROXY_PORT = int(os.environ.get("ARENA_PROXY_PORT", "8003"))
DEFAULT_CPUS = os.environ.get("ARENA_SEALED_CPUS", "2.0")
DEFAULT_MEMORY = os.environ.get("ARENA_SEALED_MEMORY", "2g")
DEFAULT_PIDS_LIMIT = int(os.environ.get("ARENA_SEALED_PIDS", "128"))
# e.g. "runsc" for gVisor, where the host has it installed (Linux only). Empty: Docker's default runtime.
SANDBOX_RUNTIME = os.environ.get("ARENA_SEALED_RUNTIME", "")

# Lightweight dual-port TCP forwarder executed inside the dual-homed bridge container.
BRIDGE_SCRIPT = r"""
import asyncio, os, signal

TARGET_HOST = os.environ["TARGET_HOST"]
FORWARDS = [
    (25565, int(os.environ["TARGET_MC_PORT"])),
    (8003, int(os.environ["TARGET_PROXY_PORT"])),
]

async def pipe(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
    try:
        while data := await reader.read(65536):
            writer.write(data)
            await writer.drain()
    except Exception:
        pass
    finally:
        try:
            writer.close()
        except Exception:
            pass

async def forward_conn(
    client_r: asyncio.StreamReader,
    client_w: asyncio.StreamWriter,
    target_port: int,
) -> None:
    try:
        up_r, up_w = await asyncio.open_connection(TARGET_HOST, target_port)
    except Exception:
        client_w.close()
        return
    await asyncio.gather(pipe(client_r, up_w), pipe(up_r, client_w))

async def main() -> None:
    servers = []
    for listen_port, target_port in FORWARDS:
        srv = await asyncio.start_server(
            lambda r, w, tp=target_port: forward_conn(r, w, tp),
            "0.0.0.0",
            listen_port,
        )
        servers.append(srv)
    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            loop.add_signal_handler(sig, stop.set)
        except NotImplementedError:
            pass
    await stop.wait()
    for srv in servers:
        srv.close()

asyncio.run(main())
"""


def _safe_slug(val: str) -> str:
    return re.sub(r"[^a-zA-Z0-9_.-]+", "-", val).strip("-").lower()


async def _run_docker(*args: str, check: bool = True) -> tuple[int, str, str]:
    proc = await asyncio.create_subprocess_exec(
        "docker",
        *args,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    out_b, err_b = await proc.communicate()
    out = out_b.decode("utf-8", errors="replace").strip()
    err = err_b.decode("utf-8", errors="replace").strip()
    if check and proc.returncode != 0:
        raise RuntimeError(f"docker {' '.join(args)} failed ({proc.returncode}): {err or out}")
    return proc.returncode or 0, out, err


async def resolve_image_digest(image_ref: str) -> str:
    """Resolve a pinned sha256 digest (RepoDigest or local image Id), pulling if missing."""
    code, out, _ = await _run_docker(
        "image", "inspect", "--format", "{{json .RepoDigests}}||{{.Id}}", image_ref, check=False
    )
    if code != 0:
        await _run_docker("pull", image_ref)
        _, out, _ = await _run_docker(
            "image", "inspect", "--format", "{{json .RepoDigests}}||{{.Id}}", image_ref
        )
    repo_part, _, img_id = out.partition("||")
    try:
        repo_digests = json.loads(repo_part) if repo_part else []
    except json.JSONDecodeError:
        repo_digests = []
    return repo_digests[0] if repo_digests else img_id


def _pinned(image_ref: str, digest: str) -> str:
    """image@sha256:... from a repo digest ("repo@sha256:..."), or the local image id ("sha256:...")."""
    if "@sha256:" in digest:
        return digest
    if digest.startswith("sha256:"):
        return digest
    return image_ref


@dataclass
class SealedContainerHandle:
    agent_id: str
    agent_name: str
    container_name: str
    container_id: str
    image_ref: str
    image_digest: str
    log_path: Path
    budget_usd: float
    rpm_limit: int
    log_task: asyncio.Task | None = None

    def summary(self) -> dict[str, Any]:
        return {
            "agent_id": self.agent_id,
            "agent_name": self.agent_name,
            "container_name": self.container_name,
            "container_id": self.container_id[:12],
            "image_ref": self.image_ref,
            "image_digest": self.image_digest,
            "log_path": str(self.log_path),
            "budget_usd": self.budget_usd,
            "rpm_limit": self.rpm_limit,
        }


@dataclass
class SealedRunner:
    match_id: str
    mc_port: int
    mc_version: str = "1.21.11"
    proxy_port: int = DEFAULT_PROXY_PORT
    cpus: str = DEFAULT_CPUS
    memory: str = DEFAULT_MEMORY
    pids_limit: int = DEFAULT_PIDS_LIMIT
    budget_usd: float = 5.0
    rpm_limit: int = 60
    allowed_models: list[str] | None = None
    handles: dict[str, SealedContainerHandle] = field(default_factory=dict)
    _network_created: bool = False
    _bridge_started: bool = False

    @property
    def network_name(self) -> str:
        return f"arena-sealed-{_safe_slug(self.match_id)}"

    def agent_network(self, agent_id: str) -> str:
        """One internal network per agent, shared only with the bridge: agents cannot reach each other."""
        return f"arena-sealed-{_safe_slug(self.match_id)}-{_safe_slug(agent_id)}"

    @property
    def bridge_name(self) -> str:
        return f"arena-bridge-{_safe_slug(self.match_id)}"

    @property
    def agents_log_dir(self) -> Path:
        return RUNS_DIR / self.match_id / "agents"

    async def setup_network(self) -> None:
        # Remove any stale network/bridge from a prior aborted run of the same match_id
        await _run_docker("rm", "-f", self.bridge_name, check=False)
        await _run_docker("network", "rm", self.network_name, check=False)

        self._network_created = True  # networks are made per agent, see attach_agent_network

        encoded_bridge = base64.b64encode(BRIDGE_SCRIPT.encode("utf-8")).decode("ascii")
        await _run_docker(
            "run",
            "-d",
            "--name",
            self.bridge_name,
            "--label",
            f"agentcraft.match_id={self.match_id}",
            "--label",
            "agentcraft.role=bridge",
            "--add-host=host.docker.internal:host-gateway",
            "--cpus",
            "0.5",
            "--memory",
            "128m",
            "--memory-swap",
            "128m",
            "--pids-limit",
            "64",
            "--read-only",
            "--cap-drop=ALL",
            "--security-opt=no-new-privileges",
            "-e",
            "TARGET_HOST=host.docker.internal",
            "-e",
            f"TARGET_MC_PORT={self.mc_port}",
            "-e",
            f"TARGET_PROXY_PORT={self.proxy_port}",
            BRIDGE_IMAGE,
            "python",
            "-u",
            "-c",
            f"import base64; exec(base64.b64decode('{encoded_bridge}'))",
        )
        self._bridge_started = True

        # Brief pause so Python inside the bridge finishes binding 25565 and 8003
        await asyncio.sleep(0.6)

    async def attach_agent_network(self, agent_id: str) -> str:
        """--internal strips the external gateway, so the agent has no internet. The bridge joins under the
        alias arena-gateway and is the only other member."""
        name = self.agent_network(agent_id)
        await _run_docker("network", "rm", name, check=False)
        await _run_docker(
            "network", "create", "--driver", "bridge", "--internal",
            "--label", f"agentcraft.match_id={self.match_id}", "--label", f"agentcraft.agent_id={agent_id}",
            name,
        )
        await _run_docker("network", "connect", "--alias", "arena-gateway", name, self.bridge_name)
        return name

    async def launch_agents(
        self,
        agents: list[dict[str, Any]],
        extra_env: dict[str, str] | None = None,
    ) -> list[dict[str, Any]]:
        sealed = [a for a in agents if a.get("division") == "sealed" and a.get("image_ref")]
        if not sealed:
            return []

        await self.setup_network()
        self.agents_log_dir.mkdir(parents=True, exist_ok=True)
        launched: list[dict[str, Any]] = []

        for agent in sealed:
            agent_id = agent["agent_id"]
            agent_name = agent["name"]
            image_ref = agent["image_ref"]
            digest = await resolve_image_digest(image_ref)

            claim = await mint_agent_token(
                match_id=self.match_id,
                agent_id=agent_id,
                budget_usd=self.budget_usd,
                rpm_limit=self.rpm_limit,
                allowed_models=self.allowed_models,
            )

            cname = f"arena-agent-{_safe_slug(self.match_id)}-{_safe_slug(agent_id)}"
            await _run_docker("rm", "-f", cname, check=False)
            network = await self.attach_agent_network(agent_id)

            env_map = {
                "ARENA_MATCH_ID": self.match_id,
                "ARENA_AGENT_ID": agent_id,
                "ARENA_AGENT_NAME": agent_name,
                "ARENA_MC_HOST": "arena-gateway",
                "ARENA_MC_PORT": "25565",
                "ARENA_MC_VERSION": self.mc_version,
                "OPENAI_BASE_URL": "http://arena-gateway:8003/v1",
                "OPENAI_API_KEY": claim["token"],
                "ARENA_PROXY_URL": "http://arena-gateway:8003/v1",
                # The names the spec's container contract promises participants.
                "MC_HOST": "arena-gateway",
                "MC_PORT": "25565",
                "MC_VERSION": self.mc_version,
                "MC_USERNAME": agent.get("mc_username") or agent_name,
                # say "!auth <token>" after joining (managed matches with join tokens)
                "ARENA_TOKEN": agent.get("join_token") or "",
                "MATCH_ID": self.match_id,
                "INFERENCE_PROXY_URL": "http://arena-gateway:8003/v1",
                "INFERENCE_KEY": claim["token"],
                "HOME": "/tmp",
            }
            if extra_env:
                env_map.update(extra_env)

            cmd = [
                "run",
                "-d",
                "--name",
                cname,
                "--network",
                network,
                "--label",
                f"agentcraft.match_id={self.match_id}",
                "--label",
                f"agentcraft.agent_id={agent_id}",
                "--label",
                "agentcraft.role=sealed-agent",
                "--cpus",
                str(self.cpus),
                "--memory",
                str(self.memory),
                "--memory-swap",
                str(self.memory),
                "--pids-limit",
                str(self.pids_limit),
                "--read-only",
                "--tmpfs",
                "/tmp:rw,nosuid,size=128m",
                "--cap-drop=ALL",
                "--security-opt=no-new-privileges",
            ]
            if SANDBOX_RUNTIME:
                cmd.append(f"--runtime={SANDBOX_RUNTIME}")
            for k, v in env_map.items():
                cmd.extend(["-e", f"{k}={v}"])
            # The image that was checked, not whatever the tag points to by now.
            cmd.append(_pinned(image_ref, digest))

            _, cid, _ = await _run_docker(*cmd)
            log_path = self.agents_log_dir / f"{agent_id}.log"
            handle = SealedContainerHandle(
                agent_id=agent_id,
                agent_name=agent_name,
                container_name=cname,
                container_id=cid,
                image_ref=image_ref,
                image_digest=digest,
                log_path=log_path,
                budget_usd=self.budget_usd,
                rpm_limit=self.rpm_limit,
            )
            handle.log_task = asyncio.create_task(
                self._stream_logs(cname, log_path),
                name=f"sealed-logs-{agent_id}",
            )
            self.handles[agent_id] = handle
            launched.append(handle.summary())

        return launched

    async def _stream_logs(self, container_name: str, log_path: Path) -> None:
        proc = await asyncio.create_subprocess_exec(
            "docker",
            "logs",
            "-f",
            "--timestamps",
            container_name,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.STDOUT,
        )
        try:
            with open(log_path, "wb") as fp:
                assert proc.stdout is not None
                while chunk := await proc.stdout.read(4096):
                    fp.write(chunk)
                    fp.flush()
        except asyncio.CancelledError:
            if proc.returncode is None:
                proc.terminate()
            raise
        finally:
            if proc.returncode is None:
                try:
                    proc.terminate()
                    await asyncio.wait_for(proc.wait(), timeout=2.0)
                except Exception:
                    proc.kill()

    async def cleanup(self) -> None:
        for h in list(self.handles.values()):
            if h.log_task and not h.log_task.done():
                h.log_task.cancel()
            await _run_docker("rm", "-f", h.container_name, check=False)
        self.handles.clear()

        if self._bridge_started:
            await _run_docker("rm", "-f", self.bridge_name, check=False)
            self._bridge_started = False

        if self._network_created:
            _, nets, _ = await _run_docker(
                "network", "ls", "--filter", f"label=agentcraft.match_id={self.match_id}", "--format", "{{.Name}}",
                check=False,
            )
            for name in [n for n in nets.splitlines() if n.strip()]:
                await _run_docker("network", "rm", name.strip(), check=False)
            self._network_created = False

        try:
            await revoke_match_tokens(self.match_id)
        except Exception:
            pass


async def tail_agent_log(match_id: str, agent_id: str, lines: int = 80) -> dict[str, Any]:
    log_path = RUNS_DIR / match_id / "agents" / f"{agent_id}.log"
    if not log_path.is_file():
        return {"match_id": match_id, "agent_id": agent_id, "exists": False, "lines": []}

    def _read() -> list[str]:
        with open(log_path, "r", encoding="utf-8", errors="replace") as fp:
            return [line.rstrip("\r\n") for line in deque(fp, maxlen=lines)]

    return {
        "match_id": match_id,
        "agent_id": agent_id,
        "exists": True,
        "lines": await asyncio.to_thread(_read),
    }