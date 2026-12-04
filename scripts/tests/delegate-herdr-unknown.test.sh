#!/usr/bin/env bash
# Tests for a herdr that cannot be asked, and for the report skeleton it used to be confused with.
#
# Why these exist: in space `ai-course` the herdr core was gone. `herdr_terminals` answered nothing
# usable, `worker_state` fell back to the delegation record, and `delegate status` said `working` for
# a worker that no longer existed. A report skeleton was on disk, so the person saw a file and a
# `working` word and kept waiting. So:
#
#   1. `delegate status` prints `unknown` and the one repair on stderr, for a herdr that refuses,
#      answers nothing, or answers `[]` while the record names terminals;
#   2. `delegate list` marks such rows `unknown` and prints one summary line with the count and the
#      repair;
#   3. `delegate wait --forever` and `--timeout` stop non-zero with that line instead of polling;
#   4. a herdr that answers and names the worker's terminal still reads `working`;
#   5. a freshly written `write_report_skeleton` file is not `reported` — `report_written` is false
#      on every placeholder it writes, in a project with git and in one without.
set -uo pipefail
# Not a worker's suite: `delegate spawn` and `delegate wait --forever` are refused for a worker by
# its own `AGENT_SLUG`, and this suite is the boss's side of both.
unset AGENT_SLUG

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
DELEGATE="$ROOT/bin/delegate"
SPACE="$ROOT/bin/space"
[ -x "$DELEGATE" ] || {
	printf 'FATAL: %s is not executable\n' "$DELEGATE" >&2
	exit 1
}
command -v node >/dev/null 2>&1 || {
	printf 'FATAL: node is not on PATH\n' >&2
	exit 1
}

WORK="$(mktemp -d)"
trap 'rm -rf -- "$WORK"' EXIT
export HOME="$WORK/home"
export PI_SPACE_ROOT="$WORK/root"
export PI_BOSS_ROOT="$WORK/root"
export PI_SPACE_RULES_TEMPLATE="$ROOT/agent/space-rules.md"
export DELEGATE_NO_REAP=1
export DELEGATE_POLL_SECONDS=0
# The three answers herdr can give, each in its own directory, so a case names the one it wants.
mkdir -p "$HOME" "$WORK/stub-down" "$WORK/stub-empty" "$WORK/stub-live" \
	"$PI_SPACE_ROOT/state/spaces/demo/specs" "$PI_SPACE_ROOT/state/spaces/demo/reports" \
	"$PI_SPACE_ROOT/bin" "$WORK/proj"
printf '#!/usr/bin/env bash\nexit 1\n' >"$WORK/stub-down/hc"
cat >"$WORK/stub-empty/hc" <<'STUB'
#!/usr/bin/env bash
printf '{"terminals":[]}\n'
STUB
cat >"$WORK/stub-live/hc" <<'STUB'
#!/usr/bin/env bash
printf '{"terminals":[{"id":"t1","state":"working"},{"id":"t-boss","state":"idle"}]}\n'
STUB
chmod +x "$WORK/stub-down/hc" "$WORK/stub-empty/hc" "$WORK/stub-live/hc"
# spawn asks jev for mode, route and thinking before it starts anything; a stub answer is the
# fixture's, so no case here depends on a network or a key.
cat >"$PI_SPACE_ROOT/bin/jev" <<'STUB'
#!/usr/bin/env bash
case "$1" in
plan) printf '{"mode":"bare","route":"remote","thinking":"medium","reason":"stub jev","answered":{"mode":"bare","route":"remote","thinking":"medium"}}\n' ;;
*) printf '{}\n' ;;
esac
STUB
chmod +x "$PI_SPACE_ROOT/bin/jev"
printf '#!/usr/bin/env bash\nexit 0\n' >"$PI_SPACE_ROOT/bin/pi-bare"
chmod +x "$PI_SPACE_ROOT/bin/pi-bare"
cat >"$WORK/herdr-app" <<'STUB'
#!/usr/bin/env bash
case "$1 $2" in
"do space.new") printf '{"space":"sp1","tab":"tb-boss","pane":"p-boss","terminal":"t-boss"}\n' ;;
"do tab.new") printf '{"space":"sp1","tab":"tb1","pane":"p1","terminal":"t1"}\n' ;;
*) printf '{}\n' ;;
esac
STUB
chmod +x "$WORK/herdr-app"
export PATH="$WORK:$PI_SPACE_ROOT/bin:$PATH"

