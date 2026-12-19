#!/bin/bash
set -euo pipefail
umask 077
VIPA_HOME="${VIPA_HOME:-$HOME/.vipa}"
cd "$(dirname "$0")"
SDK="${ANDROID_HOME:-$HOME/Library/Android/sdk}"
BT="$SDK/build-tools/34.0.0"
AJ="$SDK/platforms/android-34/android.jar"
if [ ! -x "$BT/apksigner" ] || [ ! -f "$AJ" ]; then
    echo "Install Android SDK Platform 34 and Build Tools 34.0.0. Check ANDROID_HOME." >&2
    exit 1
fi
mkdir -p build out
B=$(mktemp -d build/v2.XXXXXX)
trap 'rm -rf "$B"' EXIT
mkdir "$B/classes" "$B/dex"
cp -R src/os/vipa/kiosk/assets "$B/assets"
PYTHON="${VIPA_PYTHON:-$VIPA_HOME/env/bin/python}"
if [ ! -x "$PYTHON" ]; then
    PYTHON="$B/env/bin/python"
    uv venv --quiet --python 3.13 "$B/env"
    uv pip install --quiet --python "$PYTHON" -r ../server/requirements.txt
fi
"$PYTHON" - "$B/assets" <<'PY'
import certifi, re, sys
from pathlib import Path

# Keep the ngrok chain and support Cloudflare's Let's Encrypt and Google issuers.
# GTS Root R2 is email-only in Mozilla's root program (bug 2020137).
required = {"ISRG Root X1", "ISRG Root X2", "GTS Root R1", "GTS Root R4"}
allowed = required | {"GTS Root R3", "Root YE", "Root YR"}
chosen = {}
for block in re.split(r"(?=^# Issuer:)", Path(certifi.where()).read_text(), flags=re.M):
    label = re.search(r'^# Label: "([^"]+)"', block, re.M)
    if label and label[1] in allowed:
        chosen[label[1]] = re.search(r"-----BEGIN CERTIFICATE-----.*?-----END CERTIFICATE-----", block, re.S)[0]
if missing := required - chosen.keys():
    raise SystemExit("Missing TLS roots in certifi: " + ", ".join(sorted(missing)))
(Path(sys.argv[1]) / "roots.pem").write_text("".join(pem + "\n" for pem in chosen.values()))
PY
mkdir "$B/generated"
"$BT/aapt2" compile --dir res -o "$B/res.zip"
"$BT/aapt2" link -o "$B/unsigned.apk" -I "$AJ" --manifest AndroidManifest.xml -A "$B/assets" --min-sdk-version 21 --target-sdk-version 22 --java "$B/generated" "$B/res.zip"
javac --release 8 -cp "$AJ" -d "$B/classes" src/os/vipa/kiosk/*.java "$B/generated/os/vipa/life/R.java"
"$BT/d8" --min-api 21 --lib "$AJ" --output "$B/dex" $(find "$B/classes" -name '*.class')
zip -q -j "$B/unsigned.apk" "$B/dex/classes.dex"
"$BT/zipalign" -f -p 4 "$B/unsigned.apk" "$B/aligned.apk"
KS="$VIPA_HOME/signing.jks"
PASS="$VIPA_HOME/signing.pass"
if [[ ( -f "$KS" && ! -f "$PASS" ) || ( -f "$PASS" && ! -f "$KS" ) ]]; then
    echo "Restore both signing.jks and signing.pass before building." >&2
    exit 1
fi
if [ ! -f "$KS" ]; then
    mkdir -p "$VIPA_HOME"
    openssl rand -hex 32 > "$PASS"
    keytool -genkeypair -keystore "$KS" -alias vipa -storepass:file "$PASS" -keypass:file "$PASS" -keyalg RSA -keysize 3072 -validity 10000 -dname CN=VIPA
fi
"$BT/apksigner" sign --ks "$KS" --ks-pass file:"$PASS" --out out/vipa.apk "$B/aligned.apk"
"$BT/apksigner" verify out/vipa.apk
