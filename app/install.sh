#!/bin/bash
set -eu
cd "$(dirname "$0")"
export VIPA_HOME="${VIPA_HOME:-$HOME/.vipa}"
if [ ! -f "$VIPA_HOME/settings.json" ]; then echo '先に ./vipa setup を実行してください。' >&2; exit 1; fi
if ! adb get-state 2>/dev/null | grep -qx device; then echo 'USBデバッグの接続を許可した端末を1台つないでください。' >&2; exit 1; fi
apk="${1:-vipa.apk}"
installed=$(adb shell pm path os.vipa.life | tr -d '\r' | sed -n 's/^package://p')
if [[ "$installed" =~ ^/data/app/os.vipa.life-[0-9]+/base.apk$ ]] && adb exec-out cat "$installed" | cmp -s "$apk" -; then
    echo '同じAPKが入っています。ペアリングを再開します。'
else
    if adb shell dumpsys window policy | grep -q 'mLidState=0 '; then
        echo '端末を開いて ./vipa pair を再実行してください。' >&2
        exit 1
    fi
    adb install -r "$apk"
    sleep 1
fi
if adb shell dumpsys window windows | grep mCurrentFocus |grep -q NfpAppInstallDialog; then
    echo "端末でVIPAの通信を許可してください。"
    deadline=$((SECONDS + 120))
    while adb shell dumpsys window windows |grep mCurrentFocus |grep -q NfpAppInstallDialog; do
        if [ "$SECONDS" -gt "$deadline" ]; then echo "端末で通信を許可してからやり直してください。" >&2; exit 1; fi
        sleep 1
    done
fi
adb shell am force-stop os.vipa.life
"$VIPA_HOME/env/bin/python" - <<'PY'
import subprocess,json,os,shlex
d=json.load(open(os.path.join(os.environ['VIPA_HOME'],'settings.json')))
cmd=shlex.join(['am','broadcast','-n','os.vipa.life/.Pair','--es','base',d['url'],'--es','token',d['phone']])
r=subprocess.run(['adb','shell','sh'],input=cmd+'\nexit\n',capture_output=True,text=True,timeout=20)
if 'result=1' not in r.stdout:raise SystemExit("端末のペアリングに失敗しました。")
PY
adb shell am start -n os.vipa.life/.MainActivity
