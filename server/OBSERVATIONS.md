# Life observations on VIPA

## Daily use

Speak or type a short report on the KYF39. No form, rating or reply is required.
For example, “朝は1時間座った。今日は音が心地よくて、作曲したくなった。”
Wanting to compose leaves actual composition unknown. A correction such as
“さっきの瞑想は45分に訂正して” updates the entry. “昨日の昼食の記録を取り消して”
cancels a specific entry. The agent should ask once if the target is ambiguous.
Use Switch twice for the body list. A tilde marks estimated meal calories or protein.

In a Dot chat with the refreshed VIPA plugin, explicitly address VIPA, e.g.
“VIPAに記録して。昨夜はよく眠れた” or “VIPAの月次レビューで睡眠と音楽の関係を見せて”.
The [dedicated prompt and task templates](DOT.md) stay scoped to VIPA.

## What changed

| Area | Before | Current design |
| --- | --- | --- |
| Handset | Persistent text, photo and voice outbox, long polling, local alarms, daily list | Same controls, labels for new categories, zero and estimates distinguished, quiet deliveries leave the unread indicator off |
| Intake | One signed event to an Inbox task, limited body categories | Same event and reply path, structured observations and source, separate explicit chat tool |
| Timing | Four Dot checks at 07:00, 16:00, 18:00 and 20:15 on the audited installation, hour-based meal check | Existing tasks at 07:00, 14:00, 18:00 and 19:00 JST, meal slots and fresh checks before delivery |
| Analysis | Raw diary and up to 45 days per history call | Local daily, weekly and monthly reviews over all retained observations, with corrections invalidating affected results |

The phone sends authenticated HTTPS requests through the existing tunnel.
FastAPI stores a unique message key in SQLite. Selected exact lookups stay local.
Otherwise the server sends the paired Inbox one signed `vipa.message.received`
event with the request ID, recent context and policy. Dot interprets the language.
A photo turn fetches its policy and image together. The OAuth-protected MCP
service validates changes and commits the batch and optional reply together.
A short-lived receipt binds the open request and current policy. Lost acknowledgements
reuse IDs. The transport keeps its own receipt time. For a valid KYF39 outbox ID
up to seven days old the event and diary use the original enqueue time in Japan.
Unknown, implausibly old or future device timestamps fall back to server receipt.

## Storage and controls

The only active ledger is `$VIPA_HOME/data/life.sqlite`, normally under `~/.vipa`.
On first upgrade, [store.py](store.py) takes a verified SQLite online backup
under `$VIPA_HOME/backups/` before DDL. The migration adds an active-day index,
`review_cache(period, day, body)` and three invalidation triggers in a transaction.
It leaves existing diary JSON and revisions untouched. The existing state table
holds local review times, revision, run dates, linked task IDs and any deferred
morning notice. No Hermes import or historical reinterpretation is required.

- `vipa_day(date, include_source)` returns one day. Set include_source only for an explicit source inspection. `vipa_history` omits source text. The handset day endpoint also omits structured fields, retaining brief text and nutrient labels.
- `vipa_record` uses an open phone request. `vipa_chat_record` accepts a verbatim explicit Dot report with its own `chat:` ID and fresh criteria read. It cannot reply or create reminders. Both use the same validation and atomic add/update/delete path.
- The JSON object holds `kind`, `text`, optional `fields`, `estimated`, and source with origin, raw words and reported_at. Edits keep the original and latest correction. Voice raw text is a transcript. A missing event time uses report time with `ts_source=reported_at`. Dates are JST. See [observations.py](observations.py) for the accepted names and types.
- Use `update` with current id and rev, including a new date to move a record. Only supplied fields change. Use `clear` for specific fields. Cancellation increments rev and sets deleted=1. It removes the item from active reads and analysis. It does not securely erase transcripts, audit history, other entries from the same message or backups. Clear chat also preserves the diary.
- Missing values stay unknown. A skipped meal has a slot and skipped=true without nutrients. kcal is the known subtotal or null. kcal_missing counts meals with no calorie value. For new records, list estimated names, including any inferred nutrients. Explicit [] means supplied values were reported. Omitting the list treats supplied nutrients as estimates. Legacy unlabeled values have unknown provenance.
- If the plugin still exposes the previous six kinds, the Inbox can use the validated `[[vipa]]` argument described in [criteria.md](criteria.md). It is decoded only in an agent's structured tool arguments. Refresh tools for chat writes, review and schedule tools.

No computer monitoring, cross-chat collection or new external processor is added.
The agent only sees available context. A chat report requires the agent to call the
tool and supply the owner's words. MCP cannot independently verify the chat author
or read unrelated conversations. Keep the single-owner plugin and credentials private.
Voice transcription, the tunnel, weather, optional calendar and Tasks reads retain
their existing dependencies. Reviews run locally without a model, external feed or
additional browser job. Asking for a review in Dot shares the requested result with Dot.

## Scheduling and quiet hours

