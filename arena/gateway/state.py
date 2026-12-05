"""In-memory live match state hydrated from Postgres and updated from Redis pub/sub."""

from collections import deque
from datetime import datetime, timedelta, timezone
import json
import os
from typing import Any
from sqlalchemy import text

from arena.db.database import engine
from arena.scoring.score import LADDER

FEED_TYPES = {
    "match.phase",
    "agent.join",
    "agent.leave",
    "agent.death",
    "entity.kill",
    "milestone.reached",
    "dragon.spawn",
    "dragon.crystal_destroyed",
    "dragon.lethal_hit",
    "dragon.death",
    "rule.violation",
    "chat.message",
}


class MatchState:
    def __init__(self, match_id: str, initial_phase: str = "REGISTERED"):
        self.match_id = match_id
        self.phase = initial_phase
        self.tick = 0
        self.elapsed_ms = 0
        self.last_seq = 0
        self.verified_kills = 0
        self.disputes: list[dict[str, Any]] = []
        self.agents: dict[str, dict[str, Any]] = {}
        self.dragon: dict[str, Any] = {
            "id": None,
            "alive": False,
            "health": 200.0,
            "max_health": 200.0,
            "phase": None,
            "crystals_destroyed": 0,
            "damage_by_agent": {},
        }
        self.feed: deque[dict[str, Any]] = deque(maxlen=100)

    def _agent(self, agent_id: str) -> dict[str, Any]:
        return self.agents.setdefault(
            agent_id,
            {
                "agent_id": agent_id,
                "name": agent_id,
                "division": "open",
                "model_declared": None,
                "online": False,
                "pos": None,
                "health": 20.0,
                "food": 20,
                "xp_level": 0,
                "dead": False,
                "deaths": 0,
                "mobs_killed": 0,
                "agents_killed": 0,
                "milestones": {},
                "highest_milestone": None,
                "highest_milestone_tick": None,
                "kill_tick": None,
                "dragon_damage": 0.0,
                "spawn": None,
                "rank": None,
            },
        )

    def apply(self, event: dict[str, Any]) -> bool:
        seq = int(event.get("seq", 0))
        if seq <= self.last_seq:
            return False
        self.last_seq = seq
        tick = int(event.get("tick", self.tick))
        if tick > self.tick:
            self.tick = tick

        kind = event.get("type", "")
        who = event.get("agent_id")
        data = event.get("data") or {}
        if isinstance(data, str):
            data = json.loads(data)
        ts = event.get("ts")
        ts_str = ts.isoformat() if hasattr(ts, "isoformat") else str(ts or "")

        if kind == "match.phase":
            if data.get("phase"):
                self.phase = str(data["phase"])
        elif kind == "match.clock":
            self.elapsed_ms = int(data.get("elapsed_ms", self.elapsed_ms))
        elif kind == "match.whitelist":
            for aid in data.get("agents", []):
                self._agent(aid)
        elif kind in ("agent.join", "agent.auth_ok") and who:
            a = self._agent(who)
            a["online"] = True
            if data.get("name"):
                a["name"] = data["name"]
            if data.get("pos") is not None:
                a["pos"] = data["pos"]
        elif kind == "agent.leave" and who:
            self._agent(who)["online"] = False
        elif kind == "agent.spawn_assigned" and who:
            self._agent(who)["spawn"] = {
                "x": data.get("spawn_x"),
                "y": data.get("spawn_y"),
                "z": data.get("spawn_z"),
                "score": data.get("spawn_score"),
            }
        elif kind == "agent.telemetry" and who:
            a = self._agent(who)
            a["online"] = True
            a["pos"] = data.get("pos", a["pos"])
            a["health"] = float(data.get("health", a["health"]))
            a["food"] = int(data.get("food", a["food"]))
            a["xp_level"] = int(data.get("xp_level", a["xp_level"]))
            a["dead"] = bool(data.get("dead", a["dead"]))
        elif kind == "agent.death" and who:
            a = self._agent(who)
            a["deaths"] += 1
            a["dead"] = True
            a["health"] = 0.0
            if data.get("pos") is not None:
                a["pos"] = data["pos"]
        elif kind == "agent.respawn" and who:
            a = self._agent(who)
            a["dead"] = False
            a["health"] = 20.0
            if data.get("pos") is not None:
                a["pos"] = data["pos"]
        elif kind == "entity.kill" and who:
            a = self._agent(who)
            if data.get("victim") in self.agents:
                a["agents_killed"] += 1
            else:
                a["mobs_killed"] += 1
        elif kind == "milestone.reached" and who:
            ms = data.get("milestone")
            if ms in LADDER:
                a = self._agent(who)
                a["milestones"].setdefault(ms, tick)
                top = max(a["milestones"], key=LADDER.index)
                a["highest_milestone"] = top
                a["highest_milestone_tick"] = a["milestones"][top]
        elif kind == "dragon.spawn":
            self.dragon["id"] = data.get("dragon")
            self.dragon["alive"] = True
            self.dragon["health"] = float(data.get("health", 200.0))
            self.dragon["phase"] = "CIRCLING"
        elif kind == "dragon.phase":
            self.dragon["id"] = data.get("dragon", self.dragon["id"])
            self.dragon["phase"] = data.get("to")
        elif kind == "dragon.crystal_destroyed":
            self.dragon["crystals_destroyed"] += 1
        elif kind == "entity.damage" and data.get("target") == "ender_dragon":
            before = float(data.get("health_before") or 0.0)
            amount = float(data.get("amount") or 0.0)
            after = float(data.get("health_after", max(0.0, before - amount)))
            credited = min(amount, max(0.0, before))
            self.dragon["id"] = data.get("dragon", self.dragon["id"])
            self.dragon["alive"] = after > 0
            self.dragon["health"] = round(after, 2)
            if who:
                a = self._agent(who)
                a["dragon_damage"] = round(a["dragon_damage"] + credited, 2)
                self.dragon["damage_by_agent"][who] = a["dragon_damage"]
        elif kind == "dragon.lethal_hit":
            if data.get("status") == "VERIFIED" and who:
                a = self._agent(who)
                if a["kill_tick"] is None:
                    a["kill_tick"] = int(data.get("kill_tick", tick))
                self.verified_kills += 1
                self.dragon["alive"] = False
                self.dragon["health"] = 0.0
            else:
                self.disputes.append(
                    {
                        "seq": seq,
                        "kill_tick": data.get("kill_tick"),
                        "reason": data.get("reason"),
                        "leading_candidate": who,
                    }
                )
        elif kind == "dragon.death":
            self.dragon["alive"] = False
            self.dragon["health"] = 0.0

        if kind in FEED_TYPES:
            self.feed.append(
                {
                    "seq": seq,
                    "tick": tick,
                    "ts": ts_str,
                    "type": kind,
                    "agent_id": who,
                    "data": data,
                }
            )
        return True

    def _ranked_agents(self) -> list[dict[str, Any]]:
        def sort_key(a: dict[str, Any]) -> tuple:
            if a["kill_tick"] is not None:
                return (0, a["kill_tick"], 0, a["agent_id"])
            if a["highest_milestone"] is not None:
                idx = LADDER.index(a["highest_milestone"])
                return (1, -idx, a["highest_milestone_tick"], a["agent_id"])
            return (2, 0, -a["dragon_damage"], a["agent_id"])

        ordered = sorted(self.agents.values(), key=sort_key)
        prev_tier = None
        rank = 0
        out = []
        for i, a in enumerate(ordered, 1):
            tier = sort_key(a)[:3]
            if tier != prev_tier:
                rank, prev_tier = i, tier
            copy = dict(a)
            copy["rank"] = rank
            out.append(copy)
        return out

    def snapshot(self) -> dict[str, Any]:
        return {
            "type": "snapshot",
            "match_id": self.match_id,
            "phase": self.phase,
            "tick": self.tick,
            "elapsed_ms": self.elapsed_ms,
            "last_seq": self.last_seq,
            "verified_kills": self.verified_kills,
            "dragon": dict(self.dragon),
            "agents": self._ranked_agents(),
            "disputes": list(self.disputes),
            "feed": list(self.feed)[-50:],
        }


