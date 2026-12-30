#!/usr/bin/env bash
# Offline regression suite for the Jev statistics in `bin/stats.mjs`: per-space + legacy decisions
# within the window without double counting, three separate units (Jev calls, decision rows, spawn
# attempts), the override denominator, and unknown costs that stay unknown.
#
# What is pinned, on a synthetic tree under $WORK only:
#   a. a row in a per-space decisions.jsonl and a row in legacy state/decisions.jsonl are both
#      counted inside the window; a row outside the window and an unreadable line are visible;
#   b. an exact duplicate row in two sources counts once and the duplicate count is visible;
#   c. real Jev usage calls (including loose calls with empty/null context) are counted as calls,
#      separate from decisions.total and spawn_attempts; a local-run usage row is not a Jev call;
#   d. the override summary uses spawn attempts as denominator (not all decision rows), counts a
#      legacy spawn-wide flag on several rows of one attempt once, keeps unlinked override rows
#      visible, and names the denominator in the text;
#   e. a Jev usage row without tokens/cost yields null/unknown jury cost, never 0;
#   f. the existing test-stats-space-paths.sh and test-stats-cost.sh stay green (they are not
#      modified; this suite only supplies the new cases).
#
# No network, nothing written outside $WORK, no real state/ logs read or modified.
set -uo pipefail
unset AGENT_SLUG

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
STATS=${PI_STATS:-$ROOT/bin/stats.mjs}
[ -f "$STATS" ] || {
	printf 'FATAL: %s is not a file\n' "$STATS" >&2
	exit 1
}
command -v node >/dev/null 2>&1 || {
	printf 'FATAL: node is not on PATH\n' >&2
	exit 1
}

WORK="$(mktemp -d)"
trap 'rm -rf -- "$WORK"' EXIT
export PI_BOSS_ROOT="$WORK/root"
unset PI_MASTER_ROOT

FAIL=0
pass() { printf 'ok   %s\n' "$1"; }
fail() {
	printf 'FAIL %s\n' "$1"
	[ -n "${2:-}" ] && printf '     %s\n' "$2"
	FAIL=1
}

stats_json() { node "$STATS" --json --since 2h 2>&1; }
# jget <json> <path> — dotted path through objects/arrays; prints "" for null/undefined.
jget() {
	node -e 'const o=JSON.parse(process.argv[1]);let v=o;for(const k of process.argv[2].split(".")){v=v==null?v:v[k]}process.stdout.write(v===undefined||v===null?"":String(v))' "$1" "$2"
}
# jraw <json> <path> — JSON encoding (so null prints as "null" and 0 as "0").
jraw() {
	node -e 'const o=JSON.parse(process.argv[1]);let v=o;for(const k of process.argv[2].split(".")){v=v==null?v:v[k]}process.stdout.write(JSON.stringify(v===undefined?null:v))' "$1" "$2"
}

mkdir -p "$WORK/root/state/spaces/alpha/state" "$WORK/root/state/spaces/alpha/reports"
printf '# w1\n\n**Mission:** fixture\n' >"$WORK/root/state/spaces/alpha/reports/w1.md"

node - "$PI_BOSS_ROOT" <<'NODE'
const fs = require("fs");
const path = require("path");
const root = process.argv[2];
const now = Date.now();
const inside = new Date(now - 30 * 60 * 1000).toISOString();
const outside = new Date(now - 5 * 3600 * 1000).toISOString();

const row = (o) => JSON.stringify(o);
const legacy = [];
const alpha = [];

