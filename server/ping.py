"""ほかの会話を読まずに、送信したテストへの返信だけを確認する。"""

import time

import httpx
import store as s


def main():
    key = s.uid()
    cfg = s.conf()
    response = httpx.post(
        cfg["url"] + "/api/in",
        headers={
            "Authorization": "Bearer " + cfg["phone"],
            "X-Request-Id": key,
            "ngrok-skip-browser-warning": "1",
        },
        json={"text": "VIPA ping"},
        timeout=20,
    )
    if response.status_code != 202:
        raise SystemExit(
            "VIPA ping が受理されませんでした。./vipa check を実行してください。"
        )
    print("VIPA ping を送信しました。返信を待っています…", flush=True)
    until = time.monotonic() + 310
    while time.monotonic() < until:
        with s.db() as c:
            row = c.execute("select stage from messages where key=?", (key,)).fetchone()
            if row and row[0] in ("closed", "done"):
                reply = c.execute(
                    "select text from messages where key=?", ("reply:" + key,)
                ).fetchone()
                if reply and reply[0].strip() == "VIPA pong":
                    print(
                        "サーバーで VIPA pong を受信しました。端末にも届いたか確認してください。"
                    )
                    return
                raise SystemExit(
                    "対応する VIPA pong がありません。イベント購読とタスクの指示を確認してください。"
                )
        time.sleep(1)
    raise SystemExit(
        "返信を確認できませんでした。タスク一覧と ./vipa check の結果を確認してから再試行してください。"
    )


if __name__ == "__main__":
    main()
