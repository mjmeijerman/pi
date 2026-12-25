#!/usr/bin/env bash
# Tests for the todo/decision-inbox hooks in bin/delegate:
#
#   1. a worker report whose first line starts with DECISION NEEDED: adds a high-priority todo in
#      that worker's space under the stable source decision:<slug>, with the decision text, a why
#      naming the worker, and the report path — and no duplicate on a second observation;
#   2. the same source reopens (same id) when it was resolved and the report asks again;
#   3. a report without the marker auto-resolves that source;
#   4. a closed worker (record gone, report kept) auto-resolves it and never re-creates it;
#   5. a published PR at Review tier Medium or High adds/reopens source pr:<number> asking for the
#      merge, and never duplicates;
#   6. Review tier Low creates no pr:<number> todo (and closes a stale one);
#   7. a merged PR observed by delegate (status/list sweep, gh answering MERGED) auto-resolves
#      its pr:<number> todo.
#
# No network: gh is a stub answering the state asked of it, herdr/hc are stubs, and bin/todo is the
# real single writer the hooks source.
set -uo pipefail
unset AGENT_SLUG

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
DELEGATE="$ROOT/bin/delegate"
TODO="$ROOT/bin/todo"
for f in "$DELEGATE" "$TODO"; do
	[ -x "$f" ] || {
		printf 'FATAL: %s is missing or not executable\n' "$f" >&2
		exit 1
	}
done
command -v node >/dev/null 2>&1 || {
	printf 'FATAL: node is not on PATH\n' >&2
	exit 1
}

WORK="$(mktemp -d)"
trap 'rm -rf -- "$WORK"' EXIT
export HOME="$WORK/home"
export PI_SPACE_ROOT="$WORK/root"
export PI_BOSS_ROOT="$WORK/root"
export PI_LEGACY_BOSS_ROOT="$WORK/legacy"
export PI_SPACE_RULES_TEMPLATE="$ROOT/agent/space-rules.md"
mkdir -p "$HOME" "$WORK/stub" "$PI_LEGACY_BOSS_ROOT" "$WORK/project"

cat >"$WORK/stub/herdr-app" <<'STUB'
#!/usr/bin/env bash
case "$1 $2" in
"do tab.close" | "do space.close") printf '{}\n' ;;
"ls "*) printf '{"spaces":[]}\n' ;;
*) printf '{}\n' ;;
esac
STUB
cat >"$WORK/stub/hc" <<'STUB'
#!/usr/bin/env bash
case "$1" in
ls) printf '{"terminals":[{"id":"t1","state":"idle"},{"id":"t-boss","state":"idle"}]}\n' ;;
*) printf '{}\n' ;;
esac
STUB
cat >"$WORK/stub/gh" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"${GH_LOG:-/dev/null}"
if [ "$1" = pr ] && [ "$2" = view ]; then
	state=""
	[ -f "${GH_STATE_FILE:-/nonexistent}" ] && state=$(cat "${GH_STATE_FILE}" 2>/dev/null)
	printf '%s\n' "${state:-OPEN}"
	exit 0
fi
printf '[]\n'
STUB
chmod +x "$WORK/stub/"* "$TODO" "$DELEGATE"
export PATH="$WORK/stub:$PATH"
export GH_LOG="$WORK/gh.log"
export GH_STATE_FILE="$WORK/gh.state"
: >"$GH_LOG"

SD="$PI_SPACE_ROOT/state/spaces/demo"
mkdir -p "$SD/specs" "$SD/reports" "$PI_SPACE_ROOT/state/spaces"
cat >"$SD/space.json" <<JSON
{"slug":"demo","name":"demo","project":"$WORK/project","git":false}
JSON
SPEC="$SD/specs/w1.md"
REPORT="$SD/reports/w1.md"
printf '# Worker w1\n' >"$SPEC"

write_record() {
	cat >"$SD/delegations.json" <<JSON
{"w1":{"slug":"w1","kind":"tab","space":"sp1","spaceName":"demo","tab":"tb1","terminal":"t1","cwd":"$WORK/project","mode":"sandboxed","thinking":"low","spec":"$SPEC","report":"$REPORT"}}
JSON
}

