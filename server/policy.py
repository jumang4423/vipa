"""DotとCodexが共通で参照する端末の判断基準。"""

import time
import store as s


def read():
    try:
        texts = {
            name: (s.HERE / (name + ".md")).read_text().strip()
            for name in ("criteria", "philosophy")
        }
    except OSError as exc:
        raise ValueError("VIPAの判断基準を読み込めません。") from exc
    if not all(texts.values()):
        raise ValueError("VIPAの判断基準を読み込めません。")
    return {"revision": s.digest(s.dump(texts))[:16], **texts}


def fetch(c, request_id):
    """本文や元のIDを保存せず、基準を取得した事実だけを短時間保持する。"""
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
            "先に同じ request_id で vipa_criteria を呼び、両文書を適用してください。"
        )
    if notice:
        if c.execute(
            "select 1 from messages where key=? and role='user'", (request_id,)
        ).fetchone():
            raise ValueError("端末からの依頼IDで自発的な通知は送れません。")
    elif not c.execute(
        "select 1 from messages where key=? and role='user' and ts<=? and stage in ('waiting','dot') and epoch=?",
        (request_id, row["started"] * 1000, s.epoch(c)),
    ).fetchone():
        raise ValueError("処理中の依頼に対して vipa_criteria を呼んでください。")
