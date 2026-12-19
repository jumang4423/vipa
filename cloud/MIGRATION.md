# Set up VIPA Cloud

Use the owner's Mac for setup, backups and USB pairing. After cutover the
phone connects directly to Cloudflare. Read [what moves and the Free limits](README.md)
first. The cloud route requires a Dot with custom MCP, OAuth and event tasks.
Keep one active backend and one monitoring inbox.

## 1. Prepare the checkout

Use a private terminal at the repository root. Keep this shell open and
check each command before continuing. Use Node.js 22.19+ with npm,
uv for Python 3.13 and Android platform tools. If using nvm,
`nvm install 22` and `nvm use 22` select the Node 22 line.

```sh
umask 077
export VIPA_HOME="${VIPA_HOME:-$HOME/.vipa}"
export VIPA_PYTHON="$VIPA_HOME/env/bin/python"
node --version
```

Use an absolute private directory outside Git. In the intended Cloudflare
account confirm **Workers Free** and set up its `workers.dev` subdomain.
Combine the Worker name in [wrangler.jsonc](wrangler.jsonc) with that subdomain.
Enter the resulting public `https://<worker>.<subdomain>.workers.dev` origin
on the next line, with no path or trailing slash.

```sh
read -r origin
```

**Existing installation** — Use its original `VIPA_HOME`. Run `./vipa check`
and `./vipa cloud backup`. Keep the printed private backup directory and
the original login agents. Skip to [deployment](#2-deploy-an-inactive-worker).

**Empty installation only** — With uv and a new `VIPA_HOME`, initialize the
schema and settings without starting ngrok or a Mac service.

```sh
uv venv --python 3.13 "$VIPA_HOME/env"
uv pip install --python "$VIPA_PYTHON" -r server/requirements.txt
"$VIPA_PYTHON" server/setup_vipa.py "$origin"
```

For a new install, optional voice and calendar settings can be entered with
`"$VIPA_PYTHON" server/setup_vipa.py --edit`. Use private Google Calendar
iCal feeds. Configure the routine and quiet hours in
`$VIPA_HOME/data/schedule.json` before importing. See [Google Tasks](README.md#optional-google-tasks)
for separate cloud setup.

## 2. Deploy an inactive Worker

```sh
(cd cloud && npm ci && npm test)
(cd cloud && npx wrangler login)
(cd cloud && npx wrangler whoami)
```

Confirm the account and that the Worker name is unused for a new install.
Tests generate the schemas and font. Initialize secrets **once**.

```sh
./vipa cloud init "$origin"
```

This creates `$VIPA_HOME/cloud/secrets.json` with new phone and owner tokens,
the origin and configured voice, language and calendar settings. Review it
privately before upload. Keep the file, backups, signing keys, approval codes
and exports out of Git, chat and logs. Never pass secret values as arguments.

```sh
(cd cloud && npx wrangler deploy --secrets-file "$VIPA_HOME/cloud/secrets.json")
./vipa cloud status
```

Check the deployed origin matches exactly. A fresh object must show
`installed=False` and `active=False`. If already installed, check the account
and existing service before proceeding. Reuse the original secrets on updates.

In [ChatGPT Plugins](https://chatgpt.com/plugins) add **VIPA Cloud** with
OAuth at the origin plus `/mcp`. Check the approval page's domain. Run
`./vipa cloud approve`, type its code at the hidden prompt and choose
**Continue** on that page within two minutes. Confirm the plugin exposes
`vipa_criteria`, `vipa_reply`, `vipa_sync_schedule` and `vipa_task`. Google Tasks
writes also need the [private script](TASKS.md).

## 3. Freeze the Mac installation

Skip this section for an empty install. If the four existing VIPA timers
use custom times, check their stable IDs against `vipa_schedule` now.
To link missing IDs, use
`./vipa reviews --link MORNING_ID MEALS_ID DINNER_ID EVENING_ID` with the
real IDs in that order on the Mac before import. The cloud service
inherits those links.

Keep the phone online until all
outgoing items and replies finish. Confirm `./vipa check` reports zero
outstanding turns. Stop sending and editing records. In
[Scheduled](https://chatgpt.com/scheduled), record the VIPA task bindings
and active states privately, then pause the VIPA timers and Mac inbox.
Leave unrelated tasks alone.

Run as the logged-in owner. `disable` prevents relaunch after login.
`bootout` unloads the running services. Keep both plist files for rollback.

```sh
domain="gui/$(id -u)"
launchctl disable "$domain/ai.vipa.ngrok"
launchctl disable "$domain/ai.vipa.core"
launchctl bootout "$domain/ai.vipa.ngrok"
launchctl bootout "$domain/ai.vipa.core"
launchctl print-disabled "$domain" | grep -F 'ai.vipa.'
launchctl print "$domain/ai.vipa.ngrok" >/dev/null
launchctl print "$domain/ai.vipa.core" >/dev/null
```

Both entries must be disabled. Each final `print` should report that the
service cannot be found. If either is loaded, resolve that before importing.

## 4. Import once and check the result

```sh
./vipa cloud migrate
./vipa cloud verify
./vipa cloud refresh
./vipa cloud status
```

`migrate` makes a verified SQLite backup under `$VIPA_HOME/backups/pre-cloud-*`
with settings, routine files, cached feeds and the exact `import.json`.
It imports the diary, current thread and photos, reminders, delivery history
and settings. It compares the export with both the backup and the frozen
source. Legacy sessions, cleared Mac threads and OAuth credentials stay local.
Calendars download independently. Check for one recent timestamp per feed.

Expect matching rows, `installed=True` and `active=False`. If the request
times out, check `status` first. Use `verify` for an existing import. A mismatch
must be resolved before activation. Never truncate records to fit the import
size limit or overwrite an existing object.

## 5. Activate and pair

1. Use the [inbox instructions](../server/DOT.md#required-inbox) for one
   **VIPA Cloud** event task. Choose `vipa.message.received` and confirm
   **Monitoring** in Scheduled. Bind VIPA tool calls to the cloud plugin.
   For writable Google Tasks, apply the [inbox change](TASKS.md#connect-or-upgrade).
   Confirm `./vipa cloud status` shows `subscribed=True`.
2. Run the first activation and the server-to-Dot probe.

   ```sh
   ./vipa cloud start
   ./vipa cloud ping
   ```

   `start` verifies the frozen source again. Expect `active=True` and a
   matching **VIPA pong**. A timeout warrants checking the inbox run and
   pending status before retrying.
3. Attach one authorized phone by USB with its lid open. Check
   `adb get-state` returns `device`. Run `./vipa cloud pair` and allow network
   access. If the app reports unsent items, keep its data intact and return
   to the original service to finish sending. A changed pairing resets the
   phone's sync cursor and cached plan.
4. From **Menu → Text** send **VIPA ping**. Confirm **VIPA pong** on the
   phone, then use Switch to check today's schedule and records. Test a
   background reply with the lid closed. Repeat the phone check away from
   the Mac's network. The command-line probe alone cannot prove phone delivery.
5. Rebind the original VIPA timers to the cloud plugin, keeping their IDs,
   times and enabled states. Verify the live list and
   [sync the complete timing snapshot](../server/DOT.md#keep-the-phones-wake-times-in-sync).
   Check `vipa_schedule` for review settings, task IDs and quiet hours.
   Do not add Dot timers for private reviews.

## Operations

Use `./vipa cloud --help` for available commands. After cloud pairing, `./vipa check`, `pair`, `ping`, `approve`, `reviews`,
`photo` and `export-photo` target Cloudflare. Run `./vipa mac COMMAND`
to explicitly target the original service. The marker is local to this
installation. To update Worker secrets, edit the private JSON file and
redeploy with the same secrets-file command.

| Command after `./vipa cloud` | Purpose |
| --- | --- |
| `pair [APK]` | Pair with the bundled APK or the given path to a locally signed build. |
| `status` | Check activity, subscription expiry, pending work, feed timestamps and storage. |
| `refresh` | Refresh configured calendars. Reopen the phone to sync alerts. |
| `backup` | Save a checked backup of the Mac source. |
| `export` | Save the cloud application snapshot to a new private `cloud/export-*.json` under `VIPA_HOME`. |
| `stop` | Suspend delivery and ordinary writes once replies finish. Reads and stored data remain available. |
| `resume` | Restart a stopped cloud service with a live subscription. This skips the original Mac comparison. |
| `photo FILE [caption]` | Queue a compressed image for the phone. |
| `export-photo ID FILE` | Save a current-thread JPEG to a new file. |

## Return to the previous Mac service

1. Drain the outbox and replies, pause VIPA timers, then run
   `./vipa cloud stop`. Confirm `active=False`. Pause the cloud inbox and
   run `./vipa cloud export`. Keep this export alongside the original backup.
2. **There is no automatic reverse sync.** The Mac still contains the frozen
   copy. Compare it with the export and reconcile newer records, edits,
   reminders and already delivered alerts before restarting. The JSON export
   is an application snapshot. It cannot replace `life.sqlite`. If the copies
   differ and reconciliation is pending, keep the Mac stopped. To continue
   on cloud, restore its inbox, run `./vipa cloud resume` and restore its timers.
3. For an existing Mac installation with its original settings and plists,
   restore the services as the logged-in owner.

   ```sh
   domain="gui/$(id -u)"
   agents="$HOME/Library/LaunchAgents"
   launchctl enable "$domain/ai.vipa.core"
   launchctl enable "$domain/ai.vipa.ngrok"
   launchctl bootstrap "$domain" "$agents/ai.vipa.core.plist"
   launchctl bootstrap "$domain" "$agents/ai.vipa.ngrok.plist"
   ```

4. Restore the previous plugin and inbox binding. Reconnect using
   [Mac OAuth](../INSTALL.md#3-connect-your-dot) if needed. Run
   `./vipa mac check`, `./vipa mac ping` and `./vipa mac pair`. Verify a phone round trip
   and resync the plan. Restore the previous timer bindings and active states.
   After verification remove only `$VIPA_HOME/cloud/paired` to restore Mac CLI defaults.
   Leave cloud delivery stopped. Stopping a Worker does not erase its data
   or revoke credentials.
