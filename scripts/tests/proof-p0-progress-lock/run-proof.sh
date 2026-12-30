#!/usr/bin/env bash
# run-proof.sh — deterministic proof for the phase-1 autonomous-progress lock/publication model.
#
# Usage: bash scripts/tests/proof-p0-progress-lock/run-proof.sh
# Exit 0 only when every check passed. No production file is read or written; all state lives in
# a throwaway directory under $TMPDIR. No network port is opened.
# shellcheck shell=bash
set -uo pipefail

HERE=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd) || exit 2
WORKER=$HERE/worker.sh
REPO=$(cd -- "$HERE/../../.." && pwd) || exit 2
TMPROOT=$(mktemp -d "${TMPDIR:-/tmp}/proof-p0-progress-lock.XXXXXX") || exit 2
trap 'rm -rf -- "$TMPROOT"' EXIT

PASSED=0
FAILED=0
S=""
BG_PID=""
READY_LINE=""

pass() {
	printf 'PASS %s\n' "$1"
	PASSED=$((PASSED + 1))
}

fail() {
	printf 'FAIL %s\n' "$1" >&2
	FAILED=$((FAILED + 1))
}

assert_eq() { # <name> <actual> <expected>
	if [ "$2" = "$3" ]; then pass "$1"; else fail "$1 (got '$2', wanted '$3')"; fi
}

assert_contains() { # <name> <haystack> <needle>
	case $2 in
	*"$3"*) pass "$1" ;;
	*) fail "$1 (wanted '$3' in: $2)" ;;
	esac
}

init_state() { # <case-name>
	if [ -n "${READY_FD:-}" ]; then exec {READY_FD}<&-; fi
	if [ -n "${GO_FD:-}" ]; then exec {GO_FD}<&-; fi
	S=$TMPROOT/$1
	mkdir -p "$S/root/gen" "$S/root/events"
	PROOF_ROOT=$S/root
	PROOF_READY_FIFO=$S/ready.fifo
	PROOF_GO_FIFO=$S/go.fifo
	export PROOF_ROOT PROOF_READY_FIFO PROOF_GO_FIFO
	mkfifo "$PROOF_READY_FIFO" "$PROOF_GO_FIFO"
	exec {READY_FD}<>"$PROOF_READY_FIFO"
	exec {GO_FD}<>"$PROOF_GO_FIFO"
}

spawn_bg() { # <barrier-point> <logfile> <worker args...>
	local point=$1 log=$2
	shift 2
	PROOF_BARRIER_POINT=$point bash "$WORKER" "$@" >"$log" 2>&1 &
	BG_PID=$!
}

wait_ready() {
	READY_LINE=""
	if ! IFS= read -r -t 20 -u "$READY_FD" READY_LINE; then
		fail "barrier FIFO timed out"
		return 1
	fi
	return 0
}

release_child() {
	printf 'go\n' >&"$GO_FD"
}

release_many() { # <n>
	local n=$1 i
	for ((i = 0; i < n; i++)); do
		printf 'go\n' >&"$GO_FD"
	done
}

kill_bg() { # <pid>
	kill -9 "$1" 2>/dev/null || true
	wait "$1" 2>/dev/null || true
}

run_worker() { # <logfile> <args...>
	local log=$1
	shift
	PROOF_BARRIER_POINT= bash "$WORKER" "$@" >"$log" 2>&1
}

count_finals() { # <dir>
	local dir=$1 n=0 f
	shopt -s nullglob
	for f in "$dir"/[0-9][0-9][0-9][0-9][0-9][0-9]; do
		[ -f "$f" ] && n=$((n + 1))
	done
	shopt -u nullglob
	printf '%s' "$n"
}

count_temps() { # <dir>
	local dir=$1 n=0 f
	shopt -s nullglob
	for f in "$dir"/.tmp.*; do
		[ -e "$f" ] || [ -L "$f" ] && n=$((n + 1))
	done
	shopt -u nullglob
	printf '%s' "$n"
}

