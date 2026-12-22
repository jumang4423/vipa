# VIPA

**A quiet flip phone for a walk outside.**

Use the KYF39's microphone or keypad to ask your Dot about a commitment, check today's schedule or log a meal. VIPA keeps answers short and leaves trivia and competition to regular Dots. These rules apply only to requests from VIPA.

## Set up with a Dot

[Open Dots](https://chatgpt.com/dots) and send this in your language.

```text
Help me set up https://github.com/jumang4423/vipa. Follow SETUP.md and ask me how I want to use it.
```

Your Dot will explain what you can do, help you choose where records live,
and set up the features you want. For example, “I want to leave my Mac at
home, add tasks by voice and hear about my day at eight. Keep breakfast quiet.”
You can start with text alone and come back to the same conversation later.

You'll need a Mac for setup, a KYF39 and a USB data cable. You handle sign-ins
and permissions. If your Dot can't operate the Mac, it can guide you through
the local steps. Keep keys, private calendar links and codes out of chat.

**For the Dot** — Start with [the conversation guide](SETUP.md) for a new
installation, a migration or a change to an existing setup.

## Choose where VIPA runs

- **[VIPA Cloud](cloud/README.md)** keeps the phone working when the Mac sleeps.
  Cloudflare Workers and one SQLite-backed Durable Object hold your records.
  Review the data flows and Free limits, then follow the
  [cloud setup and migration guide](cloud/MIGRATION.md). Connect
  [Google Tasks](cloud/TASKS.md) to create, rename, schedule, complete or
  delete a task by voice or in ordinary Dot chat. Confirm deletion in the same place.
- **[Mac](INSTALL.md)** keeps records on your Mac and uses ngrok. The Mac
  must stay awake and online. The setup instructions below cover this option.

Use one active service and one VIPA inbox at a time. Have your
[main Dot](https://chatgpt.com/dots) create and manage the inbox and recurring
VIPA checks. For Cloud, specify **VIPA Cloud**. Use Scheduled to check the
result. Creating a task in ordinary ChatGPT can send events to a different
conversation. Follow the [Dot setup and recovery steps](server/DOT.md#where-to-schedule-vipa).
VIPA uses Japan time. Each installation belongs to one owner.

## Work on the code

With uv, Node.js 22.19+ and JDK 17, run `./vipa test all` from the repository
root. You can test both backends and the phone interface before connecting any
accounts. The [developer guide](CONTRIBUTING.md) maps the request flow, shared
database schema, tests and Android build.

## Life observations

Use a short message to record sleep, meditation, meals, music, creativity,
mood or time spent on activities. Leave out anything you did not notice.
VIPA keeps the original words and distinguishes estimates from reported
values. Use Switch twice to read the day or ask Dot for a private comparison.
[Observation setup and analysis](server/OBSERVATIONS.md) covers timing, quiet
hours, edits, data protection and rollback.

## Everyday use

Press **Switch** to see today's routine and timed calendar events, including
finished events until midnight in Japan.

### Fast replies

The Mac can answer a few exact read-only questions directly, including
“Today's meals”, “What's on my calendar today?” and “Next appointment”.
It uses logged meals or fresh timed calendar entries. It can also answer
“How many open Google Tasks do I have?” when the configured reader is ready.
Japanese equivalents work too. Ambiguous requests and edits still go to Dot.
`VIPA ping` always tests the full agent path.

The inbox receives the applicable VIPA instructions with each ordinary text
event or reads them through the paired plugin. Keep the phone rules and
notifications scoped to VIPA. The same Dot can use relevant native notes
when available. A familiar reply alone cannot confirm a saved preference.

### Notifications and battery life

New replies and alerts request two 900 ms vibrations with a 250 ms pause.
While VIPA is open, incoming chat notifications have no sound and disappear
after 2.5 seconds. Android notification restrictions and quiet messages
still apply. A synced reminder and its matching chat entry alert only once.

Opening VIPA syncs immediately. When you leave the app it checks for missed
messages and waits for any outstanding reply. Once idle, the phone wakes for
one batch about every 10 minutes, day or night. It can check earlier for a
scheduled Dot run. A late task, weak signal or unavailable service can delay delivery.

Today’s and tomorrow’s plans and synced reminders are saved on the phone.
Calendar alerts fire locally 30 minutes before the start, even offline.
Changes and cancellations take effect after a successful sync.

To change a check, ask your main Dot and follow
[the timing sync instructions](server/DOT.md#keep-the-phones-wake-times-in-sync).
No phone rebuild is needed. The service handles enabled private reviews and
the phone handles offline alerts. Leave those jobs out of Dot schedules.

### What leaves the phone

The phone connects to your chosen backend over HTTPS. The Mac stores SQLite
data under `~/.vipa`. VIPA Cloud stores it in a Durable Object. Voice sends
recordings to Groq for transcription. Dot can receive up to six recent
messages, the current request, attached photos and the VIPA rules. The plugin
can also read records, routines and configured calendars and tasks. Review
[cloud data flows](cloud/README.md#data-and-external-services) or
[Mac privacy and access](INSTALL.md#privacy-and-access) before connecting.

### Phone controls

| Key | Action |
| --- | --- |
| Voice | Start or stop recording. Closing the phone cancels it. Japanese and English are supported. |
| Switch | Cycle through chat, today's plan and body records. |
| Menu | Choose Text, Camera or Library with Up/Down or Prev/Next, then OK. Text starts highlighted. Cancel closes the menu. |
| Clear | Cancel starts highlighted. Press Clear again to select Clear chat. The bottom-right key changes to OK. Press it to confirm and wait for “Chat cleared”. Switch toggles the selection. Cancel or Back closes the dialog. Chat messages and photos are deleted. Saved records and reminders remain. |

The phone fetches the latest 16 messages first. Press Up at the top for older ones. Voice targets 16 kbps and resumes long uploads in 64 KiB parts. Dots may take time to answer. The flower shows elapsed waiting time. Scheduled delivery may be late. Use another channel for emergencies.

### Project map

| Path | Purpose |
| --- | --- |
| [vipa](vipa) | Setup, diagnostics, pairing and testing |
| [app/](app/) | Signed APK, Android source and local WebView interface |
| [server/](server/) | Mac service, MCP definitions and shared SQLite schema |
| [cloud/](cloud/) | Worker, Durable Object, Google Tasks script and migration tools |
| [criteria](server/criteria.md) and [philosophy](server/philosophy.md) | Rules read by the Dot on each VIPA request |
| [INSTALL.md](INSTALL.md) | Setup, maintenance, privacy and troubleshooting |

## Photos

Choose **Menu → Camera** to take a picture or **Menu → Library** to select a saved photo. On the preview, press **Text** to type or **Voice** to dictate in Japanese or English. Press **Stop** to transcribe, or let the recording stop at 45 seconds. Dictation uses the configured Groq service and appends to the draft. Review or edit with **Text**. Press the center key or bottom-right **Send** to send the photo with or without a caption. Bottom-left **Cancel** discards it. Send is unavailable during recording and transcription. Closing the phone while recording discards that take. VIPA keeps the framing, corrects JPEG orientation and strips metadata. It queues one JPEG per send, up to 768 pixels on the long side and 48,000 bytes. A full upload takes about three seconds at 128 kbps before network overhead, caption and retries. Visible chat previews download one at a time, up to 480 pixels and 24,000 JPEG bytes each. Background polls carry IDs only.

From the Mac, run `./vipa photo "/path/to/image.jpg" "Optional caption"` to queue an image for the paired phone. JPEG, PNG and WebP files up to 16 MB and 24 megapixels are supported. The command prints the photo ID. The current thread's compressed JPEG can be retrieved with `./vipa export-photo PHOTO_ID /path/to/new-file.jpg`. Existing files are never overwritten.

For a phone upload, the event request ID is the photo ID. Dot receives the image with the policy through `vipa_criteria`. Later turns can use `photo_id` in recent history with `vipa_photo(request_id=...)`. A photo reply uses `vipa_reply` with text and either `photo_id` or `photo_base64` (up to 100,000 raw base64 characters). Older text-only Dot connections can prefix the reply text with `[[photo:PHOTO_ID]]` or `[[story:PHOTO_ID]]` for a private 9:16 preview. Use a current or earlier phone upload from this thread. The bridge removes the prefix before delivery. For visible lettering, use `[[story-text:PHOTO_ID]]` or `[[story-top:PHOTO_ID]]` followed only by the requested label (up to 200 characters). The Mac backend uses ImageMagick and the local `~/.codex/skills/ig-story/scripts/story.py` helper for lettering. VIPA Cloud renders it with the bundled font. Each edit starts from the original upload. The event includes the latest phone upload ID in the current thread even after the original leaves the six-message history. This does not publish to Instagram. The local Codex route receives the current photo as an image attachment.

The active backend keeps compressed JPEGs alongside message history in SQLite. Clear deletes messages, photos and overlays from the active database. Upgrading removes previously cleared threads too. Hashed request IDs and sequence numbers prevent replay. Diary entries including original reports, tasks, reminders, schedules, reviews, separate Dot history and existing backups are unaffected. This is logical deletion, with no guarantee of physical media erasure. Sending a photo does not publish it or grant permission to publish.

## Handset font

VIPA uses [DotGothic16](https://github.com/google/fonts/tree/main/ofl/dotgothic16) for Android controls and the local WebView. The app bundles the unmodified font and its [SIL Open Font License 1.1](app/src/os/vipa/kiosk/assets/OFL-DotGothic16.txt). No font download is needed. Cloud Story previews still use Misaki Gothic (美咲ゴシック), copyright © 2002–2021 Num Kadoma.
