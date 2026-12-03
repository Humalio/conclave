#!/usr/bin/env sh
# The full suite (CONTRIBUTING.md).
set -eu
repo=$(CDPATH= cd -- "$(dirname "$0")" && pwd)
cd "$repo/server"
exec npm test