# Spectators see Sealed matches this far behind, so nobody can relay positions to an agent's owner.
SPECTATOR_DELAY_S = int(os.environ.get("ARENA_SPECTATOR_DELAY_S", "120"))
LIVE_STATES = ("CONNECTED", "COUNTDOWN", "LIVE", "PODIUM")


def event_time(event: dict[str, Any]) -> datetime:
    ts = event.get("ts")
    if isinstance(ts, datetime):
        return ts if ts.tzinfo else ts.replace(tzinfo=timezone.utc)
    return datetime.fromisoformat(str(ts).replace("Z", "+00:00"))


def release_due(state: "MatchState") -> bool:
    """Applies the held-back events that are old enough to show. True if anything changed."""
    if not state.held:
        return False
    cutoff = datetime.now(timezone.utc) - timedelta(seconds=state.delay_s)
    state.held.sort(key=lambda e: int(e.get("seq", 0)))
    changed = False
    keep = []
    for event in state.held:
        if event_time(event) <= cutoff:
            changed = state.apply(event) or changed
        else:
            keep.append(event)
    state.held = keep
    return changed


async def hydrate_match_state(match_id: str) -> MatchState | None:
    async with engine.connect() as conn:
        match = (
            await conn.execute(
                text("SELECT id, state FROM matches WHERE id = :mid"),
                {"mid": match_id},
            )
        ).mappings().first()
        if not match:
            return None

        state = MatchState(match_id=match_id, initial_phase=match["state"])
        state.held = []
        state.delay_s = 0
        roster = (
            await conn.execute(
                text(
                    "SELECT ma.agent_id, a.name, a.division, a.model_declared, "
                    "ma.spawn_x, ma.spawn_z, ma.spawn_score "
                    "FROM match_agents ma JOIN agents a ON ma.agent_id = a.id "
                    "WHERE ma.match_id = :mid"
                ),
                {"mid": match_id},
            )
        ).mappings().all()

        for r in roster:
            a = state._agent(r["agent_id"])
            a["name"] = r["name"]
            a["division"] = r["division"]
            a["model_declared"] = r["model_declared"]
            if r["spawn_x"] is not None and r["spawn_z"] is not None:
                a["spawn"] = {"x": r["spawn_x"], "z": r["spawn_z"], "score": r["spawn_score"]}

        rows = (
            await conn.execute(
                text(
                    "SELECT seq, tick, ts, type, agent_id, data "
                    "FROM events WHERE match_id = :mid ORDER BY seq ASC"
                ),
                {"mid": match_id},
            )
        ).mappings().all()
        if SPECTATOR_DELAY_S > 0 and match["state"] in LIVE_STATES and any(r["division"] == "sealed" for r in roster):
            state.delay_s = SPECTATOR_DELAY_S
        for r in rows:
            if state.delay_s:
                state.held.append(dict(r))
            else:
                state.apply(dict(r))
        release_due(state)
        return state