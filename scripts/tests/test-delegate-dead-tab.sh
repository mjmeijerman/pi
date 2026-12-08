#!/usr/bin/env bash
# Tests for a finished terminal, which used to be read as a working worker.
#
# Why these exist: three workers derailed on an injected `/om on` and their tabs were killed
# (`hc get t1y8` -> `state: "finished"`, `reason: "killed"`, `exit_code: 1`). `terminal_listed`
# asked `hc ls --all` and grepped for the id, and `--all` lists finished terminals, so every record
# kept reading `working`: `delegate close` refused with "its report is not written yet", `delegate
# sweep` kept all three, and the space's three slots stayed taken by tabs that did not exist until a
# person edited the record by hand. So:
#
#   1. a record whose terminal herdr lists as `finished` reads `gone`, not `working`;
#   2. the same record with a live terminal still reads `working` (no regression);
#   3. `delegate close` on case 1 goes through and the entry is gone;
#   4. `delegate sweep` on case 1 prints `close`, writes one decisions line naming the terminal, and
#      leaves the spec and the report on disk;
#   5. a herdr that answers `[]` still reads `unknown` (the existing rule, not `gone`);
#   6. a finished terminal beside a written report is `reported` — the report is the answer.
set -uo pipefail
# Not a worker's suite: `delegate spawn` and `delegate wait --forever` are refused for a worker by its
# own `AGENT_SLUG`, and this suite is the boss's side of both.
unset AGENT_SLUG

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
DELEGATE="$ROOT/bin/delegate"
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
export DELEGATE_NO_REAP=1
export DELEGATE_POLL_SECONDS=0
mkdir -p "$HOME" "$WORK/stub-finished" "$WORK/stub-finished-alt" "$WORK/stub-live" "$WORK/stub-empty" \
	"$PI_SPACE_ROOT/state/spaces/demo/specs" "$PI_SPACE_ROOT/state/spaces/demo/reports" \
	"$PI_SPACE_ROOT/state/spaces/demo/state" "$WORK/proj"
# The one terminal object herdr prints for a killed tab, and the same terminal still alive.
cat >"$WORK/stub-finished/hc" <<'STUB'
#!/usr/bin/env bash
printf '{"hidden_finished":0,"terminals":[{"id":"t1","state":"finished","reason":"killed","exit_code":1},{"id":"t-boss","state":"idle"}]}\n'
STUB
cat >"$WORK/stub-live/hc" <<'STUB'
#!/usr/bin/env bash
printf '{"hidden_finished":0,"terminals":[{"id":"t1","state":"working"},{"id":"t-boss","state":"idle"}]}\n'
STUB
cat >"$WORK/stub-empty/hc" <<'STUB'
#!/usr/bin/env bash
printf '{"terminals":[]}\n'
STUB
# The other terminal shape herdr prints: the id under `terminal`, as `hc ls --json` does for the tab
# bookkeeping. The same killed tab, read the same way.
cat >"$WORK/stub-finished-alt/hc" <<'STUB'
#!/usr/bin/env bash
printf '{"terminals":[{"terminal":"t1","tab":"tb1","name":"w1","state":"finished","reason":"killed","exit_code":1}]}\n'
STUB
chmod +x "$WORK/stub-finished/hc" "$WORK/stub-live/hc" "$WORK/stub-empty/hc" "$WORK/stub-finished-alt/hc"
# herdr-app: a tab close answers ok and the tab is gone from the next `ls`, keyed off a flag file so
# the close is observed rather than asserted.
cat >"$WORK/herdr-app" <<STUB
#!/usr/bin/env bash
FLAG="$WORK/tab-closed"
case "\$1 \$2" in
"do tab.close") : >"\$FLAG" ;;
esac
if [ "\$1" = ls ]; then
	if [ -e "\$FLAG" ]; then
		printf '{"spaces":[{"id":"sp1","tabs":[{"id":"tb-boss","name":"Boss"}]}]}\n'
	else
		printf '{"spaces":[{"id":"sp1","tabs":[{"id":"tb-boss","name":"Boss"},{"id":"tb1","name":"w1"}]}]}\n'
	fi
	exit 0
