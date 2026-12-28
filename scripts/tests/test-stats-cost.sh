#!/usr/bin/env bash
# Tests for the read-only space overview and per-completed-task cost in `bin/stats.mjs` /
# `bin/usage.mjs`.
#
# What is pinned, on the fixture under scripts/tests/fixtures/usage-cost:
#   1. per space: roles, model, last activity, blocker and next action (read-only);
#   2. a completed task's worker cost sums real session usage records, deduplicated, with the
#      model-rate fallback when a record has no logged cost;
#   3. retries and jury (jev decision) calls are part of the task cost, and an unknown part is
#      `null`/`unknown`, never 0;
#   4. missing session mapping, missing rate and missing cost stay unknown;
#   5. an exact duplicate usage line is counted once (crash/replay idempotence), and running the
#      command twice yields the same spaces and task costs;
#   6. no task text, message content, question text or secret appears in JSON or text output.
#
# No network, nothing written outside $WORK. The fixture is copied to $WORK so report mtimes can
# be fixed; state/spaces paths are relative to $PI_BOSS_ROOT. Fixture files:
#   scripts/tests/fixtures/usage-cost/root/agent/herdr-resume/t1.json
#   scripts/tests/fixtures/usage-cost/root/agent/herdr-resume/t2.json
#   scripts/tests/fixtures/usage-cost/root/agent/herdr-resume/t4.json
#   scripts/tests/fixtures/usage-cost/root/agent/herdr-resume/t9.json
#   scripts/tests/fixtures/usage-cost/root/agent/models.json
#   scripts/tests/fixtures/usage-cost/root/sessions/task-a.jsonl
#   scripts/tests/fixtures/usage-cost/root/sessions/task-c.jsonl
#   scripts/tests/fixtures/usage-cost/root/state/decisions.jsonl
#   scripts/tests/fixtures/usage-cost/root/state/read/task-a
#   scripts/tests/fixtures/usage-cost/root/state/read/task-b
#   scripts/tests/fixtures/usage-cost/root/state/read/task-c
#   scripts/tests/fixtures/usage-cost/root/state/spaces/askspace/asks/2026-12-28-open.json
#   scripts/tests/fixtures/usage-cost/root/state/spaces/askspace/space.json
#   scripts/tests/fixtures/usage-cost/root/state/spaces/decisionspace/delegations.json
#   scripts/tests/fixtures/usage-cost/root/state/spaces/decisionspace/reports/task-e.md
#   scripts/tests/fixtures/usage-cost/root/state/spaces/decisionspace/space.json
#   scripts/tests/fixtures/usage-cost/root/state/spaces/harness/delegations.json
#   scripts/tests/fixtures/usage-cost/root/state/spaces/harness/reports/task-a.md
#   scripts/tests/fixtures/usage-cost/root/state/spaces/harness/reports/task-b.md
#   scripts/tests/fixtures/usage-cost/root/state/spaces/harness/reports/task-c.md
#   scripts/tests/fixtures/usage-cost/root/state/spaces/harness/space.json
#   scripts/tests/fixtures/usage-cost/root/state/spaces/harness/state/delegations.closed.json
#   scripts/tests/fixtures/usage-cost/root/state/usage.jsonl
set -uo pipefail
unset AGENT_SLUG

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
STATS=${PI_STATS:-$ROOT/bin/stats.mjs}
FIXTURE="$ROOT/scripts/tests/fixtures/usage-cost/root"
[ -f "$STATS" ] || {
	printf 'FATAL: %s is not a file\n' "$STATS" >&2
	exit 1
}
[ -d "$FIXTURE" ] || {
	printf 'FATAL: %s is not a directory\n' "$FIXTURE" >&2
	exit 1
}
command -v node >/dev/null 2>&1 || {
	printf 'FATAL: node is not on PATH\n' >&2
	exit 1
}

WORK="$(mktemp -d)"
trap 'rm -rf -- "$WORK"' EXIT
mkdir -p "$WORK/root"
cp -R "$FIXTURE/." "$WORK/root/"
find "$WORK/root/state/spaces" -name 'task-*.md' -exec touch -d '2026-12-28T09:00:00Z' {} +
export PI_BOSS_ROOT="$WORK/root"
unset PI_MASTER_ROOT

FAIL=0
pass() { printf 'ok   %s\n' "$1"; }
fail() {
	printf 'FAIL %s\n' "$1"
	[ -n "${2:-}" ] && printf '     %s\n' "$2"
	FAIL=1
}

