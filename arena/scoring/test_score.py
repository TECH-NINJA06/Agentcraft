"""python -m unittest discover -s arena/scoring"""

import hashlib
import itertools
import json
import os
import random
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(__file__))

import score as scoring  # noqa: E402

AGENTS = ["a", "b", "c", "d"]


class Match:
    """Builds the events of a friends match."""

    def __init__(self, agents=AGENTS, joined=None, live=100):
        self.events = []
        self.add(0, "match.config", None, mode="friends", agents=agents)
        self.add(1, "match.phase", None, phase="LOBBY", reason="opened")
        for a in agents if joined is None else joined:
            self.add(50, "agent.auth_ok", a, name=a.upper())
        self.live = live
        if live is not None:
            self.add(live, "match.phase", None, phase="LIVE", reason="all_authenticated")

    def add(self, tick, kind, agent, **data):
        self.events.append({"v": 1, "match_id": "m_test", "seq": len(self.events) + 1, "tick": tick, "ts": "t", "type": kind, "agent_id": agent, "data": data})
        return self

    def reach(self, tick, agent, milestone):
        return self.add(tick, "milestone.reached", agent, milestone=milestone)

    def kill(self, tick, agent, status="VERIFIED", reason=None):
        return self.add(tick, "dragon.lethal_hit", agent, status=status, reason=reason, kill_tick=tick)

    def end(self, tick=10_000, reason="time_cap"):
        return self.add(tick, "match.phase", None, phase="ENDED", reason=reason)

    def result(self):
        return scoring.score(self.events)

    def ranks(self):
        return {r["agent_id"]: r["rank"] for r in self.result()["results"]}


class Ladder(unittest.TestCase):
    def test_every_step_beats_every_lower_step_however_late(self):
        for low, high in itertools.combinations(range(len(scoring.LADDER)), 2):
            m = Match(["a", "b"]).reach(101, "a", scoring.LADDER[low]).reach(9999, "b", scoring.LADDER[high]).end()
            self.assertEqual(m.ranks(), {"b": 1, "a": 2}, (scoring.LADDER[low], scoring.LADDER[high]))

    def test_ladder_is_the_one_in_the_spec(self):
        self.assertEqual(scoring.LADDER[::-1], ["entered_end", "activated_portal", "found_stronghold", "twelve_eyes", "blaze_rods",
                                                "entered_nether", "iron_tools", "survived_first_night"])

    def test_same_step_goes_to_the_earlier_tick(self):
        m = Match(["a", "b", "c"])
        m.reach(500, "b", "iron_tools").reach(501, "a", "iron_tools").reach(900, "c", "iron_tools").end()
        self.assertEqual(m.ranks(), {"b": 1, "a": 2, "c": 3})

    def test_only_the_highest_step_is_compared(self):
        # a is first to everything except the one that matters.
        m = Match(["a", "b"]).reach(200, "a", "survived_first_night").reach(201, "a", "iron_tools")
        m.reach(5000, "b", "iron_tools").reach(6000, "b", "entered_nether").end()
        self.assertEqual(m.ranks(), {"b": 1, "a": 2})

    def test_skipped_steps_do_not_matter(self):
        m = Match(["a", "b"]).reach(200, "a", "entered_nether").reach(300, "b", "survived_first_night").reach(301, "b", "iron_tools").end()
        self.assertEqual(m.ranks(), {"a": 1, "b": 2})

    def test_the_first_time_counts(self):
        m = Match(["a", "b"]).reach(500, "a", "iron_tools").reach(600, "b", "iron_tools").reach(900, "a", "iron_tools").end()
        self.assertEqual(m.ranks(), {"a": 1, "b": 2})


class Ties(unittest.TestCase):
    def test_same_step_on_the_same_tick_shares_the_rank(self):
        m = Match(["a", "b", "c"]).reach(500, "a", "iron_tools").reach(500, "b", "iron_tools").reach(501, "c", "iron_tools").end()
        self.assertEqual(m.ranks(), {"a": 1, "b": 1, "c": 3})

    def test_kills_on_the_same_tick_share_the_rank(self):
        m = Match(["a", "b", "c"]).kill(500, "b").kill(500, "a").reach(501, "c", "entered_end").end()
        self.assertEqual(m.ranks(), {"a": 1, "b": 1, "c": 3})

    def test_no_milestones_at_all_shares_last(self):
        m = Match(["a", "b", "c"]).reach(500, "c", "iron_tools").end()
        self.assertEqual(m.ranks(), {"c": 1, "a": 2, "b": 2})


