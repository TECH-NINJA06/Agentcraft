"""Verify an arena event log without trusting the server that wrote it.

    python verify_log.py m_xxx.jsonl [m_xxx.final.json]

Every line is an event. Its hash is SHA-256 over the exact bytes of the line with the trailing
`,"hash":"<64 hex>"` removed, and each event carries the previous event's hash. Give the final file
(or compare the printed hash with the published one) to also detect a rewritten or shortened log.
Standard library only. Exit code 0 means the log verified.
"""

import hashlib
import json
import sys

GENESIS = "0" * 64
SUFFIX = len(',"hash":"') + 64 + len('"}')


class Invalid(Exception):
    pass


def verify(path):
    """Return (match_id, events, final_hash) or raise Invalid."""
    prev, seq, tick, match_id = GENESIS, 0, -1, None
    with open(path, "rb") as f:
        for raw in f:
            seq += 1
            if not raw.endswith(b"\n"):
                raise Invalid(f"line {seq}: incomplete (the server crashed while writing it?)")
            raw = raw[:-1]
            try:
                e = json.loads(raw)
                got = (e["seq"], e["prev_hash"], e["hash"], e["match_id"], e["tick"])
            except (ValueError, KeyError, TypeError) as ex:
                raise Invalid(f"line {seq}: not a valid event ({ex!r})")
            if got[0] != seq:
                raise Invalid(f"line {seq}: seq is {got[0]}, an event is missing or out of order")
            if got[1] != prev:
                raise Invalid(f"line {seq}: does not link to the previous event")
            if match_id not in (None, got[3]):
                raise Invalid(f"line {seq}: belongs to match {got[3]}")
            if got[4] < tick:
                raise Invalid(f"line {seq}: tick went backwards")
            digest = hashlib.sha256(raw[:-SUFFIX] + b"}").hexdigest()
            if raw[-SUFFIX:] != f',"hash":"{digest}"}}'.encode() or got[2] != digest:
                raise Invalid(f"line {seq}: contents do not match the hash")
            prev, match_id, tick = digest, got[3], got[4]
    if seq == 0:
        raise Invalid("log is empty")
    return match_id, seq, prev


def main(argv):
    if len(argv) not in (2, 3):
        print(__doc__)
        return 2
    try:
        match_id, events, final_hash = verify(argv[1])
        if len(argv) == 3:
            with open(argv[2], encoding="utf-8") as f:
                final = json.load(f)
            if (final["match_id"], final["events"], final["final_hash"]) != (match_id, events, final_hash):
                raise Invalid("log does not match the published final hash")
    except Invalid as ex:
        print(f"INVALID  {ex}")
        return 1
    print(f"OK  {match_id}  {events} events  final hash {final_hash}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
