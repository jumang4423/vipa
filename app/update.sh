#!/bin/bash
set -eu
cd "$(dirname "$0")"
./build.sh
exec ../vipa pair "$PWD/out/vipa.apk"
