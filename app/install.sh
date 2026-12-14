#!/bin/bash
set -eu
cd "$(dirname "$0")"
export VIPA_HOME="${VIPA_HOME:-$HOME/.vipa}"
if [ ! -f "$VIPA_HOME/settings.json" ]; then echo 'Run ./vipa setup first.' >&2; exit 1; fi
if ! adb get-state 2>/dev/null | grep -qx device; then echo 'Connect one authorized phone with USB debugging.' >&2; exit 1; fi
apk="${1:-vipa.apk}"
installed=$(adb shell pm path os.vipa.life | tr -d '\r' | sed -n 's/^package://p')
if [[ "$installed" =~ ^/data/app/os.vipa.life-[0-9]+/base.apk$ ]] && adb exec-out cat "$installed" | cmp -s "$apk" -; then
    echo 'Same APK installed. Resuming pairing.'
else
    if adb shell dumpsys window policy | grep -q 'mLidState=0 '; then
        echo 'Open the handset before installing, then run ./vipa pair again.' >&2
        exit 1
    fi
    adb install -r "$apk"
    sleep 1
fi
if adb shell dumpsys window windows | grep mCurrentFocus |grep -q NfpAppInstallDialog; then
    echo "Allow network use for VIPA on the phone to continue."
    deadline=$((SECONDS + 120))
    while adb shell dumpsys window windows |grep mCurrentFocus |grep -q NfpAppInstallDialog; do
        if [ "$SECONDS" -gt "$deadline" ]; then echo "Allow network use on the phone, then retry." >&2; exit 1; fi
        sleep 1
    done
fi
adb shell am force-stop os.vipa.life
"$VIPA_HOME/env/bin/python" - <<'PY'
import subprocess,json,os,shlex
d=json.load(open(os.path.join(os.environ['VIPA_HOME'],'settings.json')))
cmd=shlex.join(['am','broadcast','-n','os.vipa.life/.Pair','--es','base',d['url'],'--es','token',d['phone']])
r=subprocess.run(['adb','shell','sh'],input=cmd+'\nexit\n',capture_output=True,text=True,timeout=20)
if 'result=2' in r.stdout:
    subprocess.run(['adb','shell','am','start','-n','os.vipa.life/.MainActivity'],check=True)
    raise SystemExit("Unsent items belong to the previous pairing. Finish sending there before switching.")
if 'result=1' not in r.stdout:raise SystemExit("Device pairing failed")
PY
adb shell am start -n os.vipa.life/.MainActivity