fi
printf '{}\n'
STUB
chmod +x "$WORK/herdr-app"
export PATH="$WORK:$PI_SPACE_ROOT/bin:$PATH"

SD="$PI_SPACE_ROOT/state/spaces/demo"
SPEC="$SD/specs/w1.md"
REPORT="$SD/reports/w1.md"
DECISIONS="$SD/state/decisions.jsonl"
printf '# Worker w1\n\nMission: test fixture\n' >"$SPEC"
# A space record: without one, `close` writes the joined pre-space file, and this fixture is a space
# with a folder that has no git, so the close path here needs no repository.
cat >"$SD/space.json" <<JSON
{"name":"demo","id":"sp1","kind":"project","project":"$WORK/proj","git":false,"terminals":[],"tabs":[]}
JSON

write_record() {
	cat >"$SD/delegations.json" <<JSON
{"w1":{"slug":"w1","kind":"tab","space":"sp1","spaceName":"demo","tab":"tb1","terminal":"t1","cwd":"$WORK/proj","mode":"sandboxed","thinking":"low","spec":"$SPEC","report":"$REPORT"}}
JSON
}
# The wipe step `close` insists on, in both places it is read from: the space has no space.json in
# this fixture, so `close` stays on the pre-space decisions file, and `sweep` writes the space's.
write_wipe() {
	printf '{"timestamp":"2026-12-08T00:00:00.000Z","command":"wipe","decision":"skipped","reason":"fixture","slug":"w1"}\n' >"$DECISIONS"
	printf '{"timestamp":"2026-12-08T00:00:00.000Z","command":"wipe","decision":"skipped","reason":"fixture","slug":"w1"}\n' >"$PI_SPACE_ROOT/state/decisions.jsonl"
}
write_report() {
	cat >"$REPORT" <<'MD'
# Worker w1

Mission: test fixture

## Evidence

Command: true

Output (last 20 lines):

```
ok
```
MD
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
word() { OUT=$("$@" 2>"$WORK/err"); RC=$?; ERR=$(cat "$WORK/err"); }
both() { OUT=$("$@" 2>&1); RC=$?; }
has() { case $OUT in *"$1"*) return 0 ;; esac; return 1; }
has_err() { case $ERR in *"$1"*) return 0 ;; esac; return 1; }
reset() {
	write_record
	rm -f "$REPORT" "$DECISIONS" "$PI_SPACE_ROOT/state/decisions.jsonl" "$WORK/tab-closed"
}

# ---------------------------------------- 1. a finished terminal is gone --
new_case 'a record whose terminal herdr lists as finished reads gone'
reset
PATH="$WORK/stub-finished:$PATH" word "$DELEGATE" status w1
if [ "$OUT" = gone ]; then pass 'status says gone'; else fail "status said '$OUT'" "$OUT" "$ERR"; fi
PATH="$WORK/stub-finished:$PATH" both "$DELEGATE" list
case $OUT in
*w1*gone*) pass 'list marks the row gone' ;;
*) fail 'list does not mark the row gone' "$OUT" ;;
esac

new_case 'a finished terminal keyed `terminal` instead of `id` reads gone too'
reset
PATH="$WORK/stub-finished-alt:$PATH" word "$DELEGATE" status w1
if [ "$OUT" = gone ]; then pass 'status says gone'; else fail "status said '$OUT'" "$OUT" "$ERR"; fi

# ---------------------------------------- 2. a live terminal still works --
new_case 'the same record with a live terminal still reads working'
reset
PATH="$WORK/stub-live:$PATH" word "$DELEGATE" status w1
if [ "$OUT" = working ]; then pass 'status says working'; else fail "status said '$OUT'" "$OUT" "$ERR"; fi
PATH="$WORK/stub-live:$PATH" both "$DELEGATE" close w1
if [ "$RC" -ne 0 ] && has 'it is working'; then pass 'close still refuses a live worker'; else fail "close did not refuse a live worker (exit $RC)" "$OUT"; fi

