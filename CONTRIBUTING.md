# Working on VIPA

## Run the tests

From a fresh checkout with [uv](https://docs.astral.sh/uv/), Node.js 22.19+
with npm, and JDK 17, run the following command in the repository root.

```sh
./vipa test all
```

The runner creates a temporary Python 3.13 environment and a blank
`VIPA_HOME`. It installs the locked npm dependencies if `cloud/node_modules`
is missing. After a lockfile change, run `npm --prefix cloud ci` first.
Dependency downloads need internet access. The tests use synthetic data
and local services. No login, phone, Android SDK or deployment is required.

| Command | Coverage |
| --- | --- |
| `./vipa test` | Mac HTTP service, SQLite, MCP, scheduling and records |
| `./vipa test app` | WebView scripts in page order, key movement and polling delays |
| `./vipa test cloud` | Migration, pairing, Apps Script, Worker and a local deployment bundle |

Use `./vipa help` to inspect commands. `./vipa ping` sends a real message.
A live setup belongs in a separate, private directory outside the checkout.
Never put calendar URLs, credentials, pairing codes, signing keys or real
exports into examples, fixtures or issues.

## Follow a phone request

1. [MainActivity](app/src/os/vipa/kiosk/MainActivity.java) handles the keypad
   and hosts the [WebView](app/src/os/vipa/kiosk/assets/index.html).
   The app bundles classic scripts for Android 5.1. Preserve the global
   callbacks used by Java. [Outbox](app/src/os/vipa/kiosk/Outbox.java)
   retries the same request ID after a network interruption.
2. The [Worker](cloud/src/worker.js) or [Mac service](server/main.py)
   authenticates the handset. [Cloud voice](cloud/src/voice.js) and
   [Mac voice](server/speech.py) turn audio into the same input as text.
   Exact local reads can finish immediately. Other messages wait for Dot.
3. [Cloud jobs](cloud/src/jobs.js) or [Mac jobs](server/jobs.py) dispatch
   the request. The [inbox instructions](server/DOT.md) tell Dot how to
   handle a signed event. Keep writes tied to the current request and
   its policy receipt. Replaying a request must never duplicate the write.
4. The phone reads the result through the foreground inbox or
   [SyncService](app/src/os/vipa/kiosk/SyncService.java). The server sets
   the next idle check. [PollTiming](app/src/os/vipa/kiosk/PollTiming.java)
   handles the fallback, pending replies and retries.

## Change a shared contract

| Change | Start here |
| --- | --- |
| MCP inputs | [Models](server/tool_models.py) and [schema export](server/tool_schema.py). The [Worker build](cloud/scripts/generate.js) adds the cloud-only [Google Tasks tool](cloud/src/task-tool.js). |
| Storage | [Shared tables](server/schema.sql) and [Worker extensions](cloud/src/extensions.sql). Preserve existing installations. |
| Migration | The [transfer format](cloud/src/transfer.json) lists permitted columns, state and files. Column order matters. Test both exports and restores before changing it. |
| Notification timing | Compare [Mac](server/sync.py) and [cloud](cloud/src/sync.js). Keep local calendar alerts separate from inbox checks. |

Edit sources, then regenerate with the tests. Leave generated validators,
fonts, temporary builds and service state out of Git. Editing a template
does not change an existing Dot inbox or Google script.

## Build the handset app

Use JDK 17, Android SDK Platform 34 and Build Tools 34.0.0. Set
`ANDROID_HOME` if the SDK is outside `~/Library/Android/sdk`.
`./app/build.sh` writes `app/out/vipa.apk` without installing it. It uses
the selected installation's signing key, creating one on first build.
For an isolated build, use an empty private directory.

```sh
VIPA_HOME="$(mktemp -d)" ./app/build.sh
```

Keep the signing key and password together for any app you install.
An APK signed with a new key cannot update the bundled release in place.
Do not uninstall over unsent messages. Keep `app/vipa.apk` for releases
signed with the existing release key. See [phone setup](INSTALL.md#4-pair-and-test-the-phone)
and [cloud pairing](cloud/MIGRATION.md#5-activate-and-pair) for live checks.
