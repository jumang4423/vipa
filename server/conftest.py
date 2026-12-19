"""Keep test storage, feed caches and local helpers out of the owner's home."""

import datetime as dt

import pytest
from fastapi.testclient import TestClient

import ical
import main
import store as s


@pytest.fixture(autouse=True)
def isolated_home(tmp_path, monkeypatch):
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("VIPA_HOME", str(tmp_path))
    monkeypatch.setattr(s, "ROOT", tmp_path)
    monkeypatch.setattr(s, "DATA", tmp_path / "data")
    # ical also keeps paths computed when the module was imported.
    monkeypatch.setattr(ical, "HOME", str(s.DATA))
    monkeypatch.setattr(ical, "CACHE", str(s.DATA / "now.json"))
    monkeypatch.setattr(ical, "LEDGER", str(s.DATA / "notified.json"))
    monkeypatch.setattr(ical, "FETCH_STAMP", str(s.DATA / "ical.stamp"))
    monkeypatch.setattr(ical, "ICAL_CACHE", str(s.DATA / "ical.ics"))


@pytest.fixture
def demo_home(monkeypatch):
    s.init()
    (s.ROOT / "settings.json").write_text(
        s.dump(dict(url="https://demo.example", route="dot", phone="owner"))
    )
    (s.DATA / "schedule.json").write_text('{"items":[]}')
    monkeypatch.setattr(s, "now", lambda: dt.datetime(2026, 12, 10, 14, 0, tzinfo=s.TZ))


@pytest.fixture
def client(demo_home):
    # Avoid running the production background workers from the app lifespan.
    return TestClient(main.app)
