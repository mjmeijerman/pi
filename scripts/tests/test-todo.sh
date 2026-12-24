#!/usr/bin/env bash
# Tests for bin/todo — the per-space todo / decision-inbox state layer.
#
# Why these exist: the workflow plan's section 5 puts what needs the person in one file per space
# (state/spaces/<slug>/todos.jsonl) instead of in a scrollback; later workers and the chat UI read
# and write that file through bin/todo. The contract pinned here:
#
#   1. absent state is an empty list, never an error (a space with no todos yet);
#   2. add writes one JSON record per line with every documented field, a stable id, and list
#      shows it in text and as a JSON array;
#   3. the id is stable: same space + source → same id, re-adding updates and reopens, never
#      duplicates; no source → a fresh unique id each time;
#   4. done closes one todo by hand, is idempotent, and names the missing id on stderr;
#   5. auto-resolve closes every open todo from one source, leaves other sources alone, and is a
#      no-op (empty array) the second time, because the source condition is already gone;
#   6. list --all spans every space and tags each record with its space;
#   7. invalid slugs, empty text, bad priority, bad status and unknown options exit 2 with stderr;
#   8. ten concurrent writers lose nothing and eight concurrent writers of one source leave one
#      record — the lock and the atomic rename, read back from the file itself;
#   9. sourcing bin/todo defines the functions and runs nothing, so later workers can call it;
#  10. blank and corrupt lines in the jsonl do not break reads or writes.
#
# No network, no model: a throwaway PI_SPACE_ROOT and node for JSON reads.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
TODO="${PI_TODO:-$ROOT/bin/todo}"
[ -x "$TODO" ] || {
	printf 'FATAL: %s is missing or not executable\n' "$TODO" >&2
	exit 1
}
command -v node >/dev/null 2>&1 || {
	printf 'FATAL: node is not on PATH\n' >&2
	exit 1
}

WORK="$(mktemp -d)"
trap 'rm -rf -- "$WORK"' EXIT
export PI_SPACE_ROOT="$WORK/root"
STATE="$PI_SPACE_ROOT/state/spaces"
mkdir -p "$PI_SPACE_ROOT"

PASS_N=0
FAIL_N=0
CASE_N=0
CASE=""
OUT=""
ERR=""
STATUS=0

pass() { PASS_N=$((PASS_N + 1)); printf 'ok   %s: %s\n' "$CASE" "$1"; }
fail() {
	FAIL_N=$((FAIL_N + 1))
	printf 'FAIL %s: %s\n' "$CASE" "$1"
	shift
	while [ "$#" -gt 0 ]; do printf '       %s\n' "$1"; shift; done
}
case_start() {
	CASE_N=$((CASE_N + 1))
	CASE=$1
	OUT=""
	ERR=""
	STATUS=0
}

# run — the command's verdict in STATUS, its two streams in OUT and ERR.
run() {
	OUT="$("$@" 2>"$WORK/stderr")"
	STATUS=$?
	ERR="$(cat "$WORK/stderr")"
}

# jget <json> <js-expression on r> — one field out of a JSON value.
jget() {
	node -e 'const r = JSON.parse(process.argv[1]); process.stdout.write(String(eval(process.argv[2])))' "$1" "$2"
}

# expect_ok — exit 0 and silent on stderr.
expect_ok() {
	[ "$STATUS" -eq 0 ] || {
		fail "expected exit 0, got $STATUS" "stderr: ${ERR:-<empty>}" "stdout: ${OUT:-<empty>}"
		return 1
	}
	[ -z "$ERR" ] || {
		fail "expected a silent success" "$ERR"
		return 1
	}
	return 0
}

# expect_usage_err <needle> — exit 2, stderr names the failure.
expect_usage_err() {
	local needle=${1:-}
	if [ "$STATUS" -ne 2 ]; then
		fail "expected exit 2, got $STATUS" "stdout: ${OUT:-<empty>}" "stderr: ${ERR:-<empty>}"
		return 1
	fi
	if [ -z "$ERR" ]; then
		fail "the refusal was silent" "stdout: ${OUT:-<empty>}"
		return 1
	fi
	if [ -n "$needle" ] && ! printf '%s' "$ERR" | grep -qF -- "$needle"; then
		fail "stderr does not say '$needle'" "$ERR"
		return 1
	fi
	pass "exit 2, stderr names the failure"
	return 0
}

