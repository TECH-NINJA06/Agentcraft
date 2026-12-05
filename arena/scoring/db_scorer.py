"""Score a match from PostgreSQL events and persist into results and disputes.

    python -m arena.scoring.db_scorer m_20261203-100000-abcd
"""

import argparse
import asyncio
import json
from sqlalchemy import text

from arena.db.database import engine
from arena.scoring import score as scoring


async def score_match_from_db(match_id: str) -> dict:
    async with engine.begin() as conn:
        rows = (
            await conn.execute(
                text(
                    "SELECT match_id, seq, tick, ts, type, agent_id, data, hash "
                    "FROM events WHERE match_id = :match_id ORDER BY seq ASC"
                ),
                {"match_id": match_id},
            )
        ).mappings().all()

        events = [
            {
                "v": 1,
                "match_id": r["match_id"],
                "seq": r["seq"],
                "tick": r["tick"],
                "ts": r["ts"].isoformat(),
                "type": r["type"],
                "agent_id": r["agent_id"],
                "data": r["data"],
                "hash": r["hash"],
            }
            for r in rows
        ]
        computed = scoring.score(events)

        for r in computed["results"]:
            stats = {
                "milestone": r["milestone"],
                "milestone_tick": r["milestone_tick"],
                "milestones": r["milestones"],
                "seconds_to_best": r["seconds_to_best"],
                "deaths": r["deaths"],
                "seconds_online": r["seconds_online"],
                "dragon_damage_share": r.get("dragon_damage_share", 0.0),
                "blocks_placed": r.get("blocks_placed", 0),
                "blocks_broken": r.get("blocks_broken", 0),
                "mobs_killed": r.get("mobs_killed", 0),
                "agents_killed": r.get("agents_killed", 0),
            }
            await conn.execute(
                text(
                    "INSERT INTO results (match_id, agent_id, rank, basis, kill_tick, dragon_damage, season_points, stats_json) "
                    "VALUES (:match_id, :agent_id, :rank, :basis, :kill_tick, :dragon_damage, :season_points, CAST(:stats AS jsonb)) "
                    "ON CONFLICT (match_id, agent_id) DO UPDATE SET "
                    "rank = EXCLUDED.rank, basis = EXCLUDED.basis, kill_tick = EXCLUDED.kill_tick, "
                    "dragon_damage = EXCLUDED.dragon_damage, season_points = EXCLUDED.season_points, stats_json = EXCLUDED.stats_json"
                ),
                {
                    "match_id": match_id,
                    "agent_id": r["agent_id"],
                    "rank": r["rank"],
                    "basis": r["basis"],
                    "kill_tick": r["kill_tick"],
                    "dragon_damage": r["dragon_damage"],
                    "season_points": r.get("season_points", 0),
                    "stats": json.dumps(stats),
                },
            )
            await conn.execute(
                text(
                    "UPDATE match_agents SET final_rank = :rank "
                    "WHERE match_id = :match_id AND agent_id = :agent_id"
                ),
                {"match_id": match_id, "agent_id": r["agent_id"], "rank": r["rank"]},
            )

        if computed["disputes"]:
            for d in computed["disputes"]:
                # Scoring runs again after every resolved dispute; the referee raises each problem once.
                await conn.execute(
                    text(
                        "INSERT INTO disputes (match_id, opened_by, reason, status) "
                        "SELECT :match_id, 'referee', :reason, 'open' WHERE NOT EXISTS ("
                        "SELECT 1 FROM disputes WHERE match_id = :match_id AND opened_by = 'referee' AND reason = :reason)"
                    ),
                    {"match_id": match_id, "reason": f"tick {d['kill_tick']}: {d['reason']}"},
                )
            # A disputed kill does not count until reviewed. Once every dispute is resolved or dismissed
            # the match is no longer waiting on anyone, so rescoring must not send it back to DISPUTED.
            still_open = (
                await conn.execute(
                    text("SELECT COUNT(*) FROM disputes WHERE match_id = :match_id AND LOWER(status) = 'open'"),
                    {"match_id": match_id},
                )
            ).scalar_one()
            if still_open:
                await conn.execute(
                    text("UPDATE matches SET state = 'DISPUTED' WHERE id = :match_id"),
                    {"match_id": match_id},
                )
        computed["open_disputes"] = int(still_open) if computed["disputes"] else 0

    return computed


def main() -> None:
    parser = argparse.ArgumentParser(description="Score a match from PostgreSQL events.")
    parser.add_argument("match_id")
    args = parser.parse_args()
    result = asyncio.run(score_match_from_db(args.match_id))
    print(scoring.table(result))


if __name__ == "__main__":
    main()