SD="$PI_SPACE_ROOT/state/spaces/demo"
SPEC="$SD/specs/w1.md"
REPORT="$SD/reports/w1.md"
printf '# Worker w1\n\nMission: test fixture\n' >"$SPEC"

write_record() {
	cat >"$SD/delegations.json" <<JSON
{"w1":{"slug":"w1","kind":"tab","space":"sp1","spaceName":"demo","tab":"tb1","terminal":"t1","cwd":"$WORK/proj","mode":"sandboxed","thinking":"low","spec":"$SPEC","report":"$REPORT"}}
JSON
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
# word runs a command and keeps its two streams apart: a word is a word, and the repair belongs on
# stderr where a boss that quotes the word cannot swallow it into a comparison.
word() { OUT=$("$@" 2>"$WORK/err"); RC=$?; ERR=$(cat "$WORK/err"); }
both() { OUT=$("$@" 2>&1); RC=$?; ERR=$OUT; }
has() { case $OUT in *"$1"*) return 0 ;; esac; return 1; }
has_err() { case $ERR in *"$1"*) return 0 ;; esac; return 1; }
REPAIR='herdr does not answer'

# ---------------------------------------- a herdr that cannot be asked --
check_silent() { # <stub-dir> <what it answers>
	local stub=$1 what=$2
	new_case "status, list and wait on a herdr that $what"
	write_record
	rm -f "$REPORT"
	PATH="$WORK/$stub:$PATH" word "$DELEGATE" status w1
	if [ "$OUT" = unknown ]; then pass 'status says unknown, not a live fact'; else fail "status said '$OUT'" "$OUT"; fi
	if has_err "$REPAIR"; then pass 'the repair goes to stderr'; else fail 'no repair line on stderr' "$ERR"; fi
	if has_err 'hc server restart'; then pass 'the repair is the one command'; else fail 'the repair names no command' "$ERR"; fi
	PATH="$WORK/$stub:$PATH" both "$DELEGATE" list
	case $OUT in
	*w1*unknown*) pass 'list marks the row unknown' ;;
	*) fail 'list does not mark the row unknown' "$OUT" ;;
	esac
	if has "1 worker(s) read unknown"; then pass 'the summary line names the count'; else fail 'the summary line names no count' "$OUT"; fi
	if has "$REPAIR"; then pass 'the summary line carries the repair'; else fail 'the summary line carries no repair' "$OUT"; fi
	PATH="$WORK/$stub:$PATH" both "$DELEGATE" wait w1 --forever
	if [ "$RC" -ne 0 ]; then pass 'wait --forever stops non-zero'; else fail "wait --forever exited $RC" "$OUT"; fi
	if has "$REPAIR"; then pass 'wait --forever names the repair instead of polling'; else fail 'wait --forever does not name the repair' "$OUT"; fi
	if has 'restart 1/3'; then fail 'wait --forever polled anyway' "$OUT"; else pass 'it did not poll first'; fi
	PATH="$WORK/$stub:$PATH" both "$DELEGATE" wait w1 --timeout 5
	if [ "$RC" -ne 0 ]; then pass 'wait --timeout stops non-zero'; else fail "wait --timeout exited $RC" "$OUT"; fi
	if has "$REPAIR"; then pass 'wait --timeout names the repair'; else fail 'wait --timeout does not name the repair' "$OUT"; fi
}
check_silent stub-down 'refuses'
check_silent stub-empty 'answers an empty list'

# ---------------------------------------- a herdr that answers --
new_case 'a herdr that answers and names the terminal still reads working'
write_record
rm -f "$REPORT"
PATH="$WORK/stub-live:$PATH" word "$DELEGATE" status w1
if [ "$OUT" = working ]; then pass 'status says working'; else fail "status said '$OUT'" "$OUT"; fi
if [ -z "$ERR" ]; then pass 'no repair line when herdr answers'; else fail 'it printed a repair although herdr answered' "$ERR"; fi
PATH="$WORK/stub-live:$PATH" both "$DELEGATE" list
case $OUT in
*w1*working*) pass 'list calls it working' ;;
*) fail 'list does not call it working' "$OUT" ;;
esac
if has 'read unknown'; then fail 'list printed a repair summary although herdr answered' "$OUT"; else pass 'no repair summary when herdr answers'; fi
PATH="$WORK/stub-live:$PATH" both "$DELEGATE" wait w1 --timeout 2
if has "$REPAIR"; then fail 'wait stopped for a herdr that answers' "$OUT"; else pass 'wait did not stop for a silent herdr'; fi
if has 'not reported after 2s'; then pass 'wait waited its timeout out'; else fail 'wait did not wait' "$OUT"; fi

