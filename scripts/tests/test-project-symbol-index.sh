#!/usr/bin/env bash
# scripts/tests/test-project-symbol-index.sh — the suite for bin/project-symbol-index.
#
# The CLI is Python (stdlib sqlite3 + FTS5) and its tests are Python unittest, so this shell
# entry point only hands over to scripts/project-symbol-index.test.py; it exists so `make
# scripts-test`, `scripts/ci-offline.sh` and `bin/test-changed` run the suite like every
# other gate test.
#
# Radar blip 29 (harness quality evaluation): a gate whose passing case was never run is a gate
# that can go dead quietly.
set -uo pipefail

here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
root=$(cd -- "$here/../.." && pwd)

if ! command -v python3 >/dev/null 2>&1; then
	printf 'project-symbol-index: python3 not found — cannot run scripts/project-symbol-index.test.py (skipped, not green)\n' >&2
	exit 1
fi

exec python3 "$root/scripts/project-symbol-index.test.py"
