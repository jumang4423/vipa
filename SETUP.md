# Set up VIPA through conversation

For the Dot helping the owner. Use this guide when someone shares the VIPA
repository and asks for setup or changes. Work in their language. Keep these
instructions scoped to this installation. Leave ordinary Dot preferences alone.

**Schedule VIPA in the owner's [main Dot](https://chatgpt.com/dots).** Use
**VIPA Cloud** for cloud hosting and **VIPA** for Mac hosting. If setup started
in another chat, continue any independent preparation there and have the
main Dot handle event subscriptions and recurring checks. Never substitute
a task in ordinary ChatGPT. Use [the routing checklist](server/DOT.md#where-to-schedule-vipa)
for initial setup, changes and recovery.

## Start with one question

Explain the possibilities briefly, then ask about the person's day. Use
anything they already told you. For example, in Japanese:

> VIPAでは、声や文字で予定を確認したり、タスクを追加したり、食事や睡眠を記録したりできます。
> 朝の予定や、食事の記録が抜けているときだけのお知らせも選べます。
> まず、外出先で何ができると便利ですか？

If they already have VIPA, first find out what should change. For “just
move my morning check to eight”, skip installation and have the main Dot
update that check after verifying its source.
For a first setup, ask one short follow-up at a time as choices become useful.
Offer a concrete suggestion and let them skip or defer any optional feature.
Avoid a form, a list of technical questions or an unsolicited daily schedule.

## Choose a home for the records

Ask whether the phone must work while the Mac sleeps. Explain the relevant
tradeoff before connecting an account or uploading data. Changing Google
Tasks from the handset also requires Cloud, even if the Mac stays awake.

- **Yes** — Recommend [VIPA Cloud](cloud/README.md). One owner's Cloudflare
  account stores records, messages, compressed photos and reminders. The
  phone can reach it without the Mac. Check Workers Free and explain limits.
  Never enable billing or upgrade a plan as part of setup.
- **Keep data on the Mac** — Offer the [Mac service](INSTALL.md). The Mac
  must stay awake and online. The phone connects through an HTTPS tunnel.
  Check that this fits their use before installing anything.

Both routes send phone requests and recent context to Dot. Explain
[what leaves the phone](README.md#what-leaves-the-phone), including that
Clear deletes chat messages and photos while preserving saved records and schedules. Voice, Google services, Dot and mobile
data have separate account and usage limits. If the owner wants free use,
check each selected service and pause any step with an uncertain cost.
Summarize the proposed storage location and requested connections. Resolve
any conflict before transferring records or granting access.

## Connect one phone

1. Check for a persistent checkout on the owner's Mac, an existing
   `VIPA_HOME` (default `~/.vipa`), VIPA plugins and tasks in
   [Scheduled](https://chatgpt.com/scheduled). Check custom MCP, OAuth and
   event tasks are available. If you lack local access, give one command at a
   time and verify the non-sensitive result. The owner handles sign-in,
   approvals, private inputs and USB debugging. Never request credentials,
   codes, settings files or private links in chat.
2. Pick **one** path. Follow its checks and recovery steps in order.
   - [New cloud installation](cloud/MIGRATION.md#1-prepare-the-checkout) —
     use the empty installation steps. If already requested, gather voice,
     calendar and routine settings before import. Skip the Mac freeze.
   - [Move an existing Mac installation](cloud/MIGRATION.md) — back up,
     drain pending work, freeze, import and verify before activation.
     Retain existing IDs where possible. Track replacement IDs and preserve
     prompts, times and paused states.
   - [New Mac service](INSTALL.md#1-prepare-the-mac) — run the Mac setup
     with the Dot route. Keep the checkout in place.
   - **Resume or change** — check the paired backend with `./vipa check`.
     If cloud secrets exist but pairing is unfinished, inspect
     `./vipa cloud status` and resume the first unfinished step in the
     cloud guide. Never repeat init or import over existing data.
3. Connect the chosen origin's `/mcp` with OAuth. Follow the
   [inbox instructions](server/DOT.md#required-inbox) during that path.
   Verify one monitoring `vipa.message.received` inbox on the chosen plugin
   and match an actual run to the main Dot. Preserve unrelated tasks.
4. Test the server and Dot, then pair one authorized KYF39 over USB.
   Send **VIPA ping** via Menu → Text and verify **VIPA pong** on the phone.
   Check a second reply with the lid closed. For Cloud, verify a round trip
   away from the Mac's network if the owner has authorized mobile data.

## Personalize in small steps

Offer the other possibilities once the basics work. Explain what each
choice changes and verify it before moving on. For example, “What time
would you like the morning summary?” followed by “Are there times you'd
like to keep quiet?” Ask for exact hours if “during meditation” is unclear.
VIPA uses Japan time and does not detect activities.

| What the owner wants | What to set up and check |
| --- | --- |
| Voice or photos | Text and photos work without voice. Explain that Groq receives audio for transcription. For voice, use the private key input in the chosen guide. Try a spoken schedule question and verify the answer. Use only an owner-chosen photo for a photo test. |
| Today's plan | Offer a daily routine, read-only private calendar feeds, or both. Routine entries appear under Switch. Timed calendar events can alert 30 minutes before they start. Verify each feed is current and check Switch. |
| Tasks | Offer [Cloud read-only access](cloud/README.md#optional-direct-oauth-read-only) or [Mac read-only access](INSTALL.md#optional-google-tasks-in-dot). For adding, renaming, scheduling, completing or deleting by phone or ordinary Dot chat, explain the broader permission and use the [private Cloud script and inbox rule](cloud/TASKS.md). Distinguish a scheduled day, a deadline and a timed VIPA reminder. Verify a fresh task read. Only test writes on an agreed test task. Confirm deletion in the same chat or on the originating phone. |
| Notes about daily life | Meals, sleep, meditation, mood, music and other [observations](server/OBSERVATIONS.md#daily-use) work without a timer. Mention labelled calorie estimates. Check the body screen with Switch twice. Save only real reports the person wants recorded. |
| A reminder or a check-in | Use a phone reminder for one specific time. For recurring questions, follow the steps below. Explain that delivery can be delayed and explicit reminders and replies can still arrive during quiet hours. |
| Private summaries | Offer daily, weekly or monthly [reviews](server/DOT.md#private-local-reviews) separately. Only a substantial weekly change can produce a phone message. Read back the selected review settings. |

For later changes use [Mac options](INSTALL.md#optional-features) or
[Cloud operations](cloud/MIGRATION.md#operations). Edit the active backend.
Preserve unrelated routine entries, quiet periods and integrations.

## Set up only the checks they choose

Describe the four options in everyday terms. Morning can include weather,
today's commitments and a sleep question. Ask for a city only for weather.
The meal check asks about missing breakfast or lunch. A dinner suggestion
needs a recurring pattern in the records. Explain the plant-based default
and check food preferences before enabling it. The evening check asks about mood
and can include one reflection. Explain that already answered or uncertain
questions may stay silent. The example times are suggestions.

Use the [scheduled check templates](server/DOT.md#scheduled-checks) for
each choice. Confirm times and quiet hours together. Prefer a delivery time
outside quiet hours. Save the routine separately from the tasks. Create
only requested missing checks in the main Dot. Edit its matching tasks
in place. Keep paused and completed tasks inactive. Verify each next run,
link the real task IDs and
[sync the full verified list](server/DOT.md#keep-the-phones-wake-times-in-sync).
Confirm `vipa_schedule` agrees and reopen the phone to refresh its plan.
If task visibility is incomplete, reconcile Scheduled with the main Dot’s
activity before syncing. Skip the sync if any active timing is still uncertain.

## Finish or resume

Briefly tell the owner what works, which checks are scheduled in Japan time,
what is still unverified, and how to change it by asking their Dot.
Distinguish a saved timer from a notification actually seen on the handset.
If blocked, name the last verified step and what is needed to continue.
On return, recheck the live state and continue there. Never create a second
inbox, duplicate a timer, erase a phone queue or rotate keys to start over.