# lines <file> — how many non-empty lines the file holds.
lines() { grep -c . "$1" 2>/dev/null || true; }

# --- 1. absent state ---------------------------------------------------------------------------
case_start 'absent state is an empty list'
run "$TODO" list harness --json
if expect_ok && [ "$OUT" = "[]" ]; then pass 'list --json on a space with no todos is []'
else fail "expected [] and exit 0, got '$OUT'" "stderr: $ERR"; fi

run "$TODO" list harness
if expect_ok && [ -z "$OUT" ]; then pass 'list (text) on absent state prints nothing'
else fail "expected empty text output, got '$OUT'" "stderr: $ERR"; fi

run "$TODO" list --all --json
if expect_ok && [ "$OUT" = "[]" ]; then pass 'list --all --json with no state at all is []'
else fail "expected [] and exit 0, got '$OUT'" "stderr: $ERR"; fi

run "$TODO" auto-resolve harness --source spec:none --json
if expect_ok && [ "$OUT" = "[]" ]; then pass 'auto-resolve on absent state is a no-op'
else fail "expected [] and exit 0, got '$OUT'" "stderr: $ERR"; fi

# --- 2. add and list ---------------------------------------------------------------------------
case_start 'add writes the documented record and list shows it'
run "$TODO" add harness "Approve spec" --why "worker is blocked" --source "spec:w1" --priority high --json
REC="$OUT"
if expect_ok; then
	if printf '%s' "$REC" | grep -qE '"id":"t-[0-9a-f]{10}"' &&
		[ "$(jget "$REC" 'r.space')" = harness ] &&
		[ "$(jget "$REC" 'r.text')" = 'Approve spec' ] &&
		[ "$(jget "$REC" 'r.why')" = 'worker is blocked' ] &&
		[ "$(jget "$REC" 'r.source')" = 'spec:w1' ] &&
		[ "$(jget "$REC" 'r.status')" = 'open' ] &&
		[ "$(jget "$REC" 'r.priority')" = 'high' ] &&
		[ "$(jget "$REC" 'r.resolved_by')" = 'null' ] &&
		[ -n "$(jget "$REC" 'r.created_at')" ] &&
		[ -n "$(jget "$REC" 'r.updated_at')" ]; then
		pass 'all record fields are present and correct'
	else
		fail 'a record field is wrong' "$REC"
	fi
fi
FILE="$STATE/harness/todos.jsonl"
if [ -f "$FILE" ] && [ "$(lines "$FILE")" -eq 1 ]; then
	pass 'the record landed as one line of state/spaces/harness/todos.jsonl'
else
	fail 'todos.jsonl is missing or not one line' "$(cat "$FILE" 2>/dev/null)"
fi
run "$TODO" list harness
if expect_ok && printf '%s' "$OUT" | grep -qF "t-" && printf '%s' "$OUT" | grep -qF "Approve spec" &&
	printf '%s' "$OUT" | grep -qF "source=spec:w1"; then
	pass 'text list prints the id, text and source'
else
	fail 'text list does not show the todo' "$OUT"
fi
run "$TODO" list harness --json
if expect_ok && [ "$(jget "$OUT" 'r.length')" = 1 ] && [ "$(jget "$OUT" 'r[0].id')" = "$(jget "$REC" 'r.id')" ]; then
	pass 'JSON list returns the record'
else
	fail 'JSON list is wrong' "$OUT"
fi

# --- 3. stable ids -----------------------------------------------------------------------------
case_start 'ids are stable per source and unique without one'
ID1="$(jget "$REC" 'r.id')"
run "$TODO" add harness "Approve spec (updated)" --why "worker is blocked" --source "spec:w1" --priority normal --json
REC2="$OUT"
if expect_ok && [ "$(jget "$REC2" 'r.id')" = "$ID1" ] && [ "$(jget "$REC2" 'r.text')" = 'Approve spec (updated)' ] &&
	[ "$(lines "$FILE")" -eq 1 ]; then
	pass 'same source → same id, text updated, still one line'
else
	fail 're-adding the same source duplicated or lost the record' "$(cat "$FILE")"
