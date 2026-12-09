# INSTALL

Read this before running anything. Written for an agent doing the install; a human can
follow it too.

## What gets created

| | |
|---|---|
| `~/.hermes/plugins/vipa/` | the plugin (`adapter.py`, stdlib only, no pip installs) |
| `~/.hermes/config.yaml` | `platforms.vipa.*` added; backup written next to it |
| `~/.hermes/.env` | `VIPA_LISTEN`, `VIPA_ALLOW_ALL_USERS` (and `GROQ_API_KEY` if provided) |
| `/sdcard/vipa.url` on the phone | the server URL the app should talk to |
| `/tmp/vipa-install.txt` | `ok` or the tail of the gateway log |

The plugin *is* the server. There is no second process and no extra port besides the one
plugin port (8099 by default, 8098… if taken).

## Run

```bash
git clone https://github.com/jumang4423/vipa.git ~/vipa 2>/dev/null || git -C ~/vipa pull -q
cd ~/vipa && VIPA_NGROK=1 ./install.sh
```

`VIPA_NGROK=1` is optional. Without it the phone talks to the Mac's LAN address, which is
all you need at home.

`install.sh` never restarts anything. When the plugin code changed it prints
`NEED: run ./restart.sh`, and that one must run outside the agent session: Hermes refuses,
from inside a gateway session, any command that could stop the gateway — and it judges a
whole script by what it contains. Keeping the restart in a separate file is what lets the
agent run `install.sh` at all.

```bash
./restart.sh            # 2s later, detached; result in /tmp/vipa-restart.txt
```

It restarts through launchd when the plist exists, else through the CLI, then waits for
`/api/health` and writes `ok` or the tail of the gateway log.

**Do not work around the guard.** `osascript ... Terminal`, `at`, `launchctl` from inside the
session, backgrounding it — all of it either gets blocked as well or kills the turn that is
trying it. The guard exists because the restart kills whatever is running in the gateway,
including the agent. Report the one line and stop.

A restart only happens when the plugin code actually changed (`.vipa-adapter.sha`);
re-running the installer is otherwise a no-op for the gateway.

## Output contract

The installer prints exactly two kinds of lines:

- `NEXT:` — the one thing to tell the human.
- `NEED:` — something only a human can do (connect the phone, provide a Groq key, verify
  the ngrok account). Relay these verbatim, one line each.

Relay those lines only. Do not summarise diffs, do not list what was copied.

## Understanding the phone

- `POST /api/voice` — recorded audio (`audio/mp4`). Transcribed by Groq, then queued for the
  agent. **The phone has no usable keyboard, so this is the only real input path.** No
  `GROQ_API_KEY` means the phone cannot send anything at all: `/api/voice` returns `503`.
- `POST /api/in` — `{"text":"..."}`. For curl and tests; the phone does not use it.
- `GET /api/out?since=N` — `{"messages":[{seq,role,text,ts}],"last":N}`. For curl; the phone
  uses the next one.
- `GET /api/wait?since=N&timeout=S` — the same body, but the server holds the request open and
  answers the moment there is something. See "Delivery" below.
- `POST /api/reset` — empties the outbox.
- `GET /api/health` — `{"ok":true,"seq":N,"stt":true|false}`. `stt:false` means no Groq key.

Inbound is acknowledged with `202` immediately; turns run on a serial queue. There is no
push channel: the phone has no GMS.

A take ends when Voice is pressed again. Two other things end it: **closing the phone**
(the screen going away pauses the activity) aborts the take without sending, and a take is
**capped at ten minutes**. The display is kept awake while recording — the handset's screen
timeout is 10 s, and it must not be mistaken for closing the phone.

## The routine screen

`hermes-plugin/vipa/schedule.json` is the day shown by the right soft key (Switch). Edit it and
restart the gateway; nothing is generated.

```json
{"items": [{"at": "06:00", "title": "Wake up", "note": "Anapana in bed, 5 min"}]}
```

The screen shows the item you are in, a NOW chip on it, a "now" dot on the axis, and scrolls
like the message screen. There is no footer text.

## Recording the body

Third screen (press Switch twice). One JSON per day, under `~/.hermes/vipa/days/YYYY-MM-DD.json`.

```
GET  /api/day?date=YYYY-MM-DD     {date, entries:[{ts, kind, text?, kcal?, kg?}]}
POST /api/day                     append one entry
GET  /api/days?n=30               [{date, kg}] — the weight graph
POST /api/rotate                  start a fresh session now (no message, no clear)
```