stats_json() { PI_BOSS_ROOT="$WORK/root" node "$STATS" --json 2>&1; }
# jget <json> <path> — dotted path through objects/arrays; prints "" for null/undefined.
jget() {
	node -e 'const o=JSON.parse(process.argv[1]);let v=o;for(const k of process.argv[2].split(".")){v=v==null?v:v[k]}process.stdout.write(v===undefined||v===null?"":String(v))' "$1" "$2"
}
# jraw <json> <path> — JSON encoding (so null prints as "null" and 0 as "0").
jraw() {
	node -e 'const o=JSON.parse(process.argv[1]);let v=o;for(const k of process.argv[2].split(".")){v=v==null?v:v[k]}process.stdout.write(JSON.stringify(v===undefined?null:v))' "$1" "$2"
}

out="$(stats_json)"
if [ -z "$out" ] || ! node -e 'JSON.parse(process.argv[1])' "$out" 2>/dev/null; then
	printf 'FATAL: stats --json did not print JSON: %s\n' "${out:0:200}" >&2
	exit 1
fi

# Case 1: per space roles and model.
[ "$(jget "$out" spaces.harness.roles.0.role)" = boss ] && pass 'boss is a role of the space' ||
	fail 'boss is a role of the space' "roles.0.role=$(jget "$out" spaces.harness.roles.0.role)"
[ "$(jget "$out" spaces.harness.roles.0.model)" = gpt-6.3-astra ] && pass 'boss model comes from its recorded argv' ||
	fail 'boss model comes from its recorded argv' "boss model=$(jget "$out" spaces.harness.roles.0.model)"
[ "$(jget "$out" spaces.harness.roles.1.role)" = overleg ] && pass 'overleg is a role of the space' ||
	fail 'overleg is a role of the space' "roles.1.role=$(jget "$out" spaces.harness.roles.1.role)"
roles_out="$(node -e 'const o=JSON.parse(process.argv[1]);process.stdout.write(o.spaces.harness.roles.map(r=>r.role+":"+r.model).join(","))' "$out")"
case "$roles_out" in
*worker:test-model*) pass 'a worker role carries its model from the resume record' ;;
*) fail 'a worker role carries its model from the resume record' "$roles_out" ;;
esac
[ "$(jget "$out" spaces.askspace.model.boss)" = unknown ] && pass 'a model with no recorded argv is unknown, not invented' ||
	fail 'a model with no recorded argv is unknown, not invented' "askspace boss model=$(jget "$out" spaces.askspace.model.boss)"

# Case 2: last activity and next action.
[ "$(jget "$out" spaces.harness.last_activity)" = 2026-12-28T12:00:00.000Z ] && pass 'last activity is the newest recorded timestamp' ||
	fail 'last activity is the newest recorded timestamp' "harness last_activity=$(jget "$out" spaces.harness.last_activity)"
[ "$(jget "$out" spaces.askspace.last_activity)" = 2026-12-01T00:00:00.000Z ] && pass 'a space with only a creation record reports it, not null' ||
	fail 'a space with only a creation record reports it, not null' "askspace last_activity=$(jget "$out" spaces.askspace.last_activity)"
[ "$(jraw "$out" spaces.harness.blocker)" = null ] && pass 'a space with no decision or open ask has no blocker' ||
	fail 'a space with no decision or open ask has no blocker' "harness blocker=$(jraw "$out" spaces.harness.blocker)"
[ "$(jget "$out" spaces.decisionspace.blocker.kind)" = decision-needed ] && pass 'a DECISION NEEDED report is a blocker' ||
	fail 'a DECISION NEEDED report is a blocker' "decisionspace blocker=$(jraw "$out" spaces.decisionspace.blocker)"
[ "$(jget "$out" spaces.decisionspace.next_action)" = 'answer DECISION NEEDED for task-e' ] && pass 'next action names the open decision' ||
	fail 'next action names the open decision' "next_action=$(jget "$out" spaces.decisionspace.next_action)"
[ "$(jget "$out" spaces.askspace.blocker.kind)" = ask ] && pass 'an unanswered ask is a blocker' ||
	fail 'an unanswered ask is a blocker' "askspace blocker=$(jraw "$out" spaces.askspace.blocker)"