// L1: legacy route row inside the window, with jev answered (not legacy-shaped).
legacy.push(row({ timestamp: inside, command: "route", task: "t", decision: "remote", reason: "r", overridden: false, slug: "w-alpha", jev: "remote" }));
// L2/A1: exact same row in legacy and per-space: a replay, must count once.
const dup = row({ timestamp: inside, command: "thinking", task: "t", decision: "high", reason: "r", overridden: false, slug: "w1", jev: "high" });
legacy.push(dup);
alpha.push(dup);
// L3: legacy row outside the window, must not count.
legacy.push(row({ timestamp: outside, command: "mode", task: "t", decision: "sandboxed", reason: "r", overridden: false, slug: "w-out", jev: "sandboxed" }));
// L4-L6: legacy spawn-wide override flag on three rows of one spawn attempt (no `jev` field).
for (const [command, decision] of [["mode", "sandboxed"], ["route", "local"], ["thinking", "medium"]]) {
	legacy.push(row({ timestamp: inside, command, task: "t", decision, reason: "override", overridden: true, slug: "w-legacy" }));
}
// L7: refused spawn attempt without a slug (still a mode decision row).
legacy.push(row({ timestamp: inside, command: "mode", task: "t", decision: "sandboxed", reason: "r", overridden: false, slug: "", jev: "sandboxed" }));
// L8: another mode row for a clean spawn attempt.
legacy.push(row({ timestamp: inside, command: "mode", task: "t", decision: "sandboxed", reason: "r", overridden: false, slug: "w-ok", jev: "sandboxed" }));
// L9: legacy override row not linkable to any spawn attempt (no slug, no mode row).
legacy.push(row({ timestamp: inside, command: "route", task: "t", decision: "remote", reason: "override", overridden: true, slug: "" }));
// A2: per-space mode row inside the window.
alpha.push(row({ timestamp: inside, command: "mode", task: "t", decision: "bare", reason: "r", overridden: false, slug: "w-alpha", jev: "bare" }));
// A malformed line is counted, not silently dropped.
alpha.push("{not json");

fs.writeFileSync(path.join(root, "state", "decisions.jsonl"), legacy.join("\n") + "\n");
fs.writeFileSync(path.join(root, "state", "spaces", "alpha", "state", "decisions.jsonl"), alpha.join("\n") + "\n");

const usage = [
	// U1: Jev spawn-plan call, no tokens/cost (jury cost must stay unknown) — tied to report w1.
	{ ts: inside, kind: "jev", command: "plan", model: "jev-1.14.0", latency_ms: 100, ok: true, error: null, context: "spawn:w1" },
	// U2: loose Jev call with null context.
	{ ts: inside, kind: "jev", command: "route", model: "jev-1.14.0", latency_ms: 200, ok: true, error: null, context: null },
	// U3: loose Jev call with empty context, failed.
	{ ts: inside, kind: "jev", command: "plan", model: "jev-1.14.0", latency_ms: 300, ok: false, error: "timeout", context: "" },
	// U4: local-run row, not a Jev call.
	{ ts: inside, kind: "local-run", command: "run", model: "test-model", latency_ms: 50, ok: true, error: null, context: null },
	// U5: Jev row outside the window.
	{ ts: outside, kind: "jev", command: "plan", model: "jev-1.14.0", latency_ms: 400, ok: true, error: null, context: "spawn:old" },
];
fs.writeFileSync(path.join(root, "state", "usage.jsonl"), usage.map(row).join("\n") + "\n");
NODE

out="$(stats_json)"
if [ -z "$out" ] || ! node -e 'JSON.parse(process.argv[1])' "$out" 2>/dev/null; then
	printf 'FATAL: stats --json did not print JSON: %s\n' "${out:0:200}" >&2
	exit 1
fi

# Case a: per-space and legacy both counted in-window; outside window and unreadable visible.
[ "$(jget "$out" decisions.total)" = 9 ] && pass 'per-space and legacy decision rows are combined inside the window' ||
	fail 'per-space and legacy decision rows are combined inside the window' "decisions.total=$(jget "$out" decisions.total), want 9"
[ "$(jget "$out" decisions.by_command.route)" = 3 ] && pass 'legacy route rows are counted' ||
	fail 'legacy route rows are counted' "by_command.route=$(jget "$out" decisions.by_command.route), want 3"
[ "$(jget "$out" decisions.mode.bare)" = 1 ] && pass 'a per-space mode row is counted' ||
	fail 'a per-space mode row is counted' "mode.bare=$(jget "$out" decisions.mode.bare), want 1"
[ "$(jget "$out" decisions.thinking.medium)" = 1 ] && pass 'a legacy thinking row is counted' ||
	fail 'a legacy thinking row is counted' "thinking.medium=$(jget "$out" decisions.thinking.medium), want 1"
