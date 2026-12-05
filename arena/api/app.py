import asyncio
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import uuid

from fastapi import Depends, FastAPI, Header, HTTPException, Query
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, Response
import httpx
from typing import Literal

from pydantic import BaseModel, Field
from sqlalchemy import bindparam, text
from sqlalchemy.ext.asyncio import AsyncSession

from arena.api.schemas import (
    AdminMatchCreateIn,
    AgentCreateIn,
    AgentPatchIn,
    DisputeCreateIn,
    GitHubAuthIn,
    TeamCreateIn,
    TournamentCreateIn,
    TournamentEntryIn,
)
from arena.control_client import ControlClient
from arena.db.database import SessionLocal, engine, ensure_match_and_partition
from arena.db.migrate import migrate
from arena.orchestrator.manager import launcher_manager, read_runtime_from_redis
from arena.scoring import verify_log
from arena.scoring.db_scorer import score_match_from_db
from arena.proxy.tokens import mint_agent_token, revoke_match_tokens
from arena.runner.docker_runner import tail_agent_log

RUNS_DIR = Path(__file__).resolve().parents[2] / ".run" / "matches"

MC_SERVER_HOST = os.environ.get("ARENA_PUBLIC_MC_HOST", "127.0.0.1")
MC_SERVER_PORT = int(os.environ.get("ARENA_PUBLIC_MC_PORT", "25565"))
MC_VERSION = os.environ.get("ARENA_MC_VERSION", "1.21.11")
ADMIN_TOKEN = os.environ.get("ARENA_ADMIN_TOKEN", "")
# "dev:<name>" logins skip GitHub entirely. Off unless asked for: anyone could sign in as anyone.
DEV_AUTH = os.environ.get("ARENA_DEV_AUTH", "0") == "1"
SESSION_DAYS = int(os.environ.get("ARENA_SESSION_DAYS", "30"))
# Spectators see Sealed matches this far behind, so nobody can relay positions to an agent's owner.
SPECTATOR_DELAY_S = int(os.environ.get("ARENA_SPECTATOR_DELAY_S", "120"))
LIVE_STATES = ("CONNECTED", "COUNTDOWN", "LIVE", "PODIUM")
FINAL_STATES = ("ENDED", "PUBLISHED", "DISPUTED", "CANCELLED", "FAILED")
MATCH_ID_RE = re.compile(r"^m_[A-Za-z0-9_-]{1,60}$")


@asynccontextmanager
async def public_lifespan(_app: FastAPI):
    await migrate()
    yield


@asynccontextmanager
async def admin_lifespan(_app: FastAPI):
    await migrate()
    try:
        yield
    finally:
        await launcher_manager.shutdown_all()


public_app = FastAPI(title="Minecraft AI Arena API", version="1.0.0", lifespan=public_lifespan)
admin_app = FastAPI(title="Minecraft AI Arena Admin API", version="1.0.0", lifespan=admin_lifespan)

cors_origins = [o.strip() for o in os.environ.get("ARENA_CORS_ORIGINS", "*").split(",") if o.strip()]
for _app in (public_app, admin_app):
    _app.add_middleware(
        CORSMiddleware,
        allow_origins=cors_origins,
        allow_credentials=False,
        allow_methods=["*"],
        allow_headers=["*"],
    )


class MatchLaunchIn(BaseModel):
    countdown_seconds: int = 15
    wait_for_agents_s: int = 60
    online_mode: bool = False
    difficulty: str = "hard"
    mc_port: int | None = None
    control_port: int | None = None

class ProxyTokenMintIn(BaseModel):
    agent_ids: list[str] | None = None
    budget_usd: float = 5.0
    rpm_limit: int = 60
    allowed_models: list[str] | None = None
    ttl_s: int = 6 * 3600

class MatchStopIn(BaseModel):
    reason: str = "admin_stop"


class DisputeResolveIn(BaseModel):
    status: str = "resolved"
    resolution: str | None = None
    ruling: str | None = None
    recalculate_scores: bool = True


async def get_db():
    async with SessionLocal() as session:
        yield session


def new_id(prefix: str) -> str:
    return f"{prefix}_{uuid.uuid4().hex[:12]}"


async def _write_audit(db: AsyncSession, actor: str, action: str, target: str) -> None:
    await db.execute(
        text("INSERT INTO audit_log (actor, action, target) VALUES (:actor, :action, :target)"),
        {"actor": actor, "action": action, "target": target},
    )