fi
EXPECTED_ID="t-$(node -e 'const c=require("crypto");process.stdout.write(c.createHash("sha1").update("harness\nspec:w1").digest("hex").slice(0,10))')"
if [ "$ID1" = "$EXPECTED_ID" ]; then pass "the id is the pinned sha1-derived one ($ID1)"
else fail "expected id $EXPECTED_ID, got $ID1"; fi

run "$TODO" add harness "Manual one" --json
A="$OUT"
run "$TODO" add harness "Manual two" --json
B="$OUT"
if expect_ok && [ "$(jget "$A" 'r.id')" != "$(jget "$B" 'r.id')" ] && [ "$(lines "$FILE")" -eq 3 ]; then
	pass 'without a source each add gets a fresh unique id'
else
	fail 'manual adds collided or were lost' "a=$(jget "$A" 'r.id' 2>/dev/null) b=$(jget "$B" 'r.id' 2>/dev/null) lines=$(lines "$FILE")"
fi

# --- 4. done -----------------------------------------------------------------------------------
case_start 'done closes one todo by hand and is idempotent'
ID_A="$(jget "$A" 'r.id')"
run "$TODO" done harness "$ID_A" --json
DONE1="$OUT"
if expect_ok && [ "$(jget "$DONE1" 'r.status')" = done ] && [ "$(jget "$DONE1" 'r.resolved_by')" = manual ] &&
	[ -n "$(jget "$DONE1" 'r.resolved_at')" ]; then
	pass 'done sets status done with resolved_by manual and a timestamp'
else
	fail 'done did not produce a done record' "$DONE1"
fi
run "$TODO" done harness "$ID_A" --json
DONE2="$OUT"
if expect_ok && [ "$(jget "$DONE2" 'r.resolved_at')" = "$(jget "$DONE1" 'r.resolved_at')" ]; then
	pass 'done on an already-done todo is idempotent, same timestamp'
else
	fail 'second done changed the record' "$DONE2"
fi
run "$TODO" list harness --json
OPEN="$OUT"
if [ "$(jget "$OPEN" 'r.length')" = 2 ] && ! printf '%s' "$OPEN" | grep -qF "$ID_A"; then
	pass 'list defaults to open and hides the done todo'
else
	fail 'open list should hold 2 records without the done id' "$OPEN"
fi
run "$TODO" list harness --status done --json
if [ "$(jget "$OUT" 'r.length')" = 1 ] && [ "$(jget "$OUT" 'r[0].id')" = "$ID_A" ]; then
	pass '--status done shows exactly the done todo'
else
	fail '--status done is wrong' "$OUT"
fi
run "$TODO" list harness --status all --json
if [ "$(jget "$OUT" 'r.length')" = 3 ]; then pass '--status all shows open and done'
else fail '--status all should show 3 records' "$OUT"; fi
run "$TODO" done harness t-doesnotexist
if [ "$STATUS" -ne 0 ] && printf '%s' "$ERR" | grep -qF 't-doesnotexist' && [ -n "$ERR" ]; then
	pass 'done on an unknown id fails and names the id on stderr'
else
	fail "expected a non-zero exit naming the id, got $STATUS" "stderr: $ERR"
fi

# --- 5. auto-resolution ------------------------------------------------------------------------
case_start 'auto-resolve closes the source todo and leaves the rest open'
run "$TODO" add alpha "Merge PR 42" --source "pr:42" --priority high --json
M1="$OUT"
run "$TODO" add alpha "Approve and merge PR 42" --source "pr:42" --json
M2="$OUT"
run "$TODO" add alpha "Fix access" --source "access:api-key" --json
M3="$OUT"
run "$TODO" add alpha "Manual note" --json
M4="$OUT"
# One source is one todo: the two pr:42 adds landed in one record (M2's text, M1's id).
if [ "$(jget "$M1" 'r.id')" = "$(jget "$M2" 'r.id')" ] && [ "$(lines "$STATE/alpha/todos.jsonl")" -eq 3 ]; then
	pass 'the same source is one todo, not a duplicate (3 records: pr:42, access, manual)'
else
	fail 'same-source adds in alpha did not collapse to one record' "$(cat "$STATE/alpha/todos.jsonl" 2>/dev/null)"
