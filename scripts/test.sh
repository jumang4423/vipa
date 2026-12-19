#!/bin/bash
# Run from a checkout, without an installation, paired handset or live service.
set -euo pipefail
cd "$(dirname "$0")/.."
suite=${1:-server}
case "$suite" in
  all|server|cloud|app) ;;
  *) echo 'Usage: ./vipa test [server|cloud|app|all]' >&2; exit 2 ;;
esac

work=$(mktemp -d "${TMPDIR:-/tmp}/vipa-tests.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
export VIPA_HOME="$work/home" PYTHONDONTWRITEBYTECODE=1
mkdir "$VIPA_HOME"

# Keep test packages out of the environment used by the login service.
if [ "$suite" != app ]; then
  export VIPA_PYTHON="$work/env/bin/python"
  uv venv --quiet --python 3.13 "$work/env"
  uv pip install --quiet --python "$VIPA_PYTHON" -r server/requirements-test.txt
fi

if [[ "$suite" = server || "$suite" = all ]]; then
  "$VIPA_PYTHON" -m pytest -q server
fi
if [[ "$suite" = app || "$suite" = all ]]; then
  node app/test_inbox.js
  for src in app/test/*Test.java; do
    name=$(basename "$src" Test.java)
    javac --release 8 -d "$work" "app/src/os/vipa/kiosk/$name.java" "$src"
    java -ea -cp "$work" "os.vipa.life.${name}Test"
    echo "${name}Test passed"
  done
fi
if [[ "$suite" = cloud || "$suite" = all ]]; then
  if [ ! -d cloud/node_modules ]; then npm --prefix cloud ci --no-fund --no-audit; fi
  "$VIPA_PYTHON" -m pytest -q cloud/test_admin.py
  npm --prefix cloud test
fi