[ "$(jget "$out" spaces.askspace.next_action)" = 'answer ask 2026-12-28-open (from askspace to harness)' ] && pass 'next action names the open ask without its text' ||
	fail 'next action names the open ask without its text' "next_action=$(jget "$out" spaces.askspace.next_action)"
[ "$(jget "$out" spaces.harness.next_action)" = 'wait for task-d' ] && pass 'a working worker is the next action when nothing blocks' ||
	fail 'a working worker is the next action when nothing blocks' "next_action=$(jget "$out" spaces.harness.next_action)"

# Case 3: worker cost from real usage records, deduplicated, with the rates fallback.
[ "$(jget "$out" task_costs.tasks.0.slug)" = task-e ] && pass 'completed tasks are ordered newest first (ties by space/slug)' ||
	fail 'completed tasks are ordered newest first (ties by space/slug)' "tasks[0]=$(jget "$out" task_costs.tasks.0.slug)"
ta="$(node -e 'const o=JSON.parse(process.argv[1]);process.stdout.write(JSON.stringify(o.task_costs.tasks.find(t=>t.slug==="task-a")))' "$out")"
[ "$(jget "$ta" cost.worker.usd)" = 0.007 ] && pass 'worker cost sums the logged cost and the rate-computed call ($0.005 + $0.002)' ||
	fail 'worker cost sums the logged cost and the rate-computed call ($0.005 + $0.002)' "worker usd=$(jget "$ta" cost.worker.usd)"
[ "$(jget "$ta" cost.worker.calls)" = 2 ] && pass 'duplicate session entries and a duplicate responseId count once' ||
	fail 'duplicate session entries and a duplicate responseId count once' "calls=$(jget "$ta" cost.worker.calls)"
[ "$(jget "$ta" cost.worker.duplicates)" = 2 ] && pass 'the dropped duplicate entries are counted, not hidden' ||
	fail 'the dropped duplicate entries are counted, not hidden' "duplicates=$(jget "$ta" cost.worker.duplicates)"
[ "$(jget "$ta" cost.worker.source)" = logged+rates ] && pass 'the cost names both sources: logged USD and model rates' ||
	fail 'the cost names both sources: logged USD and model rates' "source=$(jget "$ta" cost.worker.source)"

# Case 4: retries and jury decisions; unknown is null, never 0.
[ "$(jget "$ta" retries)" = 1 ] && pass 'a second attempt is one retry' ||
	fail 'a second attempt is one retry' "retries=$(jget "$ta" retries)"
[ "$(jraw "$ta" cost.retries.usd)" = null ] && pass 'retry cost with no per-attempt usage is unknown (null), not 0' ||
	fail 'retry cost with no per-attempt usage is unknown (null), not 0' "retries.usd=$(jraw "$ta" cost.retries.usd)"
[ "$(jget "$ta" cost.jury.calls)" = 1 ] && pass 'a duplicated jury usage row is counted once' ||
	fail 'a duplicated jury usage row is counted once' "jury.calls=$(jget "$ta" cost.jury.calls)"
[ "$(jget "$ta" cost.jury.decisions)" = 4 ] && pass 'jury decisions for the task are counted' ||
	fail 'jury decisions for the task are counted' "jury.decisions=$(jget "$ta" cost.jury.decisions)"
[ "$(jraw "$ta" cost.jury.usd)" = null ] && pass 'jury cost with no tokens or cost is unknown (null), not 0' ||
	fail 'jury cost with no tokens or cost is unknown (null), not 0' "jury.usd=$(jraw "$ta" cost.jury.usd)"
[ "$(jraw "$ta" cost.total.usd)" = null ] && pass 'a total with an unknown part stays unknown, not 0' ||
	fail 'a total with an unknown part stays unknown, not 0' "total.usd=$(jraw "$ta" cost.total.usd)"
[ "$(jget "$ta" cost.total.known_usd)" = 0.007 ] && pass 'the known part is reported separately from the unknown total' ||
	fail 'the known part is reported separately from the unknown total' "total.known_usd=$(jget "$ta" cost.total.known_usd)"
unknown_parts="$(node -e 'const o=JSON.parse(process.argv[1]);process.stdout.write(o.task_costs.tasks.find(t=>t.slug==="task-a").cost.total.unknown_parts.join(","))' "$out")"
[ "$unknown_parts" = retries,jury ] && pass 'the unknown total names retries and jury as the missing parts' ||
	fail 'the unknown total names retries and jury as the missing parts' "$unknown_parts"

