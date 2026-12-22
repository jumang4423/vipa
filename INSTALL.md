# Set up VIPA on a Mac

To use VIPA while the Mac sleeps, follow [VIPA Cloud setup and migration](cloud/MIGRATION.md).
That guide also covers switching an existing installation and restoring the
Mac service. The commands below set up **Mac hosting**. Keep them separate
from the cloud steps to avoid running two services.

Use this guide for a person or a Dot helping them. The default setup is one logged-in Mac user, one authorized Android phone, one ngrok HTTPS origin and one Dot. Keep the Mac awake and connected. Schedules use Asia/Tokyo. A signed APK is included, so the Android SDK and JDK are only needed for source builds.

## Instructions for a setup agent

Start with [the conversation guide](SETUP.md) if the owner hasn't chosen a
backend yet. Use these steps when they choose to host VIPA on their Mac.
Use the owner's [main Dot](https://chatgpt.com/dots) for every VIPA schedule.
The Mac service uses **VIPA**. For **VIPA Cloud**, follow the
[cloud guide](cloud/MIGRATION.md). Never register a substitute through
ordinary ChatGPT.

Work on the owner's Mac in a persistent checkout. A cloud workspace cannot see the USB handset or run the owner's login services. If you cannot access their Mac, give the owner one local step at a time and continue the cloud steps yourself where possible. Do not claim access to a device you have not checked.

1. Inspect the checkout, then run `./vipa doctor`. Use the existing checkout and settings if present. Check for an existing VIPA plugin and Scheduled task before creating either.
2. Install only missing dependencies. Get the owner's stable HTTPS origin. Leave optional integrations off until requested. Have the owner enter account credentials, OAuth approvals and private URLs on their own device. Never paste a token, pairing code, private feed or settings file into chat, logs or Git.
3. Run setup, pair the plugin, register the [event task](server/DOT.md) and check it. Pair the phone once authorized. Keep unrelated apps, data, calendars, existing automations and global Dot preferences unchanged.
4. Verify each stage below. Report the last successful stage and any blocker. If the phone is unavailable, still test the server and Dot. Resume at the failed step without rotating credentials or duplicating tasks.

## 1. Prepare the Mac

