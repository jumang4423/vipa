# VIPA

**外を歩くとき、目の前のことに戻れるように。**

VIPAは、折りたたみ携帯のKYF39から自分のDotに用事を頼むためのアプリです。声やテンキーで予定を確かめたり、食事を記録したりできます。仕事や約束に必要なことは短く返し、雑学や順位の話は普段のDotsに残します。この方針はVIPA経由のやりとりにだけ適用します。

## Dotsにセットアップを頼む

[Dotsを開いて](https://chatgpt.com/dots)、次の文をそのまま送ってください。まず文字でのやりとりを確認します。音声やカレンダー、定期通知は後から追加できます。

```text
https://github.com/jumang4423/vipa を自分のMacとUSB接続したKYF39にセットアップして。
README.md と INSTALL.md を読み、既存の設定・記録を保護して、実行できる作業は自分で進めて。
server/DOT.md の受信タスクを1つだけ設定し、VIPA ping → VIPA pong が端末に届くまで確認して。
秘密情報はチャットに出さず、本人のログイン・承認・端末操作が必要なときだけ案内して。
Macを操作できない場合は、手元で実行するコマンドを一段階ずつ案内して。
```

### 用意するもの

- インターネットに接続し、ログインしたままスリープさせずに使えるMac
- USBデバッグを有効にしたKYF39とデータ通信対応のUSBケーブル
- 固定のHTTPSドメインを使えるngrokアカウント
- OAuth認証のカスタムMCPサーバーと、イベントで起動するタスクを利用できるDot

動作確認済みの端末はAndroid 5.1.1のKYF39です。時刻は日本時間です。DotがMacやUSB機器に直接アクセスできない場合、端末の設定は本人が案内に沿って行います。

## 自分で導入する

[詳しい導入手順とトラブル対処](INSTALL.md)に従って、Git、uv、ngrok、adbを準備します。次の例のドメインは自分のものに置き換えてください。

```sh
git clone https://github.com/jumang4423/vipa.git
cd vipa
./vipa doctor
./vipa setup https://YOUR-DOMAIN.ngrok-free.dev
```

1. [ChatGPTのプラグイン](https://chatgpt.com/plugins)に、表示されたMCPのURLをOAuthで登録します。認証画面を開いたままMacで `./vipa approve` を実行し、確認コードを入力してから画面の「続ける」を選びます。
2. [受信タスク](server/DOT.md)を1件だけ作成し、[タスク一覧](https://chatgpt.com/scheduled)で「Monitoring」と表示されることを確認します。
3. USB接続を許可したKYF39を1台だけつなぎます。端末を開いたまま `./vipa check`、`./vipa pair` の順に実行し、端末で通信を許可します。
4. 端末の「Text」から **VIPA ping** を送り、**VIPA pong** が返れば完了です。Macからも `./vipa ping` でサーバーとDotの往復を確認できます。
5. 音声やカレンダーを使う場合はMacで `./vipa options` を実行します。

## 端末の使い方

| キー | 操作 |
| --- | --- |
| Voice | 録音を開始・停止。録音中に端末を閉じると取り消し。日本語と英語に対応。 |
| Switch | 会話、今日の予定、身体の記録を順に切り替え。 |
| Text | テンキーで文字を入力。 |
| Clear | 確認後に今の会話を区切る。過去の履歴、身体の記録、予約した通知は残る。 |

起動時は直近16件を表示します。先頭で上キーを押すと古い履歴を読み込めます。音声は16kbpsを目標に圧縮し、長い録音は64KiB単位で送信を再開できます。回る花の横に表示するのは、通信を含む返信の待ち時間です。通知が遅れる場合があるため、緊急連絡には別の手段を使ってください。

## データの流れ

端末はngrok経由でMacの専用サーバーとHTTPSで通信します。記録はMacの `~/.vipa/data/life.sqlite` に保存されます。Dotには今回の発話と直近最大6件の会話が届きます。音声入力ではGroqが録音を文字に起こします。接続前に[共有する情報とアクセス範囲](INSTALL.md#privacy)を確認してください。

## ファイル案内

| 場所 | 内容 |
| --- | --- |
| [vipa](vipa) | 導入、診断、ペアリング、動作確認 |
| [app/](app/) | 署名済みAPK、Androidアプリ、画面表示 |
| [server/](server/) | Macのサーバー、MCP、保存処理、テスト |
| [判断基準](server/criteria.md)と[設計思想](server/philosophy.md) | DotがVIPAの依頼ごとに読む原文 |
| [INSTALL.md](INSTALL.md) | 導入、保守、プライバシー、問題の切り分け |
