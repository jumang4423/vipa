"""既存の認証情報を保ったまま、1人用の環境を作成または再開する。"""

import argparse
import getpass
import json
import os
import re
import secrets
import shutil
import socket
import sys
import tempfile
from urllib.parse import urlsplit

import store as s


def origin(url):
    u = urlsplit(url)
    if (
        u.scheme != "https"
        or not re.fullmatch(r"[a-z0-9-]+(?:\.[a-z0-9-]+)+", u.netloc)
        or u.path not in ("", "/")
        or u.query
        or u.fragment
        or url.rstrip("/") != "https://" + u.netloc
    ):
        raise ValueError(
            "予約したHTTPSの接続先を、パス・ポート番号・認証情報なしで指定してください。"
        )
    return "https://" + u.netloc


def edit():
    if not sys.stdin.isatty():
        raise ValueError("手元のターミナルで ./vipa options を実行してください。")
    cfg = s.conf()
    print("入力内容は表示されません。空欄の項目は現在の値を維持します。")
    for k, label in [
        ("GROQ_API_KEY", "音声認識用のGroq APIキー"),
        ("VIPA_ICS_URLS", "非公開カレンダーのHTTPS URL（カンマ区切り）"),
        ("VIPA_ICS_NAMES", "URLと同じ順のカレンダー名（例 personal,work）"),
        ("tasks_account", "Google Tasksのアカウント（任意、INSTALL.md を参照）"),
    ]:
        val = getpass.getpass(label + ": ").strip()
        if val:
            if k == "VIPA_ICS_URLS" and not all(
                u.startswith("https://") for u in re.split(r"[\s,]+", val)
            ):
                raise ValueError("カレンダーにはHTTPSのURLを指定してください。")
            cfg[k] = val
    with tempfile.NamedTemporaryFile(mode="w", dir=s.ROOT, delete=False) as f:
        json.dump(cfg, f)
    os.replace(f.name, s.ROOT / "settings.json")


def setup(url=None, route=None):
    os.umask(0o077)
    settings = s.ROOT / "settings.json"
    if settings.exists():
        cfg = s.conf()
        if (url and origin(url) != cfg["url"]) or (route and route != cfg["route"]):
            raise ValueError(
                "既存のドメインまたは接続方式と異なります。設定は変更していません。"
            )
        if not cfg.get("active"):
            raise ValueError("現在は無効です。移行を完了してから起動してください。")
        print("既存の設定で再開します。")
    else:
        url = origin(url or "")
        route = route or "dot"
        codex = shutil.which("codex")
        if route == "codex" and not codex:
            raise ValueError("先にCodexをインストールしてログインしてください。")
        with socket.socket() as listener:
            try:
                listener.bind(("127.0.0.1", 8100))
            except OSError as e:
                raise ValueError(
                    "ポート8100は使用中です。起動済みのサービスを確認してください。"
                ) from e
        cfg = dict(
            url=url,
            route=route,
            active=True,
            dot_daily=route == "dot",
            phone=secrets.token_urlsafe(40),
            codex=codex,
        )
    for path in [s.ROOT, s.ROOT / "backup", s.ROOT / "run"]:
        path.mkdir(mode=0o700, parents=True, exist_ok=True)
    s.init()
    if not (s.DATA / "schedule.json").exists():
        shutil.copyfile(s.HERE / "schedule.json", s.DATA / "schedule.json")
    if not settings.exists():
        with settings.open("x") as f:
            json.dump(cfg, f)
        print("VIPAの非公開設定を作成しました。")


class SetupParser(argparse.ArgumentParser):
    def format_help(self):
        return (
            "使い方　./vipa setup [公開URL] [--route dot|codex] [--edit]\n"
            "  --route  依頼先を指定します。\n"
            "  --edit   音声入力やカレンダーなどの設定を編集します。\n"
            "  -h       この説明を表示します。\n"
        )

    def error(self, message):
        self.exit(2, "引数が正しくありません。\n" + self.format_help())


if __name__ == "__main__":
    parser = SetupParser()
    parser.add_argument("url", nargs="?")
    parser.add_argument("--route", choices=["dot", "codex"])
    parser.add_argument("--edit", action="store_true")
    args = parser.parse_args()
    try:
        if args.edit:
            edit()
        else:
            setup(args.url, args.route)
    except ValueError as e:
        raise SystemExit(str(e))
