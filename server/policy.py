"""Local source of truth for the phone's behavior, shared by both agents."""

import time
import store as s


def read():
    try:
        texts = {
            name: (s.HERE / (name + ".md")).read_text().strip()
            for name in ("criteria", "philosophy")
        }
    except OSError as exc:
        raise ValueError("VIPA policy unavailable") from exc
    if not all(texts.values()):
        raise ValueError("VIPA policy unavailable")
    return {"revision": s.digest(s.dump(texts))[:16], **texts}


def fetch(c, request_id):
    """Keep a short-lived receipt without storing user text or Raw IDs."""
    doc = read()
    now = time.time()
    c.execute("delete from policy_reads where expires<=?", (now,))
    c.execute(
        "insert or replace into policy_reads values(?,?,?,?)",
        (s.digest(request_id), doc["revision"], now, now + 600),
    )
    return doc


def require(c, request_id, *, notice):
    row = c.execute(
        "select * from policy_reads where token=? and expires>?",
        (s.digest(request_id), time.time()),
    ).fetchone()
    if not row or row["revision"] != read()["revision"]:
        raise ValueError(
            "Call vipa_criteria with this request_id and apply both documents first."
        )
    if notice:
        if c.execute(
            "select 1 from messages where key=? and role='user'", (request_id,)
        ).fetchone():
            raise ValueError("A phone request cannot authorize a proactive notice")
    elif not c.execute(
        "select 1 from messages where key=? and role='user' and ts<=? and stage in ('waiting','dot') and epoch=?",
        (request_id, row["started"] * 1000, s.epoch(c)),
    ).fetchone():
        raise ValueError("Read vipa_criteria for an open phone request")