[ "$(jget "$out" decisions.outside_window)" = 1 ] && pass 'a row outside the window is not counted' ||
	fail 'a row outside the window is not counted' "outside_window=$(jget "$out" decisions.outside_window), want 1"
[ "$(jget "$out" decisions.unreadable)" = 1 ] && pass 'an unreadable line in a per-space file is counted' ||
	fail 'an unreadable line in a per-space file is counted' "unreadable=$(jget "$out" decisions.unreadable), want 1"

# Case b: exact duplicate across sources counted once and visible.
[ "$(jget "$out" decisions.duplicates)" = 1 ] && pass 'an exact duplicate across legacy and per-space is counted once' ||
	fail 'an exact duplicate across legacy and per-space is counted once' "duplicates=$(jget "$out" decisions.duplicates), want 1"
[ "$(jget "$out" decisions.total)" = 9 ] && pass 'the duplicate does not inflate the total' ||
	fail 'the duplicate does not inflate the total' "decisions.total=$(jget "$out" decisions.total), want 9"

# Case c: three units kept apart.
[ "$(jget "$out" local_model.jev_calls)" = 3 ] && pass 'all in-window Jev usage rows count as calls, loose ones included' ||
	fail 'all in-window Jev usage rows count as calls, loose ones included' "jev_calls=$(jget "$out" local_model.jev_calls), want 3"
[ "$(jget "$out" local_model.jev_failed)" = 1 ] && pass 'a failed loose Jev call is counted as failed' ||
	fail 'a failed loose Jev call is counted as failed' "jev_failed=$(jget "$out" local_model.jev_failed), want 1"
[ "$(jget "$out" local_model.jev_loose_calls)" = 2 ] && pass 'loose Jev calls (no spawn context) are counted separately' ||
	fail 'loose Jev calls (no spawn context) are counted separately' "jev_loose_calls=$(jget "$out" local_model.jev_loose_calls), want 2"
[ "$(jget "$out" local_model.jev_spawn_calls)" = 1 ] && pass 'spawn-plan Jev calls are counted separately' ||
	fail 'spawn-plan Jev calls are counted separately' "jev_spawn_calls=$(jget "$out" local_model.jev_spawn_calls), want 1"
[ "$(jget "$out" local_run.invocations)" = 1 ] && pass 'a local-run usage row is a run, not a Jev call' ||
	fail 'a local-run usage row is a run, not a Jev call' "local_run.invocations=$(jget "$out" local_run.invocations), want 1"
[ "$(jget "$out" usage.rows)" = 4 ] && pass 'an out-of-window usage row is outside the count' ||
	fail 'an out-of-window usage row is outside the count' "usage.rows=$(jget "$out" usage.rows), want 4"

# Case d: spawn attempts and override denominator.
[ "$(jget "$out" decisions.spawn_attempts)" = 4 ] && pass 'spawn attempts are one per mode decision row, refused without slug included' ||
	fail 'spawn attempts are one per mode decision row, refused without slug included' "spawn_attempts=$(jget "$out" decisions.spawn_attempts), want 4"
[ "$(jget "$out" decisions.spawn_attempts_with_slug)" = 3 ] && pass 'spawn attempts with a non-empty slug are counted separately' ||
	fail 'spawn attempts with a non-empty slug are counted separately' "spawn_attempts_with_slug=$(jget "$out" decisions.spawn_attempts_with_slug), want 3"
[ "$(jget "$out" decisions.override.count)" = 1 ] && pass 'a legacy spawn-wide flag on several rows counts as one overridden spawn attempt' ||
	fail 'a legacy spawn-wide flag on several rows counts as one overridden spawn attempt' "override.count=$(jget "$out" decisions.override.count), want 1"
[ "$(jget "$out" decisions.override.attempts)" = 4 ] && pass 'the override denominator is the spawn attempts' ||
	fail 'the override denominator is the spawn attempts' "override.attempts=$(jget "$out" decisions.override.attempts), want 4"
[ "$(jget "$out" decisions.override.rate)" = 25 ] && pass 'the override rate uses spawn attempts, not all decision rows' ||
	fail 'the override rate uses spawn attempts, not all decision rows' "override.rate=$(jget "$out" decisions.override.rate), want 25"