write_decision_report() {
	cat >"$REPORT" <<'REPORT'
DECISION NEEDED: may I change the public schema mapping?
# Report — w1

Mission: the person decides before the schema moves

Review tier: Medium
REPORT
}
write_plain_report() {
	cat >"$REPORT" <<'REPORT'
# Report — w1

Mission: the person can merge the change

Review tier: Medium

## Evidence

Command: bin/preflight
REPORT
}
write_low_report() {
	cat >"$REPORT" <<'REPORT'
# Report — w1

Mission: docs only, no human merge needed

Review tier: Low
REPORT
}

PASS_N=0
FAIL_N=0
CASE=""
new_case() {
	CASE="$1"
	printf '\n== %s\n' "$CASE"
}
pass() { PASS_N=$((PASS_N + 1)); printf 'ok   %s: %s\n' "$CASE" "$1"; }
fail() {
	FAIL_N=$((FAIL_N + 1))
	printf 'FAIL %s: %s\n' "$CASE" "$1"
	shift
	[ "$#" -eq 0 ] || printf '%s\n' "$@" | sed 's/^/     /'
}
run() { OUT=$("$@"); RC=$?; }
todos() { "$TODO" list demo --status all --json; }
count_src() { # <source>
	todos | node -e 'const rows=JSON.parse(require("fs").readFileSync(0,"utf8"));process.stdout.write(String(rows.filter(r=>r.source===process.argv[1]).length))' "$1"
}
row_src() { # <source> <js field expr on r>
	todos | node -e 'const rows=JSON.parse(require("fs").readFileSync(0,"utf8"));const r=rows.find(x=>x.source===process.argv[1])||{};process.stdout.write(String(eval(process.argv[2])))' "$1" "$2"
}
raw_count() { grep -c . "$SD/todos.jsonl" 2>/dev/null || true; }
gh_calls() { wc -l <"$GH_LOG" | tr -d ' '; }

# ------------------------------------------------ 1. a DECISION NEEDED report adds a todo --
new_case 'a report starting DECISION NEEDED adds a high-priority decision todo'
write_record
write_decision_report
: >"$SD/todos.jsonl"
rm -f "$SD/todos.jsonl"
run "$DELEGATE" status w1
if [ "$RC" -eq 0 ] && [ "$OUT" = reported ]; then pass 'delegate status still says reported, unchanged'; else fail "status exited $RC and said '$OUT'"; fi
if [ "$(count_src decision:w1)" = 1 ]; then pass 'one todo exists under source decision:w1'; else fail "expected 1 decision:w1 todo" "$(todos)"; fi
if [ "$(row_src decision:w1 'r.status')" = open ] && [ "$(row_src decision:w1 'r.priority')" = high ]; then pass 'it is open and high priority'; else fail 'status or priority wrong' "$(todos)"; fi
if printf '%s' "$(row_src decision:w1 'r.text')" | grep -q 'may I change the public schema mapping'; then pass 'the text is the decision asked'; else fail 'text lost the decision' "$(todos)"; fi
if printf '%s' "$(row_src decision:w1 'r.why')" | grep -q 'w1' && printf '%s' "$(row_src decision:w1 'r.why')" | grep -qF "$REPORT"; then pass 'the why names the worker and the report path'; else fail 'why does not name worker and report' "$(row_src decision:w1 'r.why')"; fi

# ------------------------------------------------ 2. no duplicate, then reopen the same id --
new_case 'observing the same report again does not duplicate, and a resolved source reopens with the same id'
id_before=$(row_src decision:w1 'r.id')
run "$DELEGATE" status w1
run "$DELEGATE" status w1
if [ "$(raw_count)" -eq 1 ] && [ "$(count_src decision:w1)" = 1 ]; then pass 'three observations leave one todo record on disk'; else fail "records piled up: $(raw_count) lines" "$(cat "$SD/todos.jsonl")"; fi
"$TODO" auto-resolve demo --source decision:w1 --reason 'test resolved' >/dev/null
if [ "$(row_src decision:w1 'r.status')" = done ]; then pass 'auto-resolve closes it'; else fail 'auto-resolve did not close it' "$(todos)"; fi
run "$DELEGATE" status w1
if [ "$(row_src decision:w1 'r.id')" = "$id_before" ] && [ "$(row_src decision:w1 'r.status')" = open ] && [ "$(raw_count)" -eq 1 ]; then
	pass 'the report asking again reopens the same id, still one record'
