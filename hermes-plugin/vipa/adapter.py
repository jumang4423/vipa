"""
vipa: the mouth of a KYF39 flip phone.

Inbound  -> handle_message(). Outbound -> an outbox the phone polls every 5s.
No UI, no extra server, no third-party dependencies: stdlib only.

    KYF39 (app)
      POST /api/voice        audio -> Groq transcription -> agent
      POST /api/in           {"text": "..."} -> agent
      GET  /api/out?since=N  new messages
      GET  /api/wait?since=N&timeout=S  the same, held open until something arrives
      GET  /api/schedule     the day, from schedule.json
      GET  /api/day          the body's record for one day
      POST /api/day          append weight|meal|mood|sleep|steps|health
      GET  /api/days?n=30    weights over time, for the graph
      POST /api/push         {"text": "..."} straight to the phone, no agent
      POST /api/rotate       start a fresh session (no message, no clear)
      POST /api/reset        empty the outbox
      GET  /api/health

Settings (env, or gateway.platforms.vipa.extra in config.yaml):
    VIPA_LISTEN     bind address. default 0.0.0.0:8099
    GROQ_API_KEY    required: voice is the phone's only input
"""
import asyncio
import json
import logging
import os
import re
import socket
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from gateway.config import Platform, PlatformConfig
from gateway.platforms._shared import extra_or_secret
from gateway.platforms.base import BasePlatformAdapter, SendResult
from gateway.platforms.event import MessageEvent, MessageType

log = logging.getLogger(__name__)

GROQ_URL = "https://api.groq.com/openai/v1/audio/transcriptions"
STT_MODEL = "whisper-large-v3-turbo"
MAX_OUT = 200
WAIT_MAX = 900          # longest the phone may hold one request open, in seconds
MAX_BODY = 32 * 1024 * 1024
# No truncation by default. Short answers are the agent's job (platform_hint says so);
# the transport must never cut a sentence. Set VIPA_MAX_CHARS to a number to re-enable.
MAX_CHARS = int(os.environ.get("VIPA_MAX_CHARS") or 0)



CRON_HEAD = re.compile(r"\A\s*Cronjob Response:[^\n]*\n(?:\s*\([^)]*\)\s*\n)?-{3,}\s*\n+")
CRON_TAIL = re.compile(r"\n+\s*To stop or manage this job,[^\n]*\s*\Z")


def unwrap_cron(text):
    """Strip the 'Cronjob Response: ...' wrapper and the management footer.

    The wrapper is meant for a chat window; on a 480px phone it is the whole screen and it
    pushes the actual message out of the notification preview.
    """
    t = text or ""
    stripped = CRON_TAIL.sub("", CRON_HEAD.sub("", t)).strip()
    return stripped or t.strip()


def condense(text, limit=None):
    """One short line, but never a sentence cut in half.

    Take whole sentences while they fit; if none fits, cut at a clause boundary. Only
    when even that fails does it hard-cut, and then it marks the cut.
    """
    import re
    limit = MAX_CHARS if limit is None else limit
    t = (text or "").strip()
    if not limit or len(t) <= limit:
        return re.sub(r"\n{3,}", "\n\n", t)
    t = re.sub(r"```.*?```", " ", t, flags=re.S)
    t = re.sub(r"(?m)^\s*(?:[-*•]|\d+[.)])\s+", "", t)
    t = re.sub(r"[*_`#>|]+", "", t)
    t = re.sub(r"\s+", " ", t).strip()
    if len(t) <= limit:
        return t

    # whole sentences first
    acc = ""
    for part in re.split(r"(?<=[。．.!?！?])", t):
        if not part:
            continue
        if len((acc + part).strip()) <= limit:
            acc += part
        else:
            break
    if acc.strip():
        return acc.strip()

    # no sentence fits: cut at a clause boundary, not mid-word
    for ch in ("、,;:）)", " "):
        cut = t.rfind(ch, 0, limit)
        if cut >= limit // 3:
            return t[:cut].rstrip(" 、,;:（(") + "\u2026"
    return t[:limit - 1].rstrip() + "\u2026"


RULES = (
    "[vipa] The phone is a KYF39: one screen, four keys, voice only. Only what society "
    "requires today may reach it. Never counts, rankings, streaks or anything that makes "
    "someone check again. Reply in one short line. No emoji."
)

CORS = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
}


KINDS = ("weight", "meal", "mood", "sleep", "steps", "health")


def _new_id():
    import uuid
    return uuid.uuid4().hex[:8]
_DAY_LOCK = threading.Lock()


def _day_path(day=None):
    import datetime
    day = day or datetime.date.today().isoformat()
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", day or ""):
        day = datetime.date.today().isoformat()
    return os.path.join(DAYS, day + ".json"), day


def _ts_key(entry):
    """Sort by clock time, tolerant of '9:05' vs '10:00'."""
    raw = str(entry.get("ts") or "99:99")
    hh, _, mm = raw.partition(":")
    try:
        return (int(hh), int(mm or 0))
    except ValueError:
        return (99, 99)


def read_day(day=None):
    path, day = _day_path(day)
    try:
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
    except FileNotFoundError:
        data = {}
    except Exception as e:
        log.warning("vipa: %s is unreadable (%s); treating it as empty", path, e)
        data = {}
    entries = data.get("entries") or []
    missing = [e for e in entries if not e.get("id")]
    if missing:                      # old files: give every entry an identity it can be edited by
        for e in missing:
            e["id"] = _new_id()
        try:
            data["entries"] = entries
            _write_day(day, data)
        except Exception as e:
            log.warning("vipa: could not persist ids: %s", e)
    entries.sort(key=_ts_key)
    return {"date": day, "entries": entries}


