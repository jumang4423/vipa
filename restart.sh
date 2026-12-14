#!/bin/bash
set -eu
launchctl kickstart -k gui/$(id -u)/ai.vipa.core