def _token_hash(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


async def _new_session(db: AsyncSession, user_id: str) -> str:
    """A random token for the browser. Only its hash is stored."""
    token = "ses_" + secrets.token_urlsafe(32)
    await db.execute(
        text("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (:h, :uid, :exp)"),
        {"h": _token_hash(token), "uid": user_id, "exp": datetime.now(timezone.utc) + timedelta(days=SESSION_DAYS)},
    )
    return token


async def current_user(
    authorization: str | None = Header(default=None),
    db: AsyncSession = Depends(get_db),
) -> dict:
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(status_code=401, detail="missing bearer token")
    token = authorization.removeprefix("Bearer ").strip()
    row = (
        await db.execute(
            text(
                "SELECT u.id, u.email, u.github_id FROM sessions s JOIN users u ON s.user_id = u.id "
                "WHERE s.token_hash = :h AND s.expires_at > NOW()"
            ),
            {"h": _token_hash(token)},
        )
    ).mappings().first()
    if not row:
        raise HTTPException(status_code=401, detail="invalid or expired token")
    return dict(row)


# Matches run in offline mode unless this says otherwise; then a player's UUID follows from its name.
ONLINE_MODE = os.environ.get("ARENA_ONLINE_MODE", "0") == "1"


def offline_uuid(name: str) -> str:
    """What an offline-mode server calls a player (Java's UUID.nameUUIDFromBytes("OfflinePlayer:" + name))."""
    h = bytearray(hashlib.md5(f"OfflinePlayer:{name}".encode("utf-8")).digest())
    h[6] = (h[6] & 0x0F) | 0x30
    h[8] = (h[8] & 0x3F) | 0x80
    return str(uuid.UUID(bytes=bytes(h)))


MC_NAME_RE = re.compile(r"^[A-Za-z0-9_]{3,16}$")


def _check_open_name(division: str, name: str) -> None:
    """An Open agent joins under its name, so it has to be a Minecraft username."""
    if division == "open" and not MC_NAME_RE.match(name):
        raise HTTPException(
            status_code=400,
            detail="an Open agent's name is its Minecraft username: 3 to 16 letters, digits or underscores",
        )


def _default_uuid(division: str, name: str) -> str | None:
    """Open agents need a UUID to be verified; offline it is the name's, so nobody has to look it up."""
    return offline_uuid(name) if division == "open" and not ONLINE_MODE else None


def _valid_match_id(match_id: str) -> str:
    """Match ids end up in file paths; nothing else may."""
    if not MATCH_ID_RE.match(match_id):
        raise HTTPException(status_code=404, detail="match not found")
    return match_id


async def _match_view(db: AsyncSession, match_id: str) -> dict:
    """What the public may see of a match right now. Sealed matches are shown with a delay while they run."""
    row = (
        await db.execute(
            text(
                "SELECT m.state, EXISTS (SELECT 1 FROM match_agents ma JOIN agents a ON ma.agent_id = a.id "
                "WHERE ma.match_id = m.id AND a.division = 'sealed') AS sealed "
                "FROM matches m WHERE m.id = :mid"
            ),
            {"mid": match_id},
        )
    ).mappings().first()
    if not row:
        raise HTTPException(status_code=404, detail="match not found")
    live = row["state"] in LIVE_STATES
    delayed = bool(row["sealed"]) and live and SPECTATOR_DELAY_S > 0
    cutoff = datetime.now(timezone.utc) - timedelta(seconds=SPECTATOR_DELAY_S) if delayed else None
    return {"state": row["state"], "sealed": bool(row["sealed"]), "live": live, "cutoff": cutoff}


def _ts_filter(view: dict, column: str = "ts") -> tuple[str, dict]:
    if view["cutoff"] is None:
        return "", {}
    return f" AND {column} <= :cutoff", {"cutoff": view["cutoff"]}


async def _public_seed(db: AsyncSession, tournament_id: str, seed: str | None) -> str | None:
    """The seed stays secret until every match of the tournament is over (D4)."""
    counts = (
        await db.execute(
            text(
                "SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE state IN :final) AS over "
                "FROM matches WHERE tournament_id = :tid"
            ).bindparams(bindparam("final", expanding=True)),
            {"tid": tournament_id, "final": list(FINAL_STATES)},
        )
    ).mappings().first()
    return seed if counts and counts["total"] > 0 and counts["total"] == counts["over"] else None


async def _completeness(db: AsyncSession, match_id: str) -> dict:
    """Is every event of the log in the database? Results computed from a partial set prove nothing."""
    row = (
        await db.execute(
            text(
                "SELECT COUNT(*) AS n, COALESCE(MAX(seq), 0) AS last, "
                "(SELECT type FROM events WHERE match_id = :mid ORDER BY seq DESC LIMIT 1) AS last_type, "
                "(SELECT hash FROM events WHERE match_id = :mid ORDER BY seq DESC LIMIT 1) AS last_hash, "
                "(SELECT final_log_hash FROM matches WHERE id = :mid) AS final_hash "
                "FROM events WHERE match_id = :mid"
            ),
            {"mid": match_id},
        )
    ).mappings().first()
    problems = []
    if row["n"] == 0:
        problems.append("no events")
    if row["n"] != row["last"]:
        problems.append(f"{row['last'] - row['n']} of {row['last']} events missing")
    if row["last_type"] != "log.closed":
        problems.append("the log was not closed")
    if row["final_hash"] and row["last_hash"] != row["final_hash"]:
        problems.append("the last event does not match the final hash")
    return {"complete": not problems, "problems": problems, "events": int(row["n"])}


async def require_admin(x_admin_token: str | None = Header(default=None)) -> None:
    if not ADMIN_TOKEN or not x_admin_token or not secrets.compare_digest(x_admin_token, ADMIN_TOKEN):
        raise HTTPException(status_code=401, detail="unauthorized admin access")


# ---- Public API (v1) ---------------------------------------------------------------------------


@public_app.post("/v1/auth/github")
async def auth_github(body: GitHubAuthIn, db: AsyncSession = Depends(get_db)):
    github_id: str | None = None
    email = body.email

    client_id = os.environ.get("GITHUB_CLIENT_ID")
    client_secret = os.environ.get("GITHUB_CLIENT_SECRET")
    if client_id and client_secret and not body.code.startswith("dev:"):
        async with httpx.AsyncClient(timeout=10.0) as client:
            tok = await client.post(
                "https://github.com/login/oauth/access_token",
                json={"client_id": client_id, "client_secret": client_secret, "code": body.code},
                headers={"Accept": "application/json"},
            )
            access_token = tok.json().get("access_token")
            if not access_token:
                raise HTTPException(status_code=401, detail="github oauth failed")
            gh_user = await client.get(
                "https://api.github.com/user",
                headers={"Authorization": f"Bearer {access_token}", "Accept": "application/json"},
            )
            profile = gh_user.json()
            github_id = str(profile["id"])
            display_name = profile.get("login") or github_id
            email = email or profile.get("email")
    elif DEV_AUTH:
        github_id = body.code.removeprefix("dev:").strip() or "dev_user"
        display_name = github_id
    else:
        raise HTTPException(status_code=501, detail="github oauth not configured")

    existing = (
        await db.execute(text("SELECT id, email, github_id FROM users WHERE github_id = :gh"), {"gh": github_id})
    ).mappings().first()
    if existing:
        token = await _new_session(db, existing["id"])
        await db.execute(text("UPDATE users SET display_name = :n WHERE id = :id"), {"n": display_name, "id": existing["id"]})
        await db.commit()
        return {"token": token, "user": dict(existing)}

    uid = new_id("u")
    await db.execute(
        text("INSERT INTO users (id, email, github_id, display_name) VALUES (:id, :email, :gh, :n)"),
        {"id": uid, "email": email, "gh": github_id, "n": display_name},
    )
    token = await _new_session(db, uid)
    await db.commit()
    return {"token": token, "user": {"id": uid, "email": email, "github_id": github_id}}


@public_app.get("/v1/me")
async def get_me(user: dict = Depends(current_user), db: AsyncSession = Depends(get_db)):
    uid = user["id"]
    teams = (
        await db.execute(
            text("SELECT id, name, owner_id FROM teams WHERE owner_id = :uid ORDER BY name ASC"),
            {"uid": uid},
        )
    ).mappings().all()

    agents = (
        await db.execute(
            text(
                "SELECT a.id, a.team_id, t.name AS team_name, a.name, a.division, "
                "a.mc_uuid, a.model_declared, a.image_ref, a.status, a.verify_report "
                "FROM agents a JOIN teams t ON a.team_id = t.id "
                "WHERE t.owner_id = :uid ORDER BY t.name ASC, a.name ASC"
            ),
            {"uid": uid},
        )
    ).mappings().all()

    assigned_matches = (
        await db.execute(
            text(
                "SELECT DISTINCT m.id, m.state, m.tournament_id, t.name AS tournament_name, "
                "t.version, m.started_at, m.ended_at "
                "FROM match_agents ma "
                "JOIN agents a ON ma.agent_id = a.id "
                "JOIN teams tm ON a.team_id = tm.id "
                "JOIN matches m ON ma.match_id = m.id "
                "LEFT JOIN tournaments t ON m.tournament_id = t.id "
                "WHERE tm.owner_id = :uid "
                "ORDER BY m.started_at DESC NULLS LAST, m.id DESC "
                "LIMIT 30"
            ),
            {"uid": uid},
        )
    ).mappings().all()

    return {
        "user": user,
        "teams": [dict(t) for t in teams],
        "agents": [dict(a) for a in agents],
        "matches": [dict(m) for m in assigned_matches],
    }


@public_app.post("/v1/teams")
async def create_team(body: TeamCreateIn, user: dict = Depends(current_user), db: AsyncSession = Depends(get_db)):
    tid = new_id("t")
    await db.execute(
        text("INSERT INTO teams (id, name, owner_id) VALUES (:id, :name, :owner_id)"),
        {"id": tid, "name": body.name, "owner_id": user["id"]},
    )
    await db.commit()
    return {"id": tid, "name": body.name, "owner_id": user["id"]}


@public_app.get("/v1/teams/{team_id}")
async def get_team(team_id: str, db: AsyncSession = Depends(get_db)):
    team = (await db.execute(text("SELECT * FROM teams WHERE id = :id"), {"id": team_id})).mappings().first()
    if not team:
        raise HTTPException(status_code=404, detail="team not found")
    agents = (await db.execute(text("SELECT * FROM agents WHERE team_id = :id"), {"id": team_id})).mappings().all()
    return {**dict(team), "agents": [dict(a) for a in agents]}


@public_app.get("/v1/matches")
async def list_matches(limit: int = Query(default=25, ge=1, le=100), db: AsyncSession = Depends(get_db)):
    rows = (
        await db.execute(
            text(
                "SELECT m.id, m.tournament_id, t.name AS tournament_name, m.state, "
                "m.started_at, m.ended_at, COUNT(ma.agent_id) AS agent_count "
                "FROM matches m "
                "LEFT JOIN tournaments t ON m.tournament_id = t.id "
                "LEFT JOIN match_agents ma ON ma.match_id = m.id "
                "GROUP BY m.id, t.name "
                "ORDER BY COALESCE(m.started_at, m.ended_at) DESC NULLS LAST, m.id DESC "
                "LIMIT :limit"
            ),
            {"limit": limit},
        )
    ).mappings().all()
    return {"matches": [dict(r) for r in rows]}


@public_app.post("/v1/agents")
async def create_agent(body: AgentCreateIn, user: dict = Depends(current_user), db: AsyncSession = Depends(get_db)):
    team = (
        await db.execute(text("SELECT owner_id FROM teams WHERE id = :id"), {"id": body.team_id})
    ).mappings().first()
    if not team or team["owner_id"] != user["id"]:
        raise HTTPException(status_code=403, detail="not team owner")
    _check_open_name(body.division, body.name)
    aid = new_id("a")
    mc_uuid = str(body.mc_uuid) if body.mc_uuid else _default_uuid(body.division, body.name)
    if mc_uuid and (await db.execute(text("SELECT 1 FROM agents WHERE mc_uuid = :u"), {"u": mc_uuid})).first():
        raise HTTPException(status_code=409, detail="another agent already plays under this Minecraft name")
    await db.execute(
        text(
            "INSERT INTO agents (id, team_id, name, division, mc_uuid, image_ref, model_declared) "
            "VALUES (:id, :team_id, :name, :division, :mc_uuid, :image_ref, :model_declared)"
        ),
        {
            "id": aid,
            "team_id": body.team_id,
            "name": body.name,
            "division": body.division,
            "mc_uuid": mc_uuid,
            "image_ref": body.image_ref,
            "model_declared": body.model_declared,
        },
    )
    await db.commit()
    return {"id": aid, "status": "registered", **body.model_dump(mode="json")}


@public_app.patch("/v1/agents/{agent_id}")
async def patch_agent(
    agent_id: str, body: AgentPatchIn, user: dict = Depends(current_user), db: AsyncSession = Depends(get_db)
):
    row = (
        await db.execute(
            text("SELECT a.id FROM agents a JOIN teams t ON a.team_id = t.id WHERE a.id = :aid AND t.owner_id = :uid"),
            {"aid": agent_id, "uid": user["id"]},
        )
    ).first()
    if not row:
        raise HTTPException(status_code=403, detail="agent not found or forbidden")
    updates = body.model_dump(exclude_unset=True, mode="json")
    current = (
        await db.execute(text("SELECT name, division, mc_uuid FROM agents WHERE id = :aid"), {"aid": agent_id})
    ).mappings().first()
    if updates.get("name") == current["name"]:
        updates.pop("name")
    division = updates.get("division", current["division"])
    if "name" in updates or "division" in updates:
        _check_open_name(division, updates.get("name", current["name"]))
    if "name" in updates and "mc_uuid" not in updates:
        # A UUID that came from the old name goes with it.
        if not current["mc_uuid"] or str(current["mc_uuid"]) == offline_uuid(current["name"]):
            updates["mc_uuid"] = _default_uuid(division, updates["name"])
    if updates.get("mc_uuid") and (
        await db.execute(
            text("SELECT 1 FROM agents WHERE mc_uuid = :u AND id <> :aid"), {"u": updates["mc_uuid"], "aid": agent_id}
        )
    ).first():
        raise HTTPException(status_code=409, detail="another agent already plays under this Minecraft name")
    if set(updates) & {"division", "mc_uuid", "image_ref", "name"}:
        busy = (
            await db.execute(
                text(
                    "SELECT 1 FROM match_agents ma JOIN matches m ON ma.match_id = m.id "
                    "WHERE ma.agent_id = :aid AND m.state NOT IN :final LIMIT 1"
                ).bindparams(bindparam("final", expanding=True)),
                {"aid": agent_id, "final": list(FINAL_STATES)},
            )
        ).first()
        if busy:
            raise HTTPException(status_code=409, detail="the agent is entered in a match that is not over")
        # What was verified is not what will play any more.
        updates["status"] = "registered"
        updates["verify_report"] = None
    if updates:
        sets = ", ".join(f"{k} = :{k}" for k in updates)
        await db.execute(text(f"UPDATE agents SET {sets} WHERE id = :aid"), {**updates, "aid": agent_id})
        await db.commit()
    agent = (await db.execute(text("SELECT * FROM agents WHERE id = :aid"), {"aid": agent_id})).mappings().first()
    return dict(agent)


@public_app.post("/v1/agents/{agent_id}/verify")
async def verify_agent(agent_id: str, user: dict = Depends(current_user), db: AsyncSession = Depends(get_db)):
    agent = (
        await db.execute(
            text("SELECT a.* FROM agents a JOIN teams t ON a.team_id = t.id WHERE a.id = :aid AND t.owner_id = :uid"),
            {"aid": agent_id, "uid": user["id"]},
        )
    ).mappings().first()
    if not agent:
        raise HTTPException(status_code=403, detail="agent not found or forbidden")
    if agent["division"] == "open" and not agent["mc_uuid"]:
        derived = _default_uuid("open", agent["name"])
        if not derived:
            raise HTTPException(status_code=400, detail="open division agent requires mc_uuid (the server is in online mode)")
        await db.execute(text("UPDATE agents SET mc_uuid = :u WHERE id = :aid"), {"u": derived, "aid": agent_id})
    if agent["division"] == "sealed" and not agent["image_ref"]:
        raise HTTPException(status_code=400, detail="sealed division agent requires image_ref")
    if agent["status"] in ("verified", "verifying"):
        return {"agent_id": agent_id, "status": agent["status"]}
    if agent["division"] == "sealed":
        # The 60-second smoke test runs in the smoke worker (python -m arena.runner.smoke_agent --worker);
        # it sets the status to verified or failed and stores what it found in verify_report.
        await db.execute(
            text("UPDATE agents SET status = 'verifying', verify_requested_at = NOW(), verify_report = NULL WHERE id = :aid"),
            {"aid": agent_id},
        )
        await db.commit()
        return {"agent_id": agent_id, "status": "verifying"}
    # Open agents run on the team's own machine; the platform cannot start them, so it checks them when
    # they join the match lobby.
    await db.execute(text("UPDATE agents SET status = 'verified' WHERE id = :aid"), {"aid": agent_id})
    await db.commit()
    return {"agent_id": agent_id, "status": "verified"}


@public_app.get("/v1/tournaments")
async def list_tournaments(db: AsyncSession = Depends(get_db)):
    rows = (
        await db.execute(
            text("SELECT id, name, version, seed_hash, seed, rules_json, starts_at, season FROM tournaments ORDER BY starts_at DESC NULLS LAST")
        )
    ).mappings().all()
    out = []
    for r in rows:
        item = dict(r)
        item["seed"] = await _public_seed(db, item["id"], item["seed"])
        out.append(item)
    return {"tournaments": out}


@public_app.get("/v1/tournaments/{tournament_id}")
async def get_tournament(tournament_id: str, db: AsyncSession = Depends(get_db)):
    row = (
        await db.execute(text("SELECT * FROM tournaments WHERE id = :id"), {"id": tournament_id})
    ).mappings().first()
    if not row:
        raise HTTPException(status_code=404, detail="tournament not found")
    data = dict(row)
    data["max_duration"] = str(data["max_duration"])
    data["seed"] = await _public_seed(db, tournament_id, data["seed"])
    return data


@public_app.post("/v1/tournaments/{tournament_id}/entries")
async def enter_tournament(
    tournament_id: str, body: TournamentEntryIn, user: dict = Depends(current_user), db: AsyncSession = Depends(get_db)
):
    agent = (
        await db.execute(
            text("SELECT a.* FROM agents a JOIN teams t ON a.team_id = t.id WHERE a.id = :aid AND t.owner_id = :uid"),
            {"aid": body.agent_id, "uid": user["id"]},
        )
    ).mappings().first()
    if not agent:
        raise HTTPException(status_code=403, detail="agent not found or forbidden")
    if agent["status"] != "verified":
        raise HTTPException(status_code=409, detail="verify the agent before entering it")
    # Once the server is up (CONNECTED) its roster is fixed; a later entry could never join.
    match = (
        await db.execute(
            text("SELECT id FROM matches WHERE tournament_id = :tid AND state IN ('REGISTERED', 'VERIFIED') LIMIT 1"),
            {"tid": tournament_id},
        )
    ).mappings().first()
    if not match:
        raise HTTPException(status_code=409, detail="no open match accepting entries")
    await db.execute(
        text("INSERT INTO match_agents (match_id, agent_id) VALUES (:mid, :aid) ON CONFLICT DO NOTHING"),
        {"mid": match["id"], "aid": body.agent_id},
    )
    await db.commit()
    return {"match_id": match["id"], "agent_id": body.agent_id, "status": "entered"}


@public_app.get("/v1/matches/{match_id}/connection")
async def match_connection(
    match_id: str,
    agent_id: str | None = Query(default=None),
    user: dict = Depends(current_user),
    db: AsyncSession = Depends(get_db),
):
    match = (
        await db.execute(
            text(
                "SELECT m.id, m.state, t.name AS tournament_name, t.version, t.seed_hash "
                "FROM matches m LEFT JOIN tournaments t ON m.tournament_id = t.id "
                "WHERE m.id = :mid"
            ),
            {"mid": match_id},
        )
    ).mappings().first()
    if not match:
        raise HTTPException(status_code=404, detail="match not found")

    params: dict = {"mid": match_id, "uid": user["id"]}
    extra = ""
    if agent_id:
        extra = " AND ma.agent_id = :aid"
        params["aid"] = agent_id

    my_agents = (
        await db.execute(
            text(
                f"SELECT a.id AS agent_id, a.name AS mc_username, a.division, a.mc_uuid, "
                f"ma.spawn_x, ma.spawn_z, ma.join_token "
                f"FROM match_agents ma "
                f"JOIN agents a ON ma.agent_id = a.id "
                f"JOIN teams t ON a.team_id = t.id "
                f"WHERE ma.match_id = :mid AND t.owner_id = :uid{extra}"
            ),
            params,
        )
    ).mappings().all()
    if not my_agents:
        raise HTTPException(status_code=404, detail="match entry not found")

    open_agents = [a for a in my_agents if a["division"] == "open"]
    if not open_agents:
        raise HTTPException(status_code=403, detail="connection details are only exposed for open division agents")

    runtime = await read_runtime_from_redis(match_id)
    host = runtime["host"] if runtime else MC_SERVER_HOST
    port = (runtime.get("public_port") or runtime["mc_port"]) if runtime else MC_SERVER_PORT
    version = match["version"] or MC_VERSION
    auth_mode = "microsoft" if (runtime and runtime.get("online_mode")) else "offline"

    first = open_agents[0]
    return {
        "match_id": match_id,
        "state": match["state"],
        "tournament_name": match["tournament_name"],
        "seed_hash": match["seed_hash"],
        "live": bool(runtime and runtime.get("status") in ("starting", "running")),
        "host": host,
        "port": port,
        "version": version,
        "spawn": {"x": first["spawn_x"], "z": first["spawn_z"]},
        "runtime": runtime,
        # Only this user's agents are listed, so only their own tokens. Say "!auth <token>" within
        # 15 seconds of joining; the server answers "[arena] match is live" when play starts.
        "auth": {"command": "!auth <token>", "timeout_s": 15},
        "agents": [
            {
                **dict(a),
                "mineflayer_config": {
                    "host": host,
                    "port": port,
                    "version": version,
                    "username": a["mc_username"],
                    "auth": auth_mode,
                },
            }
            for a in open_agents
        ],
    }


@public_app.get("/v1/matches/{match_id}")
async def get_match(match_id: str, db: AsyncSession = Depends(get_db)):
    match = (await db.execute(text("SELECT * FROM matches WHERE id = :id"), {"id": match_id})).mappings().first()
    if not match:
        raise HTTPException(status_code=404, detail="match not found")
    roster = (
        await db.execute(
            text(
                "SELECT ma.agent_id, a.name, a.division, a.model_declared, ma.spawn_x, ma.spawn_z, ma.spawn_score, ma.final_rank "
                "FROM match_agents ma JOIN agents a ON ma.agent_id = a.id WHERE ma.match_id = :id"
            ),
            {"id": match_id},
        )
    ).mappings().all()
    return {**dict(match), "agents": [dict(r) for r in roster]}


@public_app.get("/v1/matches/{match_id}/results")
async def get_match_results(match_id: str, db: AsyncSession = Depends(get_db)):
    rows = (
        await db.execute(
            text(
                "SELECT r.*, a.name, a.division, a.model_declared "
                "FROM results r LEFT JOIN agents a ON r.agent_id = a.id "
                "WHERE r.match_id = :id ORDER BY r.rank ASC NULLS LAST, r.agent_id ASC"
            ),
            {"id": match_id},
        )
    ).mappings().all()
    disputes = (
        await db.execute(text("SELECT * FROM disputes WHERE match_id = :id ORDER BY id ASC"), {"id": match_id})
    ).mappings().all()
    return {"match_id": match_id, "results": [dict(r) for r in rows], "disputes": [dict(d) for d in disputes]}


@public_app.get("/v1/matches/{match_id}/events")
async def get_match_events(
    match_id: str,
    after: int = Query(default=0, ge=0),
    limit: int = Query(default=200, ge=1, le=1000),
    db: AsyncSession = Depends(get_db),
):
    view = await _match_view(db, match_id)
    cond, extra = _ts_filter(view)
    rows = (
        await db.execute(
            text(
                "SELECT match_id, seq, tick, ts, type, agent_id, data, hash "
                f"FROM events WHERE match_id = :id AND seq > :after{cond} ORDER BY seq ASC LIMIT :limit"
            ),
            {"id": match_id, "after": after, "limit": limit, **extra},
        )
    ).mappings().all()
    return {"match_id": match_id, "delay_s": SPECTATOR_DELAY_S if view["cutoff"] else 0, "events": [dict(r) for r in rows]}


def _serialize_event(row: dict) -> dict:
    ts = row.get("ts")
    data = row.get("data")
    if isinstance(data, str):
        data = json.loads(data)
    return {
        "seq": int(row["seq"]),
        "tick": int(row["tick"]),
        "ts": ts.isoformat() if hasattr(ts, "isoformat") else str(ts or ""),
        "type": row["type"],
        "agent_id": row.get("agent_id"),
        "data": data or {},
    }


def _match_log_paths(match_id: str) -> tuple[Path, Path]:
    _valid_match_id(match_id)
    log_dir = RUNS_DIR / match_id / "server" / "arena-logs"
    return log_dir / f"{match_id}.jsonl", log_dir / f"{match_id}.final.json"

def _load_match_attestation(match_id: str) -> tuple[dict | None, str | None]:
    if not MATCH_ID_RE.match(match_id):
        return None, None
    attest_path = RUNS_DIR / match_id / "attestation.json"
    if not attest_path.is_file():
        return None, None
    try:
        raw = attest_path.read_text(encoding="utf-8")
        parsed = json.loads(raw)
        canonical = json.dumps(parsed, sort_keys=True, separators=(",", ":")).encode("utf-8")
        return parsed, hashlib.sha256(canonical).hexdigest()
    except Exception:
        return None, None


@public_app.get("/v1/matches/{match_id}/replay")
async def get_match_replay(
    match_id: str,
    limit: int = Query(default=25000, ge=1, le=100000),
    db: AsyncSession = Depends(get_db),
):
    match = (
        await db.execute(
            text("SELECT id, state FROM matches WHERE id = :mid"),
            {"mid": match_id},
        )
    ).mappings().first()
    if not match:
        raise HTTPException(status_code=404, detail="match not found")

    roster = (
        await db.execute(
            text(
                "SELECT ma.agent_id, a.name, a.division, a.model_declared, "
                "ma.spawn_x, ma.spawn_z, ma.spawn_score "
                "FROM match_agents ma JOIN agents a ON ma.agent_id = a.id "
                "WHERE ma.match_id = :mid ORDER BY a.id ASC"
            ),
            {"mid": match_id},
        )
    ).mappings().all()

    total_events = (
        await db.execute(
            text("SELECT COUNT(*) FROM events WHERE match_id = :mid"),
            {"mid": match_id},
        )
    ).scalar_one()

    view = await _match_view(db, match_id)
    cond, extra = _ts_filter(view)
    rows = (
        await db.execute(
            text(
                "SELECT seq, tick, ts, type, agent_id, data "
                f"FROM events WHERE match_id = :mid{cond} ORDER BY seq ASC LIMIT :lim"
            ),
            {"mid": match_id, "lim": limit, **extra},
        )
    ).mappings().all()

    return {
        "delay_s": SPECTATOR_DELAY_S if view["cutoff"] else 0,
        "match_id": match_id,
        "state": match["state"],
        "total_events": int(total_events),
        "roster": [dict(r) for r in roster],
        "events": [_serialize_event(dict(r)) for r in rows],
    }


@public_app.get("/v1/matches/{match_id}/proof")
async def get_match_proof(match_id: str, db: AsyncSession = Depends(get_db)):
    match = (
        await db.execute(
            text("SELECT id, state, final_log_hash FROM matches WHERE id = :mid"),
            {"mid": match_id},
        )
    ).mappings().first()
    if not match:
        raise HTTPException(status_code=404, detail="match not found")

    db_events = int(
        (
            await db.execute(
                text("SELECT COUNT(*) FROM events WHERE match_id = :mid"),
                {"mid": match_id},
            )
        ).scalar_one()
    )

    jsonl_path, final_path = _match_log_paths(match_id)
    jsonl_available = jsonl_path.is_file()
    final_available = final_path.is_file()

    published_final_hash = None
    if final_available:
        try:
            published_final_hash = json.loads(final_path.read_text(encoding="utf-8")).get("final_hash")
        except Exception:
            published_final_hash = None

    jsonl_events = None
    computed_hash = None
    verified = False
    error = None

    if jsonl_available:
        def _run_verify() -> tuple[int, str]:
            with open(jsonl_path, "rb") as fp:
                line_count = sum(1 for _ in fp)
            _, _, fhash = verify_log.verify(str(jsonl_path))
            return line_count, fhash

        try:
            jsonl_events, computed_hash = await asyncio.to_thread(_run_verify)
            verified = True
        except Exception as exc:
            error = str(exc)

    db_final_hash = match["final_log_hash"]
    expected_hash = db_final_hash or published_final_hash
    hashes_match = bool(verified and computed_hash and expected_hash and computed_hash == expected_hash)
    events_match = bool(jsonl_events is not None and jsonl_events == db_events)
    attestation, attestation_sha256 = _load_match_attestation(match_id)

    return {
        "match_id": match_id,
        "state": match["state"],
        "verified": bool(verified and hashes_match and events_match),
        "chain_valid": verified,
        "hashes_match": hashes_match,
        "events_match": events_match,
        "jsonl_available": jsonl_available,
        "final_json_available": final_available,
        "jsonl_events": jsonl_events,
        "db_events": db_events,
        "computed_hash": computed_hash,
        "db_final_hash": db_final_hash,
        "published_final_hash": published_final_hash,
        "error": error,
        "cli_verify_cmd": f"python -m arena.scoring.verify_log {match_id}.jsonl",
        "attestation": attestation,
        "attestation_sha256": attestation_sha256,
    }


async def _require_not_live_sealed(match_id: str) -> None:
    """The whole log at once would undo the spectator delay."""
    async with SessionLocal() as db:
        view = await _match_view(db, match_id)
    if view["cutoff"] is not None:
        raise HTTPException(status_code=403, detail="the log of a Sealed match is published when it ends")


@public_app.get("/v1/matches/{match_id}/log.jsonl")
async def download_match_log(match_id: str):
    jsonl_path, _ = _match_log_paths(match_id)
    await _require_not_live_sealed(match_id)
    if not jsonl_path.is_file():
        raise HTTPException(status_code=404, detail="raw .jsonl log not found on disk")
    return FileResponse(
        path=jsonl_path,
        media_type="application/x-ndjson",
        filename=f"{match_id}.jsonl",
    )


@public_app.get("/v1/matches/{match_id}/final.json")
async def download_match_final(match_id: str):
    _, final_path = _match_log_paths(match_id)
    await _require_not_live_sealed(match_id)
    if not final_path.is_file():
        raise HTTPException(status_code=404, detail="final hash manifest not found on disk")
    return FileResponse(
        path=final_path,
        media_type="application/json",
        filename=f"{match_id}.final.json",
    )


@public_app.get("/v1/matches/{match_id}/agents/{agent_id}")
async def inspect_match_agent(
    match_id: str,
    agent_id: str,
    db: AsyncSession = Depends(get_db),
):
    info = (
        await db.execute(
            text(
                "SELECT ma.agent_id, a.name, a.division, a.model_declared, "
                "ma.spawn_x, ma.spawn_z, ma.spawn_score "
                "FROM match_agents ma JOIN agents a ON ma.agent_id = a.id "
                "WHERE ma.match_id = :mid AND ma.agent_id = :aid"
            ),
            {"mid": match_id, "aid": agent_id},
        )
    ).mappings().first()
    if not info:
        raise HTTPException(status_code=404, detail="agent not registered in match")

    result_row = (
        await db.execute(
            text("SELECT * FROM results WHERE match_id = :mid AND agent_id = :aid"),
            {"mid": match_id, "aid": agent_id},
        )
    ).mappings().first()

    view = await _match_view(db, match_id)
    cond, extra = _ts_filter(view)
    rows = (
        await db.execute(
            text(
                "SELECT seq, tick, ts, type, agent_id, data "
                "FROM events WHERE match_id = :mid AND agent_id = :aid "
                "AND type IN ('milestone.reached', 'entity.damage', 'dragon.lethal_hit', "
                f"'rule.violation', 'agent.death', 'entity.kill', 'agent.join', 'agent.leave'){cond} "
                "ORDER BY seq ASC"
            ),
            {"mid": match_id, "aid": agent_id, **extra},
        )
    ).mappings().all()

    milestones = []
    dragon_hits = []
    violations = []
    combat = []

    for raw in rows:
        ev = _serialize_event(dict(raw))
        kind = ev["type"]
        data = ev["data"]
        if kind == "milestone.reached":
            milestones.append({"milestone": data.get("milestone"), "tick": ev["tick"], "ts": ev["ts"], "seq": ev["seq"]})
        elif kind == "entity.damage" and data.get("target") == "ender_dragon":
            dragon_hits.append(
                {
                    "seq": ev["seq"],
                    "tick": ev["tick"],
                    "amount": float(data.get("amount") or 0.0),
                    "health_before": float(data.get("health_before") or 0.0),
                    "health_after": float(data.get("health_after") or 0.0),
                    "source": data.get("source") or data.get("cause"),
                }
            )
        elif kind == "rule.violation":
            violations.append(
                {
                    "seq": ev["seq"],
                    "tick": ev["tick"],
                    "ts": ev["ts"],
                    "rule": data.get("rule") or "unknown",
                    "detail": data,
                }
            )
        elif kind in ("agent.death", "entity.kill", "dragon.lethal_hit"):
            combat.append(ev)

    usage_row = (
        await db.execute(
            text(
                "SELECT COUNT(*) AS requests, "
                "COALESCE(SUM(tokens_in), 0) AS tokens_in, "
                "COALESCE(SUM(tokens_out), 0) AS tokens_out, "
                "COALESCE(SUM(cost_usd), 0) AS cost_usd, "
                "COALESCE(ROUND(AVG(latency_ms))::int, 0) AS avg_latency_ms, "
                "ARRAY_AGG(DISTINCT provider) AS providers, "
                "ARRAY_AGG(DISTINCT model) FILTER (WHERE model IS NOT NULL) AS models "
                "FROM inference_usage WHERE match_id = :mid AND agent_id = :aid"
            ),
            {"mid": match_id, "aid": agent_id},
        )
    ).mappings().first()

    usage = {
        "requests": int(usage_row["requests"] or 0) if usage_row else 0,
        "tokens_in": int(usage_row["tokens_in"] or 0) if usage_row else 0,
        "tokens_out": int(usage_row["tokens_out"] or 0) if usage_row else 0,
        "cost_usd": round(float(usage_row["cost_usd"] or 0.0), 6) if usage_row else 0.0,
        "avg_latency_ms": int(usage_row["avg_latency_ms"] or 0) if usage_row else 0,
        "providers": list(usage_row["providers"] or []) if usage_row else [],
        "models": list(usage_row["models"] or []) if usage_row else [],
    }

    attestation_doc, attestation_sha256 = _load_match_attestation(match_id)
    agent_attestation = None
    if attestation_doc:
        for c in attestation_doc.get("containers", []):
            if c.get("agent_id") == agent_id:
                agent_attestation = {
                    **c,
                    "sandbox": attestation_doc.get("sandbox"),
                    "attested_at": attestation_doc.get("attested_at"),
                    "manifest_sha256": attestation_sha256,
                }
                break

    ac_checks: dict[str, dict] = {}
    for v in violations:
        rule_name = str(v.get("rule") or "")
        if rule_name.startswith("anticheat."):
            check = str(v.get("detail", {}).get("check") or rule_name.removeprefix("anticheat."))
            vl = float(v.get("detail", {}).get("vl") or 1.0)
            entry = ac_checks.setdefault(check, {"check": check, "flags": 0, "max_vl": 0.0, "setbacks": 0})
            entry["flags"] += 1
            entry["max_vl"] = max(entry["max_vl"], vl)
            if v.get("detail", {}).get("setback"):
                entry["setbacks"] += 1

    anticheat_summary = {
        "total_flags": sum(c["flags"] for c in ac_checks.values()),
        "checks": sorted(ac_checks.values(), key=lambda x: (-x["flags"], x["check"])),
    }

    return {
        "match_id": match_id,
        "agent": dict(info),
        "result": dict(result_row) if result_row else None,
        "milestones": milestones,
        "dragon_hits": dragon_hits,
        "violations": violations,
        "combat": combat[-50:],
        "usage": usage,
        "anticheat_summary": anticheat_summary,
        "attestation": agent_attestation,
    }


@public_app.get("/v1/leaderboard")
async def leaderboard(season: str | None = None, division: str | None = None, db: AsyncSession = Depends(get_db)):
    filters = ["m.state = 'PUBLISHED'"]
    params: dict = {}
    if season:
        # A season label groups tournaments; a tournament id still works for a single tournament.
        filters.append("(t.season = :season OR t.id = :season)")
        params["season"] = season
    if division:
        filters.append("a.division = :division")
        params["division"] = division
    where = " AND ".join(filters)
    rows = (
        await db.execute(
            text(
                f"SELECT a.id AS agent_id, a.name, a.division, tm.name AS team_name, "
                f"COALESCE(SUM(r.season_points), 0) AS points, "
                f"COUNT(r.match_id) AS matches_played, "
                f"COUNT(*) FILTER (WHERE r.rank = 1) AS wins "
                f"FROM agents a "
                f"JOIN teams tm ON a.team_id = tm.id "
                f"LEFT JOIN results r ON r.agent_id = a.id "
                f"LEFT JOIN matches m ON r.match_id = m.id "
                f"LEFT JOIN tournaments t ON m.tournament_id = t.id "
                f"WHERE {where} "
                f"GROUP BY a.id, a.name, a.division, tm.name "
                f"ORDER BY points DESC, wins DESC, a.name ASC"
            ),
            params,
        )
    ).mappings().all()
    return {"season": season, "standings": [dict(r) for r in rows]}


@public_app.post("/v1/matches/{match_id}/disputes")
async def open_dispute(
    match_id: str, body: DisputeCreateIn, user: dict = Depends(current_user), db: AsyncSession = Depends(get_db)
):
    match = (
        await db.execute(text("SELECT id, state FROM matches WHERE id = :mid"), {"mid": match_id})
    ).mappings().first()
    if not match:
        raise HTTPException(status_code=404, detail="match not found")
    entered = (
        await db.execute(
            text(
                "SELECT 1 FROM match_agents ma JOIN agents a ON ma.agent_id = a.id JOIN teams t ON a.team_id = t.id "
                "WHERE ma.match_id = :mid AND t.owner_id = :uid LIMIT 1"
            ),
            {"mid": match_id, "uid": user["id"]},
        )
    ).first()
    if not entered:
        raise HTTPException(status_code=403, detail="only teams that played in this match can dispute it")

    res = await db.execute(
        text(
            "INSERT INTO disputes (match_id, opened_by, reason, status) "
            "VALUES (:mid, :by, :reason, 'open') RETURNING id, match_id, opened_by, reason, status, created_at"
        ),
        {"mid": match_id, "by": user["id"], "reason": body.reason.strip()},
    )
    created = dict(res.mappings().first())
    if match["state"] == "ENDED":
        await db.execute(text("UPDATE matches SET state = 'DISPUTED' WHERE id = :mid"), {"mid": match_id})
    await _write_audit(db, actor=f"user:{user['id']}", action="dispute.opened", target=str(created["id"]))
    await db.commit()
    return created

@public_app.get("/v1/matches/{match_id}/usage")
async def get_match_usage(match_id: str, db: AsyncSession = Depends(get_db)):
    exists = (
        await db.execute(text("SELECT id FROM matches WHERE id = :mid"), {"mid": match_id})
    ).first()
    if not exists:
        raise HTTPException(status_code=404, detail="match not found")

    rows = (
        await db.execute(
            text(
                "SELECT u.agent_id, a.name, "
                "COUNT(*) AS requests, "
                "COALESCE(SUM(u.tokens_in), 0) AS tokens_in, "
                "COALESCE(SUM(u.tokens_out), 0) AS tokens_out, "
                "COALESCE(SUM(u.cost_usd), 0) AS cost_usd, "
                "COALESCE(ROUND(AVG(u.latency_ms))::int, 0) AS avg_latency_ms, "
                "ARRAY_AGG(DISTINCT u.provider) AS providers, "
                "ARRAY_AGG(DISTINCT u.model) FILTER (WHERE u.model IS NOT NULL) AS models "
                "FROM inference_usage u "
                "LEFT JOIN agents a ON u.agent_id = a.id "
                "WHERE u.match_id = :mid "
                "GROUP BY u.agent_id, a.name "
                "ORDER BY cost_usd DESC, tokens_in DESC"
            ),
            {"mid": match_id},
        )
    ).mappings().all()

    agents = [
        {
            "agent_id": r["agent_id"],
            "name": r["name"] or r["agent_id"],
            "requests": int(r["requests"]),
            "tokens_in": int(r["tokens_in"]),
            "tokens_out": int(r["tokens_out"]),
            "cost_usd": round(float(r["cost_usd"]), 6),
            "avg_latency_ms": int(r["avg_latency_ms"]),
            "providers": list(r["providers"] or []),
            "models": list(r["models"] or []),
        }
        for r in rows
    ]
    return {
        "match_id": match_id,
        "totals": {
            "requests": sum(a["requests"] for a in agents),
            "tokens_in": sum(a["tokens_in"] for a in agents),
            "tokens_out": sum(a["tokens_out"] for a in agents),
            "cost_usd": round(sum(a["cost_usd"] for a in agents), 6),
        },
        "agents": agents,
    }

MAP_DIMS = ("overworld", "nether", "the_end")
# Maps from the first version of the referee: +/-512 blocks, one full image per dimension.
LEGACY_MAP = {"radius": 512, "step": 4, "size": 256}
# Where the spectator camera (arena/spectator) is reached from a browser.
CAMERA_URL = os.environ.get("ARENA_CAMERA_URL", "http://127.0.0.1:8004")


def _map_dir(match_id: str) -> Path:
    return RUNS_DIR / match_id / "server" / "arena-logs" / "map"


async def _full_map_public(db: AsyncSession, match_id: str, view: dict) -> bool:
    """The full biome map is the seed in picture form, so it is shown when the seed would be (D4): once
    the match is over and so is every other match of its tournament (they share the seed)."""
    if view["state"] not in FINAL_STATES:
        return False
    tid = (await db.execute(text("SELECT tournament_id FROM matches WHERE id = :mid"), {"mid": match_id})).scalar()
    return tid is None or await _public_seed(db, tid, "shown") is not None


def _explored_snapshot(map_dir: Path, dim: str, cutoff: datetime | None) -> tuple[int, Path] | None:
    """The newest explored map, or for a delayed (Sealed) match the newest one from before the cutoff."""
    limit_ms = int(cutoff.timestamp() * 1000) if cutoff else None
    best: tuple[int, Path] | None = None
    for p in map_dir.glob(f"explored_{dim}_*.png"):
        try:
            t = int(p.stem.rsplit("_", 1)[1])
        except ValueError:
            continue
        if (limit_ms is None or t <= limit_ms) and (best is None or t > best[0]):
            best = (t, p)
    return best


@public_app.get("/v1/matches/{match_id}/map/meta")
async def get_match_map_meta(match_id: str, db: AsyncSession = Depends(get_db)):
    """The biome maps of a match. While the seed is secret only the explored part is shown (fog of war);
    a Sealed match shows it as it was SPECTATOR_DELAY_S ago. "version" changes when the image does."""
    _valid_match_id(match_id)
    view = await _match_view(db, match_id)
    full = await _full_map_public(db, match_id, view)
    map_dir = _map_dir(match_id)
    dims: dict = {}
    if (map_dir / "meta.json").is_file():
        dims = json.loads((map_dir / "meta.json").read_text(encoding="utf-8")).get("dimensions", {})
    elif full:
        legacy = map_dir.parent
        dims = {d: LEGACY_MAP for d in MAP_DIMS if (legacy / f"map_{d}.png").is_file()}
    out = {}
    for dim in MAP_DIMS:
        if dim not in dims:
            continue
        geometry = {k: int(dims[dim][k]) for k in ("radius", "step", "size")}
        if full:
            out[dim] = {**geometry, "version": "full"}
        else:
            snap = _explored_snapshot(map_dir, dim, view["cutoff"])
            out[dim] = {**geometry, "version": str(snap[0]) if snap else None}
    return {
        "match_id": match_id,
        "available": bool(out),
        "mode": "full" if full else "explored",
        "delay_s": SPECTATOR_DELAY_S if view["cutoff"] else 0,
        "dimensions": out,
    }


@public_app.get("/v1/matches/{match_id}/map/{dimension}.png")
async def get_match_map_png(match_id: str, dimension: str, db: AsyncSession = Depends(get_db)):
    if dimension not in MAP_DIMS:
        raise HTTPException(status_code=400, detail="dimension must be overworld, nether, or the_end")
    _valid_match_id(match_id)
    view = await _match_view(db, match_id)
    map_dir = _map_dir(match_id)
    if await _full_map_public(db, match_id, view):
        path = map_dir / f"full_{dimension}.png"
        if not path.is_file():
            path = map_dir.parent / f"map_{dimension}.png"
        if not path.is_file():
            raise HTTPException(status_code=404, detail="biome map not rendered for this match")
        return FileResponse(path, media_type="image/png", headers={"Cache-Control": "public, max-age=3600"})
    # The referee keeps only the newest snapshots, so the chosen one can vanish; read it whole, once.
    for _ in range(3):
        snap = _explored_snapshot(map_dir, dimension, view["cutoff"])
        if snap is None:
            raise HTTPException(status_code=404, detail="nothing explored yet")
        try:
            content = snap[1].read_bytes()
        except FileNotFoundError:
            continue
        return Response(content=content, media_type="image/png", headers={"Cache-Control": "private, max-age=10"})
    raise HTTPException(status_code=503, detail="the map is being updated, try again")


@public_app.get("/v1/matches/{match_id}/camera")
async def get_match_camera(match_id: str, db: AsyncSession = Depends(get_db)):
    """Whether the agent camera can be watched. Never for a live Sealed match: its spectators are kept
    SPECTATOR_DELAY_S behind, and a live picture would undo that."""
    _valid_match_id(match_id)
    view = await _match_view(db, match_id)
    if view["sealed"]:
        return {"available": False, "reason": "sealed", "url": None}
    # The orchestrator writes camera.json when it starts the server and removes it when the match is over.
    if view["state"] in FINAL_STATES or not (RUNS_DIR / match_id / "camera.json").is_file():
        return {"available": False, "reason": "not_running", "url": None}
    return {"available": True, "reason": None, "url": CAMERA_URL}


# ---- Hosted matches ("rooms"): a player makes a match on the website, friends join it with a code ------

ROOM_MAX_AGENTS = int(os.environ.get("ARENA_ROOM_MAX_AGENTS", "8"))
ADMIN_API_URL = os.environ.get("ARENA_ADMIN_API_URL", "http://127.0.0.1:8001")
CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"  # no 0/O, 1/I: codes are read out loud


class RoomCreateIn(BaseModel):
    name: str = Field(default="", max_length=60)
    hours: float = Field(default=2.0, ge=0.25, le=12)
    difficulty: Literal["easy", "normal", "hard"] = "normal"


class RoomAgentIn(BaseModel):
    agent_id: str


async def optional_user(authorization: str | None = Header(default=None), db: AsyncSession = Depends(get_db)) -> dict | None:
    if not authorization:
        return None
    try:
        return await current_user(authorization, db)
    except HTTPException:
        return None


async def _room(db: AsyncSession, code: str) -> dict:
    row = (
        await db.execute(
            text(
                "SELECT m.id AS match_id, m.state, m.join_code, m.host_user_id, t.name, t.max_duration, "
                "t.rules_json, COALESCE(u.display_name, u.github_id) AS host_name "
                "FROM matches m JOIN tournaments t ON m.tournament_id = t.id "
                "LEFT JOIN users u ON u.id = m.host_user_id WHERE m.join_code = :c"
            ),
            {"c": code.strip().upper()},
        )
    ).mappings().first()
    if not row:
        raise HTTPException(status_code=404, detail="no match with that code")
    return dict(row)


async def _admin_call(method: str, path: str, body: dict | None = None) -> dict:
    """Launching and stopping servers is the admin service's job; hosts ask it through here."""
    if not ADMIN_TOKEN:
        raise HTTPException(status_code=503, detail="the platform has no admin token configured")
    async with httpx.AsyncClient(timeout=60.0) as client:
        r = await client.request(method, f"{ADMIN_API_URL}/v1/admin/{path}", json=body,
                                 headers={"X-Admin-Token": ADMIN_TOKEN})
    if r.status_code >= 400:
        detail = r.json().get("detail") if r.headers.get("content-type", "").startswith("application/json") else r.text
        raise HTTPException(status_code=r.status_code, detail=detail or "the admin service refused")
    return r.json()


async def _room_launched(room: dict) -> bool:
    """The host pressed Start: the server is booting or running, even before the match row says so."""
    try:
        runtime = await read_runtime_from_redis(room["match_id"])
    except Exception:
        return False
    return bool(runtime and runtime.get("status") in ("starting", "running"))


async def _room_view(db: AsyncSession, room: dict, user: dict | None) -> dict:
    agents = (
        await db.execute(
            text(
                "SELECT a.id AS agent_id, a.name, a.division, a.model_declared, t.name AS team_name, "
                "COALESCE(u.display_name, u.github_id) AS owner_name, t.owner_id "
                "FROM match_agents ma JOIN agents a ON a.id = ma.agent_id JOIN teams t ON t.id = a.team_id "
                "LEFT JOIN users u ON u.id = t.owner_id WHERE ma.match_id = :m ORDER BY a.name"
            ),
            {"m": room["match_id"]},
        )
    ).mappings().all()
    uid = user["id"] if user else None
    rules = room["rules_json"] if isinstance(room["rules_json"], dict) else json.loads(room["rules_json"] or "{}")
    # CONNECTED: the server is up and waiting for every agent to join. Live from the countdown on.
    starting = room["state"] == "CONNECTED" or (room["state"] == "REGISTERED" and await _room_launched(room))
    return {
        "code": room["join_code"],
        "match_id": room["match_id"],
        "name": room["name"],
        "state": room["state"],
        "host": room["host_name"],
        "is_host": bool(uid and uid == room["host_user_id"]),
        "hours": round(room["max_duration"].total_seconds() / 3600, 2) if room["max_duration"] else None,
        "difficulty": rules.get("difficulty", "normal"),
        "max_agents": ROOM_MAX_AGENTS,
        "open": room["state"] == "REGISTERED" and not starting,
        "starting": starting,
        "live": room["state"] in LIVE_STATES and room["state"] != "CONNECTED",
        "over": room["state"] in FINAL_STATES,
        "agents": [
            {k: a[k] for k in ("agent_id", "name", "division", "model_declared", "team_name", "owner_name")}
            | {"is_mine": bool(uid and a["owner_id"] == uid)}
            for a in agents
        ],
    }


@public_app.post("/v1/rooms")
async def create_room(body: RoomCreateIn, user: dict = Depends(current_user), db: AsyncSession = Depends(get_db)):
    """Make a match to play with friends. They join it with the code."""
    me = (await db.execute(text("SELECT COALESCE(display_name, github_id) FROM users WHERE id = :u"), {"u": user["id"]})).scalar()
    name = body.name.strip() or f"{me}'s match"
    seed = secrets.token_hex(8)
    tid = new_id("tour")
    await db.execute(
        text(
            "INSERT INTO tournaments (id, name, version, seed_hash, seed, rules_json, max_duration) "
            "VALUES (:id, :name, :v, :sh, :seed, CAST(:rules AS jsonb), make_interval(secs => :secs))"
        ),
        {"id": tid, "name": name, "v": MC_VERSION, "sh": hashlib.sha256(seed.encode()).hexdigest(), "seed": seed,
         "rules": json.dumps({"hosted": True, "difficulty": body.difficulty}), "secs": int(body.hours * 3600)},
    )
    mid = new_id("m")
    async with engine.begin() as conn:
        await ensure_match_and_partition(conn, mid)
    for _ in range(20):
        code = "".join(secrets.choice(CODE_ALPHABET) for _ in range(6))
        if not (await db.execute(text("SELECT 1 FROM matches WHERE join_code = :c"), {"c": code})).first():
            break
    await db.execute(
        text("UPDATE matches SET tournament_id = :t, state = 'REGISTERED', host_user_id = :u, join_code = :c WHERE id = :m"),
        {"t": tid, "u": user["id"], "c": code, "m": mid},
    )
    await _write_audit(db, actor=user["id"], action="room.created", target=mid)
    await db.commit()
    return await _room_view(db, await _room(db, code), user)


@public_app.get("/v1/rooms")
async def my_rooms(user: dict = Depends(current_user), db: AsyncSession = Depends(get_db)):
    """Matches you host or have an agent in."""
    rows = (
        await db.execute(
            text(
                "SELECT DISTINCT m.join_code, m.id AS match_id, m.state, t.name, m.host_user_id = :u AS is_host "
                "FROM matches m JOIN tournaments t ON t.id = m.tournament_id "
                "LEFT JOIN match_agents ma ON ma.match_id = m.id LEFT JOIN agents a ON a.id = ma.agent_id "
                "LEFT JOIN teams tm ON tm.id = a.team_id "
                "WHERE m.join_code IS NOT NULL AND (m.host_user_id = :u OR tm.owner_id = :u) "
                "ORDER BY m.id DESC LIMIT 20"
            ),
            {"u": user["id"]},
        )
    ).mappings().all()
    return {"rooms": [dict(r) for r in rows]}


@public_app.get("/v1/rooms/{code}")
async def get_room(code: str, user: dict | None = Depends(optional_user), db: AsyncSession = Depends(get_db)):
    return await _room_view(db, await _room(db, code), user)


@public_app.post("/v1/rooms/{code}/agents")
async def join_room(code: str, body: RoomAgentIn, user: dict = Depends(current_user), db: AsyncSession = Depends(get_db)):
    """Put one of your agents in the match. Before it starts only."""
    room = await _room(db, code)
    if room["state"] != "REGISTERED" or await _room_launched(room):
        raise HTTPException(status_code=409, detail="this match has already started")
    agent = (
        await db.execute(
            text("SELECT a.* FROM agents a JOIN teams t ON a.team_id = t.id WHERE a.id = :a AND t.owner_id = :u"),
            {"a": body.agent_id, "u": user["id"]},
        )
    ).mappings().first()
    if not agent:
        raise HTTPException(status_code=404, detail="that is not one of your agents")
    if agent["status"] != "verified":
        raise HTTPException(status_code=409, detail="verify the agent first")
    count = (await db.execute(text("SELECT COUNT(*) FROM match_agents WHERE match_id = :m"), {"m": room["match_id"]})).scalar()
    if count >= ROOM_MAX_AGENTS:
        raise HTTPException(status_code=409, detail=f"the match is full ({ROOM_MAX_AGENTS} agents)")
    await db.execute(
        text("INSERT INTO match_agents (match_id, agent_id) VALUES (:m, :a) ON CONFLICT DO NOTHING"),
        {"m": room["match_id"], "a": body.agent_id},
    )
    await db.commit()
    return await _room_view(db, room, user)


@public_app.delete("/v1/rooms/{code}/agents/{agent_id}")
async def leave_room(code: str, agent_id: str, user: dict = Depends(current_user), db: AsyncSession = Depends(get_db)):
    """Take an agent out: its owner, or the host. Before the match starts only."""
    room = await _room(db, code)
    if room["state"] != "REGISTERED" or await _room_launched(room):
        raise HTTPException(status_code=409, detail="this match has already started")
    owner = (
        await db.execute(text("SELECT t.owner_id FROM agents a JOIN teams t ON a.team_id = t.id WHERE a.id = :a"), {"a": agent_id})
    ).scalar()
    if user["id"] not in (owner, room["host_user_id"]):
        raise HTTPException(status_code=403, detail="only the agent's owner or the host can do that")
    await db.execute(text("DELETE FROM match_agents WHERE match_id = :m AND agent_id = :a"), {"m": room["match_id"], "a": agent_id})
    await db.commit()
    return await _room_view(db, room, user)


async def _host_room(db: AsyncSession, code: str, user: dict) -> dict:
    room = await _room(db, code)
    if room["host_user_id"] != user["id"]:
        raise HTTPException(status_code=403, detail="only the host can do that")
    return room


@public_app.post("/v1/rooms/{code}/start")
async def start_room(code: str, user: dict = Depends(current_user), db: AsyncSession = Depends(get_db)):
    """Start the server. The match goes live once every agent has joined and authenticated (10 minutes at most)."""
    room = await _host_room(db, code, user)
    if room["state"] != "REGISTERED" or await _room_launched(room):
        raise HTTPException(status_code=409, detail="this match has already started")
    count = (await db.execute(text("SELECT COUNT(*) FROM match_agents WHERE match_id = :m"), {"m": room["match_id"]})).scalar()
    if count < 1:
        raise HTTPException(status_code=409, detail="add at least one agent first")
    rules = room["rules_json"] if isinstance(room["rules_json"], dict) else json.loads(room["rules_json"] or "{}")
    job = await _admin_call("POST", f"matches/{room['match_id']}/launch", {
        "countdown_seconds": 15, "wait_for_agents_s": 600, "difficulty": rules.get("difficulty", "normal"),
    })
    await _write_audit(db, actor=user["id"], action="room.started", target=room["match_id"])
    await db.commit()
    return {"ok": True, "job": job.get("job")}


@public_app.post("/v1/rooms/{code}/stop")
async def stop_room(code: str, user: dict = Depends(current_user), db: AsyncSession = Depends(get_db)):
    room = await _host_room(db, code, user)
    return await _admin_call("POST", f"matches/{room['match_id']}/stop", {"reason": "host_stopped"})


@public_app.post("/v1/rooms/{code}/publish")
async def publish_room(code: str, user: dict = Depends(current_user), db: AsyncSession = Depends(get_db)):
    """Put the result on the leaderboard."""
    room = await _host_room(db, code, user)
    return await _admin_call("POST", f"matches/{room['match_id']}/publish")


# ---- Private Admin API (/v1/admin/...) -----------------------------------------------------------


@admin_app.post("/v1/admin/tournaments", dependencies=[Depends(require_admin)])
async def admin_create_tournament(body: TournamentCreateIn, db: AsyncSession = Depends(get_db)):
    tid = new_id("tour")
    seed_hash = hashlib.sha256(body.seed.encode("utf-8")).hexdigest()
    await db.execute(
        text(
            "INSERT INTO tournaments (id, name, version, seed_hash, seed, rules_json, starts_at, max_duration, season) "
            "VALUES (:id, :name, :version, :seed_hash, :seed, CAST(:rules AS jsonb), :starts_at, make_interval(hours => :hrs), :season)"
        ),
        {
            "id": tid,
            "name": body.name,
            "version": body.version,
            "seed_hash": seed_hash,
            "seed": body.seed,
            "rules": json.dumps(body.rules_json),
            "starts_at": body.starts_at,
            "hrs": body.max_duration_hours,
            "season": body.season,
        },
    )
    await _write_audit(db, actor="admin", action="create_tournament", target=tid)
    await db.commit()
    return {"id": tid, "seed_hash": seed_hash}


@admin_app.post("/v1/admin/matches", dependencies=[Depends(require_admin)])
async def admin_create_match(body: AdminMatchCreateIn, db: AsyncSession = Depends(get_db)):
    mid = new_id("m")
    async with engine.begin() as conn:
        await ensure_match_and_partition(conn, mid)
    await db.execute(
        text("UPDATE matches SET tournament_id = :tid, state = 'REGISTERED' WHERE id = :mid"),
        {"tid": body.tournament_id, "mid": mid},
    )
    for aid in body.agent_ids:
        await db.execute(
            text("INSERT INTO match_agents (match_id, agent_id) VALUES (:mid, :aid) ON CONFLICT DO NOTHING"),
            {"mid": mid, "aid": aid},
        )
    await _write_audit(db, actor="admin", action="create_match", target=mid)
    await db.commit()
    return {"match_id": mid, "state": "REGISTERED", "agents": body.agent_ids}


@admin_app.post("/v1/admin/matches/{match_id}/start", dependencies=[Depends(require_admin)])
async def admin_start_match(match_id: str, countdown_seconds: int = 60, db: AsyncSession = Depends(get_db)):
    rows = (
        await db.execute(
            text(
                "SELECT a.id AS agent_id, a.mc_uuid FROM match_agents ma "
                "JOIN agents a ON ma.agent_id = a.id WHERE ma.match_id = :mid"
            ),
            {"mid": match_id},
        )
    ).mappings().all()
    if not rows:
        raise HTTPException(status_code=400, detail="match has no agents")
    whitelist = [{"agent_id": r["agent_id"], "mc_uuid": str(r["mc_uuid"])} for r in rows if r["mc_uuid"]]
    ctrl = ControlClient()
    await ctrl.set_whitelist(whitelist)
    spawn_res = await ctrl.compute_spawns()
    for s in spawn_res.get("spawns", []):
        await db.execute(
            text(
                "UPDATE match_agents SET spawn_x = :x, spawn_z = :z, spawn_score = :score "
                "WHERE match_id = :mid AND agent_id = :aid"
            ),
            {"mid": match_id, "aid": s["agent_id"], "x": s["x"], "z": s["z"], "score": s["score"]},
        )
    await ctrl.start_countdown(countdown_seconds)
    await db.execute(text("UPDATE matches SET state = 'COUNTDOWN' WHERE id = :mid"), {"mid": match_id})
    await db.commit()
    return {"match_id": match_id, "state": "COUNTDOWN", "spawns": spawn_res.get("spawns", [])}


@admin_app.post("/v1/admin/matches/{match_id}/publish", dependencies=[Depends(require_admin)])
async def admin_publish_match(match_id: str, db: AsyncSession = Depends(get_db)):
    open_disputes = (
        await db.execute(
            text("SELECT COUNT(*) FROM disputes WHERE match_id = :mid AND LOWER(status) = 'open'"),
            {"mid": match_id},
        )
    ).scalar_one()
    if open_disputes:
        raise HTTPException(status_code=409, detail=f"cannot publish: {open_disputes} open dispute(s)")
    complete = await _completeness(db, match_id)
    if not complete["complete"]:
        raise HTTPException(status_code=409, detail="cannot publish: " + "; ".join(complete["problems"]))
    computed = await score_match_from_db(match_id)
    # Scoring raises each referee dispute once; a reviewed one (resolved or dismissed) no longer blocks.
    # The disputed kill itself still does not count: the scorer has no way to apply a ruling.
    if computed.get("open_disputes"):
        raise HTTPException(
            status_code=409, detail=f"cannot publish: scoring raised {computed['open_disputes']} dispute(s) to review"
        )
    await db.execute(text("UPDATE matches SET state = 'PUBLISHED' WHERE id = :mid"), {"mid": match_id})
    await _write_audit(db, actor="admin", action="publish_match", target=match_id)
    await db.commit()
    return {"match_id": match_id, "state": "PUBLISHED", "results": computed["results"]}


@admin_app.get("/v1/admin/roster", dependencies=[Depends(require_admin)])
async def admin_roster(db: AsyncSession = Depends(get_db)):
    teams = (
        await db.execute(text("SELECT id, name, owner_id FROM teams ORDER BY name ASC"))
    ).mappings().all()
    agents = (
        await db.execute(
            text(
                "SELECT a.id, a.team_id, t.name AS team_name, a.name, a.division, "
                "a.mc_uuid, a.model_declared, a.image_ref, a.status "
                "FROM agents a JOIN teams t ON a.team_id = t.id "
                "ORDER BY t.name ASC, a.name ASC"
            )
        )
    ).mappings().all()
    return {"teams": [dict(t) for t in teams], "agents": [dict(a) for a in agents]}


@admin_app.get("/v1/admin/jobs", dependencies=[Depends(require_admin)])
async def admin_list_jobs():
    return {"jobs": launcher_manager.list_jobs()}


@admin_app.post("/v1/admin/matches/{match_id}/launch", dependencies=[Depends(require_admin)])
async def admin_launch_match(
    match_id: str,
    body: MatchLaunchIn,
    db: AsyncSession = Depends(get_db),
):
    exists = (
        await db.execute(text("SELECT id, state FROM matches WHERE id = :mid"), {"mid": match_id})
    ).mappings().first()
    if not exists:
        raise HTTPException(status_code=404, detail="match not found")

    try:
        job = await launcher_manager.launch(
            match_id=match_id,
            countdown_seconds=body.countdown_seconds,
            wait_for_agents_s=body.wait_for_agents_s,
            online_mode=body.online_mode,
            difficulty=body.difficulty,
            mc_port=body.mc_port,
            control_port=body.control_port,
        )
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc

    await _write_audit(db, actor="admin", action="match.launched", target=match_id)
    await db.commit()
    return {"job": job}


@admin_app.get("/v1/admin/matches/{match_id}/job", dependencies=[Depends(require_admin)])
async def admin_match_job(match_id: str):
    job = await launcher_manager.get_job(match_id)
    if not job:
        raise HTTPException(status_code=404, detail="no tracked job for match")
    return {"job": job}


@admin_app.post("/v1/admin/matches/{match_id}/stop", dependencies=[Depends(require_admin)])
async def admin_stop_match(
    match_id: str,
    body: MatchStopIn,
    db: AsyncSession = Depends(get_db),
):
    try:
        res = await launcher_manager.stop(match_id, reason=body.reason)
    except KeyError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc

    await _write_audit(db, actor="admin", action="match.stopped", target=match_id)
    await db.commit()
    return res


@admin_app.get("/v1/admin/matches/{match_id}/logs", dependencies=[Depends(require_admin)])
async def admin_match_logs(match_id: str, lines: int = Query(default=80, ge=1, le=500)):
    return await launcher_manager.tail_log(match_id, lines=lines)


@admin_app.get("/v1/admin/disputes", dependencies=[Depends(require_admin)])
async def admin_list_disputes(
    status: str | None = Query(default=None),
    db: AsyncSession = Depends(get_db),
):
    if status:
        rows = (
            await db.execute(
                text("SELECT * FROM disputes WHERE LOWER(status) = :st ORDER BY id DESC"),
                {"st": status.lower()},
            )
        ).mappings().all()
    else:
        rows = (
            await db.execute(text("SELECT * FROM disputes ORDER BY id DESC LIMIT 100"))
        ).mappings().all()
    return {"disputes": [dict(r) for r in rows]}


@admin_app.post("/v1/admin/disputes/{dispute_id}/resolve", dependencies=[Depends(require_admin)])
async def admin_resolve_dispute(
    dispute_id: int,
    body: DisputeResolveIn,
    db: AsyncSession = Depends(get_db),
):
    dispute = (
        await db.execute(
            text("SELECT id, match_id, status FROM disputes WHERE id = :did"),
            {"did": dispute_id},
        )
    ).mappings().first()
    if not dispute:
        raise HTTPException(status_code=404, detail="dispute not found")

    new_status = body.status.lower()
    if new_status not in ("resolved", "dismissed"):
        raise HTTPException(status_code=400, detail="status must be resolved or dismissed")

    resolution_text = (body.resolution or body.ruling or "").strip()
    match_id = dispute["match_id"]
    await db.execute(
        text("UPDATE disputes SET status = :st, resolution = :res WHERE id = :did"),
        {"st": new_status, "res": resolution_text, "did": dispute_id},
    )

    remaining_open = (
        await db.execute(
            text("SELECT COUNT(*) FROM disputes WHERE match_id = :mid AND LOWER(status) = 'open'"),
            {"mid": match_id},
        )
    ).scalar_one()

    if remaining_open == 0:
        await db.execute(
            text("UPDATE matches SET state = 'ENDED' WHERE id = :mid AND state = 'DISPUTED'"),
            {"mid": match_id},
        )

    await _write_audit(db, actor="admin", action="dispute.resolved", target=str(dispute_id))
    await db.commit()

    rescored = None
    if body.recalculate_scores:
        rescored = await score_match_from_db(match_id)

    return {
        "dispute_id": dispute_id,
        "match_id": match_id,
        "status": new_status,
        "remaining_open_disputes": int(remaining_open),
        "rescored": bool(rescored is not None),
    }


@admin_app.get("/v1/admin/audit", dependencies=[Depends(require_admin)])
async def admin_audit_log(
    limit: int = Query(default=50, ge=1, le=200),
    db: AsyncSession = Depends(get_db),
):
    rows = (
        await db.execute(
            text("SELECT * FROM audit_log ORDER BY id DESC LIMIT :lim"),
            {"lim": limit},
        )
    ).mappings().all()
    return {"entries": [dict(r) for r in rows]}

@admin_app.post("/v1/admin/matches/{match_id}/proxy-tokens", dependencies=[Depends(require_admin)])
async def admin_mint_proxy_tokens(
    match_id: str,
    body: ProxyTokenMintIn,
    db: AsyncSession = Depends(get_db),
):
    rows = (
        await db.execute(
            text("SELECT agent_id FROM match_agents WHERE match_id = :mid"),
            {"mid": match_id},
        )
    ).scalars().all()
    if not rows:
        raise HTTPException(status_code=404, detail="match not found or has no assigned agents")

    targets = [aid for aid in rows if not body.agent_ids or aid in body.agent_ids]
    minted = [
        await mint_agent_token(
            match_id=match_id,
            agent_id=aid,
            budget_usd=body.budget_usd,
            rpm_limit=body.rpm_limit,
            allowed_models=body.allowed_models,
            ttl_s=body.ttl_s,
        )
        for aid in targets
    ]
    await _write_audit(db, actor="admin", action="proxy_tokens.minted", target=match_id)
    await db.commit()
    return {"match_id": match_id, "tokens": minted}


@admin_app.delete("/v1/admin/matches/{match_id}/proxy-tokens", dependencies=[Depends(require_admin)])
async def admin_revoke_proxy_tokens(match_id: str, db: AsyncSession = Depends(get_db)):
    revoked = await revoke_match_tokens(match_id)
    await _write_audit(db, actor="admin", action="proxy_tokens.revoked", target=match_id)
    await db.commit()
    return {"match_id": match_id, "revoked": revoked}

@admin_app.get("/v1/admin/matches/{match_id}/agents/{agent_id}/logs", dependencies=[Depends(require_admin)])
async def admin_agent_logs(
    match_id: str,
    agent_id: str,
    lines: int = Query(default=80, ge=1, le=500),
):
    return await tail_agent_log(match_id, agent_id, lines=lines)