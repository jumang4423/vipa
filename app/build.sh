#!/bin/bash
set -eu
umask 077
VIPA_HOME="${VIPA_HOME:-$HOME/.vipa}"
cd "$(dirname "$0")"
SDK="${ANDROID_HOME:-$HOME/Library/Android/sdk}"
BT="$SDK/build-tools/34.0.0"
AJ="$SDK/platforms/android-34/android.jar"
mkdir -p build out
B=$(mktemp -d build/v2.XXXXXX)
trap 'rm -rf "$B"' EXIT
mkdir "$B/classes" "$B/dex"
cp -R src/os/vipa/kiosk/assets "$B/assets"
"$VIPA_HOME/env/bin/python" - "$B/assets" <<'PY'
import sys,ssl,certifi,re
from pathlib import Path
roots=re.split(r'(?=^# Issuer:)',Path(certifi.where()).read_text(),flags=re.M)
chosen=[r for r in roots if any(name in r.splitlines()[0] for name in ('ISRG Root','Root YE','Root YR'))]
assert chosen
Path(sys.argv[1]+'/roots.pem').write_text(''.join(re.search('-----BEGIN CERTIFICATE-----.*?-----END CERTIFICATE-----',r,re.S)[0]+'\n' for r in chosen))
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
if [ ! -f "$KS" ];then
    umask 077
    openssl rand -hex 32 > "$PASS"
    keytool -genkeypair -keystore "$KS" -alias vipa -storepass:file "$PASS" -keypass:file "$PASS" -keyalg RSA -keysize 3072 -validity 10000 -dname CN=VIPA
fi
"$BT/apksigner" sign --ks "$KS" --ks-pass file:"$PASS" --out out/vipa.apk "$B/aligned.apk"
"$BT/apksigner" verify out/vipa.apk