else
	fail 'reopen did not reuse the id or duplicated' "$(todos)"
fi

# ------------------------------------------------ 3. a report without the marker resolves it --
new_case 'a worker report without DECISION NEEDED auto-resolves the decision todo'
write_plain_report
run "$DELEGATE" status w1
if [ "$(row_src decision:w1 'r.status')" = done ] && [ "$(row_src decision:w1 'r.resolved_by')" = auto ]; then
	pass 'the decision todo is done, resolved automatically'
else
	fail 'the decision todo stayed open or resolved by hand' "$(todos)"
fi
if printf '%s' "$(row_src decision:w1 'r.resolution_reason')" | grep -q 'without DECISION NEEDED'; then pass 'the reason names the missing marker'; else fail 'reason does not say why' "$(row_src decision:w1 'r.resolution_reason')"; fi

# ------------------------------------------------ 4. a closed worker resolves and stays gone --
new_case 'a closed worker auto-resolves its decision todo and no sweep re-creates it'
write_record
write_decision_report
run "$DELEGATE" status w1
"$TODO" auto-resolve demo --source decision:w1 --reason 'reset' >/dev/null
run "$DELEGATE" status w1
if [ "$(row_src decision:w1 'r.status')" = open ]; then pass 'decision todo is open while the worker is tracked'; else fail 'decision todo not open before close' "$(todos)"; fi
printf '{}\n' >"$SD/delegations.json"
run "$DELEGATE" status w1
if [ "$(row_src decision:w1 'r.status')" = done ] && [ "$(row_src decision:w1 'r.resolved_by')" = auto ]; then
	pass 'the closed worker closes its decision todo'
else
	fail 'the decision todo stayed open after the worker closed' "$(todos)"
fi
run "$DELEGATE" list
if [ "$(row_src decision:w1 'r.status')" = done ] && [ "$(count_src decision:w1)" = 1 ]; then pass 'delegate list sweep leaves it closed and unique'; else fail 'the sweep re-opened or duplicated it' "$(todos)"; fi

# ------------------------------------------------ 5. PR published at Medium adds pr:<n> --
new_case 'a Medium-tier published PR adds a high-priority merge todo under pr:<n>'
write_record
write_plain_report
: >"$SD/todos.jsonl"
GH_LOG_BEFORE=$(gh_calls)
hook() { # <space> <slug> <pr> <report>
	bash -c '. "$1/bin/delegate"; todo_note_pr_published "$2" "$3" "$4" "$5"' _ "$ROOT" "$1" "$2" "$3" "$4"
}
hook demo w1 42 "$REPORT"; hrc=$?
if [ "$hrc" -eq 0 ]; then pass 'the publish hook exits 0'; else fail "the published hook exited $hrc"; fi
if [ "$(count_src pr:42)" = 1 ]; then pass 'one todo exists under source pr:42'; else fail 'no pr:42 todo' "$(todos)"; fi
if [ "$(row_src pr:42 'r.status')" = open ] && [ "$(row_src pr:42 'r.priority')" = high ]; then pass 'it is open and high priority'; else fail 'pr:42 is not open/high' "$(todos)"; fi
if printf '%s' "$(row_src pr:42 'r.text')" | grep -q '42' && printf '%s' "$(row_src pr:42 'r.text')" | grep -qi 'merge'; then pass 'the text tells the person to merge PR 42'; else fail 'text does not ask to merge #42' "$(row_src pr:42 'r.text')"; fi
if printf '%s' "$(row_src pr:42 'r.why')" | grep -q 'w1' && printf '%s' "$(row_src pr:42 'r.why')" | grep -q 'Medium'; then pass 'the why names the worker and the tier'; else fail 'why lacks worker or tier' "$(row_src pr:42 'r.why')"; fi
id_pr=$(row_src pr:42 'r.id')
hook demo w1 42 "$REPORT"
hook demo w1 42 "$REPORT"
if [ "$(count_src pr:42)" = 1 ] && [ "$(raw_count)" -eq 1 ]; then pass 'repeated publishes keep one pr:42 record'; else fail 'pr:42 duplicated' "$(todos)"; fi
"$TODO" auto-resolve demo --source pr:42 --reason 'test resolved' >/dev/null
hook demo w1 42 "$REPORT"
if [ "$(row_src pr:42 'r.id')" = "$id_pr" ] && [ "$(row_src pr:42 'r.status')" = open ] && [ "$(raw_count)" -eq 1 ]; then
	pass 'a refreshed PR reopens the same pr:42 id without duplicating'
