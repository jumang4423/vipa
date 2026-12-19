"""Local source of truth for the phone's behavior, shared by both agents."""

import time
import secrets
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
        (s.digest(request_id), doc["revision"], s.now().timestamp(), now + 600),
    )
    return doc


def envelope(c, request_id):
    """Bind the full policy to this event. Sending alone never authorizes a write."""
    doc = read()
    now = time.time()
    token = s.digest(request_id)
    c.execute("delete from event_policy where expires<=?", (now,))
    row = c.execute(
        "select receipt from event_policy where token=? and revision=?",
        (token, doc["revision"]),
    ).fetchone()
    if row:
        receipt = row[0]
    else:
        receipt = secrets.token_hex(12)
        c.execute(
            "insert or replace into event_policy values(?,?,?,?)",
            (token, doc["revision"], receipt, now + 600),
        )
    return (
        doc["criteria"] + "\n\n" + doc["philosophy"] + "\n\nPolicy receipt: " + receipt
    )


def require(c, request_id, *, notice, receipt=None):
    if receipt and not notice:
        row = c.execute(
            """select e.receipt from event_policy e
            where token=? and revision=? and expires>? and exists(
              select 1 from messages where key=? and role='user' and epoch=? and stage in ('dot','waiting'))""",
            (
                s.digest(request_id),
                read()["revision"],
                time.time(),
                request_id,
                s.epoch(c),
            ),
        ).fetchone()
        if row and secrets.compare_digest(row[0], receipt):
            return
        raise ValueError(
            "Invalid or stale policy receipt. Read vipa_criteria for this request."
        )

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