Use a persistent directory such as `~/Projects/vipa`. Launch agents refer to its absolute path. If the repository is already present, skip the clone. Install [Homebrew](https://brew.sh/) if needed, or use existing installations of Git, uv, ngrok and adb.

```sh
brew install git uv
brew install --cask ngrok android-platform-tools
mkdir -p ~/Projects
cd ~/Projects
git clone https://github.com/jumang4423/vipa.git
cd vipa
./vipa doctor
```

The owner should configure ngrok using the [ngrok setup page](https://dashboard.ngrok.com/get-started/setup/macos) in a private terminal. Copy the stable HTTPS origin assigned to this account from [Domains](https://dashboard.ngrok.com/domains). The origin is different from the secret authtoken. A valid config file alone does not prove login or domain ownership. Use the default ngrok domain with a certificate trusted by the bundled phone app.

## 2. Start the service

```sh
./vipa setup https://YOUR-DOMAIN.ngrok-free.dev
```

Use an HTTPS origin without a path or trailing `/mcp`. The installer creates a Python 3.13 environment, a random handset token, a SQLite database and an empty routine under `~/.vipa`. It starts the local service and ngrok as macOS login agents, then checks both endpoints. Wait for **Local service and protected tunnel ready** and the MCP URL.

If settings exist, use `./vipa check` first. Run `./vipa setup` without arguments to resume or update. It reinstalls pinned dependencies and restarts the two login services while keeping settings, the handset token and routine. Do not run a second install under a different VIPA_HOME on the same login. Port 8100 and the login service names are shared.

## 3. Connect your Dot

1. Open [ChatGPT Plugins](https://chatgpt.com/plugins). Add a custom MCP server named VIPA. Use OAuth and the printed HTTPS URL ending in `/mcp`. Use the owner's account. If custom MCP events are unavailable, see the Codex alternative below.
2. Review [what is shared](#privacy-and-access). The owner should check the pairing page domain against their own ngrok origin and run `./vipa approve` on the Mac for this connection only. Type the displayed 12-character code at the hidden prompt. Choose Continue in the browser within two minutes. If expired, restart the connection.
3. Inspect the tools. If `vipa_criteria` or the `policy_receipt` argument on `vipa_reply` is missing, use **Refresh tools** in the VIPA plugin settings. Have the main Dot create or update just one [VIPA inbox](server/DOT.md#required-inbox) on the Mac plugin. In [Scheduled](https://chatgpt.com/scheduled), confirm the trigger is `vipa.message.received` and the task is monitoring. A connected plugin alone is insufficient.
4. Run `./vipa check`. Expect local and tunnel OK and one active subscription for the Dot route. Run `./vipa ping` to send one visible test. A matching reply confirms the server round trip. Verify the corresponding main Dot run and handset delivery separately.

## 4. Pair and test the phone

Enable Android developer options and USB debugging. Connect one KYF39 with a data cable and authorize this Mac on the phone. Open the lid and keep it open. If another VIPA is installed, check its package name before proceeding. The current app is `os.vipa.life`. An older `os.vipa.kiosk` can look identical. Do not erase its data without a backup.

```sh
adb devices
./vipa pair
```

Expect one device in state `device`. If the KYF39 asks about network use, select **Not restrict to use**. Pairing transfers the origin and handset token over USB. The installer skips an identical APK on the KYF39. If the prompt timed out, allow network use and repeat `./vipa pair`.

Send **VIPA ping** from the handset using **Menu → Text**. Confirm **VIPA pong** on the display. Use Switch twice to check today's plan and body screens. Empty screens are expected on a fresh installation. For a background check, send `VIPA ping` from the handset and close it while the flower is turning. Confirm one notification and vibration before reporting delivery. A request started on the Mac *after* the phone is already asleep can wait for the next sync. Reopen the phone to read the reply.

## Optional features

- **Voice and calendars.** Run `./vipa options` in a local interactive terminal. Enter a Groq API key for voice and private iCal HTTPS URLs for calendars. Blank input preserves the current setting. Use comma-separated URLs and matching labels such as `personal,work`. The second feed is orange, the other feeds blue. The Mac refreshes calendar feeds about every five minutes by default. Set `VIPA_ICS_MIN_INTERVAL` in seconds in private settings to override it. Set `language` to `ja` or `en` in private settings only to force one language.
- **Routine.** Edit `~/.vipa/data/schedule.json`. Times are 24-hour Japan time. The phone keeps today and tomorrow offline. Changes arrive with the next successful sync. Example below.
- **Daily checks.** Agree on times with the owner and a city only for weather. Have the main Dot use the optional [task templates](server/DOT.md#scheduled-checks). These are separate from the inbox subscription.
- **Codex CLI.** For a fresh installation with a signed-in Codex CLI, use `./vipa setup https://YOUR-DOMAIN.ngrok-free.dev --route codex`. Skip the plugin and cloud tasks. The Mac runs ephemeral read-only turns and local daily checks. Set `location` to a latitude and longitude array for local weather. This route does not use Dot memory.

```json
{
  "items": [
    {"at": "07:30", "title": "Breakfast"},
    {"at": "09:00", "title": "Work", "note": "Weekday example"}
  ]
}
```

## Scheduled checks and offline delivery

1. For an existing install, update the Mac service and handset once. In the VIPA plugin settings select **Refresh tools**. Confirm the plugin provides `vipa_sync_schedule`.
2. Have the main Dot compare its tasks with all active VIPA timed tasks in Scheduled and [sync their times](server/DOT.md#keep-the-phones-wake-times-in-sync). The times in the template are examples. Change, pause or delete tasks without rebuilding the APK. The server deduplicates each daily reason per Japan date, including after a time change. Set quiet hours in the private routine. See [observations and review settings](server/OBSERVATIONS.md) for the delivery windows, the one-time task ID link and the optional Mac review jobs.
3. Run `./vipa check` for cache age and active count. The private file `~/.vipa/data/dot_schedule.json` holds timing hints. Keep `~/.vipa/data/schedule.json` for the owner's routine. Missing, invalid or week-old hints do not block messages. A direct edit in Scheduled does not trigger an immediate callback. The next timed check reconciles when it has full access. Recent delivery times help if the hint is missing or out of date.
4. The Mac suggests a wake about three minutes after a scheduled run, or in 10 minutes, whichever comes first. A check that finishes later can arrive on the following sync. The phone retries failed idle requests after 5, 15 and then 30 minutes. Reopen VIPA for an immediate check.

The phone separately stores the next two calendar days and explicit reminders in app-private storage. Once synced, Android alarms work without the Mac or network. The Mac keeps a matching chat entry. The phone matches alert IDs to avoid a second vibration. An offline phone cannot learn about new or cancelled plans until it reconnects. Reboot restores alarms. Force-stopping the app requires reopening it.

For a USB check, inspect `adb shell dumpsys alarm` for VIPA's PollReceiver and, when a reminder is pending, LocalReceiver. After a reply, `adb shell dumpsys activity services os.vipa.life` should show no running sync service and `adb shell dumpsys wifi` should show no VIPA Wi-Fi lock.

## Troubleshooting

| Symptom | Next check |
| --- | --- |
| Missing dependency | Run `./vipa doctor` from the checkout. Check the Mac user and shell PATH. |
| Local check fails | Check port 8100, the persistent checkout path and the core log. Run `./vipa setup` to restore launch agents. |
| Tunnel check fails | Check the ngrok login, reserved domain, active tunnels and ngrok log. Never share the log unredacted. |
| No subscription | Verify the main Dot, plugin and event in [the routing checklist](server/DOT.md#where-to-schedule-vipa). Avoid creating a second inbox. |
| Ping queued without a reply | Inspect the latest inbox run. Confirm it uses the event request_id and either the inline policy receipt or a fresh vipa_criteria read. |
| Server receives pong but phone does not | Check network permission and the package name. Run `./vipa pair` with the lid open. |
| APK signature mismatch | Use the original signing key or matching release. Uninstalling may destroy unsent messages. |
| A source is unavailable | Check the specific account or feed privately. Do not treat an unavailable source as empty. |

## Reply latency

Have the main Dot update its existing VIPA inbox instructions from [DOT.md](server/DOT.md) after refreshing plugin tools. Keep the event trigger. The reasoning effort can be adjusted for this inbox alone. A lighter setting may help short exchanges. Keep ordinary Dot settings unchanged.

The Mac handles exact lookups without an agent when possible. Calendar answers require recent data from every configured feed. Meal lookups show logged items only. Explicit Tasks lookups can start the configured browser reader in parallel with Dot. For a count, the Mac waits up to seven seconds for the shared reader before handing off. Read results can be cached for up to five minutes. No periodic browser reads are added.

To disable local shortcuts and Tasks prefetch, set `quick_reads` to `false` in the private settings. Set `inline_policy` to `false` to require the separate policy read on every Dot event. Scheduled notifications always use a separate policy read. Run `./vipa restart` after changes.

## Recovery and continuity

- The Mac must stay awake, signed in and connected. After a restart, sign back in to load the launch agents. If the local and tunnel checks disagree, run `./vipa doctor` and `./vipa check` before changing credentials.
- If the inbox subscription approaches expiry without renewal, `./vipa check` warns during the last 12 hours. Check that the existing inbox is monitoring and re-enable it if necessary. Avoid duplicate inbox tasks.
- An interrupted delivery to Dot retries under the same request ID. A confirmed write prevents another delivery of that turn. If the result is unclear, verify the record before asking again.
- Send pending items to the original account before changing the pairing. VIPA refuses to transfer queued messages or recordings to a different pairing.
- Keep the original calendar URL private. A failed refresh keeps the last good feed for the same URL. Use IANA time zones for timed events. Floating times use Japan time.

## Maintenance

```sh
./restart.sh
~/.vipa/env/bin/python server/check.py
./vipa test
```

Run `./vipa test all` for the handset and cloud suites as well. See the
[developer guide](CONTRIBUTING.md) for dependencies and isolated builds.

For a source build, run `./app/build.sh` and use `./vipa pair app/out/vipa.apk`
from the repository root. This follows the current backend. The bundled release
uses its own signing key. An in-place upgrade requires the same signing key
as the installed APK. Back up `signing.jks` and `signing.pass` together.
The old `os.vipa.kiosk` and new `os.vipa.life` have separate storage.

For an existing Hermes deployment, do a backup first. Run server/migrate.py with the HTTPS origin using the project's virtual environment, before creating a new settings.json or editing the copied schedule. This imports legacy day files, visible message history, routines and calendar state. It preserves existing duplicates and refuses silent changes to previously imported days. The old archive stays local. Set route to dot, dot_daily and active to true in the private settings file once paired. Stop old cron and calendar services at cutover. Never run both stacks on the same public URL.

## Privacy and access

The service listens on 127.0.0.1:8100 behind ngrok. TLS terminates at the tunnel. The phone trusts bundled ISRG and Google Trust Services roots and checks the hostname. Groq receives recordings when enabled. The server stages multipart audio under ~/.vipa/uploads until transcription succeeds or is rejected. An hourly job removes fragments older than 24 hours. Dot receives transcribed text or keypad text plus up to six prior turns from this session. The paired plugin can read body records and the calendar, send constrained notifications, process edits for open requests and accept explicit VIPA reports from a paired Dot chat. The plugin can also read local reviews and change review settings on request. The Codex route sends its recent context, including body records, to Codex. Keep the private data directory, SQLite backups, OAuth credentials and Android signing material off Git. Local data is not encrypted by the app. Revoke access by disconnecting the plugin, disabling the task and removing the OAuth and subscription rows. Rotate the phone token and pair again if the handset is lost.

Plugin access may require renewal. A notification accepted by the server can still wait for the handset to reconnect. Scheduled runs may start late. On failure inspect ~/.vipa/ai.vipa.core.log and the task history. To stop the services, run launchctl bootout gui/$(id -u)/ai.vipa.core and repeat for ai.vipa.ngrok. Remove their plists from ~/Library/LaunchAgents if disabling future launches. Back up before removing any data.

### Optional Google Tasks in Dot

Set `tasks_account` to your own Google email address in the private settings file. This integration requires an English Google Tasks session in Brave, Playwright CLI with extension support and a configured Playwright extension. Supply PLAYWRIGHT_MCP_EXTENSION_TOKEN to the service or configure it in the local OpenCode JSONC file. Never put the token in this repository. The extension has browser access. VIPA runs a fixed local reader, checks the account and closes the Google Tasks tab after reading. Disable it by removing tasks_account and restarting.

The existing vipa_routine tool includes google_tasks.open with visible incomplete titles and relative due dates. Results stay in memory for five minutes. The source is the signed-in Tasks view. Hidden lists and unrendered items can be missed. A login failure or account mismatch returns unavailable. Relative dates use the snapshot date. Leave task names out of logs.