else
	fail 'refresh did not reopen same id' "$(todos)"
fi

# ------------------------------------------------ 6. Low tier creates no merge todo --
new_case 'Review tier Low creates no merge todo'
write_low_report
hook demo w1 43 "$REPORT"
if [ "$(count_src pr:43)" = 0 ]; then pass 'no pr:43 todo was created for Low tier'; else fail 'Low tier created a merge todo' "$(todos)"; fi
"$TODO" add demo "stale merge copy" --why 'old tier' --source pr:43 --priority high >/dev/null
hook demo w1 43 "$REPORT"
if [ "$(row_src pr:43 'r.status')" = done ]; then pass 'a Low-tier refresh closes a stale pr:43 todo'; else fail 'stale pr:43 stayed open' "$(todos)"; fi

# ------------------------------------------------ 7. merged PR observed resolves pr:<n> --
new_case 'a merged PR observed by delegate status or list auto-resolves pr:<n>'
write_plain_report
hook demo w1 42 "$REPORT"
printf 'MERGED\n' >"$GH_STATE_FILE"
GH_LOG_BEFORE=$(gh_calls)
run "$DELEGATE" status w1
if [ "$(row_src pr:42 'r.status')" = done ] && [ "$(row_src pr:42 'r.resolved_by')" = auto ]; then
	pass 'status sweep closed pr:42 after gh said MERGED'
else
	fail 'status left pr:42 open' "$(todos)"
fi
if printf '%s' "$(row_src pr:42 'r.resolution_reason')" | grep -q 'merged'; then pass 'the reason says the PR merged'; else fail 'reason lacks merged' "$(row_src pr:42 'r.resolution_reason')"; fi
hook demo w1 44 "$REPORT"
printf 'MERGED\n' >"$GH_STATE_FILE"
run "$DELEGATE" list
if [ "$(row_src pr:44 'r.status')" = done ]; then pass 'delegate list sweep also closes a merged pr:44'; else fail 'list left pr:44 open' "$(todos)"; fi
GH_LOG_AFTER=$(gh_calls)
if [ "$GH_LOG_AFTER" -gt "$GH_LOG_BEFORE" ]; then pass 'gh was asked only for open pr: todos'; else fail 'gh was never asked about the merged PR' "$(cat "$GH_LOG")"; fi

# --------------------------- 8. no pr: todos means no gh call and unchanged output --
new_case 'without an open pr: todo no gh call is made and delegate output is unchanged'
write_record
write_decision_report
rm -f "$SD/todos.jsonl"
GH_LOG_BEFORE=$(gh_calls)
run "$DELEGATE" status w1
if [ "$OUT" = reported ] && [ "$RC" -eq 0 ]; then pass 'status prints its one word unchanged'; else fail "status printed '$OUT' exit $RC"; fi
GH_LOG_AFTER=$(gh_calls)
if [ "$GH_LOG_AFTER" = "$GH_LOG_BEFORE" ]; then pass 'no gh call was made with no pr: todo'; else fail 'gh was called with no pr: todo' "$(cat "$GH_LOG")"; fi

printf '\n== test-todo-hooks: %d ok, %d failed\n' "$PASS_N" "$FAIL_N"
[ "$FAIL_N" -eq 0 ]