def log_entry(kind, text="", kcal=None, kg=None, ts=None, action="add", entry_id=None):
    """Add, update or delete one record for today.

    The diary is not a chat log: a wrong record is *edited*, never annotated. Every entry
    carries an id so the caller can point at it. Adding something identical to an entry that
    already exists is refused, because that is how "もう一枚" became two identical lines.
    """
    import datetime
    if kind not in KINDS:
        raise ValueError("kind must be one of " + ", ".join(KINDS))
    action = (action or "add").strip().lower()
    if action not in ("add", "update", "delete"):
        raise ValueError("action must be add, update or delete")

    now = datetime.datetime.now()
    ts = ts or now.strftime("%H:%M")
    if not re.fullmatch(r"\d{1,2}:\d{2}", str(ts)):
        ts = now.strftime("%H:%M")
    hh, mm = str(ts).split(":")

    def clean(field, value):
        if value in (None, ""):
            return None
        if field == "kcal":
            try:
                return int(round(float(value)))
            except Exception:
                return None
        if field == "kg":
            try:
                return round(float(value), 1)
            except Exception:
                return None
        return str(value)[:2000]

    path, day = _day_path()
    with _DAY_LOCK:
        data = read_day(day)
        entries = data.get("entries") or []

        if action == "delete":
            target = [e for e in entries if e.get("id") == entry_id]
            if not target:
                raise ValueError("no entry with id %s" % entry_id)
            data["entries"] = [e for e in entries if e.get("id") != entry_id]
            _write_day(day, data)
            return {"deleted": target[0]}

        if action == "update":
            target = [e for e in entries if e.get("id") == entry_id]
            if not target:
                raise ValueError("no entry with id %s" % entry_id)
            e = target[0]
            e["kind"] = kind
            e["ts"] = "%02d:%s" % (int(hh), mm)
            for f in ("text", "kcal", "kg"):
                v = clean(f, {"text": text, "kcal": kcal, "kg": kg}[f])
                if v is None:
                    e.pop(f, None)
                else:
                    e[f] = v
            data["entries"] = entries
            data["entries"].sort(key=_ts_key)
            _write_day(day, data)
            return {"updated": e}

        entry = {"id": _new_id(), "ts": "%02d:%s" % (int(hh), mm), "kind": kind}
        for f in ("text", "kcal", "kg"):
            v = clean(f, {"text": text, "kcal": kcal, "kg": kg}[f])
            if v is not None:
                entry[f] = v

        for e in entries:                 # identical record already there?
            if e.get("kind") == entry.get("kind") \
                    and e.get("text") == entry.get("text") \
                    and e.get("kcal") == entry.get("kcal") \
                    and e.get("kg") == entry.get("kg"):
                return {"duplicate": True, "entry": e}

        entries.append(entry)
        data["entries"] = entries
        data["entries"].sort(key=_ts_key)
        _write_day(day, data)
        return {"entry": entry}