# ---------------------------------------- 3. close goes through on a dead tab --
new_case 'close a worker whose terminal is finished'
reset
write_wipe
PATH="$WORK/stub-finished:$PATH" word "$DELEGATE" close w1
if [ "$RC" -eq 0 ]; then pass 'close succeeds'; else fail "close refused (exit $RC)" "$OUT" "$ERR"; fi
if [ ! -e "$WORK/err" ] || ! grep -q 'it is working' "$WORK/err"; then pass 'no "it is working" refusal'; else fail 'close still refused it as working' "$ERR"; fi
if ! grep -q '"w1"' "$SD/delegations.json" 2>/dev/null; then pass 'the record is gone'; else fail 'the record is still there' "$(cat "$SD/delegations.json")"; fi
if [ -f "$SPEC" ]; then pass 'the spec stays on disk'; else fail 'the spec was deleted'; fi

# ---------------------------------------- 4. sweep drops it and records why --
new_case 'sweep closes a gone worker and records the terminal'
reset
PATH="$WORK/stub-finished:$PATH" both "$DELEGATE" sweep
if has 'close  w1'; then pass 'sweep prints close'; else fail 'sweep did not close it' "$OUT"; fi
if ! grep -q '"w1"' "$SD/delegations.json" 2>/dev/null; then pass 'the entry is removed'; else fail 'the entry stayed' "$(cat "$SD/delegations.json")"; fi
if [ -f "$DECISIONS" ]; then pass 'a decisions line is written'; else fail 'no decisions line' "$OUT"; fi
if grep -q 'terminal t1 finished' "$DECISIONS" 2>/dev/null; then pass 'the line names the terminal and herdr reason'; else fail 'the line does not name the terminal' "$(cat "$DECISIONS" 2>/dev/null)"; fi
if [ "$(grep -c '"w1"' "$DECISIONS" 2>/dev/null)" = 1 ]; then pass 'exactly one line'; else fail 'not exactly one line' "$(cat "$DECISIONS" 2>/dev/null)"; fi
if [ -f "$SPEC" ]; then pass 'the spec stays'; else fail 'the spec was deleted'; fi
if [ ! -e "$REPORT" ]; then pass 'no report is invented for it'; else fail 'it wrote a report' "$(cat "$REPORT")"; fi

# ---------------------------------------- 5. an empty answer is not a dead tab --
new_case 'a herdr that answers an empty list still reads unknown'
reset
PATH="$WORK/stub-empty:$PATH" word "$DELEGATE" status w1
if [ "$OUT" = unknown ]; then pass 'status says unknown'; else fail "status said '$OUT'" "$OUT" "$ERR"; fi
if has_err 'hc server restart'; then pass 'the repair goes to stderr'; else fail 'no repair line' "$ERR"; fi
PATH="$WORK/stub-empty:$PATH" both "$DELEGATE" sweep
if has 'keep   w1'; then pass 'sweep keeps it'; else fail 'sweep did not keep an unknown worker' "$OUT"; fi
if grep -q '"w1"' "$SD/delegations.json" 2>/dev/null; then pass 'the entry stays'; else fail 'the entry was dropped on an unaskable herdr'; fi

# ---------------------------------------- 6. the report outranks the dead tab --
new_case 'a finished terminal beside a written report is reported'
reset
write_report
PATH="$WORK/stub-finished:$PATH" word "$DELEGATE" status w1
if [ "$OUT" = reported ]; then pass 'status says reported'; else fail "status said '$OUT'" "$OUT" "$ERR"; fi
PATH="$WORK/stub-finished:$PATH" both "$DELEGATE" sweep
if ! has 'close  w1 (gone'; then pass 'sweep does not call it gone'; else fail 'the report was ignored for the tab' "$OUT"; fi

printf '\n%d passed, %d failed\n' "$PASS_N" "$FAIL_N"
[ "$FAIL_N" -eq 0 ]