fi
run "$TODO" auto-resolve alpha --source "pr:42" --reason "PR 42 merged" --json
RES="$OUT"
if expect_ok && [ "$(jget "$RES" 'r.length')" = 1 ]; then pass 'the open todo of that source was resolved'
else fail 'expected 1 resolved record' "$RES"; fi
if [ "$(jget "$RES" 'r[0].status')" = done ] && [ "$(jget "$RES" 'r[0].resolved_by')" = auto ] &&
	[ "$(jget "$RES" 'r[0].resolution_reason')" = 'PR 42 merged' ]; then
	pass 'the resolved record says status done, resolved_by auto and the reason'
else
	fail 'auto-resolved record fields are wrong' "$RES"
fi
ALPHA_FILE="$STATE/alpha/todos.jsonl"
run "$TODO" list alpha --json
if [ "$(jget "$OUT" 'r.length')" = 2 ] &&
	printf '%s' "$OUT" | grep -qF 'access:api-key' && printf '%s' "$OUT" | grep -qF 'Manual note' &&
	! printf '%s' "$OUT" | grep -qF 'pr:42'; then
	pass 'other sources and manual todos stay open'
else
	fail 'open list after auto-resolve is wrong' "$OUT"
fi
run "$TODO" add alpha "PR 42 is back" --source "pr:42" --json
if expect_ok && [ "$(jget "$OUT" 'r.id')" = "$(jget "$M1" 'r.id')" ] && [ "$(jget "$OUT" 'r.status')" = open ] &&
	[ -n "$(jget "$OUT" 'r.reopened_at')" ] && [ "$(lines "$ALPHA_FILE")" -eq 3 ]; then
	pass 're-adding a resolved source reopens the same id, still three records'
else
	fail 're-adding a resolved source did not reopen it' "$OUT"
fi
run "$TODO" auto-resolve alpha --source "pr:42" --reason "PR 42 merged" --json
if expect_ok && [ "$(jget "$OUT" 'r.length')" = 1 ] && [ "$(jget "$OUT" 'r[0].status')" = done ]; then
	pass 'auto-resolve closes the reopened todo again'
else
	fail 'auto-resolve did not close the reopened todo' "$OUT"
fi
run "$TODO" auto-resolve alpha --source "pr:42" --json
if expect_ok && [ "$OUT" = "[]" ] && [ "$(lines "$ALPHA_FILE")" -eq 3 ]; then
	pass 'auto-resolve with the condition already gone is a no-op: [] and the file unchanged'
else
	fail 'a repeat auto-resolve changed something' "$OUT"
fi
run "$TODO" done alpha "$(jget "$M4" 'r.id')" --json
run "$TODO" auto-resolve alpha --source "access:api-key" --reason "key added" --json
if expect_ok && [ "$(jget "$OUT" 'r.length')" = 1 ] && [ "$(jget "$OUT" 'r[0].source')" = 'access:api-key' ]; then
	pass 'a later auto-resolve closes only its own remaining source'
else
	fail 'later auto-resolve is wrong' "$OUT"
fi

# --- 6. global --all ---------------------------------------------------------------------------
case_start 'list --all spans every space'
run "$TODO" add beta "Review beta PR" --source "pr:7" --json
G1="$OUT"
run "$TODO" add gamma "Done in gamma" --json
run "$TODO" done gamma "$(jget "$OUT" 'r.id')" --json
run "$TODO" list --all --json
ALL_OPEN="$OUT"
# Open across spaces so far: beta's 1 plus harness's 2 (spec:w1, Manual two); alpha is all done.
if expect_ok && [ "$(jget "$ALL_OPEN" 'r.length')" = 3 ] &&
	printf '%s' "$ALL_OPEN" | grep -qF '"space":"beta"' && printf '%s' "$ALL_OPEN" | grep -qF '"space":"harness"' &&
	! printf '%s' "$ALL_OPEN" | grep -qF '"space":"gamma"'; then
	pass 'open todos from beta and harness, each tagged with its space; done spaces absent'
else
	fail 'list --all open is wrong' "$ALL_OPEN"
