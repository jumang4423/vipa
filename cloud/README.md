# VIPA Cloud

VIPA works with the Mac offline. One HTTPS Worker routes phone and owner
requests and OAuth-protected MCP calls to **one SQLite-backed Durable Object
for one owner**. It stores records and runs alarms. Read
[Migration and rollback](MIGRATION.md) before deploying or pairing.

## Cloudflare Free

Use Workers Free and the included [workers.dev address](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/).
These estimates assume VIPA is the account's only workload.
Dot, Groq, Google and mobile data have separate terms and limits.

| Resource | Free allowance | What to watch |
| --- | --- | --- |
| [Worker](https://developers.cloudflare.com/workers/platform/limits/) | 100,000 requests/day, 10 ms CPU per HTTP request | Network waits do not consume CPU time. |
| [Durable Object](https://developers.cloudflare.com/durable-objects/platform/pricing/) | 100,000 requests/day, 13,000 GB-s/day | Forwarded requests and alarm invocations count. Concurrent waits share one object's duration. |
| [SQLite](https://developers.cloudflare.com/durable-objects/platform/pricing/) | 5 million rows read/day, 100,000 rows written/day, 5 GB total | Setting an alarm and deleting rows count as writes. Photos and full calendars take storage. |

An idle phone checks every 10 minutes (about 144 checks/day), with earlier
wakes for scheduled runs. An open app makes about 376 uninterrupted
230-second waits/day. Add roughly 1,440 object alarms/day,
plus messages, MCP calls, upload chunks and retries. The optional Google Tasks
script adds about 1,440 checks and 288 list uploads a day, plus the commit
and result calls for each change. One 128 MB object active
for 24 hours uses about 11,000 GB-s.

Monitor CPU errors, requests, duration and rows in Cloudflare. Check database
size in owner status. Exceeding a Free quota can interrupt service.
Daily object quotas reset at 00:00 UTC (09:00 JST). The [8 MB SQLite row
limit](https://developers.cloudflare.com/durable-objects/platform/limits/)
applies to each serialized calendar feed. VIPA separately caps the entire
initial import at 8,000,000 bytes.

## Data and external services

- Cloudflare stores observations, original words, current thread, photos,
  reminders and settings. Older Mac threads stay in the private backup.
  **Clear** deletes the chat, photos, overlays and partial voice uploads from
  the active database. It preserves saved records, reminders and schedules.
  Hashed request identifiers and sequence numbers prevent replay.
- VIPA answers some exact meal and calendar queries directly. Other requests
  go to the subscribed conversation by signed event with up to six recent
  messages. The inbox uses the applicable VIPA rules and retrieves attached
  photos and policy through `vipa_criteria`. Keep records and phone-specific
  rules in VIPA. Only use relevant native Dot notes within existing access.
- Voice and spoken captions send audio to Groq using `GROQ_API_KEY`. Upload
  chunks temporarily live in SQLite. Text works without Groq.
- `ICS_URLS` and `ICS_NAMES` are matching JSON arrays of private Google Calendar
  iCal addresses and labels. The object caches **full feeds**, refreshes about
  every five minutes and expands the next seven days. A failed refresh can
  leave older events visible. Treat private feed URLs as credentials.

## Optional Google Tasks

### Private Apps Script

Follow [Google Tasks on VIPA Cloud](TASKS.md) to connect the private script,
upgrade an existing pairing or enable phone and ordinary Dot chat requests. The grant stays with
the owner in Google. Keep the script unpublished. It checks for changes
every minute and refreshes the list about every five minutes. Snapshots
older than 15 minutes are unavailable. Check [Apps Script quotas](https://developers.google.com/apps-script/guides/services/quotas)
and the execution log if updates stop. To disconnect, remove the trigger and
run `./vipa cloud tasks-revoke` to delete the stored key digest and list.

### Optional direct OAuth (read only)

The Worker cannot reuse the Mac browser session. Enable the Google Tasks API
in your Google Cloud project. Give a dedicated OAuth client
[offline access](https://developers.google.com/identity/protocols/oauth2/web-server#offline)
for [`https://www.googleapis.com/auth/tasks.readonly`](https://developers.google.com/workspace/tasks/reference/rest/v1/tasks/list)
only. External apps in Testing get a [seven-day refresh token](https://developers.google.com/identity/protocols/oauth2#expiration).

From `cloud/`, run `npx wrangler secret put GOOGLE_TASKS_JSON` and enter one
JSON object with string fields `client_id`, `client_secret` and `refresh_token`
at the private prompt. This [deploys immediately](https://developers.cloudflare.com/workers/configuration/secrets/).
Keep credentials out of chat, shell arguments and Git.

Check `vipa_routine` for `google_tasks.as_of` and `open`. Dot receives open
task titles and dates across lists. A missing secret, expired grant or incomplete
fetch returns `unavailable`, which means the count is unknown. Results can
remain in memory for five minutes. Pass `include_tasks=false` to skip this read.

## Dot and alarms

**Have the owner's [main Dot](https://chatgpt.com/dots) create and manage
VIPA schedules using the VIPA Cloud plugin.** Avoid creating tasks in
ordinary ChatGPT. Verify each task's source and plugin alongside its status
in Scheduled. Follow [the Dot setup and recovery steps](../server/DOT.md#where-to-schedule-vipa)
before replacing a binding. Cloud holds a single inbox subscription.

- Keep one monitoring inbox for `vipa.message.received`. Bind any chosen
  morning, meal, nutrition and evening checks to the same plugin. Defaults
  are 07:00, 14:00, 18:00 and 19:00 JST.
- After edits and on timed runs, send the complete active VIPA timer list
  through `vipa_sync_schedule`. Exclude event triggers. This informs phone
  wake times and delivery windows. It creates no timers.
- The Durable Object runs enabled daily, weekly and monthly reviews. Inspect
  `vipa_schedule` before using `vipa_set_review`. Avoid duplicate Dot timers.
- VIPA holds daily checks submitted up to ten minutes early on the same
  Japan date. At delivery it rechecks the schedule, quiet hours and records.
  [Edit the live routine](MIGRATION.md#change-the-routine-or-quiet-hours)
  without redeploying.
- Sync the phone after changes. It caches reminders and 30-minute calendar
  alerts for offline use. Quiet hours mute calendar alerts and leave explicit
  reminders enabled.

Before switching back, drain the phone outbox and pending replies, stop cloud
delivery and export newer data. The Mac copy has no automatic reverse sync.
Reconcile changes before resuming writes. Keep only one backend active.

## Local tests

Run `./vipa test cloud` from the repository root with uv, Node.js 22.19+
and npm. It tests the Python admin commands and prepares the Worker without
an existing installation. For the Worker suite alone, run `npm test` in
`cloud/` after `npm ci` with `VIPA_PYTHON` set to a Python interpreter with
[server dependencies](../server/requirements.txt).

The test script generates MCP validators and font data, then runs Node and
Miniflare tests with isolated SQLite and mocked services. Verify live pairing
and the Dot reply separately using the migration guide. The optional
`python3 app/test/https_probe.py https://<name>.<subdomain>.workers.dev`
diagnostic runs under the Android shell account and uses the roots in
`app/out/vipa.apk`. On a KYF39 the shell can fail to resolve DNS on 4G
while the installed application has network access. Check the full message
round trip in VIPA itself.
