#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
umask 077
case "${1:-}" in
    -h|--help) exec ./vipa help;;
esac
export VIPA_HOME="${VIPA_HOME:-$HOME/.vipa}"
if [ "$(uname -s)" != Darwin ]; then echo 'macOSで実行してください。' >&2; exit 1; fi
for tool in uv ngrok; do
    command -v "$tool" >/dev/null || { echo "$tool がありません。INSTALL.md を確認してください。" >&2; exit 1; }
done
ngrok config check >/dev/null
if [ ! -f "$VIPA_HOME/settings.json" ] && [ "$#" -eq 0 ]; then
    echo '使い方 ./vipa setup https://YOUR-DOMAIN [--route dot|codex]' >&2; exit 2
fi
mkdir -p "$VIPA_HOME"
PY="$VIPA_HOME/env/bin/python"
if [ ! -x "$PY" ]; then uv venv --python 3.13 "$VIPA_HOME/env"; fi
uv pip install --python "$PY" -r server/requirements.txt
"$PY" server/setup_vipa.py "$@"
"$PY" server/launch.py --tunnel
"$PY" server/check.py --bootstrap
