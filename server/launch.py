import os
import plistlib
import shutil
import subprocess
import sys
from pathlib import Path

import store as s

os.umask(0o077)
folder = Path.home() / "Library/LaunchAgents"
folder.mkdir(parents=True, exist_ok=True)
for d in ["run", "backup"]:
    (s.ROOT / d).mkdir(mode=0o700, exist_ok=True)
domain = "gui/" + str(os.getuid())


def load(label, args):
    p = folder / (label + ".plist")
    backup = s.ROOT / "backup" / p.name
    if p.exists() and not backup.exists():
        shutil.copy2(p, backup)
    log = str(s.ROOT / (label + ".log"))
    cfg = dict(
        Label=label,
        RunAtLoad=True,
        KeepAlive=True,
        ProgramArguments=args,
        StandardOutPath=log,
        StandardErrorPath=log,
        WorkingDirectory=str(s.ROOT),
        EnvironmentVariables=dict(
            PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
            TZ="Asia/Tokyo",
            VIPA_HOME=str(s.ROOT),
        ),
    )
    plistlib.dump(cfg, p.open("wb"))
    subprocess.run(
        ["launchctl", "bootout", domain + "/" + label], stderr=subprocess.DEVNULL
    )
    import time

    for attempt in range(10):
        time.sleep(0.5)
        if not subprocess.run(
            ["launchctl", "bootstrap", domain, str(p)], stderr=subprocess.DEVNULL
        ).returncode:
            return
    raise RuntimeError(label)


load("ai.vipa.core", [sys.executable, "-u", str(s.HERE / "main.py")])
if "--tunnel" in sys.argv:
    load(
        "ai.vipa.ngrok",
        [
            shutil.which("ngrok"),
            "http",
            "--url=" + s.conf()["url"],
            "http://127.0.0.1:8100",
            "--inspect=false",
            "--log=stdout",
        ],
    )