def _write_day(day, data):
    path, _ = _day_path(day)
    os.makedirs(DAYS, mode=0o700, exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
        f.flush()
        os.fsync(f.fileno())
    os.chmod(tmp, 0o600)
    os.replace(tmp, path)


def now_events(days=1):
    """The calendar cache written every minute by ical.py. No network, no browser."""
    import datetime
    try:
        with open(os.path.join(os.path.expanduser("~/.hermes"), "vipa", "now.json"),
                  encoding="utf-8") as f:
            data = json.load(f)
    except Exception as e:
        log.debug("vipa: now.json: %s", e)
        return {"updated": None, "events": []}
    horizon = datetime.datetime.now(datetime.timezone(datetime.timedelta(hours=9))) \
        + datetime.timedelta(days=days)
    keep = [e for e in data.get("events", [])
            if e.get("start") and e["start"][:19] <= horizon.isoformat()[:19]]
    return {"updated": data.get("updated"), "events": keep}


def weights(n=30):
    out = []
    try:
        names = sorted(os.listdir(DAYS))[-int(n):]
    except Exception:
        return out
    for name in names:
        if not name.endswith(".json"):
            continue
        day = read_day(name[:-5])
        kgs = [e["kg"] for e in day["entries"] if e.get("kind") == "weight" and e.get("kg")]
        if kgs:
            out.append({"date": day["date"], "kg": kgs[-1]})
    return out


def _tool_log(args, **_):
    """vipa_log: add, update or delete one record of the body."""
    kind = str(args.get("kind") or "").strip().lower()
    action = str(args.get("action") or "add").strip().lower()
    entry_id = (str(args.get("id") or "").strip() or None)
    try:
        if action == "delete":
            out = log_entry(kind, action="delete", entry_id=entry_id)
            e = out["deleted"]
            return "deleted %s %s — %s" % (e.get("ts"), e.get("kind"), e.get("text") or "")
        out = log_entry(kind, str(args.get("text") or "").strip(),
                        args.get("kcal"), args.get("kg"), args.get("ts"),
                        action="update" if action == "update" else "add",
                        entry_id=entry_id)
    except Exception as e:
        return "Error: %s" % e

    if out.get("duplicate"):
        e = out["entry"]
        return ("already recorded as one entry (id %s): %s %s %s. If the user means a second "
                "portion, update that entry instead of adding an identical line."
                % (e.get("id"), e.get("ts"), e.get("kind"), e.get("text") or ""))

    e = out.get("updated") or out.get("entry")
    bits = [e.get("id"), e.get("ts"), e.get("kind")]
    if e.get("kcal"):
        bits.append("%d kcal" % e["kcal"])
    if e.get("kg"):
        bits.append("%s kg" % e["kg"])
    verb = "updated" if out.get("updated") else "logged"
    return verb + " " + " ".join(str(b) for b in bits) + (" — " + e["text"] if e.get("text") else "")


def _tool_now(args, **_):
    """vipa_now: the calendar cache, formatted for a 26-character line."""
    import datetime
    days = args.get("days") or 1
    try:
        days = max(1, min(int(days), 30))
    except Exception:
        days = 1
    data = now_events(days)
    if not data["events"]:
        return "no events cached (run ical.py, or the feed is empty)"
    now = datetime.datetime.now(datetime.timezone(datetime.timedelta(hours=9)))
    lines = []
    for e in data["events"][:20]:
        try:
            start = datetime.datetime.fromisoformat(e["start"])
        except Exception:
            continue
        mins = int((start - now).total_seconds() // 60)
        when = start.strftime("%m/%d %H:%M") if start.date() != now.date() else start.strftime("%H:%M")
        tail = ""
        if e.get("location"):
            tail = " @ " + e["location"][:20]
        rel = ""
        if 0 <= mins < 24 * 60:
            rel = "（%d分後）" % mins if mins < 120 else "（%d時間後）" % (mins // 60)
        lines.append("%s %s%s%s" % (when, e.get("summary") or "予定", tail, rel))
    return "\n".join(lines)


def _tool_day(args, **_):
    """vipa_day: read what the body recorded, today or any day."""
    import datetime
    day = str(args.get("date") or "").strip() or None
    data = read_day(day)
    entries = data["entries"]
    if not entries:
        return "%s: nothing recorded." % data["date"]
    kcal = sum(e.get("kcal", 0) for e in entries)
    kgs = [e["kg"] for e in entries if e.get("kind") == "weight" and e.get("kg")]
    lines = ["%s — %d entries, %d kcal%s" % (
        data["date"], len(entries), kcal,
        (", weight %s kg" % kgs[-1]) if kgs else "")]
    for e in entries:
        bits = [e.get("ts", ""), e.get("kind", "")]
        if e.get("kcal"):
            bits.append("%d kcal" % e["kcal"])
        if e.get("kg"):
            bits.append("%s kg" % e["kg"])
        macros = [("%s%s" % (k.upper(), e[k])) for k in ("p", "f", "c") if e.get(k)]
        if macros:
            bits.append(" ".join(macros))
        line = " ".join(bits)
        if e.get("text"):
            line += ": " + e["text"]
        lines.append("- " + line)
    return "\n".join(lines)


def _tool_days(args, **_):
    """vipa_days: a range of days, one line each, with totals — for trends."""
    import datetime
    try:
        end = datetime.date.fromisoformat(str(args.get("to") or "").strip() or datetime.date.today().isoformat())
        start = datetime.date.fromisoformat(str(args.get("from") or "").strip())
    except Exception:
        return "Error: pass from=YYYY-MM-DD (and optionally to=YYYY-MM-DD)."
    if start > end:
        start, end = end, start
    if (end - start).days > 120:
        return "Error: keep the range under 120 days."
    lines, total_kcal, days_with_food, weights = [], 0, 0, []
    d = start
    while d <= end:
        day = read_day(d.isoformat())
        entries = day["entries"]
        if entries:
            kcal = sum(e.get("kcal", 0) for e in entries)
            macros = {k: sum(e.get(k, 0) for e in entries) for k in ("p", "f", "c")}
            kgs = [e["kg"] for e in entries if e.get("kind") == "weight" and e.get("kg")]
            steps = [e for e in entries if e.get("kind") == "steps"]
            bit = "%s %d kcal" % (d.isoformat(), kcal)
            if any(macros.values()):
                bit += " P%d F%d C%d" % (macros["p"], macros["f"], macros["c"])
            if kgs:
                bit += " | %s kg" % kgs[-1]
                weights.append((d.isoformat(), kgs[-1]))
            if steps:
                bit += " | " + steps[-1].get("text", "")
            lines.append(bit)
            if kcal:
                total_kcal += kcal
                days_with_food += 1
        d += datetime.timedelta(days=1)
    if not lines:
        return "Nothing recorded in that range."
    out = lines[:]
    if days_with_food:
        out.append("average %.0f kcal over %d days with food" % (total_kcal / days_with_food, days_with_food))
    if len(weights) >= 2:
        out.append("weight %s kg (%s) -> %s kg (%s)" % (weights[0][1], weights[0][0], weights[-1][1], weights[-1][0]))
    return "\n".join(out)


class VipaAdapter(BasePlatformAdapter):
    def __init__(self, config: PlatformConfig):
        super().__init__(config, Platform("vipa"))
        self.listen = extra_or_secret(config.extra, "listen", "VIPA_LISTEN") or "0.0.0.0:8099"
        self.groq_key = extra_or_secret(config.extra, "groq_api_key", "GROQ_API_KEY") or ""
        # A session keeps the system prompt it was born with, so the rules only reach the
        # agent when a new session starts. Deriving the chat id from the rules themselves
        # means: edit philosophy.md or criteria.md, restart, and the next turn runs in a
        # fresh session that has read them. VIPA_CHAT still overrides, if you want to pin it.
        self.chat_id = (extra_or_secret(config.extra, "chat", "VIPA_CHAT")
                        or "vipa-" + _rules_id())
        self.inject_rules = (extra_or_secret(config.extra, "inject_rules", "VIPA_INJECT_RULES") or "0") in ("1", "true", "yes")

        self._out = []
        self._seq = 0
        self._lock = threading.Lock()
        self._wake = threading.Event()   # /api/wait blocks here instead of the phone polling
        self._q = None            # asyncio.Queue, created inside the loop
        self._loop = None
        self._worker = None
        self._last_activity = None
        self._fresh = True
        self._session_day = None
        self._server = None
        self._thread = None

    # ---------------------------------------------------------------- lifecycle

    async def connect(self, *, is_reconnect: bool = False) -> bool:
        self._loop = asyncio.get_running_loop()
        if self._q is None:
            self._q = asyncio.Queue()

        host, _, port = self.listen.partition(":")
        try:
            self._server = ThreadingHTTPServer(
                (host or "0.0.0.0", int(port or 8099)), self._make_handler())
        except OSError as e:
            log.error("vipa: cannot listen on %s (%s)", self.listen, e)
            return False
        self._server.daemon_threads = True
        self._thread = threading.Thread(target=self._server.serve_forever,
                                        name="vipa-http", daemon=True)
        self._thread.start()
        self._worker = asyncio.ensure_future(self._drain())
        self._mark_connected()
        self._session_day = self._cycle_day()
        self._log_sessions()
        log.info("vipa: listening on %s (session %s, day %s)",
                 self.listen, self.chat_id, self._session_day)
        return True

    async def disconnect(self) -> None:
        if self._worker is not None:
            self._worker.cancel()
            self._worker = None
        self._last_activity = None
        self._fresh = True
        self._session_day = None
        if self._server is not None:
            self._server.shutdown()
            self._server.server_close()
            self._server = None
        self._mark_disconnected()

    def _cycle_day(self):
        """Which 'day' the session belongs to, given VIPA_RESET_HOUR (default midnight)."""
        import datetime
        raw = extra_or_secret(getattr(self.config, "extra", {}) or {}, "reset_hour",
                              "VIPA_RESET_HOUR")
        try:
            hour = int(raw) if raw not in (None, "") else 0
        except ValueError:
            hour = 0
        return (datetime.datetime.now() - datetime.timedelta(hours=hour)).date()

    def _rotate_if_new_day(self):
        """A new day starts a new session. Checked on inbound, so sleep cannot break it."""
        if (extra_or_secret(getattr(self.config, "extra", {}) or {}, "daily_reset",
                            "VIPA_DAILY_RESET") or "1") in ("0", "false", "no"):
            return
        today = self._cycle_day()
        if self._session_day is None:
            self._session_day = today
            return
        if today != self._session_day:
            self._session_day = today
            log.info("vipa: new day -> new session")
            self._rotate_session()

    def _log_sessions(self):
        try:
            rows = _recent_sessions()
        except Exception:
            rows = ""
        if rows:
            log.info("vipa: %d past session(s) on file", rows.count("- vipa"))

    def _remember_session(self, chat_id):
        """Keep the ids of past sessions, so the agent can look something up later."""
        import datetime
        path = os.path.join(os.path.dirname(DAYS), "sessions.json")
        try:
            with open(path, encoding="utf-8") as f:
                data = json.load(f)
        except Exception:
            data = []
        data.append({"chat_id": chat_id,
                     "at": datetime.datetime.now().strftime("%Y-%m-%d %H:%M")})
        try:
            with open(path, "w", encoding="utf-8") as f:
                json.dump(data[-50:], f, ensure_ascii=False, indent=2)
        except Exception as e:
            log.warning("vipa: cannot write sessions.json: %s", e)

    def _rotate_session(self, clear=False):
        """Start a fresh session: the prompt is rebuilt from the current rules.

        The previous id is kept on disk and named in the prompt, so nothing is lost for good.
        """
        base = self.chat_id.split("-")[0] or "vipa"
        self._previous = self.chat_id
        self._remember_session(self.chat_id)
        self._fresh = True
        self.chat_id = "%s-%d" % (base, int(time.time()))
        if clear:
            self._reset()
        log.info("vipa: new session chat_id=%s (cleared=%s)", self.chat_id, clear)

    async def _drain(self):
        """An agent turn takes minutes. Acknowledge fast, run turns in order here."""
        while True:
            event = await self._q.get()
            try:
                await self.handle_message(event)
            except asyncio.CancelledError:
                raise
            except Exception as e:
                log.warning("vipa: handle_message failed: %s", e)

    # ---------------------------------------------------------------- outbox

    def _push(self, role, text):
        if role == "assistant":
            text = unwrap_cron(text)      # every path, not just send()
            if not text:
                return self._seq
        with self._lock:
            self._seq += 1
            self._out.append({
                "seq": self._seq,
                "role": role,
                "text": text,
                "ts": int(time.time() * 1000),
            })
            if len(self._out) > MAX_OUT:
                del self._out[:len(self._out) - MAX_OUT]
        self._wake.set()
        return self._seq

    def _since(self, since):
        with self._lock:
            if since > self._seq:          # the gateway restarted; resync the phone
                since = 0
            rows = [m for m in self._out if m["seq"] > since]
            return {"messages": rows[-40:], "last": self._seq}

    def _since_wait(self, since, timeout):
        """Same answer as _since, but hold the request open until there is something.

        The phone keeps one request in flight instead of asking every few seconds, so the
        radio stays asleep until a message actually exists. On Android 5.1 (no Doze) an
        incoming packet wakes the app, which is what makes this work at all.
        """
        deadline = time.time() + max(0, min(timeout, WAIT_MAX))
        while True:
            # The phone is ahead of us: the box was emptied (Clear) or the gateway restarted.
            # Answer at once, or the phone would keep an old screen until its deadline.
            with self._lock:
                if since > self._seq:
                    return {"messages": [], "last": self._seq}
            data = self._since(since)
            if data["messages"]:
                return data
            left = deadline - time.time()
            if left <= 0:
                return data
            self._wake.wait(min(left, 30))
            self._wake.clear()

    def _lan_urls(self):
        """Where this machine can be reached on the same network, so the phone can skip
        the tunnel. Best effort: the first address is usually the one on the Wi-Fi."""
        out = []
        try:
            _, _, port = self.listen.partition(":")
            sk = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
            try:
                sk.connect(("8.8.8.8", 80))       # no packet is sent; this just picks the route
                ip = sk.getsockname()[0]
            finally:
                sk.close()
            if ip and not ip.startswith("127."):
                out.append("http://%s:%s" % (ip, port))
        except Exception as e:
            log.debug("vipa: lan detect: %s", e)
        return out

    def _schedule(self):
        """The day as the phone shows it. Edit schedule.json; nothing else to touch."""
        try:
            with open(os.path.join(HERE, "schedule.json"), encoding="utf-8") as f:
                data = json.load(f)
        except Exception as e:
            log.warning("vipa: schedule.json: %s", e)
            data = {"items": [], "note": ""}
        items = [i for i in data.get("items", []) if i.get("at") and i.get("title")]
        # the calendar's commitments for today join the fixed routine, in time order
        import datetime
        today = datetime.datetime.now().strftime("%Y-%m-%d")
        for e in now_events(1)["events"]:
            if not e.get("start", "").startswith(today) or e.get("all_day"):
                continue
            items.append({"at": e["start"][11:16], "title": e.get("summary") or "予定",
                          "note": e.get("location") or "", "cal": True,
                          "src": e.get("name") or "me"})
        items.sort(key=lambda i: i["at"])
        return {"items": items, "note": data.get("note", ""), "ts": int(time.time() * 1000)}

    def _reset(self):
        with self._lock:
            del self._out[:]
            self._seq = 0
        self._wake.set()          # a held request must notice at once, not at its deadline

    # ---------------------------------------------------------------- inbound

    def _deliver(self, text, user="vipa"):
        """Queue one message. The HTTP response never waits for the agent."""
        try:
            self._rotate_if_new_day()
        except Exception as e:
            log.warning("vipa: day check failed: %s", e)
        self._last_activity = time.time()
        if getattr(self, "_fresh", False):
            self._fresh = False
            prev = getattr(self, "_previous", "")
            if prev:
                text = ("[vipa] This is a new session. The previous one was %s. "
                        "If you are missing context, look it up with session_search.\n\n%s"
                        % (prev, text))
        self._push("user", text)
        if self.inject_rules and not text.startswith("/"):
            # Slash commands (/new, /reset, ...) must reach the gateway untouched.
            text = RULES + "\n\n" + text
        source = self.build_source(
            chat_id=self.chat_id,
            chat_name="vipa",
            chat_type="dm",
            user_id=user,
            user_name=user,
        )
        event = MessageEvent(
            text=text,
            message_type=MessageType.TEXT,
            source=source,
            message_id=str(int(time.time() * 1000)),
        )
        self._loop.call_soon_threadsafe(self._q.put_nowait, event)

    # ---------------------------------------------------------------- outbound

    # Notices the gateway emits about itself. They are not for the phone.
    NOISE = ("Self-improvement review", "Gateway online", "Memory updated",
             "Redirected current run", "\u21aa", "no assistant output for this turn",
             "\u23f3 Working", "\u23f3 Still working", "iteration ",
             "tool_progress")

    @classmethod
    def is_noise(cls, text):
        t = (text or "").strip()
        return t.startswith("[interrupt") or any(n in t for n in cls.NOISE)

    async def send(self, chat_id, content, reply_to=None, metadata=None):
        self._last_activity = time.time()
        text = condense(unwrap_cron(content))
        if not text:
            return SendResult(success=False)
        if self.is_noise(text):
            log.info("vipa: dropped system notice: %s", text[:60])
            return SendResult(success=True, message_id="dropped")
        return SendResult(success=True, message_id=str(self._push("assistant", text)))

    async def send_typing(self, chat_id):
        return None

    async def get_chat_info(self, chat_id):
        return {"name": "vipa", "type": "dm"}

    # ---------------------------------------------------------------- speech

    def _transcribe(self, audio, content_type):
        import urllib.request

        boundary = "----vipa%d" % int(time.time() * 1000)
        head = ("--%s\r\nContent-Disposition: form-data; name=\"model\"\r\n\r\n%s\r\n"
                "--%s\r\nContent-Disposition: form-data; name=\"file\"; "
                "filename=\"rec.m4a\"\r\nContent-Type: %s\r\n\r\n"
                % (boundary, STT_MODEL, boundary, content_type)).encode()
        tail = ("\r\n--%s--\r\n" % boundary).encode()

        req = urllib.request.Request(
            GROQ_URL, data=head + audio + tail,
            headers={"Authorization": "Bearer " + self.groq_key,
                     "User-Agent": "vipa/1.0",   # without it Cloudflare answers 403
                     "Content-Type": "multipart/form-data; boundary=" + boundary})
        with urllib.request.urlopen(req, timeout=90, context=_ssl_context()) as r:
            return json.load(r).get("text", "").strip()

    # ---------------------------------------------------------------- http

    def _make_handler(self):
        adapter = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *args):
                return

            def handle_one_request(self):
                try:
                    BaseHTTPRequestHandler.handle_one_request(self)
                except (BrokenPipeError, ConnectionResetError):
                    self.close_connection = True

            def _send(self, code, obj):
                body = json.dumps(obj, ensure_ascii=False).encode()
                self.send_response(code)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                # The phone holds a request on a URL that repeats (?since=N does not change
                # while it waits). Without this, the WebView answers from its own cache and
                # the screen freezes on an old response.
                self.send_header("Cache-Control", "no-store, no-cache, must-revalidate")
                self.send_header("Pragma", "no-cache")
                for k, v in CORS.items():
                    self.send_header(k, v)
                self.end_headers()
                try:
                    self.wfile.write(body)
                except (BrokenPipeError, ConnectionResetError):
                    self.close_connection = True

            def _body(self):
                try:
                    n = int(self.headers.get("Content-Length") or 0)
                except ValueError:
                    return b""
                if n <= 0 or n > MAX_BODY:
                    return b""
                return self.rfile.read(n)

            def do_OPTIONS(self):
                self._send(204, {})

            def do_GET(self):
                path, _, query = self.path.partition("?")
                if path == "/api/health":
                    self._send(200, {"ok": True, "seq": adapter._seq,
                                     "stt": bool(adapter.groq_key),
                                     "lan": adapter._lan_urls()})
                elif path == "/api/day":
                    day = None
                    for kv in query.split("&"):
                        k, _, v = kv.partition("=")
                        if k == "date":
                            day = v
                    self._send(200, read_day(day))
                elif path == "/api/days":
                    n = 30
                    for kv in query.split("&"):
                        k, _, v = kv.partition("=")
                        if k == "n":
                            try:
                                n = int(v)
                            except ValueError:
                                pass
                    self._send(200, {"weights": weights(n)})
                elif path == "/api/now":
                    self._send(200, now_events())
                elif path == "/api/schedule":
                    self._send(200, adapter._schedule())
                elif path == "/api/wait":
                    since, wait = 0, 240
                    for kv in query.split("&"):
                        k, _, v = kv.partition("=")
                        if k == "since":
                            try:
                                since = int(v)
                            except ValueError:
                                since = 0
                        elif k == "timeout":
                            try:
                                wait = int(float(v))
                            except ValueError:
                                wait = 240
                    t0 = time.time()
                    log.debug("vipa: wait start since=%s timeout=%s", since, wait)
                    data = adapter._since_wait(since, wait)
                    log.debug("vipa: wait done %.1fs since=%s msgs=%d last=%s", time.time() - t0,
                              since, len(data["messages"]), data["last"])
                    self._send(200, data)
                elif path == "/api/out":
                    since = 0
                    for kv in query.split("&"):
                        k, _, v = kv.partition("=")
                        if k == "since":
                            try:
                                since = int(v)
                            except ValueError:
                                since = 0
                    self._send(200, adapter._since(since))
                else:
                    self._send(404, {"error": "not found"})

            def do_POST(self):
                path, _, _ = self.path.partition("?")

                if path == "/api/in":
                    raw = self._body()
                    try:
                        text = (json.loads(raw.decode() or "{}").get("text") or "").strip()
                    except Exception:
                        self._send(400, {"error": "bad json"})
                        return
                    if not text:
                        self._send(400, {"error": "empty"})
                        return
                    adapter._deliver(text)
                    self._send(202, {"ok": True})
                    return

                if path == "/api/push":
                    raw = self._body()
                    try:
                        text = condense(json.loads(raw.decode() or "{}").get("text") or "")
                    except Exception:
                        self._send(400, {"error": "bad json"})
                        return
                    if not text:
                        self._send(400, {"error": "empty"})
                        return
                    if adapter.is_noise(text):
                        log.info("vipa: dropped system notice (push): %s", text[:60])
                        self._send(200, {"ok": True, "dropped": True})
                        return
                    adapter._push("assistant", text)
                    self._send(202, {"ok": True})
                    return

                if path == "/api/day":
                    raw = self._body()
                    try:
                        body = json.loads(raw.decode() or "{}")
                    except Exception:
                        self._send(400, {"error": "bad json"})
                        return
                    kind = (body.get("kind") or "").strip()
                    if kind not in KINDS:
                        self._send(400, {"error": "kind must be one of " + "|".join(KINDS)})
                        return
                    try:
                        out = log_entry(kind, (body.get("text") or "").strip(),
                                        body.get("kcal"), body.get("kg"), body.get("ts"),
                                        action=(body.get("action") or "add"),
                                        entry_id=(body.get("id") or None))
                    except Exception as e:
                        self._send(400, {"error": str(e)})
                        return
                    self._send(200, dict({"ok": True}, **out))
                    return

                if path == "/api/rotate":
                    # start a fresh session now; the screen and the outbox are untouched
                    adapter._rotate_session()
                    self._send(200, {"ok": True, "chat_id": adapter.chat_id})
                    return

                if path == "/api/reset":
                    adapter._reset()
                    self._send(200, {"ok": True})
                    return

                if path == "/api/voice":
                    if not adapter.groq_key:
                        self._send(503, {"error": "GROQ_API_KEY is not set; the phone cannot send voice"})
                        return
                    audio = self._body()
                    if len(audio) < 2000:
                        self._send(400, {"error": "too small"})
                        return
                    ctype = self.headers.get("Content-Type") or "audio/mp4"
                    try:
                        text = adapter._transcribe(audio, ctype)
                    except Exception as e:
                        log.warning("vipa: stt failed: %s", e)
                        self._send(502, {"error": "stt: %s" % e})
                        return
                    if not text:
                        self._send(400, {"error": "empty"})
                        return
                    adapter._deliver(text)
                    self._send(202, {"ok": True, "text": text})
                    return

                self._send(404, {"error": "not found"})

        return Handler


HERE = os.path.dirname(os.path.abspath(__file__))
DAYS = os.path.join(os.environ.get("HERMES_HOME", os.path.expanduser("~/.hermes")), "vipa", "days")


def _ssl_context():
    """Find a CA bundle. Works where certifi is absent (Hermes' own Python has none)."""
    import ssl
    paths = []
    try:
        import certifi
        paths.append(certifi.where())
    except Exception:
        pass
    paths += ["/etc/ssl/cert.pem",
              "/etc/ssl/certs/ca-certificates.crt",
              "/usr/local/etc/openssl/cert.pem"]
    for path in paths:
        if path and os.path.exists(path):
            try:
                return ssl.create_default_context(cafile=path)
            except Exception:
                pass
    return ssl.create_default_context()


def _read(name):
    try:
        with open(os.path.join(HERE, name), encoding="utf-8") as f:
            return f.read().strip()
    except Exception:
        return ""


def _routine():
    """The user's day, as the phone shows it, for the agent to reason with."""
    try:
        data = json.loads(_read("schedule.json") or "{}")
    except Exception:
        return ""
    items = [i for i in data.get("items", []) if i.get("at") and i.get("title")]
    if not items:
        return ""
    items.sort(key=lambda i: i["at"])
    lines = ["## The user's routine (fixed times, every day)", ""]
    for i in items:
        line = "%s %s" % (i["at"], i["title"])
        if i.get("note"):
            line += " — " + i["note"]
        lines.append("- " + line)
    lines += ["", "Use it when asked what the user is doing now, or what comes next. "
                  "It is not a schedule to manage: never create, move or cancel anything in it."]
    return "\n".join(lines)


def _recent_sessions():
    """The last few session ids, for the agent to search when something is missing."""
    import json as _json
    path = os.path.join(os.path.dirname(DAYS), "sessions.json")
    try:
        with open(path, encoding="utf-8") as f:
            rows = _json.load(f)
    except Exception:
        return ""
    tail = rows[-5:]
    if not tail:
        return ""
    lines = ["## Earlier sessions", "",
             "If the user says something is missing, this conversation may have been split. "
             "Use session_search on these ids before saying you do not know:"]
    for r in reversed(tail):
        lines.append("- %s (%s)" % (r.get("chat_id"), r.get("at")))
    return "\n".join(lines)


def platform_hint() -> str:
    """philosophy.md, criteria.md and the routine enter every vipa turn."""
    parts = [_read("philosophy.md"), _read("criteria.md"), _routine()]
    text = "\n\n".join(p for p in parts if p)
    return text or ("vipa is a tiny flip phone (KYF39): 480x854, no touchscreen, four keys. "
                    "Answer in one short line. No emoji. Only what is actually owed today.")


def _rules_id():
    """Short digest of philosophy.md + criteria.md, stable across restarts."""
    import hashlib
    h = hashlib.sha256()
    # the adapter too: a new tool or behaviour needs a session that knows about it
    for name in ("philosophy.md", "criteria.md", "schedule.json", "adapter.py"):
        try:
            with open(os.path.join(HERE, name), "rb") as f:
                h.update(f.read())
        except OSError:
            pass
    return h.hexdigest()[:6]


def _endpoint(config, path):
    listen = (extra_or_secret(config.extra if config else {}, "listen", "VIPA_LISTEN")
              or "0.0.0.0:8099")
    _, _, port = listen.partition(":")
    return "http://127.0.0.1:%s%s" % (port or "8099", path)


async def _standalone_send(pconfig, chat_id, message, *, thread_id=None, media_files=None,
                           force_document=False):
    """Out-of-process delivery (standalone_sender_fn): cron, `hermes send`, scripts.

    No adapter, no agent — the plugin's own HTTP port takes the line and the phone picks
    it up on its next poll.
    """
    import urllib.request

    text = condense(message)
    if not text:
        return {"success": False, "error": "empty message"}

    def post():
        body = json.dumps({"text": text}, ensure_ascii=False).encode()
        req = urllib.request.Request(_endpoint(pconfig, "/api/push"), data=body,
                                     headers={"Content-Type": "application/json"})
        with urllib.request.urlopen(req, timeout=10) as r:
            return r.status

    try:
        status = await asyncio.get_event_loop().run_in_executor(None, post)
        if status >= 400:
            return {"success": False, "error": "vipa push %s" % status}
    except Exception as e:
        return {"success": False, "error": "vipa push failed: %s" % e}
    return {"success": True, "platform": "vipa", "chat_id": chat_id or "vipa"}


def check_requirements() -> bool:
    return True


def register(ctx):
    _hint = platform_hint()
    log.info("vipa: platform hint %d chars", len(_hint))
    kwargs = dict(
        name="vipa",
        label="vipa",
        adapter_factory=VipaAdapter,
        check_fn=check_requirements,
        required_env=[],
        max_message_length=2000,
        platform_hint=_hint,
    )
    # One phone, at home. No pairing prompt.
    kwargs["standalone_sender_fn"] = _standalone_send

    ctx.register_tool(
        name="vipa_log",
        toolset="hermes-vipa",
        schema={
            "name": "vipa_log",
            "description": ("Record what the user's body reports today: weight, a meal with "
                            "estimated kcal, mood, sleep, steps. Call it in the same turn the "
                            "user tells you; do not promise it.\n"
                            "The diary holds the body, never a note about the recording: to fix "
                            "a mistake pass action=update with the entry id, to remove one pass "
                            "action=delete. Never write 'correction' entries.\n"
                            "Write text in the user's own language, short: 'りんご半分', 'おかき2枚'. "
                            "One entry per thing eaten — when the user means a second portion of "
                            "the same thing, update the existing entry (2枚), do not add a "
                            "duplicate line."),
            "parameters": {
                "type": "object",
                "properties": {
                    "action": {"type": "string", "enum": ["add", "update", "delete"],
                               "description": "add (default), update or delete by id"},
                    "id": {"type": "string", "description": "entry id, for update/delete"},
                    "kind": {"type": "string", "enum": list(KINDS)},
                    "text": {"type": "string", "description": "what was eaten / how it felt"},
                    "kcal": {"type": "number", "description": "estimated calories, meals only"},
                    "kg": {"type": "number", "description": "body weight"},
                    "ts": {"type": "string", "description": "HH:MM; omit for now"},
                },
                "required": ["kind"],
            },
        },
        handler=_tool_log,
        emoji="\U0001f9b7",
    )

    ctx.register_tool(
        name="vipa_day",
        toolset="hermes-vipa",
        schema={
            "name": "vipa_day",
            "description": ("Read what the user's body recorded on a day: weight, meals with kcal, "
                            "mood, sleep, steps. Use it whenever the user asks about "
                            "yesterday or any past day, or wants a summary over time."),
            "parameters": {
                "type": "object",
                "properties": {
                    "date": {"type": "string", "description": "YYYY-MM-DD; omit for today"},
                },
            },
        },
        handler=_tool_day,
        emoji="\U0001f4c4",
    )

    ctx.register_tool(
        name="vipa_now",
        toolset="hermes-vipa",
        schema={
            "name": "vipa_now",
            "description": ("The calendar, already fetched: the next events with times, places and "
                            "how many minutes away. Read it instead of opening a browser — it is "
                            "refreshed every minute on the machine, so answering is instant. Use it "
                            "for 'what's next', 'what's today', or before promising anything."),
            "parameters": {
                "type": "object",
                "properties": {
                    "days": {"type": "number", "description": "how far ahead, default 1"},
                },
            },
        },
        handler=_tool_now,
        emoji="\U0001f4c5",
    )

    ctx.register_tool(
        name="vipa_days",
        toolset="hermes-vipa",
        schema={
            "name": "vipa_days",
            "description": ("Summarise the user's recorded days over a range: kcal, macros, weight, "
                            "steps, one line per day plus averages. Use it for trends, deficits, or "
                            "'why did I gain weight' questions."),
            "parameters": {
                "type": "object",
                "properties": {
                    "from": {"type": "string", "description": "YYYY-MM-DD"},
                    "to": {"type": "string", "description": "YYYY-MM-DD; omit for today"},
                },
                "required": ["from"],
            },
        },
        handler=_tool_days,
        emoji="\U0001f4c8",
    )
    # The platform key is the obvious name for these tools, but they are registered under
    # "hermes-vipa"; a cron job that says enabled_toolsets=["vipa"] would otherwise resolve to
    # zero tools and run green with no way to read the body. Alias the platform name so both
    # spellings work, even on a Hermes build that does not repair the name itself.
    try:
        from toolsets import create_custom_toolset
        create_custom_toolset("vipa", "The KYF39 phone's tools (alias of hermes-vipa)",
                              includes=["hermes-vipa"])
    except Exception:
        log.debug("vipa: could not register the 'vipa' toolset alias", exc_info=True)
    # Cron: `deliver=vipa` resolves the home channel from this env var.
    kwargs["cron_deliver_env_var"] = "VIPA_HOME_CHANNEL"
    kwargs["allowed_users_env"] = "VIPA_ALLOWED_USERS"
    kwargs["allow_all_env"] = "VIPA_ALLOW_ALL_USERS"
    try:
        ctx.register_platform(**kwargs)
    except TypeError:
        for key in ("allowed_users_env", "allow_all_env", "standalone_sender_fn",
                    "cron_deliver_env_var"):
            kwargs.pop(key, None)
        ctx.register_platform(**kwargs)
