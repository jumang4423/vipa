"""秘密情報、非公開URL、会話の内容を表示せずに稼働状況を確認する。"""

import sys
import time

import httpx
import store as s


def bootstrap():
    cfg = s.conf()
    for _ in range(25):
        try:
            with httpx.Client(
                timeout=3, headers={"ngrok-skip-browser-warning": "1"}
            ) as client:
                for base in ["http://127.0.0.1:8100", cfg["url"]]:
                    meta = (
                        client.get(base + "/.well-known/oauth-protected-resource")
                        .raise_for_status()
                        .json()
                    )
                    if (
                        meta.get("resource") != cfg["url"] + "/mcp"
                        or client.get(base + "/api/day").status_code != 401
                    ):
                        raise ValueError("接続先が一致しません。")
            print("ローカルサーバーとトンネルの起動・認証を確認しました。")
            if cfg["route"] == "dot":
                print("MCP URL:", cfg["url"] + "/mcp")
                print(
                    "OAuthで接続し、server/DOT.md に従って設定したら ./vipa check を実行してください。"
                )
            else:
                print("Codex経由です。./vipa check を実行してください。")
            return
        except (httpx.HTTPError, ValueError):
            time.sleep(1)
    raise SystemExit(
        "起動を確認できません。ngrokのドメイン、ログイン状態、launchdのログを確認し、./vipa setup で再開してください。"
    )


def check():
    cfg = s.conf()
    failures = []
    with s.db() as c:
        assert c.execute("pragma quick_check").fetchone()[0] == "ok"
        for table in ["diary", "sessions", "archive"]:
            print(
                {
                    "diary": "身体の記録",
                    "sessions": "移行済みの会話",
                    "archive": "移行済みのメッセージ",
                }[table],
                c.execute(f"select count(*) from {table}").fetchone()[0],
            )
        n = c.execute(
            "select count(*) from subscriptions where expires>?", (time.time(),)
        ).fetchone()[0]
        print("接続方式", cfg["route"], "有効な購読", n)
        if cfg["route"] == "dot" and not n:
            failures.append("イベント購読")
        print(
            "処理中の依頼",
            c.execute(
                "select count(*) from messages where stage in ('dot','waiting','codex')"
            ).fetchone()[0],
        )
    for label, url in [("ローカル", "http://127.0.0.1:8100"), ("トンネル", cfg["url"])]:
        try:
            with httpx.Client(base_url=url, timeout=10) as client:
                if client.get("/api/day").status_code != 401:
                    failures.append(label + "の認証")
                r = client.get(
                    "/api/health",
                    headers={
                        "Authorization": "Bearer " + cfg["phone"],
                        "ngrok-skip-browser-warning": "1",
                    },
                )
                if not r.raise_for_status().json()["ok"]:
                    failures.append(label)
                else:
                    print(label, "正常")
        except (httpx.HTTPError, ValueError):
            failures.append(label)
    if failures:
        sys.exit("確認に失敗した項目" + ", ".join(failures))


if __name__ == "__main__":
    bootstrap() if sys.argv[1:] == ["--bootstrap"] else check()
