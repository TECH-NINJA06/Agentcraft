"""Rank a match from its event log.

    python score.py m_xxx.jsonl [--out results.json]

Reads nothing but the log, so anyone who has it can recompute the result. Verified dragon kills come
first, in kill order; everyone else is ranked by the highest ladder milestone, then by the earliest tick
reaching it. An equal tick shares the rank. Standard library only.
"""

import argparse
import json
import os
import sys
import tempfile

import verify_log

# Lowest to highest. A verified dragon kill outranks all of them.
LADDER = [
    "survived_first_night",
    "iron_tools",
    "entered_nether",
    "blaze_rods",
    "twelve_eyes",
    "found_stronghold",
    "activated_portal",
    "entered_end",
]
LABELS = {
    "survived_first_night": "survived first night",
    "iron_tools": "iron tools",
    "entered_nether": "entered Nether",
    "blaze_rods": "blaze rods",
    "twelve_eyes": "12 eyes of ender",
    "found_stronghold": "stronghold found",
    "activated_portal": "portal activated",
    "entered_end": "entered End",
}
TICKS_PER_SECOND = 20


class Agent:
    def __init__(self, agent_id):
        self.id = agent_id
        self.name = None
        self.joined = False
        self.kill_tick = None
        self.milestones = {}  # milestone -> first tick
        self.deaths = 0
        self.dragon_damage = 0.0
        self.seconds_online = 0

    @property
    def best(self):
        """(ladder position, tick) of the highest milestone, or None."""
        if not self.milestones:
            return None
        top = max(self.milestones, key=LADDER.index)
        return LADDER.index(top), self.milestones[top]

    @property
    def key(self):
        """Sorts the best first. Agents with equal keys share a rank."""
        if self.kill_tick is not None:
            return 0, self.kill_tick, 0
        if self.best is not None:
            return 1, -self.best[0], self.best[1]
        return 2, 0, 0


def score(events):
    """Return the results of a match as a JSON-ready dict. `events` are the log's events, in order."""
    agents, disputes = {}, []
    match_id = mode = start = end = None

    def agent(agent_id):
        return agents.setdefault(agent_id, Agent(agent_id))

    for e in events:
        kind, data, who = e["type"], e["data"], e["agent_id"]
        match_id = e["match_id"]
        if kind == "match.config":
            mode = data.get("mode")
            for a in data.get("agents", []):
                agent(a)
        elif kind == "match.phase":
            if data["phase"] == "LIVE" and start is None:
                start = e
            elif data["phase"] == "ENDED" and end is None:
                end = e
        elif kind in ("agent.join", "agent.auth_ok") and who is not None:
            a = agent(who)
            a.joined = True
            a.name = data.get("name", a.name)

        # Only what happens while the match is live counts. A log without phases counts as a whole.
        phased = mode == "friends"
        if who is None and kind != "dragon.lethal_hit":
            continue
        if phased and (start is None or (end is not None and e["seq"] > end["seq"])):
            continue
        if kind == "milestone.reached" and data["milestone"] in LADDER:
            agent(who).milestones.setdefault(data["milestone"], e["tick"])
        elif kind == "agent.death":
            agent(who).deaths += 1
        elif kind == "agent.telemetry":
            agent(who).seconds_online += 1
        elif kind == "entity.damage" and data.get("target") == "ender_dragon":
            agent(who).dragon_damage += min(data["amount"] or 0, data["health_before"] or 0)
        elif kind == "dragon.lethal_hit":
            if data["status"] == "VERIFIED" and who is not None:
                if agent(who).kill_tick is None:
                    agent(who).kill_tick = data["kill_tick"]
            else:
                disputes.append({"kill_tick": data["kill_tick"], "reason": data["reason"], "leading_candidate": who, "seq": e["seq"]})

    start_tick = start["tick"] if start else 0
    ranked, rank, previous = [], 0, None
    played = [a for a in agents.values() if a.joined]
    for i, a in enumerate(sorted(played, key=lambda a: (a.key, a.id)), 1):
        if a.key != previous:
            rank, previous = i, a.key
        ranked.append(row(a, rank, start_tick))
    ranked += [row(a, None, start_tick) for a in sorted(agents.values(), key=lambda a: a.id) if not a.joined]

    return {
        "match_id": match_id,
        "mode": mode or "public",
        "status": "disputed" if disputes else "final" if end or mode != "friends" else "incomplete",
        "ended_by": end["data"]["reason"] if end else None,
        "start_tick": start["tick"] if start else None,
        "end_tick": end["tick"] if end else None,
        "results": ranked,
        "disputes": disputes,
    }


