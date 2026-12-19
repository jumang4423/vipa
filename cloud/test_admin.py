"""Offline coverage of the Mac side of cloud migration and handset pairing."""

import json
import os
import sqlite3
import subprocess
from pathlib import Path

import pytest

import admin


@pytest.fixture
def home(monkeypatch, tmp_path):
    monkeypatch.setenv("VIPA_HOME", str(tmp_path))
    monkeypatch.setattr(admin, "HOME", tmp_path)
    monkeypatch.setattr(admin, "CLOUD", tmp_path / "cloud")
    admin.CLOUD.mkdir()
    (tmp_path / "settings.json").write_text('{"phone":"old-mac-token"}')
    return tmp_path


def test_import_uses_shared_schema_and_transfers_only_current_phone_data(home):
    data = home / "data"
    data.mkdir()
    (data / "schedule.json").write_text('{"items":[]}')
    with sqlite3.connect(data / "life.sqlite") as db:
        db.executescript((admin.ROOT / "server/schema.sql").read_text())
        db.executescript("""
            UPDATE state SET v='2' WHERE k='epoch';
            INSERT INTO state VALUES('tasksKey','private');
            INSERT INTO oauth VALUES('auth','private',0);
            INSERT INTO messages VALUES(1,'old',1,'user','private',10,'done',0,0);
            INSERT INTO messages VALUES(2,'new',2,'user','テスト',20,'waiting',0,0);
            INSERT INTO photos VALUES(1,X'00'), (2,X'6162');
        """)
    with pytest.raises(SystemExit, match="pending"):
        admin.snapshot(data)
    with sqlite3.connect(data / "life.sqlite") as db:
        db.execute("UPDATE messages SET stage='done' WHERE seq=2")
    source = admin.snapshot(data)
    assert source == admin.snapshot(admin.backup())
    assert source["state"] == {"epoch": 2, "routine": {"items": []}}
    assert source["photos"] == [[2, "YWI="]]
    assert [row[1] for row in source["messages"]] == ["new"]
    assert "private" not in json.dumps(source)


def test_init_rejects_invalid_origins_and_never_overwrites_credentials(home):
    with pytest.raises(SystemExit, match="workers.dev"):
        admin.init("https://example.com")
    admin.init("https://test.example.workers.dev")
    path = admin.CLOUD / "secrets.json"
    credentials = admin.read(path)
    assert credentials["OWNER_TOKEN"] != credentials["PHONE_TOKEN"]
    with pytest.raises(FileExistsError):
        admin.init("https://other.example.workers.dev")
    assert admin.read(path) == credentials


@pytest.mark.parametrize("custom", [False, True])
def test_cloud_pair_passes_only_phone_credentials_and_cleans_up(
    home, monkeypatch, custom
):
    origin = "https://test.example.workers.dev"
    admin.init(origin)
    service = admin.Admin(False)
    calls = []
    monkeypatch.setattr(
        service,
        "call",
        lambda path, *args: {"ok": True, "active": True, "subscribed": True},
    )
    apk = home / "my app.apk"
    apk.touch()

    def install(command, *, env, check):
        folder = Path(env["VIPA_HOME"])
        assert check and folder != home
        assert admin.read(folder / "settings.json") == {
            "url": origin,
            "phone": service.config["PHONE_TOKEN"],
        }
        assert command == [admin.ROOT / "app/install.sh"] + ([apk] if custom else [])
        calls.append(folder)

    monkeypatch.setattr(admin.subprocess, "run", install)
    with service.http:
        service.pair(apk if custom else None)
    assert len(calls) == 1 and not calls[0].exists()
    assert admin.read(home / "settings.json")["phone"] == "old-mac-token"
    assert (admin.CLOUD / "paired").is_file()


def test_source_upgrade_uses_cloud_after_pairing(home):
    # Replace the CLI interpreter and adb. No call here may contact a handset.
    (home / "env/bin").mkdir(parents=True)
    python = home / "env/bin/python"
    python.write_text('#!/bin/sh\nprintf "%s\\n" "$@"\n')
    adb = home / "env/bin/adb"
    adb.write_text("#!/bin/sh\nexit 1\n")
    for tool in (python, adb):
        tool.chmod(0o700)
    (admin.CLOUD / "paired").touch()
    env = {**os.environ, "PATH": str(python.parent) + os.pathsep + os.environ["PATH"]}
    args = subprocess.check_output(
        [admin.ROOT / "app/install.sh", "out/my build.apk"], env=env, text=True
    ).splitlines()
    assert args == [str(admin.ROOT / "cloud/admin.py"), "pair", "out/my build.apk"]