[ "$(jget "$out" decisions.override.unlinked_rows)" = 1 ] && pass 'an override row not linked to a spawn attempt is visible, not silently dropped' ||
	fail 'an override row not linked to a spawn attempt is visible, not silently dropped' "override.unlinked_rows=$(jget "$out" decisions.override.unlinked_rows), want 1"
[ "$(jget "$out" decisions.override.legacy_rows)" = 4 ] && pass 'legacy override rows stay visible' ||
	fail 'legacy override rows stay visible' "override.legacy_rows=$(jget "$out" decisions.override.legacy_rows), want 4"

# Case e: unknown jury cost stays null, never 0.
task="$(node -e 'const o=JSON.parse(process.argv[1]);const t=(o.task_costs.tasks||[]).find(x=>x.slug==="w1");process.stdout.write(JSON.stringify(t||null))' "$out")"
[ "$(jget "$task" cost.jury.calls)" = 1 ] && pass 'the Jev usage row tied to the report is a jury call' ||
	fail 'the Jev usage row tied to the report is a jury call' "cost.jury.calls=$(jget "$task" cost.jury.calls), want 1"
[ "$(jraw "$task" cost.jury.usd)" = null ] && pass 'a Jev usage row without tokens/cost yields null jury cost, not 0' ||
	fail 'a Jev usage row without tokens/cost yields null jury cost, not 0' "cost.jury.usd=$(jraw "$task" cost.jury.usd)"
[ "$(jraw "$task" cost.jury.known_usd)" = 0 ] && pass 'known jury cost is 0 while the total stays unknown' ||
	fail 'known jury cost is 0 while the total stays unknown' "cost.jury.known_usd=$(jraw "$task" cost.jury.known_usd)"
[ "$(jget "$task" cost.jury.unknown_calls)" = 1 ] && pass 'the unknown jury call is counted' ||
	fail 'the unknown jury call is counted' "cost.jury.unknown_calls=$(jget "$task" cost.jury.unknown_calls)"
[ "$(jraw "$task" cost.total.usd)" = null ] && pass 'the task total with an unknown jury part stays null' ||
	fail 'the task total with an unknown jury part stays null' "cost.total.usd=$(jraw "$task" cost.total.usd)"

text="$(PI_BOSS_ROOT="$WORK/root" node "$STATS" --since 2h 2>&1)"
case "$text" in
*"1 duplicate"*) pass 'the text names the removed duplicate count' ;;
*) fail 'the text names the removed duplicate count' "$(printf '%s\n' "$text" | grep -i 'decision' | head -2)" ;;
esac
case "$text" in
*"overridden spawn attempts: 1 of 4 spawn attempts (25%)"*) pass 'the text names spawn attempts as the override denominator' ;;
*) fail 'the text names spawn attempts as the override denominator' "$(printf '%s\n' "$text" | grep -i 'override' | head -2)" ;;
esac
case "$text" in
*"1 of 9"*) fail 'the override summary never uses all decision rows as denominator' "$(printf '%s\n' "$text" | grep -i 'override' | head -2)" ;;
*) pass 'the override summary never uses all decision rows as denominator' ;;
esac
case "$text" in
*"3 (jev, 2 loose calls, 1 spawn-plan call"*) pass 'the text splits loose and spawn-plan Jev calls' ;;
*) fail 'the text splits loose and spawn-plan Jev calls' "$(printf '%s\n' "$text" | grep -i 'local model calls' | head -2)" ;;
esac
case "$text" in
*"jury unknown"*) pass 'the text prints unknown jury cost as unknown' ;;
*) fail 'the text prints unknown jury cost as unknown' "$(printf '%s\n' "$text" | grep 'alpha/w1' | head -2)" ;;
esac
case "$text" in
*"alpha/w1:"*'jury $0.000000'*) fail 'an unknown jury cost never prints as zero' "$(printf '%s\n' "$text" | grep 'alpha/w1' | head -2)" ;;
*) pass 'an unknown jury cost never prints as zero' ;;
esac

[ "$FAIL" = 0 ] && printf '\nall cases passed\n'
exit "$FAIL"