age_lock_stale() {
	[ -d "$PROOF_ROOT/lock.d" ] || return 0
	touch -d '10 seconds ago' "$PROOF_ROOT/lock.d" 2>/dev/null || true
	[ -f "$PROOF_ROOT/lock.d/owner" ] &&
		touch -d '10 seconds ago' "$PROOF_ROOT/lock.d/owner" 2>/dev/null || true
	return 0
}

# --- case 1: stop while the shared records_lock is held longer than its timeout ----------------
case1() {
	local records holder out rc ms start_ns end_ns
	init_state case1
	records=$S/records.json
	printf '{}\n' >"$records"
	PROOF_BARRIER_POINT=records-held RECORDS_LOCK_WAIT=30 bash "$WORKER" hold-records "$records" \
		>"$S/holder.log" 2>&1 &
	holder=$!
	wait_ready || return 0
	assert_contains "1 shared records_lock acquired by holder" "$READY_LINE" "records-held"

	if RECORDS_LOCK_WAIT=2 bash -c '. "$1/bin/records-lib.sh"; records_lock "$2"' _ "$REPO" "$records" \
		>"$S/control.log" 2>&1; then
		fail "1 shared records_lock was expected to stay held longer than 2s"
	else
		pass "1 shared records_lock held longer than 2s timeout"
	fi

	start_ns=$(date +%s%N)
	if timeout 1 bash "$WORKER" stop interactive >"$S/stop.log" 2>&1; then
		end_ns=$(date +%s%N)
		ms=$(((end_ns - start_ns) / 1000000))
		pass "1 stop landed via own ledger lock while shared lock held (${ms}ms)"
	else
		fail "1 stop did not land while shared records_lock held: $(cat "$S/stop.log")"
	fi

	out=$(bash "$WORKER" state 2>&1)
	assert_eq "1 fresh reader sees durable stop" "$out" "STATE stopped gen=000001 stop=000001 through=000000"

	run_worker "$S/reg.log" register worker payload
	rc=$?
	assert_eq "1 register refused exit 3" "$rc" "3"
	assert_contains "1 register refusal names stop" "$(cat "$S/reg.log")" "REFUSED stopped"

	release_child
	wait "$holder"
	assert_eq "1 shared lock holder clean unlock" "$?" "0"
	out=$(bash "$WORKER" state 2>&1)
	assert_contains "1 stop still visible after shared lock released" "$out" "STATE stopped gen=000001"

	if RECORDS_LOCK_WAIT=1 bash -c '. "$1/bin/records-lib.sh"; records_lock "$2"' _ "$REPO" "$records" \
		>"$S/control2.log" 2>&1; then
		pass "1 shared records_lock free after holder release"
	else
		fail "1 shared records_lock still held after release"
	fi
}

# --- case 2: lock replacement / deletion / stamp tamper during hold ---------------------------
case2() {
	local pid rc
	init_state case2a
	spawn_bg before-publish "$S/child.log" stop interactive
	pid=$BG_PID
	wait_ready || return 0
	assert_contains "2a barrier paused before publish with lock held" "$READY_LINE" "before-publish "
	mv "$PROOF_ROOT/lock.d" "$S/lock.old"
	mkdir "$PROOF_ROOT/lock.d"
	printf 'foreign\n' >"$PROOF_ROOT/lock.d/owner"
	release_child
	wait "$pid"
	rc=$?
	assert_eq "2a lock replacement fail-closed exit 4" "$rc" "4"
	assert_contains "2a child reported lock replacement" "$(cat "$S/child.log")" "LOCK-REPLACED"
	assert_eq "2a replacement wrote no generation" "$(count_finals "$PROOF_ROOT/gen")" "0"
	assert_eq "2a foreign lock owner left alone" "$(cat "$PROOF_ROOT/lock.d/owner")" "foreign"

	init_state case2b
	spawn_bg before-publish "$S/child.log" stop interactive
	pid=$BG_PID
	wait_ready || return 0
	assert_contains "2b barrier paused before publish with lock held" "$READY_LINE" "before-publish "
	rm -f "$PROOF_ROOT/lock.d/owner"
	rmdir "$PROOF_ROOT/lock.d"
	release_child
	wait "$pid"
	rc=$?
	assert_eq "2b lock deletion fail-closed exit 4" "$rc" "4"
	assert_contains "2b child reported lock replacement on deletion" "$(cat "$S/child.log")" "LOCK-REPLACED"
	assert_eq "2b deletion wrote no generation" "$(count_finals "$PROOF_ROOT/gen")" "0"
	if [ -e "$PROOF_ROOT/lock.d" ]; then fail "2b deleted lock recreated by child"; else pass "2b deleted lock left absent"; fi

	init_state case2c
	spawn_bg before-publish "$S/child.log" stop interactive
	pid=$BG_PID
	wait_ready || return 0
	printf 'foreign\n' >"$PROOF_ROOT/lock.d/owner"
	release_child
	wait "$pid"
	rc=$?
	assert_eq "2c owner stamp tamper fail-closed exit 4" "$rc" "4"
	assert_eq "2c tamper wrote no generation" "$(count_finals "$PROOF_ROOT/gen")" "0"
	assert_eq "2c foreign owner stamp left alone" "$(cat "$PROOF_ROOT/lock.d/owner")" "foreign"
}