`kind` is one of `weight meal mood sleep steps health`. The agent appends; the phone
only reads. Estimate calories when the user describes a meal, and write it in the same turn:

```bash
curl -s -X POST http://127.0.0.1:8099/api/day -H 'Content-Type: application/json' \
  -d '{"kind":"meal","kcal":560,"text":"rice 0.5 go, tofu, miso soup"}'
```

Two tools do this without curl:

- `vipa_log(kind, text?, kcal?, kg?, ts?)` — append one entry
- `vipa_day(date?)` — read a day back (default today)
- `vipa_days(from, to?)` — one line per day plus averages and the weight change

Entries may also carry `p`, `f`, `c` (protein/fat/carbs) when the user knows them.

A body record is not a scoreboard: `criteria.md` allows numbers here because they are the
user's own body reporting itself, not a comparison with anyone. The phone shows **today
only** — history is for the agent to answer from, never for browsing.

## How the rules reach the agent

`philosophy.md` and `criteria.md` are read by `register()` and handed to Hermes as
`platform_hint`, which lands in the system prompt of every turn on this platform. Verified:
with a fresh session the agent answers "about ten days, and never send counts, streaks or
scores" — that text only exists in those two files.

One catch: **a session keeps the system prompt it was born with.** The prompt is stored in
`state.db.system_prompts` and reused by session, so editing the files afterwards changes
nothing until a new session starts. Two ways to get one:

```
# a brand new chat (also keeps the old history intact)
echo 'VIPA_CHAT=vipa2' >> ~/.hermes/.env

# or, from the phone
/new
```

If you cannot start a new session, `VIPA_INJECT_RULES=1` also carries a condensed version of
the rules on every inbound message. Off by default; it is a fallback, not the design.

## Optional: no approval prompts

```yaml
approvals:
  mode: "off"                 # same as --yolo
  cron_mode: approve
  single_query_mode: approve
  unattended_mode: approve
  destructive_slash_confirm: false
  mcp_reload_confirm: false
```

With `mode: off` the agent runs dangerous commands without asking. Do this only on a machine
you are willing to hand to it. One guard stays regardless: it cannot restart or stop its own
gateway (that would kill the turn doing it), which is why `install.sh` hands you `restart.sh`.

Set it with the CLI, not by hand — the key is top-level:

```bash
hermes config set approvals.mode off
```

## Settings (`~/.hermes/.env`)

```
VIPA_LISTEN=0.0.0.0:8099
VIPA_ALLOW_ALL_USERS=1                       # no pairing prompt
GROQ_API_KEY=gsk_...                         # required for input
VIPA_NGROK_URL=your-name.ngrok-free.dev      # stable ngrok URL
# A new day starts a new session (checked on the next message, so sleep cannot break it).
# Nothing rotates on silence. The previous session id is written to ~/.hermes/vipa/sessions.json
# and handed to the first message of the new session, so the agent can session_search it.
VIPA_RESET_HOUR=0            # the hour the "day" turns over
VIPA_DAILY_RESET=1           # default 1; 0 disables it entirely
```

## Outside access with ngrok

```bash
ngrok http 8099
```

Put the URL on the phone:

```bash
echo 'https://xxxx.ngrok-free.app' > /tmp/vipa.url
adb push /tmp/vipa.url /sdcard/vipa.url
adb shell am start -n os.vipa.kiosk/.MainActivity
```

Known traps:

- the ngrok account must have a verified email, or the agent refuses to start (`ERR_NGROK_123`);
- the ngrok agent must be recent (`ERR_NGROK_121`) — `brew upgrade ngrok`;
- free URLs change on every restart. A free "dev domain" is stable: put it in
  `VIPA_NGROK_URL` and pass `--url=` (the installer does this for you).

## Keep ngrok alive

Do **not** start the tunnel from a shell that belongs to the agent or the gateway. Whatever
the gateway starts dies with it — that is what makes the phone go offline the moment the
gateway restarts, with `ERR_NGROK_3200` on the phone.

On macOS let launchd own it:

```xml
<!-- ~/Library/LaunchAgents/ai.vipa.ngrok.plist -->
<key>ProgramArguments</key>
<array>
  <string>/opt/homebrew/bin/ngrok</string>
  <string>http</string>
  <string>--url=YOUR-NAME.ngrok-free.dev</string>
  <string>8099</string>
</array>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><true/>
```

```bash
launchctl load ~/Library/LaunchAgents/ai.vipa.ngrok.plist
curl -s http://127.0.0.1:4040/api/tunnels | python3 -m json.tool | head
```