class Kills(unittest.TestCase):
    def test_a_kill_outranks_the_whole_ladder(self):
        m = Match(["a", "b"])
        for i, step in enumerate(scoring.LADDER):
            m.reach(200 + i, "a", step)
        self.assertEqual(m.kill(9000, "b").end().ranks(), {"b": 1, "a": 2})

    def test_kills_rank_by_kill_order(self):
        m = Match().reach(150, "d", "entered_end").kill(3000, "c").kill(5000, "a").kill(7000, "b").end()
        self.assertEqual(m.ranks(), {"c": 1, "a": 2, "b": 3, "d": 4})

    def test_a_second_kill_changes_nothing(self):
        m = Match(["a", "b"]).kill(3000, "a").kill(3500, "b").kill(4000, "a").end()
        self.assertEqual(m.ranks(), {"a": 1, "b": 2})

    def test_a_disputed_kill_does_not_count_but_is_reported(self):
        m = Match(["a", "b"]).reach(500, "a", "entered_nether").reach(600, "b", "iron_tools").kill(5000, "b", "DISPUTED", "multiple_agents_same_tick").end()
        r = m.result()
        self.assertEqual(m.ranks(), {"a": 1, "b": 2})
        self.assertEqual(r["status"], "disputed")
        self.assertEqual(r["disputes"][0]["reason"], "multiple_agents_same_tick")
        self.assertIn("DISPUTED", scoring.table(r))

    def test_a_kill_nobody_can_be_named_for(self):
        r = Match(["a"]).kill(5000, None, "DISPUTED", "no_damage_event").end().result()
        self.assertEqual(r["status"], "disputed")
        self.assertIsNone(r["results"][0]["kill_tick"])


class Window(unittest.TestCase):
    def test_nothing_before_the_start_counts(self):
        m = Match(["a", "b"], live=None).reach(60, "a", "entered_end")
        m.add(100, "match.phase", None, phase="LIVE", reason="host").reach(200, "b", "iron_tools").end()
        self.assertEqual(m.ranks(), {"b": 1, "a": 2})

    def test_nothing_after_the_end_counts(self):
        m = Match(["a", "b"]).reach(200, "b", "iron_tools").end(1000).reach(1000, "a", "entered_end").kill(1001, "a")
        self.assertEqual(m.ranks(), {"b": 1, "a": 2})

    def test_a_match_without_an_end_is_incomplete(self):
        self.assertEqual(Match(["a"]).reach(200, "a", "iron_tools").result()["status"], "incomplete")

    def test_absent_agents_have_no_rank(self):
        m = Match(["a", "b"], joined=["a"]).end()
        self.assertEqual(m.ranks(), {"a": 1, "b": None})
        self.assertEqual(m.result()["results"][1]["basis"], "did_not_play")

    def test_failed_logins_do_not_make_a_player(self):
        m = Match(["a", "b"], joined=["a"]).add(200, "agent.auth_fail", None, claimed_agent="b", reason="wrong_token").end()
        self.assertIsNone(m.ranks()["b"])

    def test_late_arrivals_are_ranked(self):
        m = Match(["a", "b"], joined=["a"]).add(300, "agent.auth_ok", "b", name="B").reach(400, "b", "iron_tools").end()
        self.assertEqual(m.ranks(), {"b": 1, "a": 2})

    def test_order_of_agents_in_the_log_is_irrelevant(self):
        for seed in range(20):
            ids = AGENTS[:]
            random.Random(seed).shuffle(ids)
            m = Match(ids).reach(200, "a", "entered_end").reach(300, "b", "blaze_rods").reach(301, "c", "blaze_rods").end()
            self.assertEqual(m.ranks(), {"a": 1, "b": 2, "c": 3, "d": 4})