def row(a, rank, start_tick):
    best = a.best
    return {
        "rank": rank,
        "agent_id": a.id,
        "name": a.name,
        "basis": "kill" if a.kill_tick is not None else "ladder" if best else "none" if a.joined else "did_not_play",
        "kill_tick": a.kill_tick,
        "milestone": LADDER[best[0]] if best else None,
        "milestone_tick": best[1] if best else None,
        "milestones": dict(sorted(a.milestones.items(), key=lambda m: LADDER.index(m[0]))),
        "seconds_to_best": None if a.key[0] == 2 else (a.kill_tick if a.kill_tick is not None else best[1]) / TICKS_PER_SECOND - start_tick / TICKS_PER_SECOND,
        "deaths": a.deaths,
        "dragon_damage": round(a.dragon_damage, 2),
        "seconds_online": a.seconds_online,
    }


def table(results):
    def clock(s):
        return "" if s is None else f"{int(s) // 3600}:{int(s) % 3600 // 60:02}:{int(s) % 60:02}"

    rows = [("Rank", "Agent", "Reached", "After", "Deaths", "Dragon dmg")]
    for r in results["results"]:
        reached = {"kill": "DRAGON KILL", "ladder": LABELS.get(r["milestone"], ""), "none": "no milestone", "did_not_play": "did not play"}[r["basis"]]
        rows.append((str(r["rank"] or "-"), r["name"] or r["agent_id"], reached, clock(r["seconds_to_best"]), str(r["deaths"]), f"{r['dragon_damage']:g}"))
    widths = [max(len(row[i]) for row in rows) for i in range(len(rows[0]))]
    lines = ["  ".join(c.ljust(w) for c, w in zip(row, widths)).rstrip() for row in rows]
    lines.insert(1, "  ".join("-" * w for w in widths))
    lines.insert(0, f"Match {results['match_id']}: {results['status']}" + (f", ended by {results['ended_by']}" if results["ended_by"] else ""))
    for d in results["disputes"]:
        lines.append(f"DISPUTED dragon kill at tick {d['kill_tick']}: {d['reason']}. It does not count until reviewed.")
    return "\n".join(lines)


def load(path):
    """Verify a log and return (events, log info). A half-written last line is left out: it is there while
    the match is running, and after a crash."""
    with open(path, "rb") as f:
        data = f.read()
    whole = data[: data.rfind(b"\n") + 1]
    info = {"verified": True, "problem": None, "final_hash": None}
    try:
        with tempfile.TemporaryDirectory() as folder:
            copy = os.path.join(folder, "log.jsonl")
            with open(copy, "wb") as f:
                f.write(whole)
            _, info["events"], info["final_hash"] = verify_log.verify(copy)
        final = path[: -len(".jsonl")] + ".final.json"
        # A final file from before a restart is out of date as soon as the log grows again.
        if path.endswith(".jsonl") and os.path.exists(final):
            with open(final, encoding="utf-8") as f:
                published = json.load(f)
            if published["events"] >= info["events"] and published["final_hash"] != info["final_hash"]:
                raise verify_log.Invalid("log does not match its final hash")
    except verify_log.Invalid as ex:
        info.update(verified=False, problem=str(ex))
    events = []
    for line in whole.splitlines():
        try:
            events.append(json.loads(line))
        except ValueError:
            break
    return events, info


def main(argv=None):
    parser = argparse.ArgumentParser(description="Rank a match from its event log.")
    parser.add_argument("log")
    parser.add_argument("--out", help="write the results as JSON")
    args = parser.parse_args(argv)
    events, info = load(args.log)
    results = {**score(events), "log": info}
    if not info["verified"]:
        results["status"] = "unverified"
    print(table(results))
    if not info["verified"]:
        print(f"WARNING: the log does not verify ({info['problem']}). These results prove nothing.")
    if args.out:
        with open(args.out, "w", encoding="utf-8", newline="\n") as f:
            json.dump(results, f, indent=2)
            f.write("\n")
        print(f"Written to {args.out}")
    return 0 if info["verified"] else 1


if __name__ == "__main__":
    sys.exit(main())