`install.sh` writes exactly this file when `VIPA_NGROK=1`, as long as `VIPA_NGROK_URL` is
set. Notes worth remembering:

- a free ngrok account has **one dev domain** (`something.ngrok-free.dev`) that is stable and
  usable with `--url=`; `ERR_NGROK_313` only means you tried to pick your own *custom*
  subdomain, which is a paid feature;
- the tunnel dies with whatever process started it, and every fresh start without `--url=`
  gets a new hostname — which silently strands the phone on the old one;
- after changing the URL, write it to the phone:

```bash
printf 'https://YOUR-NAME.ngrok-free.dev\n' > /tmp/vipa.url
adb push /tmp/vipa.url /sdcard/vipa.url
adb shell am force-stop os.vipa.kiosk
adb shell am start -n os.vipa.kiosk/.MainActivity
```

## Tools the agent must keep

Registering this plugin's tools into the toolset name `hermes-vipa` (the implicit default
toolset name for a plugin platform) makes that name a *real* bundle. Hermes then stops falling
back to the broad default and hands the agent only these three tools — no web search, no
browser, no terminal. Everything the agent could do before disappears, and it reports that it
"has no such tool".

Keep it explicit:

```yaml
platform_toolsets:
  vipa: [hermes-cli, hermes-vipa]
```

### Web search (no key needed)

`web_search` needs one backend. DuckDuckGo's `ddgs` needs no key. Install it into the gateway's
own venv (the one in the launchd plist PATH):

```bash
PY=/Users/you/.hermes/installs/<id>/environments/<id>/venv/bin/python
uv pip install --python "$PY" ddgs
```

Restart the gateway afterwards. Verified: `web_search` answers from the phone.

### Browser work: pick one, and do not leave it implicit

There are two ways for the agent to open a page, and they behave differently:

| | |
|---|---|
| Hermes' own Chromium | nothing to configure; its profile is empty, so every site asks it to log in again. It also auto-closes after `browser.inactivity_timeout` (120s) |
| your own browser, over MCP | uses the logins you already have; needs the Playwright browser extension and its token |

If a site needs a login (bus or train booking, a member page), the second one is the only one
that works. Which browser is up to you — Chrome, Brave, Edge, anything with the extension. Do
not hard-code a path into this repo; the maintainer's browser is not the reader's.