1. Keep one Inbox subscription, `route=dot` and `dot_daily=true` on the paired installation. The alternative local Codex timer stays off. Change the four checks in [Scheduled](https://chatgpt.com/scheduled). Read the full active VIPA list and call `vipa_sync_schedule` after edits. Never sync event tasks or replace the snapshot with a partial list.
2. Link the four stable IDs once with the command below. A fresh complete timing snapshot overrides default times for linked IDs. An absent linked task in that snapshot, disallowed weekday or wrong occurrence blocks delivery. A stale or missing snapshot leaves default time windows and ordinary polling. Re-link when replacing a task. A wake hint alone never starts a check.
3. Daily IDs are `vipa:YYYY-MM-DD:reason`. The Mac rejects late checks after 15 minutes for Morning or 30 for the others, reads current records and prevents repeats across restarts and chat clears. Offline checks older than 30 minutes remain in history silently. No follow-up job tracks unanswered prompts. Explicit reminders and direct replies remain available.
4. Use `quiet_hours` in the private `data/schedule.json`, preserving items and other settings. The audited windows are 07:15–08:30 and 21:00–07:00. Shift the morning start earlier if practice starts before 07:00. Quiet time is configured, never inferred from activity. A morning request during quiet time can wait up to two hours. It checks sleep again on release. Other timed questions are suppressed. Sync the phone after changing offline alerts.
5. `vipa_schedule` reports local review settings, quiet hours and the last timing snapshot. Change the reviews with `vipa_set_review` and the current revision as shown in [DOT.md](DOT.md). Only the Mac runs reviews. A late start can compute today's review, but sends no backlog. Missed dates can be read explicitly with `vipa_review`.

## Reading reviews

`vipa_review(period, end)` ends on the selected JST day, defaulting to today.
That day may be incomplete. Daily reviews group excerpts by kind, mark possible
duplicates and multiple values for inspection, and never merge or rewrite reports.
A weekly report compares seven days with the preceding seven and all earlier days.
A monthly report compares the last 30 days, 90 days and all available history.
The windows overlap. Neither missing data nor an unrecognized phrase counts as zero.

The [analysis](reviews.py) excludes estimates and conflicting measurements.
The agent can use very_low, low, neutral, high or very_high when language makes
a level clear. Other descriptions remain in notes. Summaries count high or very_high
versus other reported levels, or true versus explicit false. Durations retain their
units. Meditation totals cover only reported slots. Food comparisons use satisfaction
from the same meal on at least five distinct days, for up to six common items.

The monthly relation table gives paired-day counts for same and next calendar day.
A contrast requires at least 12 complete pairs and five observations per group.
Durations split at the paired median, keeping ties together. Group denominators
and missing outcomes matter. Examine opposing and null results. Selection,
confounding and changing reporting habits limit interpretation. These are
descriptive comparisons. There is no causal inference, diagnosis or daily score.

Daily and monthly jobs never post to the handset. A weekly message requires music
enjoyment or spontaneous composing interest reported on at least six days in each
of three weeks, and a shift in the same direction of at least 60 percentage points
against both earlier weeks. These conservative defaults are product choices.
The message gives observed counts. It is skipped during quiet time, an open turn
or a delay of 30 minutes or more.

## Deployment, verification and rollback

Keep a private copy of the current server files, policy documents, saved task prompts,
timing snapshot, routine and signed APK. Verify the core launch agent points to the
checkout being upgraded. Test before touching the live data.

```sh
./vipa test
node app/test_inbox.js
./vipa check
./vipa reviews --enable --link MORNING_ID MEALS_ID DINNER_ID EVENING_ID
./vipa restart
./vipa check
```

Substitute the verified IDs or omit --link to use the default windows.
Do not run the legacy migration. Wait for pending turns to finish before restart.
Refresh tools in the existing VIPA plugin settings. Confirm the pairing, one
monitoring Inbox, the four timed prompts, time zone, city for weather and the
complete wake snapshot. Leave unrelated monitors and calendar alarms alone.
Install the matching signed APK with `adb install -r app/vipa.apk`, retain app
network access and reopen VIPA. A live `./vipa ping` writes a diagnostic pair to
chat. During quiet hours its reply is muted. Confirm the actual screen separately.

To stop local review jobs use `./vipa reviews --disable`. Restore the previous
task instructions and times on the same IDs, restore the prior server and policies,
restart, refresh tools, reconcile timings and check again. The schema is additive.
Prefer keeping the live database so later records and deduplication survive.
For actual database damage only, stop the core launch agent, save the current
database with its WAL and SHM, verify a backup with `PRAGMA integrity_check`,
restore the selected snapshot without mismatched sidecars and restart. Reconcile
newer records, delivered messages and subscriptions before resuming timers.
For a handset rollback, use the same signing key and an accepted version code.
If downgrade is blocked, rebuild the previous sources with a higher version.
Never uninstall to force a downgrade over an outbox.

## Verification on 2026-12-16

- All 175 server tests passed. The test client emitted one Starlette deprecation warning. Isolated tests covered MCP authentication, policy receipts, a mixed Japanese report, corrections, cancellation, missing and negative values, offline New Year and midnight boundaries, quiet time, retries, unanswered checks, schedule edits, review invalidation and legacy records. The handset JavaScript and key movement tests passed.
- A separate isolated Codex model run parsed the sample into four records, corrected yesterday's sleep from 7 to 7.5 hours on the same ID and made no write for a hypothetical question. This used the Codex route, while the automated Dot tests supply simulated extraction results.
- An upgrade rehearsal on a private backup preserved the original tables. A 120-day synthetic dataset exercised the longer comparisons. Live deployment preserved the diary, archive, operations and subscriptions. A single quiet Mac ping returned through the actual Dot Inbox and appeared on the KYF39. No sample observations were sent to the production diary.
- Scheduled settings were checked after saving. Future clock-triggered deliveries, use of new tools from a fresh ordinary Dot chat, real-world model extraction on the phone and a cellular-only run remain unverified.