fi
run "$TODO" list --all --status all --json
ALL_ALL="$OUT"
# All records so far: harness 3, alpha 3, beta 1, gamma 1.
if [ "$(jget "$ALL_ALL" 'r.length')" = 8 ] && printf '%s' "$ALL_ALL" | grep -qF '"space":"gamma"'; then
	pass 'list --all --status all includes gamma'
else
	fail 'list --all --status all is wrong' "$ALL_ALL"
fi
run "$TODO" list --all
if expect_ok && printf '%s' "$OUT" | grep -qF 'beta' && printf '%s' "$OUT" | grep -qF 'Review beta PR'; then
	pass 'text list --all names the space beside its todos'
else
	fail 'text list --all is wrong' "$OUT"
fi
run "$TODO" --all --json
if expect_ok && [ "$(jget "$OUT" 'r.length')" = 3 ]; then pass 'bin/todo --all is the same listing'
else fail 'bin/todo --all alias is wrong' "$OUT"; fi

# --- 7. invalid inputs -------------------------------------------------------------------------
case_start 'invalid inputs exit 2 with a reason on stderr'
run "$TODO" add '../escape' 'text'
expect_usage_err 'invalid space name'
run "$TODO" add 'Bad_Slug' 'text'
expect_usage_err 'invalid space name'
run "$TODO" add harness ''
expect_usage_err 'non-empty text'
run "$TODO" add harness '   '
expect_usage_err 'non-empty text'
run "$TODO" add harness 'text' --priority urgent
expect_usage_err 'priority'
run "$TODO" add harness 'text' --nope
expect_usage_err 'unknown option'
run "$TODO" frobnicate
expect_usage_err 'unknown command'
run "$TODO" list harness --status maybe
expect_usage_err 'status'
run "$TODO" list --all harness
expect_usage_err '--all'
run "$TODO" auto-resolve harness
expect_usage_err '--source'
run "$TODO" done harness
expect_usage_err 'id'
run "$TODO" done '../escape' t-123
expect_usage_err 'invalid space name'
run "$TODO" list 'Bad Slug' --json
expect_usage_err 'invalid space name'

# --- 8. concurrent writes ----------------------------------------------------------------------
case_start 'concurrent writers lose nothing'
for i in 1 2 3 4 5 6 7 8 9 10; do
	(
		"$TODO" add race "task $i" --json >"$WORK/race.$i.json" 2>"$WORK/race.$i.err"
		printf '%s\n' "$?" >"$WORK/race.$i.rc"
	) &
done
wait
RACE_FILE="$STATE/race/todos.jsonl"
BAD_RC=$(grep -L '^0$' "$WORK"/race.*.rc 2>/dev/null | wc -l | tr -d ' ')
if [ "$BAD_RC" = 0 ] && [ "$(lines "$RACE_FILE")" -eq 10 ]; then
	pass 'ten parallel adds: all exited 0 and ten lines landed'
else
	fail 'a parallel add failed or was lost' "bad rc files: $BAD_RC" "lines: $(lines "$RACE_FILE" 2>/dev/null)"