Either leave the default (Hermes' Chromium) and accept the logins, or wire your own:

```yaml
mcp_servers:
  browser:                       # any name
    command: node
    args: ["<path>/\@playwright/mcp/cli.js", "--extension"]
    env:
      PLAYWRIGHT_MCP_EXTENSION_TOKEN: "<from the extension popup>"
      PLAYWRIGHT_MCP_EXECUTABLE_PATH: "<path to your browser binary>"
```

If you would rather keep them apart, disable the built-in tool and use only MCP:

```yaml
agent:
  disabled_toolsets: [browser]
```

## Calendar, fast

Reading Google Calendar through a browser takes 10-30 s and breaks whenever the UI moves.
The phone should never wait for that, so the machine keeps a cache and the phone reads it:

```
iCal feed (secret address) --fetch every 10 min, gzip--> ~/.hermes/vipa/now.json --/api/now--> the phone
                                         |
                                         +--> one line 30 minutes before each event
```

- `VIPA_ICS_URL` in `~/.hermes/.env` — the calendar's **secret iCal address**
  (Google Calendar → Settings → *that calendar* → "Secret address in iCal format").
  It is a secret: never put it in this repository.
- A second account is a second address: `VIPA_ICS_URLS` takes several, comma- or
  space-separated, and the phone sees them as one list (each feed keeps its own cache and
  refresh stamp). Google's secret address only ever carries the one calendar it belongs to,
  so a work calendar shared into the personal one still needs its own address — adding it in
  the browser changes nothing for the phone.
- `VIPA_ICS_NAMES` ("me,kiei") names each address, in the same order. The day screen colours a
  calendar row by that name: `me` is the blue it always was, `kiei` is orange
  (`.sched .it.cal.src-<name>` in `index.html`, so a third calendar needs one more rule). The
  name travels with every event into `now.json`, and both calendars get the same 30-minute
  line, because the notifier works on the merged list.
- `hermes-plugin/vipa/ical.py` does the fetch. Google's secret address answers `200` with
  `no-store` and no `ETag`/`Last-Modified`, so a conditional GET never saves a byte — what
  saves data is gzip (**420 KB → 68 KB**) and not asking every minute. It compresses, fetches
  at most once per `VIPA_ICS_MIN_INTERVAL` seconds (default 600), expands `RRULE` and
  `RECURRENCE-ID` overrides with `dateutil`, writes `now.json`, and
  pushes `15:24 歯医者（30分前） 駅前` when an event is 25-35 minutes away. A ledger
  (`~/.hermes/vipa/notified.json`) keeps each event from being announced twice.
- `GET /api/now` returns the cache. `GET /api/schedule` merges today's events into the fixed
  routine, so the Switch screen shows commitments and discipline in one list.
- `vipa_now` is the agent's tool for it: "what's next" answers in milliseconds, without a
  browser.

`install.sh` sets the launchd job (`ai.vipa.calendar`, every 60 s) when the URL is present.
The job runs every minute but only touches the network every `VIPA_ICS_MIN_INTERVAL` seconds,
so the calendar costs roughly 10 MB/day instead of 600 MB — which matters on a metered or
128 kbps connection. Set it to `0` to fetch every run, or `900` to fetch every 15 minutes.
The venv needs `python-dateutil` (`uv pip install --python <venv> python-dateutil`).

Known limits: all-day events are skipped for notifications; an event that is moved inside the
25-35 minute window can be announced twice; a `RECURRENCE-ID` override and its instance can
both appear (deduped by uid+start).

## Scheduled notifications

A cron job is a fresh agent run, and the shared cron prompt gives it an exit: *"if there is
genuinely nothing new to report, respond with exactly `[SILENT]`"*. A one-line reminder written
without anything else will take that exit and vanish — `delivery_outcome=suppressed`, nothing in
the outbox, nothing on the phone. The phone is not at fault.

Write the prohibition into every notification job:

```bash
hermes cron create "in 10m" \
  "通知。日本語で一文だけ:「14時です」。前置き・説明・締めは書かない。[SILENT]は絶対に使わない。報告事項がなくても必ず本文を返す。" \
  --name "14時通知" --deliver vipa
```

Two rules, both learned the hard way (2026-11-27, a 13:50 reminder that said "2時です" was
silenced by its own agent):

1. **`[SILENT]` 禁止 in the prompt.** The agent must be told that a notification always has
   something to say.
2. **Match the run time and the text.** A job that fires at 13:50 and is told to say "2pm" will
   decide it is early and stay quiet.

The rules live in `philosophy.md`, which is part of every vipa turn's prompt (`platform_hint`).
So when the user asks the phone for a reminder, the agent that creates the job already has
them — no memory entry is written and nothing outside this repository is edited.

Diagnosing a missing notification:

```bash
sqlite3 ~/.hermes/cron/executions.db \
  "select job_id,status,delivery_outcome,started_at from executions order by rowid desc limit 5;"
```

`delivered` = it reached the box. `suppressed` = the agent answered `[SILENT]`.
The run's exact output is kept in `~/.hermes/cron/output/<job_id>/`.

A job that has to read the body (`vipa_day`) must be allowed the plugin's toolset:
`enabled_toolsets: ["hermes-vipa"]`. The plugin also answers to the platform name `["vipa"]`,
and current Hermes rewrites that name; without either, the job runs with no vipa tools at all
and still records `ok` — the only symptom is a line on the phone like "couldn't read today's
meal record". Set it where the job is created (the `cronjob` tool) or fix the stored job in
`~/.hermes/cron/jobs.json`.

The adapter also strips the cron wrapper (`Cronjob Response: …` / `(job_id: …)` / the
"To stop or manage this job" footer) so the phone shows the message itself — otherwise the
notification preview is the header.

## Silence on the phone

Hermes sends tool progress and "still working" heartbeats to messaging platforms by default.
On a 480px screen those are noise, and they can arrive instead of the answer. Turn them off for
this platform at the source:

```yaml
display:
  platforms:
    vipa:
      tool_progress: off
      long_running_notifications: false
      busy_ack_detail: false
      interim_assistant_messages: false
```

The adapter also drops anything that still looks like a notice (⏳ Working, iteration N/M,
"Self-improvement review", "[interrupt: …]") — defence in depth, not the fix.

## Delivery: one held request, not a poll

There is no push service (no GMS on this handset), and polling wakes the radio for nothing.
Instead the phone keeps **one request open** and the server answers it when there is something
to say:

| | |
|---|---|
| screen on | the page holds `GET /api/wait?since=N&timeout=240` |
| screen off | a Java thread (`Waiter.java`) holds the same call with `timeout=240` |
| safety net | an alarm every 5 min on battery (60 s charging) that does **no network** while the waiter is healthy — it exists only to restart it after a process kill |

Only one of the two holds at a time: the waiter stands down while the activity is visible.

Measured on the handset with the screen off and the device asleep: a message pushed to the box
reached `notify()` in **1 second**, and the next request was already open again
(`hold since=2` immediately after `hold done`). Nothing is polled in between.

Why this works at all: **Android 5.1 has no Doze.** An incoming packet on an established TCP
connection wakes the app, so a held request is a real push channel. On 6.0+ this would need
exemptions.

Two handset behaviours protect that channel (measured 2026-12: 84% in 28 h, traced to them):

- **A foreground service** (`KeepAliveService`) keeps the waiter alive when the phone is folded.
  Otherwise the handset moves the task to back and kills the process, and the 5-minute alarm
  restarts the whole app — a cold WebView reload and a fresh TLS handshake each time (24 starts
  in one day). Android 5.1 requires a notification for a foreground service; it is empty and the
  kiosk is fullscreen, so it is only visible in the shade.
- **The Wi-Fi lock is held only while an AP is connected.** Held with no AP it keeps the Wi-Fi
  radio awake and scanning (5 h of scans in that 28 h sample). The waiter re-checks connectivity
  before every hold, so a missed broadcast cannot leave it held.

On cellular the 240 s redial is the remaining cost: each one wakes the modem, so a day on LTE
drains far faster than a day on Wi-Fi. That is the price of instant delivery on a phone with no
push service — not something the client can remove without a longer hold.

### Three things that will silently break it

1. **HTTP caching.** The phone holds a URL that repeats while it waits, so a cached body freezes
   the screen on an old answer. Every response carries `Cache-Control: no-store`, and each
   request adds `&n=<counter>`.
2. **A reset must wake the hold.** `POST /api/reset` sets the waiter's event and any phone
   whose `since` is beyond the counter is answered at once with `{"messages":[],"last":0}`;
   otherwise the phone keeps an old screen until its deadline.
3. **The socket must be reused.** `Box.get()` does not call `disconnect()` on success, so the
   TLS connection is pooled and a wake-up costs one small packet, not a handshake.

### One entrance, with a local fallback

The app talks to the URL in `/sdcard/vipa.url`, which `install.sh` writes (the ngrok URL). That
is the only normal entrance, so putting a SIM in changes nothing: home and outside take the same
path, with the same 240 s hold.

If the tunnel stops answering, the app falls back to this machine's local address — it learns it
from `/api/health`'s `lan` field — and holds there for 600 s instead. It goes back to the tunnel
by itself, checking once per hold.

```
tunnel dead   -> 6-13 s to notice (the held request errors), then the local address,
                 120 s holds
tunnel back   -> the next held request ends (<=2 min), chooseBase() sees the tunnel
                 answering, back to ngrok with 240 s holds
```

Verified both ways on the handset with ngrok suspended (`kill -STOP`, which keeps the edge up
but the agent frozen — the harsher case):

```
16:30:33  base -> http://192.168.1.100:8099 (lan fallback)   hold 120 s
16:30:43  tunnel resumed on the Mac
16:32:39  hold done
16:32:40  base -> https://YOUR-NAME.ngrok-free.dev (tunnel)   hold 240 s
```

A push arrived in 2 s while it was on the fallback. Nothing was touched on the phone. The
fallback cannot help if this machine is asleep — then nothing answers.

### What it costs

| | requests/day | relative |
|---|---|---|
| poll every 5 s (what this used to do) | 17,280 | — |
| poll every 60 s | 1,440 | 12× less |
| **hold 240 s (this)** | **360** | **48× less** |

A network change does not stall it: a broken socket throws, the waiter backs off (5 s → 5 min)
and reconnects. The one case it cannot see is a silently black-holed connection, which delays a
message by at most one hold (4 minutes).

Measured on the handset with the screen off: **2 requests in 9 minutes**, and no traffic in
between. Do not raise the hold past ~5 minutes on ngrok's free tier: a request held with no
response for 300 s is killed with `503 ERR_NGROK_3004` (measured), so 240 s is the practical
maximum there. On your own server, holds of 30–60 minutes would cut this to a few dozen
wake-ups a day.

## When the phone goes quiet

Symptom: a message sits in the box for minutes while the phone is closed, and appears the moment
you open it. This is the Wi-Fi sleep policy, not the delivery code.

Android turns the station off when the screen goes off (`wifi_sleep_policy` 0, the default) even
while charging. The held request then dies silently: DNS stops resolving, every retry fails with
`UnknownHostException`, and the phone looks offline until something wakes it.

```
11-26 20:19:18 wait FAIL UnknownHostException: ... "YOUR-NAME.ngrok-free.dev"
11-26 20:27:48 wait FAIL ... retry in 80000ms
11-26 20:33:13 notified: 20:30 Shower        <- three minutes late
```

Three things fix it, and all three are needed:

1. **Keep the station on while asleep** — `adb shell settings put global wifi_sleep_policy 2`
   (`install.sh` does this). No app can change this setting itself.
2. **A WifiLock** (`WIFI_MODE_FULL`) held by the app, so the association survives even if the
   setting is reset.
3. **React to the network** — a `CONNECTIVITY_ACTION` receiver cancels the request in flight
   (`Box.abort()`) and re-asks at once, and the retry delay is capped at 30 s instead of 5 min.

Measured after the fix, screen off for 8 minutes, then a push: holds cycled at exactly 240 s with
no failure, and the message reached the phone in **0.6 s**.

## Known limits of the phone

- Android 5.1, no GMS, no Play Services. Polling only.
- Its CA store is from 2015, so Let's Encrypt (ngrok) certificates fail verification.
  `Tls.java` relaxes verification **for the configured server host only**; hostname checks
  stay on. Keep that in mind before pointing the phone at anything else.
- No touchscreen. Four keys: left soft key records/stops, lower keys jump to the end, the
  D-pad scrolls, the centre key pages.
- 480×854 at 240dpi, system font scale 1.45 — the page sets `textZoom(100)`.
- Soft keys: A1 Voice (F1), A2 Switch (F2), A3 Text (F3; the press also emits F4, which is
  swallowed), A4 Clear (F5–F12 are all bound, because the code this handset sends for it is
  not documented).
- Text uses a native `EditText`, so the handset's own IME (iWnn) appears with kana, kanji
  conversion and prediction. `Done` sends (`IME_ACTION_SEND`), `BACK` closes. Nothing custom:
  the IME owns the keys while it is open, which is why the app does not intercept them.

## Rebuilding the app

Only needed if you change `app/`. The prebuilt `app/vipa.apk` is committed.

```bash
SDK="$HOME/Library/Android/sdk"; BT="$SDK/build-tools/34.0.0"; AJ="$SDK/platforms/android-34/android.jar"
P=app; KS="$HOME/vipa/debug.keystore"   # make one: keytool -genkeypair -keystore $KS -alias androiddebugkey -storepass android -keypass android -keyalg RSA -keysize 2048 -validity 10000 -dname "CN=Android Debug,O=Android,C=US"
javac --release 8 -cp "$AJ" -d "$P/build/classes" $(find "$P/src" -name '*.java')
"$BT/d8" --min-api 21 --lib "$AJ" --output "$P/build/dex" $(find "$P/build/classes" -name '*.class')
"$BT/aapt2" link -o "$P/build/base.apk" -I "$AJ" --manifest "$P/AndroidManifest.xml" \
  -A "$P/src/os/vipa/kiosk/assets" --min-sdk-version 21 --target-sdk-version 22
cp "$P/build/base.apk" "$P/build/unsigned.apk"
(cd "$P/build/dex" && zip -q -j "../unsigned.apk" classes.dex)
"$BT/zipalign" -f -p 4 "$P/build/unsigned.apk" "$P/build/aligned.apk"
"$BT/apksigner" sign --ks "$KS" --ks-pass pass:android --key-pass pass:android \
  --out "$P/out/vipa.apk" "$P/build/aligned.apk"
cp "$P/out/vipa.apk" app/vipa.apk
```

The committed `app/vipa.apk` is signed with a throwaway debug key. Installing it is fine, but
rebuilding with a different key means Android will refuse to update the installed app —
uninstall the old one first (`adb uninstall os.vipa.kiosk`).

## Removing it

```bash
hermes plugins disable vipa
rm -rf ~/.hermes/plugins/vipa
launchctl kickstart -k gui/$(id -u)/ai.hermes.gateway
adb uninstall os.vipa.kiosk
adb shell rm -f /sdcard/vipa.url
```

Also delete the `platforms.vipa` block from `config.yaml` and the `VIPA_*` / `GROQ_API_KEY`
lines you added to `.env`.

