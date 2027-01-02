#!/bin/sh
# Runs the suites against a folder from build.sh: ./test.sh OUT. Needs Python 3.
set -eu
out=$(cd "$1" && pwd)
cd "$(dirname "$0")"
for suite in sourcefed/tests/*.py; do python3 -u "$suite" "$out"; done
