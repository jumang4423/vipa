"""Create or resume a single-owner installation without rotating existing credentials."""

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
            "Use your reserved HTTPS origin without a path, port or credentials"
        )
    return "https://" + u.netloc


def edit():
    if not sys.stdin.isatty():
        raise ValueError("Run ./vipa options privately in a local terminal")
    cfg = s.conf()
    print("Leave blank to preserve each value. Input is hidden.")
    for k, label in [
        ("GROQ_API_KEY", "Groq key for voice"),
        ("VIPA_ICS_URLS", "Private HTTPS calendar URLs, comma separated"),
        ("VIPA_ICS_NAMES", "Calendar labels in the same order, e.g. personal,work"),
        ("tasks_account", "Optional Google Tasks account (see INSTALL.md)"),
    ]:
        val = getpass.getpass(label + ": ").strip()
        if val:
            if k == "VIPA_ICS_URLS" and not all(
                u.startswith("https://") for u in re.split(r"[\s,]+", val)
            ):
                raise ValueError("Use HTTPS calendar feeds")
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
            raise ValueError("Existing domain or route differs. Settings preserved.")
        if not cfg.get("active"):
            raise ValueError(
                "Inactive installation. Complete migration before starting."
            )
        print("Resuming with existing settings")
    else:
        url = origin(url or "")
        route = route or "dot"
        codex = shutil.which("codex")
        if route == "codex" and not codex:
            raise ValueError("Install and log in to Codex first")
        with socket.socket() as listener:
            try:
                listener.bind(("127.0.0.1", 8100))
            except OSError as e:
                raise ValueError(
                    "Port 8100 is occupied. Check existing services first."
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
        print("Created private VIPA settings")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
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