class Output(unittest.TestCase):
    def test_statistics(self):
        m = Match(["a"]).add(200, "agent.death", "a", killer=None).add(300, "agent.telemetry", "a").add(
            400, "entity.damage", "a", target="ender_dragon", amount=50, health_before=10).add(
            401, "entity.damage", "a", target="a", amount=5, health_before=20).end()
        r = m.result()["results"][0]
        self.assertEqual((r["deaths"], r["seconds_online"], r["dragon_damage"]), (1, 1, 10))

    def test_times_count_from_the_start_of_the_match(self):
        r = Match(["a"], live=100).reach(100 + 20 * 3661, "a", "iron_tools").end(100_000).result()
        self.assertEqual(r["results"][0]["seconds_to_best"], 3661)
        self.assertIn("1:01:01", scoring.table(r))

    def test_table_lists_everyone(self):
        t = scoring.table(Match(["a", "b"], joined=["a"]).reach(200, "a", "iron_tools").end().result())
        self.assertIn("iron tools", t)
        self.assertIn("did not play", t)


class Files(unittest.TestCase):
    def write(self, events, folder):
        prev, path = "0" * 64, os.path.join(folder, "m_test.jsonl")
        with open(path, "wb") as f:
            for e in events:
                body = json.dumps({**e, "prev_hash": prev}, separators=(",", ":"))
                prev = hashlib.sha256(body.encode()).hexdigest()
                f.write((body[:-1] + f',"hash":"{prev}"}}\n').encode())
        return path

    def test_from_file_to_json(self):
        with tempfile.TemporaryDirectory() as d:
            path = self.write(Match(["a", "b"]).reach(200, "b", "iron_tools").end().events, d)
            out = os.path.join(d, "results.json")
            self.assertEqual(scoring.main([path, "--out", out]), 0)
            with open(out, encoding="utf-8") as f:
                r = json.load(f)
            self.assertEqual((r["status"], r["log"]["verified"], r["results"][0]["agent_id"]), ("final", True, "b"))

    def test_a_running_match_can_be_scored(self):
        with tempfile.TemporaryDirectory() as d:
            path = self.write(Match(["a", "b"]).reach(200, "b", "iron_tools").events, d)
            with open(path, "ab") as f:
                f.write(b'{"v":1,"match_id":"m_test","seq":7,"ti')  # caught in the middle of a write
            events, info = scoring.load(path)
            self.assertTrue(info["verified"], info)
            r = scoring.score(events)
            self.assertEqual((r["status"], r["results"][0]["agent_id"]), ("incomplete", "b"))

    def test_a_final_hash_from_before_a_restart_does_not_count_against_the_log(self):
        with tempfile.TemporaryDirectory() as d:
            m = Match(["a"])
            before = self.write(m.events, d)
            _, info = scoring.load(before)
            with open(before[:-6] + ".final.json", "w", encoding="utf-8") as f:
                json.dump({"match_id": "m_test", "events": info["events"], "final_hash": info["final_hash"]}, f)
            self.write(m.reach(200, "a", "iron_tools").events, d)
            self.assertTrue(scoring.load(before)[1]["verified"])

    def test_a_shortened_log_is_noticed(self):
        with tempfile.TemporaryDirectory() as d:
            m = Match(["a"]).reach(200, "a", "iron_tools").end()
            path = self.write(m.events, d)
            _, info = scoring.load(path)
            with open(path[:-6] + ".final.json", "w", encoding="utf-8") as f:
                json.dump({"match_id": "m_test", "events": info["events"], "final_hash": info["final_hash"]}, f)
            self.write(m.events[:-1], d)
            self.assertFalse(scoring.load(path)[1]["verified"])

    def test_an_edited_log_is_never_final(self):
        with tempfile.TemporaryDirectory() as d:
            path = self.write(Match(["a", "b"]).reach(200, "b", "iron_tools").end().events, d)
            with open(path, "rb") as f:
                text = f.read().replace(b'"agent_id":"b","data":{"milestone"', b'"agent_id":"a","data":{"milestone"')
            with open(path, "wb") as f:
                f.write(text)
            out = os.path.join(d, "results.json")
            self.assertEqual(scoring.main([path, "--out", out]), 1)
            with open(out, encoding="utf-8") as f:
                self.assertEqual(json.load(f)["status"], "unverified")


if __name__ == "__main__":
    unittest.main()
