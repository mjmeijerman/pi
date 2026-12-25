#!/usr/bin/env bash
# The extension prune stays pruned.
#
# Mark-approved removal of ten always-on extensions: their source and tests stay
# gone, the shared notABossMarker helper lives in agent/extensions/lib/not-boss-marker.ts
# and the three remaining importers use it, and the retired audit-due reminder is
# still documented in docs/radar-conformance.md.
#
# Paths this suite pins:
#   agent/extensions/audit-due.ts
#   agent/extensions/chat-backlog.ts
#   agent/extensions/clock-times.ts
#   agent/extensions/context-skill-routing.ts
#   agent/extensions/cost-optimizer.ts
#   agent/extensions/dictation.ts
#   agent/extensions/discord-notify.ts
#   agent/extensions/feedback-flywheel.ts
#   agent/extensions/open-work.ts
#   agent/extensions/session-nudge.ts
#   agent/extensions/__tests__/audit-due.test.ts
#   agent/extensions/__tests__/chat-backlog.test.ts
#   agent/extensions/__tests__/clock-times.test.ts
#   agent/extensions/__tests__/context-skill-routing.test.ts
#   agent/extensions/__tests__/cost-optimizer.test.ts
#   agent/extensions/__tests__/dictation.test.ts
#   agent/extensions/__tests__/discord-notify.test.ts
#   agent/extensions/__tests__/feedback-flywheel.test.ts
#   agent/extensions/__tests__/open-work.test.ts
#   agent/extensions/__tests__/session-nudge.test.ts
#   agent/extensions/__tests__/README.md
#   agent/extensions/context-usage-meter.ts
#   agent/extensions/lib/not-boss-marker.ts
#   agent/extensions/om-autostart.ts
#   agent/extensions/om-memory-budget.ts
#   scripts/retro.mjs
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
PASS_N=0
FAIL_N=0
fail() { FAIL_N=$((FAIL_N + 1)); printf 'FAIL: %s\n' "$1"; }
pass() { PASS_N=$((PASS_N + 1)); printf 'ok   %s\n' "$1"; }

for ext in audit-due chat-backlog clock-times context-skill-routing cost-optimizer dictation discord-notify feedback-flywheel open-work session-nudge; do
	if [ -e "$ROOT/agent/extensions/$ext.ts" ]; then fail "agent/extensions/$ext.ts was pruned but still exists"; else pass "agent/extensions/$ext.ts is gone"; fi
	if [ -e "$ROOT/agent/extensions/__tests__/$ext.test.ts" ]; then fail "agent/extensions/__tests__/$ext.test.ts was pruned but still exists"; else pass "agent/extensions/__tests__/$ext.test.ts is gone"; fi
done

HELPER="$ROOT/agent/extensions/lib/not-boss-marker.ts"
if [ -f "$HELPER" ] && grep -q 'export function notABossMarker' "$HELPER"; then
	pass 'agent/extensions/lib/not-boss-marker.ts exports notABossMarker'
else
	fail 'agent/extensions/lib/not-boss-marker.ts is missing or does not export notABossMarker'
fi
for imp in context-usage-meter om-autostart om-memory-budget; do
	file="$ROOT/agent/extensions/$imp.ts"
	if grep -q 'from "./lib/not-boss-marker.ts"' "$file" && ! grep -q 'from "./discord-notify.ts"' "$file"; then
		pass "agent/extensions/$imp.ts imports the shared helper"
	else
		fail "agent/extensions/$imp.ts does not import ./lib/not-boss-marker.ts"
	fi
done

if grep -q 'audit-due' "$ROOT/docs/radar-conformance.md" && grep -q 'bin/harness-audit' "$ROOT/docs/radar-conformance.md"; then
	pass 'the retired audit reminder is documented in docs/radar-conformance.md'
else
	fail 'docs/radar-conformance.md has no audit reminder'
fi

if grep -q 'export function aggregate' "$ROOT/scripts/retro-lib.mjs" && grep -q 'retro-lib.mjs' "$ROOT/scripts/retro.mjs"; then
	pass 'scripts/retro.mjs uses scripts/retro-lib.mjs'
else
	fail 'retro aggregation was not moved to scripts/retro-lib.mjs'
fi

printf '\ntest-extensions-pruned.sh: %s passed, %s failed\n' "$PASS_N" "$FAIL_N"
[ "$FAIL_N" -eq 0 ]