# --- case 3: concurrency, stop precedence, clear rules, monotone generations ------------------
case3() {
	local i p pid out rc accepted refused n files expected ids unique
	local -a pids=()
	init_state case3a
	run_worker "$S/pre.log" register worker pre
	assert_contains "3a pre-register succeeded" "$(cat "$S/pre.log")" "OK register id=evt-000001"
	local pre_id
	pre_id=$(sed -n 's/^OK register id=//p' "$S/pre.log")

	for i in 1 2 3 4 5 6; do
		spawn_bg start "$S/reg$i.log" register worker "p$i"
		pids+=("$BG_PID")
	done
	local c
	for c in 1 2; do
		spawn_bg start "$S/cancel$c.log" cancel worker "$pre_id"
		pids+=("$BG_PID")
	done
	spawn_bg start "$S/stop.log" stop interactive
	pids+=("$BG_PID")
	local total=${#pids[@]}
	for ((i = 0; i < total; i++)); do
		wait_ready || break
	done
	release_many "$total"
	for p in "${pids[@]}"; do
		wait "$p" 2>/dev/null || true
	done

	accepted=0
	refused=0
	for i in 1 2 3 4 5 6; do
		case $(cat "$S/reg$i.log") in
		OK\ register*) accepted=$((accepted + 1)) ;;
		REFUSED\ stopped*) refused=$((refused + 1)) ;;
		*) fail "3a register $i unexpected output: $(cat "$S/reg$i.log")" ;;
		esac
	done
	assert_eq "3a every register either accepted or refused by stop" "$((accepted + refused))" "6"
	assert_contains "3a stop concurrent with registers landed" "$(cat "$S/stop.log")" "OK stop gen=000001"
	for c in 1 2; do
		assert_contains "3a concurrent cancel $c recorded" "$(cat "$S/cancel$c.log")" "OK cancel"
	done
	out=$(bash "$WORKER" state 2>&1)
	assert_contains "3a concurrent stop remains visible" "$out" "STATE stopped"

	expected=$((1 + accepted + 2))
	files=$(count_finals "$PROOF_ROOT/events")
	assert_eq "3a no lost updates (all accepted events persisted)" "$files" "$expected"
	ids=$(grep -ho ' id=evt-[0-9][0-9][0-9][0-9][0-9][0-9] ' "$PROOF_ROOT"/events/[0-9]* | sort -u | wc -l | tr -d ' ')
	unique=$ids
	assert_eq "3a no duplicate IDs" "$unique" "$expected"
	local first_last
	first_last=$(ls "$PROOF_ROOT/events" | grep -E '^[0-9]{6}$' | sort | sed -n '1p;$p' | tr '\n' ' ')
	assert_eq "3a event sequence contiguous 000001..$expected" "$first_last" "$(printf '%06d %06d ' 1 "$expected")"
	n=$(grep -L '^v1 ' "$PROOF_ROOT"/events/[0-9]* 2>/dev/null | wc -l | tr -d ' ')
	assert_eq "3a every event is versioned v1" "$n" "0"

	# clear authorization
	init_state case3b
	run_worker "$S/deny.log" clear worker
	rc=$?
	assert_eq "3b worker clear denied exit 5" "$rc" "5"
	assert_contains "3b denial names actor" "$(cat "$S/deny.log")" "DENIED clear actor=worker"
	assert_eq "3b denied clear wrote no generation" "$(count_finals "$PROOF_ROOT/gen")" "0"
	run_worker "$S/ci.log" clear interactive
	assert_contains "3b interactive clear allowed" "$(cat "$S/ci.log")" "OK clear gen=000001"
	run_worker "$S/cr.log" clear rpc
	assert_contains "3b rpc clear allowed" "$(cat "$S/cr.log")" "OK clear gen=000002"
	out=$(bash "$WORKER" state 2>&1)
	assert_contains "3b state running after clears" "$out" "STATE running"

	# stop precedence when clear already started (captured through=0) and stop lands first
	init_state case3c
	spawn_bg clear-captured "$S/clear.log" clear interactive
	pid=$BG_PID
	wait_ready || return 0
	assert_contains "3c clear captured baseline before lock" "$READY_LINE" "clear-captured 0"
	run_worker "$S/stop.log" stop interactive
	assert_contains "3c stop landed while clear paused" "$(cat "$S/stop.log")" "OK stop gen=000001"
	release_child
	wait "$pid"
	assert_eq "3c paused clear finished after stop" "$?" "0"
	assert_contains "3c clear gen immutable after stop" "$(cat "$S/clear.log")" "OK clear gen=000002 through=000000"
	out=$(bash "$WORKER" state 2>&1)
	assert_eq "3c concurrent stop precedence keeps state stopped" "$out" "STATE stopped gen=000002 stop=000001 through=000000"

	# late stop after a legitimate clear stays visible; generations monotone
	init_state case3d
	run_worker "$S/s1.log" stop interactive
	assert_contains "3d first stop gen 1" "$(cat "$S/s1.log")" "OK stop gen=000001"
	run_worker "$S/cl.log" clear interactive
	assert_contains "3d clear gen 2 observed stop 1" "$(cat "$S/cl.log")" "OK clear gen=000002 through=000001"
	out=$(bash "$WORKER" state 2>&1)
	assert_eq "3d clear after observed stop resumes running" "$out" "STATE running gen=000002 stop=000001 through=000001"
	run_worker "$S/s2.log" stop interactive
	assert_contains "3d late stop gen 3" "$(cat "$S/s2.log")" "OK stop gen=000003"
	out=$(bash "$WORKER" state 2>&1)
	assert_eq "3d late stop after clear remains visible" "$out" "STATE stopped gen=000003 stop=000003 through=000001"
	first_last=$(ls "$PROOF_ROOT/gen" | grep -E '^[0-9]{6}$' | sort | tr '\n' ' ')
	assert_eq "3d control generations monotone 1,2,3" "$first_last" "000001 000002 000003 "
}