fi
UNIQUE_IDS=$(node -e '
	const fs = require("fs");
	let rows = [];
	try {
		for (const line of fs.readFileSync(process.argv[1], "utf8").split("\n")) {
			const t = line.trim(); if (!t) continue;
			try { rows.push(JSON.parse(t).id); } catch { rows.push("BAD"); }
		}
	} catch {}
	process.stdout.write(String(new Set(rows).size) + ":" + rows.filter(x => x === "BAD").length);
' "$RACE_FILE")
if [ "$UNIQUE_IDS" = "10:0" ]; then pass 'all ten lines parse and hold ten unique ids'
else fail "expected 10 unique parsed ids, got $UNIQUE_IDS"; fi
run "$TODO" list race --json
if [ "$(jget "$OUT" 'r.length')" = 10 ]; then pass 'list reads all ten back'
else fail 'list does not see all ten' "$OUT"; fi
LEFTOVER=$(find "$STATE/race" -name '*.tmp.*' 2>/dev/null | wc -l | tr -d ' ')
if [ "$LEFTOVER" = 0 ]; then pass 'no temp files left behind'
else fail "leftover temp files: $LEFTOVER"; fi

case_start 'concurrent writers of one source collapse to one record'
for i in 1 2 3 4 5 6 7 8; do
	(
		"$TODO" add dedupe "same $i" --source "same:key" --json >/dev/null 2>"$WORK/dedupe.$i.err"
		printf '%s\n' "$?" >"$WORK/dedupe.$i.rc"
	) &
done
wait
DEDUPE_FILE="$STATE/dedupe/todos.jsonl"
BAD_RC=$(grep -L '^0$' "$WORK"/dedupe.*.rc 2>/dev/null | wc -l | tr -d ' ')
if [ "$BAD_RC" = 0 ] && [ "$(lines "$DEDUPE_FILE")" -eq 1 ]; then
	pass 'eight parallel adds of one source: all exited 0, one line survived'
else
	fail 'same-source race left the wrong number of lines' "bad rc: $BAD_RC" "lines: $(lines "$DEDUPE_FILE" 2>/dev/null)"
fi
if node -e 'const o=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8").trim());process.exit(o.source==="same:key"&&o.space==="dedupe"?0:1)' "$DEDUPE_FILE"; then
	pass 'the surviving line parses and holds the source'
else
	fail 'the surviving line is not valid' "$(cat "$DEDUPE_FILE" 2>/dev/null)"
fi

# --- 9. sourceable -----------------------------------------------------------------------------
case_start 'sourcing bin/todo runs nothing and defines the functions'
SOURCE_OUT="$(env PI_SPACE_ROOT="$WORK/source-root" bash -c '. "$1"' _ "$TODO" 2>&1)"
if [ -z "$SOURCE_OUT" ] && [ ! -e "$WORK/source-root/state" ]; then
	pass 'sourcing printed nothing and created no state'
else
	fail 'sourcing did work or spoke' "$SOURCE_OUT"
fi
LIB_OUT="$(env PI_SPACE_ROOT="$WORK/source-root" bash -c '
	. "$1"
	rec=$(todo_add srcspace "from lib" "why lib" "src:1" high) || exit 1
	id=$(node -e "process.stdout.write(JSON.parse(process.argv[1]).id)" "$rec")
	todo_list_json srcspace open
	todo_done srcspace "$id" >/dev/null || exit 1
	todo_auto_resolve srcspace "src:1" "gone" >/dev/null || exit 1
' _ "$TODO" 2>&1)"
if printf '%s' "$LIB_OUT" | node -e '
	let s = ""; process.stdin.on("data", d => s += d); process.stdin.on("end", () => {
		const rows = JSON.parse(s);
		process.exit(Array.isArray(rows) && rows.length === 1 && rows[0].text === "from lib" && rows[0].priority === "high" ? 0 : 1);
	});
'; then
	pass 'todo_add, todo_list_json, todo_done and todo_auto_resolve work when sourced'
else
	fail 'the sourced functions failed' "$LIB_OUT"
fi

# --- 10. dirty file tolerated ------------------------------------------------------------------
case_start 'blank and corrupt lines do not break reads or writes'
mkdir -p "$STATE/dirty"
printf '\nnot json\n{"id":"t-keep000001","space":"dirty","text":"kept","status":"open","priority":"normal","source":"","why":""}\n' >"$STATE/dirty/todos.jsonl"
run "$TODO" list dirty --json
if expect_ok && [ "$(jget "$OUT" 'r.length')" = 1 ] && [ "$(jget "$OUT" 'r[0].id')" = 't-keep000001' ]; then
	pass 'list skips the blank and corrupt lines and returns the valid one'
else
	fail 'list choked on a dirty file' "$OUT"
fi
run "$TODO" add dirty "after corrupt" --json
if expect_ok && [ "$(lines "$STATE/dirty/todos.jsonl")" -eq 2 ] &&
	node -e '
		for (const line of require("fs").readFileSync(process.argv[1], "utf8").split("\n")) {
			if (line.trim()) JSON.parse(line);
		}
	' "$STATE/dirty/todos.jsonl"; then
	pass 'add rewrites the file clean with the new record'
else
	fail 'add left a corrupt file behind' "$(cat "$STATE/dirty/todos.jsonl" 2>/dev/null)"
fi

printf '\n== test-todo: %d case(s), %d ok, %d failed\n' "$CASE_N" "$PASS_N" "$FAIL_N"
[ "$FAIL_N" -eq 0 ]
