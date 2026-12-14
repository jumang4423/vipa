# VIPA

**KYF39を、外を歩くための静かな電話に。** 音声かテンキーでDotに用事を頼み、予定や食事を確認できます。必要な判断は短く返し、雑学や順位争いは普段のDotsに残します。この方針はVIPA経由の会話だけに適用します。

## Dotsにセットアップを頼む

[Dotsを開いて](https://chatgpt.com/dots)、次の文をそのまま送ってください。新規導入の初期状態はテキストのみです。音声、カレンダー、定期通知は後から追加できます。

```text
https://github.com/jumang4423/vipa を自分のMacとUSB接続したKYF39にセットアップして。
README.md と INSTALL.md を読み、既存の設定・記録を保護して、実行できる作業は自分で進めて。
server/DOT.md の受信タスクを1つだけ作り、VIPA ping → VIPA pong が端末に届くまで確認して。
秘密情報はチャットに出さず、本人のログイン・承認・端末操作が必要なときだけ案内して。
Macを操作できない場合は、ローカルで実行するコマンドを一段階ずつ案内して。
```

**必要なもの** は、起動中でログイン済みのMac、USBデバッグが使えるKYF39、固定HTTPSドメインのあるngrokアカウント、カスタムOAuth MCPとイベント実行に対応したDotです。動作確認はAndroid 5.1.1、時刻は日本時間です。MacやUSBへのアクセスがないクラウド上のDot単体では端末の設定はできません。

## Set up with a Dot

Give your Dot this repository and ask it to follow [INSTALL.md](INSTALL.md) on your Mac. It includes the commands, approval steps, recovery instructions and checks. The event task is in [server/DOT.md](server/DOT.md). You need a Mac that stays awake, a USB debugging capable KYF39, your own stable ngrok HTTPS origin and a Dot with custom OAuth MCP and event tasks. A Dot without local access can guide you through the Mac steps.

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

### What leaves the phone

The app connects over HTTPS through ngrok to a single-owner Mac service. The Mac stores records in SQLite under `~/.vipa`. Dot receives the current message and up to six recent messages. Voice sends recordings to Groq for transcription. The plugin can read body records, routines and configured calendar and task data. Review [privacy and access](INSTALL.md#privacy-and-access) before connecting.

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