# ---------------------------------------- the skeleton is not a report --
# spawn writes the skeleton, and the file it writes has to read as unfinished: `reported` is what
# publishes, and a skeleton that answers `reported` is a report nobody wrote being published.
check_skeleton() { # <project> <space-name> <slug>
	local proj=$1 space=$2 slug=$3 sd report
	sd="$PI_SPACE_ROOT/state/spaces/$space"
	report="$sd/reports/$slug.md"
	new_case "a fresh skeleton in $space is not reported"
	PATH="$WORK/stub-live:$PATH" both "$DELEGATE" spawn "$slug" --space "$space" --cwd "$proj" --paths a.txt "write one line and stop"
	if [ "$RC" -eq 0 ]; then pass 'the spawn succeeds'; else fail "the spawn failed (exit $RC)" "$OUT"; fi
	if [ -s "$report" ]; then pass 'the skeleton is on disk'; else fail 'no skeleton was written' "$OUT"; fi
	if grep -q '<fill in' "$report"; then pass 'the skeleton still has its placeholders'; else fail 'the skeleton has no placeholders' "$(cat "$report")"; fi
	PATH="$WORK/stub-live:$PATH" word "$DELEGATE" status "$slug"
	if [ "$OUT" = working ]; then pass 'a fresh skeleton reads working, not reported'; else fail "the skeleton reads '$OUT'" "$OUT"; fi
	PATH="$WORK/stub-live:$PATH" both "$DELEGATE" close "$slug"
	if [ "$RC" -ne 0 ]; then pass 'close refuses an unfilled skeleton'; else fail 'close accepted a skeleton' "$OUT"; fi
	case $OUT in
	*"its report is not written yet"*) pass 'the refusal says the skeleton is not a report' ;;
	*) fail 'the refusal does not say the report is unwritten' "$OUT" ;;
	esac
}

NGIT="$WORK/nogit"
mkdir -p "$NGIT"
printf 'x\n' >"$NGIT/note.txt"
"$SPACE" new --name nogit --project "$NGIT" >/dev/null 2>&1 || fail 'space new failed for the no-git fixture'
check_skeleton "$NGIT" nogit ng1

GITPRJ="$WORK/gitproj"
git -c init.defaultBranch=main init -q "$GITPRJ"
printf 'x\n' >"$GITPRJ/a.txt"
git -C "$GITPRJ" add -A
git -C "$GITPRJ" -c user.name=t -c user.email=t@example.invalid commit -qm 'start'
"$SPACE" new --name gitdemo --project "$GITPRJ" >/dev/null 2>&1 || fail 'space new failed for the git fixture'
check_skeleton "$GITPRJ" gitdemo gs1
if grep -q 'Commit: <fill in: the sha on this branch>' "$PI_SPACE_ROOT/state/spaces/gitdemo/reports/gs1.md" 2>/dev/null; then
	pass 'the git skeleton asks for a sha'
else
	fail 'the git skeleton does not ask for a sha' "$(cat "$PI_SPACE_ROOT/state/spaces/gitdemo/reports/gs1.md" 2>/dev/null)"
fi
if grep -q 'Commit: none — this project has no git' "$PI_SPACE_ROOT/state/spaces/nogit/reports/ng1.md" 2>/dev/null; then
	pass 'the no-git skeleton names the files instead, and it too is not reported'
else
	fail 'the no-git skeleton lost its Commit line' "$(cat "$PI_SPACE_ROOT/state/spaces/nogit/reports/ng1.md" 2>/dev/null)"
fi

printf '\n%d passed, %d failed\n' "$PASS_N" "$FAIL_N"
[ "$FAIL_N" -eq 0 ]
