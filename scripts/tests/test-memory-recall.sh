#!/usr/bin/env bash
# scripts/tests/test-memory-recall.sh — the recall regression suite for bin/memory-search.
#
# Requirement 28 of specs/areas/context-budget.md: a fixed question set must find earlier
# learned facts and decisions again, with a citation and scope proof on every hit. The suite is
# Python unittest (offline, synthetic temp fixtures only), so this shell entry point hands over
# to scripts/memory-recall.test.py; it exists so `make scripts-test`, `scripts/ci-offline.sh`
# and `bin/test-changed` run the recall regression like every other gate test.
#
# Radar blip 29 (harness quality evaluation): a gate whose passing case was never run is a gate
# that can go dead quietly.
set -uo pipefail

here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
root=$(cd -- "$here/../.." && pwd)

if ! command -v python3 >/dev/null 2>&1; then
	printf 'memory-recall: python3 not found — cannot run scripts/memory-recall.test.py (skipped, not green)\n' >&2
	exit 1
fi

exec python3 "$root/scripts/memory-recall.test.py"