tb="$(node -e 'const o=JSON.parse(process.argv[1]);process.stdout.write(JSON.stringify(o.task_costs.tasks.find(t=>t.slug==="task-b")))' "$out")"
[ "$(jraw "$tb" cost.worker.usd)" = null ] && pass 'a task with no session mapping has unknown worker cost (null), not 0' ||
	fail 'a task with no session mapping has unknown worker cost (null), not 0' "task-b worker=$(jraw "$tb" cost.worker.usd)"

tc="$(node -e 'const o=JSON.parse(process.argv[1]);process.stdout.write(JSON.stringify(o.task_costs.tasks.find(t=>t.slug==="task-c")))' "$out")"
[ "$(jraw "$tc" cost.worker.usd)" = null ] && pass 'a call for a model with no rate is unknown worker cost (null), not 0' ||
	fail 'a call for a model with no rate is unknown worker cost (null), not 0' "task-c worker=$(jraw "$tc" cost.worker.usd)"
[ "$(jget "$tc" cost.worker.unknown_calls)" = 1 ] && pass 'the unknown call is counted, not priced at 0' ||
	fail 'the unknown call is counted, not priced at 0' "unknown_calls=$(jget "$tc" cost.worker.unknown_calls)"

# Case 5: duplicate usage line and repeat-run idempotence.
[ "$(jget "$out" task_costs.usage_duplicates)" = 1 ] && pass 'an exact duplicate usage row is counted once and reported' ||
	fail 'an exact duplicate usage row is counted once and reported' "usage_duplicates=$(jget "$out" task_costs.usage_duplicates)"
out2="$(stats_json)"
same="$(node -e 'const a=JSON.parse(process.argv[1]),b=JSON.parse(process.argv[2]);process.stdout.write(String(JSON.stringify({s:a.spaces,t:a.task_costs})===JSON.stringify({s:b.spaces,t:b.task_costs})))' "$out" "$out2")"
[ "$same" = true ] && pass 'running the overview twice gives the same spaces and task costs' ||
	fail 'running the overview twice gives the same spaces and task costs' "spaces/task_costs differ between runs"

# Case 6: no secrets or message content logged.
leak="$(node -e 'const s=process.argv[1];const bad=["TOPSECRET","SECRET-"];process.stdout.write(bad.filter(x=>s.includes(x)).join(","))' "$out")"
[ -z "$leak" ] && pass 'no task text, message content, question or secret appears in the JSON' ||
	fail 'no task text, message content, question or secret appears in the JSON' "leaked: $leak"
text="$(PI_BOSS_ROOT="$WORK/root" node "$STATS" 2>&1)"
leak="$(node -e 'const s=process.argv[1];const bad=["TOPSECRET","SECRET-"];process.stdout.write(bad.filter(x=>s.includes(x)).join(","))' "$text")"
[ -z "$leak" ] && pass 'no task text, message content, question or secret appears in the text output' ||
	fail 'no task text, message content, question or secret appears in the text output' "leaked: $leak"

# Case 7: text output shows the overview and prints `unknown`, never `$0.000000`, for unknown cost.
grep -q '^spaces (read-only):' <<<"$text" && pass 'the text render carries the spaces panel' ||
	fail 'the text render carries the spaces panel' "no spaces header"
grep -q '^completed task costs:' <<<"$text" && pass 'the text render carries the completed task costs panel' ||
	fail 'the text render carries the completed task costs panel' "no completed task costs header"
line="$(grep '^  harness/task-b:' <<<"$text" | head -1)"
case "$line" in
*"worker unknown"*) pass 'an unknown worker cost prints as unknown in the text' ;;
*) fail 'an unknown worker cost prints as unknown in the text' "$line" ;;
esac
case "$line" in
*'$0.000000'*) fail 'an unknown worker cost never prints as zero' "$line" ;;
*) pass 'an unknown worker cost never prints as zero' ;;
esac

# Case 8: existing stats fields are unchanged.
[ "$(jget "$out" futures.finished_reports)" = 4 ] && pass 'the existing futures panel still counts finished reports' ||
	fail 'the existing futures panel still counts finished reports' "finished=$(jget "$out" futures.finished_reports)"
[ "$(jget "$out" window.duration)" = 7d ] && pass 'the default window is still 7d' ||
	fail 'the default window is still 7d' "duration=$(jget "$out" window.duration)"

[ "$FAIL" = 0 ] && printf '\nall cases passed\n'
exit "$FAIL"