# --- case 4: real SIGKILL at vulnerable points ------------------------------------------------
case4() {
	local pid rc out
	init_state case4a
	spawn_bg lock-acquired "$S/child.log" stop interactive
	pid=$BG_PID
	wait_ready || return 0
	assert_contains "4a barrier after lock acquired" "$READY_LINE" "lock-acquired "
	kill_bg "$pid"
	if [ -d "$PROOF_ROOT/lock.d" ] && [ -f "$PROOF_ROOT/lock.d/owner" ]; then
		pass "4a SIGKILL after lock leaves stale lock directory"
	else
		fail "4a stale lock directory missing after SIGKILL"
	fi
	LEDGER_LOCK_WAIT=1 LEDGER_LOCK_STALE=3 PROOF_BARRIER_POINT= bash "$WORKER" stop interactive >"$S/busy.log" 2>&1
	rc=$?
	assert_eq "4a fresh stale lock refuses hard exit 6" "$rc" "6"
	assert_contains "4a busy lock named" "$(cat "$S/busy.log")" "LOCK busy"
	age_lock_stale
	LEDGER_LOCK_WAIT=2 LEDGER_LOCK_STALE=3 PROOF_BARRIER_POINT= bash "$WORKER" stop interactive >"$S/recover.log" 2>&1
	rc=$?
	assert_eq "4a aged stale lock recovered by next writer" "$rc" "0"
	assert_contains "4a recovery published stop gen 1" "$(cat "$S/recover.log")" "OK stop gen=000001"
	out=$(bash "$WORKER" state 2>&1)
	assert_contains "4a recovered state stopped" "$out" "STATE stopped gen=000001"

	init_state case4b
	spawn_bg during-tempwrite "$S/child.log" register worker payload
	pid=$BG_PID
	wait_ready || return 0
	local tmp=${READY_LINE#during-tempwrite }
	assert_contains "4b barrier during temp write" "$READY_LINE" "during-tempwrite "
	if [ -f "$tmp" ]; then pass "4b partial temp exists before crash"; else fail "4b partial temp missing"; fi
	kill_bg "$pid"
	assert_eq "4b SIGKILL mid-tempwrite leaves no final event" "$(count_finals "$PROOF_ROOT/events")" "0"
	out=$(bash "$WORKER" state 2>&1)
	assert_contains "4b no half record visible after crash" "$out" "STATE running gen=0"
	age_lock_stale
	run_worker "$S/next.log" register worker next
	assert_contains "4b next register succeeds after stale recovery" "$(cat "$S/next.log")" "OK register id=evt-000001"

	init_state case4c
	spawn_bg before-publish "$S/child.log" stop interactive
	pid=$BG_PID
	wait_ready || return 0
	assert_contains "4c barrier before publication" "$READY_LINE" "before-publish "
	kill_bg "$pid"
	assert_eq "4c SIGKILL before publish leaves no stop generation" "$(count_finals "$PROOF_ROOT/gen")" "0"
	if grep -q 'OK stop' "$S/child.log"; then fail "4c killed stop claimed success"; else pass "4c killed stop never claimed success"; fi
	age_lock_stale
	run_worker "$S/retry.log" stop interactive
	assert_contains "4c retry stop succeeds durably" "$(cat "$S/retry.log")" "OK stop gen=000001"
	out=$(bash "$WORKER" state 2>&1)
	assert_contains "4c retry stop visible" "$out" "STATE stopped gen=000001"

	init_state case4d
	spawn_bg during-publish "$S/child.log" stop interactive
	pid=$BG_PID
	wait_ready || return 0
	assert_contains "4d barrier during publication" "$READY_LINE" "during-publish "
	kill_bg "$pid"
	assert_eq "4d SIGKILL during publish leaves complete atomic generation" "$(count_finals "$PROOF_ROOT/gen")" "1"
	local content
	content=$(cat "$PROOF_ROOT/gen/000001")
	assert_eq "4d generation is complete, not half" "$content" "v1 kind=stop actor=interactive gen=000001 through=000000"
	out=$(bash "$WORKER" state 2>&1)
	assert_contains "4d durable stop visible despite crash" "$out" "STATE stopped gen=000001"
	age_lock_stale
	run_worker "$S/next.log" stop interactive
	assert_contains "4d next writer recovers stale lock" "$(cat "$S/next.log")" "OK stop gen=000002"
}

# --- case 5: safe publication primitive -------------------------------------------------------
case5() {
	local pid rc out
	init_state case5a
	run_worker "$S/p1.log" publish-test events one "line-a"
	assert_contains "5a publish creates final name" "$(cat "$S/p1.log")" "OK publish events/one"
	run_worker "$S/p2.log" publish-test events one "line-b"
	rc=$?
	assert_eq "5a publish refuses existing final name" "$rc" "7"
	assert_eq "5a existing final content unchanged" "$(cat "$PROOF_ROOT/events/one")" "line-a"
	assert_eq "5a failed publish cleans only own temp" "$(count_temps "$PROOF_ROOT/events")" "0"

	init_state case5b
	spawn_bg before-publish "$S/child.log" stop interactive
	pid=$BG_PID
	wait_ready || return 0
	local tmp=${READY_LINE#before-publish }
	printf 'FOREIGN\n' >"$S/foreign"
	mv -f "$S/foreign" "$tmp"
	release_child
	wait "$pid"
	rc=$?
	assert_eq "5b temp replacement before publish rejected exit 7" "$rc" "7"
	assert_contains "5b rejection names temp replacement" "$(cat "$S/child.log")" "temp replaced before publish"
	assert_eq "5b replaced temp caused no final generation" "$(count_finals "$PROOF_ROOT/gen")" "0"
	assert_eq "5b cleanup left foreign inode alone" "$(cat "$tmp")" "FOREIGN"
	if [ -d "$PROOF_ROOT/lock.d" ]; then fail "5b lock not released after rejected publish"; else pass "5b lock released after rejected publish"; fi

	init_state case5c
	spawn_bg during-publish "$S/child.log" stop interactive
	pid=$BG_PID
	wait_ready || return 0
	local final=${READY_LINE#during-publish }
	printf 'FOREIGN\n' >"$S/foreign"
	mv -f "$S/foreign" "$final"
	release_child
	wait "$pid"
	rc=$?
	assert_eq "5c post-publish dev/ino replacement detected exit 7" "$rc" "7"
	assert_contains "5c rejection names post-publish verification" "$(cat "$S/child.log")" "post-publish verification failed"
	assert_eq "5c cleanup left foreign final inode alone" "$(cat "$final")" "FOREIGN"
	assert_eq "5c own temp cleaned after rejection" "$(count_temps "$PROOF_ROOT/gen")" "0"
	if [ -d "$PROOF_ROOT/lock.d" ]; then fail "5c lock not released after rejected publish"; else pass "5c lock released after rejected publish"; fi

	init_state case5d
	spawn_bg during-publish "$S/child.log" stop interactive
	pid=$BG_PID
	wait_ready || return 0
	local final2=${READY_LINE#during-publish }
	printf 'TAMPERED\n' >"$final2"
	release_child
	wait "$pid"
	rc=$?
	assert_eq "5d post-publish content tamper detected exit 7" "$rc" "7"
	assert_contains "5d rejection names post-publish verification" "$(cat "$S/child.log")" "post-publish verification failed"
	assert_eq "5d own tampered final removed, no final left" "$(count_finals "$PROOF_ROOT/gen")" "0"

	init_state case5e
	mv "$PROOF_ROOT/events" "$S/events-real"
	ln -s "$S/events-real" "$PROOF_ROOT/events"
	run_worker "$S/sym.log" register worker payload
	rc=$?
	assert_eq "5e symlink component below trusted root rejected exit 7" "$rc" "7"
	assert_contains "5e rejection names symlink component" "$(cat "$S/sym.log")" "symlink"
	assert_eq "5e symlinked target got no event" "$(count_finals "$S/events-real")" "0"
	if [ -L "$PROOF_ROOT/events" ]; then pass "5e symlink component left untouched"; else fail "5e symlink component was replaced"; fi

	if grep -Ev '^[[:space:]]*#' "$HERE/ledger-model.sh" "$HERE/worker.sh" | grep -q 'chmod'; then
		fail "5f model code uses chmod on a path"
	else
		pass "5f model code has no chmod on paths"
	fi
}

printf 'proof-p0-progress-lock: port block 3430-3439 unused (no network listener); state under %s\n' "$TMPROOT"
case1
case2
case3
case4
case5

printf 'LIMITATION: same-user/owner attackers can delete or replace any path in the tree; the proof shows detection and fail-closed behaviour, not prevention.\n'
printf 'LIMITATION: stale-lock breaking relies on wall-clock mtime and a bounded timeout (3s wait, 2s stale by default); clock skew is outside the model.\n'
printf 'LIMITATION: platform boundaries: mkdir/ln/stat/touch POSIX-ish assumptions tested on Linux; no Windows/git-bash or macOS run here, no fsync/power-loss durability proof.\n'
printf 'LIMITATION: not covered: production ledger implementation, bin/delegate/bin/work integration, network/ports, cross-user/root/kernel attacks, CI wiring of this proof directory.\n'
printf 'RESULT proof-p0-progress-lock: %d passed, %d failed\n' "$PASSED" "$FAILED"
[ "$FAILED" -eq 0 ]
