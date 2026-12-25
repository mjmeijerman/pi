#!/usr/bin/env bash
# ============================================================================
# test-context-budget-ci.sh — the automatic offline CI entry for the context
# budget gate. Discovered with no workflow edit: it matches the scripts/test-*.sh
# contract scripts/ci-offline.sh globs (Radar blips 29 Harness quality evaluation
# and 26 Context profiling; requirement 26 of specs/areas/context-budget.md).
#
# It runs three offline, deterministic steps under the checkout's own temp dirs:
#   1. node --test scripts/context-budget-ci.test.mjs — the unit cases, including
#      discovery, the measured footprint baseline, a controlled regression and
#      the gate's boundary profiles
#   2. node scripts/context-budget-ci.mjs enforce — the real measured footprint
#      from bin/context-audit prompt-audit against the current baseline; a
#      meaningful regression fails CI and names the measured bytes
#   3. node scripts/context-budget-ci.mjs gate-profiles — scripts/context-budget-gate.sh
#      at the deterministic boss-32k, canary-40k and worker-120k boundaries
#
# No network, no model call, no writes in the checkout, no session/settings/memory
# changes. Exit 0 only when every step passes; 1 names which step failed.
#
# Usage: bash scripts/test-context-budget-ci.sh
# ============================================================================
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CI="$ROOT/scripts/context-budget-ci.mjs"
TESTS="$ROOT/scripts/context-budget-ci.test.mjs"

for f in "$CI" "$TESTS" "$ROOT/scripts/context-budget-gate.sh" "$ROOT/bin/context-audit" "$ROOT/bin/context/prompt-audit.mjs"; do
	[ -f "$f" ] || {
		printf 'context-budget-ci suite: missing %s\n' "$f" >&2
		exit 1
	}
done

failed=0

printf '== context-budget-ci: unit tests\n'
node --test "$TESTS" || failed=1

printf '== context-budget-ci: enforce measured footprint\n'
node "$CI" enforce --root "$ROOT" || failed=1

printf '== context-budget-ci: gate profiles\n'
node "$CI" gate-profiles || failed=1

if [ "$failed" -ne 0 ]; then
	printf 'context-budget-ci suite: FAILED\n' >&2
	exit 1
fi
printf 'context-budget-ci suite: PASS\n'
exit 0
