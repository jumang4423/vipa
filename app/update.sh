#!/bin/bash
set -eu
cd "$(dirname "$0")"
./build.sh
./install.sh out/vipa.apk
