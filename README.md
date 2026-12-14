# VIPA

**A quiet flip phone for a walk outside.**

Use the KYF39's microphone or keypad to ask your Dot about a commitment, check today's schedule or log a meal. VIPA keeps answers short and leaves trivia and competition to regular Dots. These rules apply only to requests from VIPA.

## Set up with a Dot

[Open Dots](https://chatgpt.com/dots) and paste this request. Start with text messages. You can add voice, calendars and scheduled check-ins later.

```text
Set up https://github.com/jumang4423/vipa on my Mac and the KYF39 connected over USB.
Read README.md and INSTALL.md. Preserve existing settings and records.
Complete the steps you can perform locally. Keep secrets out of chat.
Guide me through sign-in, approvals and any steps that require the handset.
Ensure there is exactly one VIPA inbox task as described in server/DOT.md.
Verify that sending VIPA ping from the phone returns VIPA pong on the phone.
If you cannot access my Mac, walk me through the local commands one step at a time.
```

### Requirements

- A Mac that stays awake with your account signed in
- A KYF39 with USB debugging enabled and a USB data cable
- An ngrok account with a stable HTTPS domain
- A Dot that supports custom MCP servers with OAuth and event-triggered tasks

VIPA was tested on Android 5.1.1 and uses Japan time. See [the installation guide](INSTALL.md) for setup, recovery and troubleshooting.

### Quick start

Install Git, uv, ngrok and Android platform tools. Sign in to ngrok locally. Run these commands on the Mac that will host VIPA. Replace the example origin with your own.

```sh
git clone https://github.com/jumang4423/vipa.git
cd vipa
./vipa doctor
./vipa setup https://YOUR-DOMAIN.ngrok-free.dev
```

1. Add the printed MCP URL in [ChatGPT Plugins](https://chatgpt.com/plugins) with OAuth. Run `./vipa approve` on your Mac while the pairing page is open. Enter its code locally and choose Continue.
2. Create the [VIPA inbox task](server/DOT.md) once. Confirm it is monitoring in [Scheduled](https://chatgpt.com/scheduled).
3. Connect one authorized KYF39. Run `./vipa check`, then `./vipa pair`. Allow network use on the handset.
4. Send **VIPA ping** from Text on the phone. Expect **VIPA pong**. The separate `./vipa ping` command tests the server and Dot without using the handset keyboard.
5. Optionally run `./vipa options` privately on the Mac to enable voice or calendars. Use [INSTALL.md](INSTALL.md) for daily routines and reminders.

### Fast replies

The Mac can answer a few exact read-only questions directly, including
“Today's meals”, “What's on my calendar today?” and “Next appointment”.
It uses logged meals or fresh timed calendar entries. It can also answer
“How many open Google Tasks do I have?” when the configured reader is ready.
Japanese equivalents work too. Ambiguous requests and edits still go to Dot.
`VIPA ping` always tests the full agent path.

On Dot requests, the inbox receives the full VIPA rules with the event.
Only the VIPA inbox needs the updated [task instructions](server/DOT.md).
Regular Dot conversations and shared memory stay separate.

### Notifications and battery life

Opening VIPA syncs immediately. When you leave the app it checks for missed
messages and waits for any outstanding reply. Once idle, the phone wakes for
one batch about every 30 minutes, day or night. It can check earlier for a
scheduled Dot run. A late task, weak signal or sleeping Mac can delay delivery.

Today’s and tomorrow’s plans and synced reminders are saved on the phone.
Calendar alerts fire locally 30 minutes before the start, even offline.
Changes and cancellations take effect after a successful sync.

To change a check, edit Scheduled or ask your Dot. Follow
[the timing sync instructions](server/DOT.md#keep-the-phones-wake-times-in-sync).
No phone rebuild is needed. Direct edits may take until a subsequent check to
reach the Mac.

### What leaves the phone

The app connects over HTTPS through ngrok to a single-owner Mac service. The Mac stores records in SQLite under `~/.vipa`. A lookup answered on the Mac does not start a Dot run. Later Dot turns can include it in the six most recent messages. The event also carries the VIPA policy. Voice sends recordings to Groq for transcription. The plugin can read body records, routines and configured calendar and task data. Review [privacy and access](INSTALL.md#privacy-and-access) before connecting.

### Phone controls

| Key | Action |
| --- | --- |
| Voice | Start or stop recording. Closing the phone cancels it. Japanese and English are supported. |
| Switch | Cycle through chat, today's plan and body records. |
| Text | Type with the handset keyboard. |
| Clear | Close the current thread. Saved records, prior history and reminders remain. |

The phone fetches the latest 16 messages first. Press Up at the top for older ones. Voice targets 16 kbps and resumes long uploads in 64 KiB parts. Dots may take time to answer. The flower shows elapsed waiting time. Scheduled delivery may be late. Use another channel for emergencies.

### Project map

| Path | Purpose |
| --- | --- |
| [vipa](vipa) | Setup, diagnostics, pairing and testing |
| [app/](app/) | Signed APK, Android source and local WebView interface |
| [server/](server/) | Mac service, MCP, storage and tests |
| [criteria](server/criteria.md) and [philosophy](server/philosophy.md) | Rules read by the Dot on each VIPA request |
| [INSTALL.md](INSTALL.md) | Setup, maintenance, privacy and troubleshooting |
