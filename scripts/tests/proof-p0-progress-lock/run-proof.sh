#!/usr/bin/env bash
# run-proof.sh — deterministic proof for the phase-1 autonomous-progress lock/publication model.
#
# Usage: bash scripts/tests/proof-p0-progress-lock/run-proof.sh
# Exit 0 only when every check passed. No production file is written; all proof state lives in a
# throwaway directory under $TMPDIR. Scenario 1 does source the existing bin/records-lib.sh only
# to hold its shared records_lock as the dependency under test. No network port is opened.
# shellcheck shell=bash
set -uo pipefail

HERE=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd) || exit 2
WORKER=$HERE/worker.sh
REPO=$(cd -- "$HERE/../../.." && pwd) || exit 2
TMPROOT=$(mktemp -d "${TMPDIR:-/tmp}/proof-p0-progress-lock.XXXXXX") || exit 2

PASSED=0
FAILED=0
S=""
BG_PID=""
READY_LINE=""
CHILD_SEQ=0
ACTIVE_PIDS=()
OPEN_FDS=()
declare -A BG_READY=()
declare -A BG_GO=()
declare -A BG_GOFD=()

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

assert_ne() { # <name> <actual> <unexpected>
	if [ "$2" != "$3" ]; then pass "$1"; else fail "$1 (both '$2')"; fi
}

assert_contains() { # <name> <haystack> <needle>
	case $2 in
	*"$3"*) pass "$1" ;;
	*) fail "$1 (wanted '$3' in: $2)" ;;
	esac
}

remove_child() { # <pid>
	local pid=$1 p fd
	local -a kept_pids=() kept_fds=()
	for p in "${ACTIVE_PIDS[@]}"; do
		[ "$p" = "$pid" ] || kept_pids+=("$p")
	done
	ACTIVE_PIDS=("${kept_pids[@]}")
	fd=${BG_GOFD[$pid]:-}
	if [ -n "$fd" ]; then
		for p in "${OPEN_FDS[@]}"; do
			[ "$p" = "$fd" ] || kept_fds+=("$p")
		done
		OPEN_FDS=("${kept_fds[@]}")
		exec {fd}>&- || true
	fi
	unset "BG_READY[$pid]" "BG_GO[$pid]" "BG_GOFD[$pid]" || true
	if [ "$BG_PID" = "$pid" ]; then BG_PID=""; fi
}

cleanup_bg() {
	local p fd
	if [ "${#ACTIVE_PIDS[@]}" -gt 0 ]; then
		for p in "${ACTIVE_PIDS[@]}"; do
			kill -9 "$p" 2>/dev/null || true
			wait "$p" 2>/dev/null || true
		done
	fi
	ACTIVE_PIDS=()
	for fd in "${OPEN_FDS[@]}"; do
		exec {fd}>&- || true
	done
	OPEN_FDS=()
	BG_PID=""
	BG_READY=()
	BG_GO=()
	BG_GOFD=()
}
trap 'cleanup_bg; rm -rf -- "$TMPROOT"' EXIT

init_state() { # <case-name>
	cleanup_bg
	CHILD_SEQ=0
	S=$TMPROOT/$1
	mkdir -p "$S/root/gen" "$S/root/events"
	PROOF_ROOT=$S/root
	PROOF_READY_FIFO=""
	PROOF_GO_FIFO=""
	export PROOF_ROOT PROOF_READY_FIFO PROOF_GO_FIFO
}

spawn_bg() { # <barrier-point> <logfile> <worker args...>
	local point=$1 log=$2
	shift 2
	CHILD_SEQ=$((CHILD_SEQ + 1))
	local ready=$S/bar.$CHILD_SEQ.ready go=$S/bar.$CHILD_SEQ.go go_fd
	mkfifo "$ready" "$go"
	exec {go_fd}<>"$go"
	PROOF_BARRIER_POINT=$point PROOF_READY_FIFO=$ready PROOF_GO_FIFO=$go \
		bash "$WORKER" "$@" >"$log" 2>&1 &
	BG_PID=$!
	BG_READY[$BG_PID]=$ready
	BG_GO[$BG_PID]=$go
	BG_GOFD[$BG_PID]=$go_fd
	ACTIVE_PIDS+=("$BG_PID")
	OPEN_FDS+=("$go_fd")
}

wait_ready_for() { # <pid>
	local pid=$1 fifo=${BG_READY[$1]:-} line
	READY_LINE=""
	if [ -z "$fifo" ]; then
		fail "no barrier FIFO for pid $pid"
		return 1
	fi
	if ! line=$(timeout 20 cat -- "$fifo" 2>/dev/null); then
		fail "barrier ready timed out for pid $pid"
		kill_bg "$pid" "barrier-timeout" || true
		cleanup_bg
		return 1
	fi
	READY_LINE=$line
	return 0
}

release_child() { # <pid>
	local pid=$1 fd=${BG_GOFD[$1]:-}
	if [ -z "$fd" ]; then
		fail "no release channel for pid $pid"
		cleanup_bg
		return 1
	fi
	if ! printf 'go\n' >&"$fd"; then
		fail "release write failed for pid $pid"
		kill_bg "$pid" "release-error" || true
		cleanup_bg
		return 1
	fi
	return 0
}

kill_bg() { # <pid> [label]
	local pid=$1 label=${2:-pid} rc
	if ! kill -9 "$pid" 2>/dev/null; then
		fail "$label kill -9 failed for pid $pid"
		wait "$pid" 2>/dev/null || true
		remove_child "$pid"
		return 1
	fi
	wait "$pid" 2>/dev/null
	rc=$?
	remove_child "$pid"
	if [ "$rc" -ne 137 ]; then
		fail "$label wait status was $rc, expected 137 (SIGKILL)"
		return 1
	fi
	pass "$label kill -9 succeeded and wait status 137 (SIGKILL)"
	return 0
}

wait_bounded() { # <pid> [seconds]
	local pid=$1 limit=${2:-30} i=0 state rc
	while :; do
		state=""
		if [ -r "/proc/$pid/stat" ]; then
			state=$(awk '{print $3}' "/proc/$pid/stat" 2>/dev/null || true)
		fi
		if [ -z "$state" ] || [ "$state" = Z ]; then
			break
		fi
		i=$((i + 1))
		if [ "$i" -gt $((limit * 20)) ]; then
			fail "child $pid did not exit within ${limit}s"
			cleanup_bg
			return 124
		fi
		sleep 0.05
	done
	wait "$pid" 2>/dev/null
	rc=$?
	remove_child "$pid"
	return "$rc"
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
		if [ -e "$f" ] || [ -L "$f" ]; then
			n=$((n + 1))
		fi
	done
	shopt -u nullglob
	printf '%s' "$n"
}

file_id() { # <path> -> dev:ino
	local id
	if id=$(stat -c '%d:%i' -- "$1" 2>/dev/null) && [ -n "$id" ]; then
		printf '%s' "$id"
		return 0
	fi
	if id=$(stat -f '%d:%i' -- "$1" 2>/dev/null) && [ -n "$id" ]; then
		printf '%s' "$id"
		return 0
	fi
	return 1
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
	local ctl_rc ctl_ms ctl_start ctl_end stop_rc
	init_state case1
	records=$S/records.json
	printf '{}\n' >"$records"
	spawn_bg records-held "$S/holder.log" hold-records "$records"
	holder=$BG_PID
	wait_ready_for "$holder" || return 0
	assert_contains "1 shared records_lock acquired by holder" "$READY_LINE" "records-held"

	ctl_start=$(date +%s%N)
	timeout 10 env RECORDS_LOCK_WAIT=2 bash -c '. "$1/bin/records-lib.sh"; records_lock "$2"' _ "$REPO" "$records" \
		>"$S/control.log" 2>&1
	ctl_rc=$?
	ctl_end=$(date +%s%N)
	ctl_ms=$(((ctl_end - ctl_start) / 1000000))
	assert_eq "1 shared records_lock timeout exit 1" "$ctl_rc" "1"
	assert_contains "1 shared records_lock timeout names lock and wait" "$(cat "$S/control.log")" \
		"stayed locked for 2s, so nothing was written"
	if [ "$ctl_ms" -ge 1900 ] && [ "$ctl_ms" -le 8000 ]; then
		pass "1 shared records_lock waited the configured 2s timeout (${ctl_ms}ms)"
	else
		fail "1 shared records_lock timeout timing not 2s: ${ctl_ms}ms"
	fi

	start_ns=$(date +%s%N)
	timeout 1 bash "$WORKER" stop interactive >"$S/stop.log" 2>&1
	stop_rc=$?
	end_ns=$(date +%s%N)
	ms=$(((end_ns - start_ns) / 1000000))
	assert_eq "1 stop exit 0 while shared records_lock held" "$stop_rc" "0"
	if [ "$stop_rc" = 0 ] && [ "$ms" -lt 1000 ]; then
		pass "1 stop landed via own ledger lock while shared lock held (${ms}ms, under 1s)"
	else
		fail "1 stop did not land quickly while shared records_lock held: rc=$stop_rc ${ms}ms $(cat "$S/stop.log")"
	fi

	out=$(bash "$WORKER" state 2>&1)
	assert_eq "1 fresh reader sees durable stop" "$out" "STATE stopped gen=000001 stop=000001 through=000000"

	run_worker "$S/reg.log" register worker payload
	rc=$?
	assert_eq "1 register refused exit 3" "$rc" "3"
	assert_contains "1 register refusal names stop" "$(cat "$S/reg.log")" "REFUSED stopped"

	release_child "$holder"
	wait_bounded "$holder" 10
	rc=$?
	assert_eq "1 shared lock holder clean unlock exit 0" "$rc" "0"
	out=$(bash "$WORKER" state 2>&1)
	assert_contains "1 stop still visible after shared lock released" "$out" "STATE stopped gen=000001"

	timeout 10 env RECORDS_LOCK_WAIT=1 bash -c '. "$1/bin/records-lib.sh"; records_lock "$2"' _ "$REPO" "$records" \
		>"$S/control2.log" 2>&1
	rc=$?
	assert_eq "1 shared records_lock free after holder release" "$rc" "0"
}

# --- case 2: lock replacement / deletion / stamp tamper during hold ---------------------------
case2() {
	local pid rc token old_id
	init_state case2a
	spawn_bg before-publish "$S/child.log" stop interactive
	pid=$BG_PID
	wait_ready_for "$pid" || return 0
	assert_contains "2a barrier paused before publish with lock held" "$READY_LINE" "before-publish "
	mv "$PROOF_ROOT/lock.d" "$S/lock.old"
	mkdir "$PROOF_ROOT/lock.d"
	printf 'foreign\n' >"$PROOF_ROOT/lock.d/owner"
	release_child "$pid"
	wait_bounded "$pid" 10
	rc=$?
	assert_eq "2a lock replacement fail-closed exit 4" "$rc" "4"
	assert_contains "2a child reported lock replacement" "$(cat "$S/child.log")" "LOCK-REPLACED"
	assert_eq "2a replacement wrote no generation" "$(count_finals "$PROOF_ROOT/gen")" "0"
	assert_eq "2a foreign lock owner left alone" "$(cat "$PROOF_ROOT/lock.d/owner")" "foreign"

	init_state case2b
	spawn_bg before-publish "$S/child.log" stop interactive
	pid=$BG_PID
	wait_ready_for "$pid" || return 0
	assert_contains "2b barrier paused before publish with lock held" "$READY_LINE" "before-publish "
	rm -f "$PROOF_ROOT/lock.d/owner"
	rmdir "$PROOF_ROOT/lock.d"
	release_child "$pid"
	wait_bounded "$pid" 10
	rc=$?
	assert_eq "2b lock deletion fail-closed exit 4" "$rc" "4"
	assert_contains "2b child reported lock replacement on deletion" "$(cat "$S/child.log")" "LOCK-REPLACED"
	assert_eq "2b deletion wrote no generation" "$(count_finals "$PROOF_ROOT/gen")" "0"
	if [ -e "$PROOF_ROOT/lock.d" ]; then fail "2b deleted lock recreated by child"; else pass "2b deleted lock left absent"; fi

	init_state case2c
	spawn_bg before-publish "$S/child.log" stop interactive
	pid=$BG_PID
	wait_ready_for "$pid" || return 0
	printf 'foreign\n' >"$PROOF_ROOT/lock.d/owner"
	release_child "$pid"
	wait_bounded "$pid" 10
	rc=$?
	assert_eq "2c owner stamp tamper fail-closed exit 4" "$rc" "4"
	assert_eq "2c tamper wrote no generation" "$(count_finals "$PROOF_ROOT/gen")" "0"
	assert_eq "2c foreign owner stamp left alone" "$(cat "$PROOF_ROOT/lock.d/owner")" "foreign"

	# same owner token, different directory inode: only directory identity can catch this
	init_state case2d
	spawn_bg before-unlock "$S/child.log" stop interactive
	pid=$BG_PID
	wait_ready_for "$pid" || return 0
	assert_contains "2d barrier immediately before unlock" "$READY_LINE" "before-unlock "
	read -r _ token old_id <<<"$READY_LINE"
	if [ -n "${token:-}" ] && [ -n "${old_id:-}" ]; then
		pass "2d barrier exposed lock token and directory id"
	else
		fail "2d barrier missing lock token/id: $READY_LINE"
	fi
	mv "$PROOF_ROOT/lock.d" "$S/lock.old"
	mkdir "$PROOF_ROOT/lock.d"
	printf '%s\n' "$token" >"$PROOF_ROOT/lock.d/owner"
	release_child "$pid"
	wait_bounded "$pid" 10
	rc=$?
	assert_eq "2d same-token directory replacement on unlock fail-closed exit 4" "$rc" "4"
	assert_contains "2d unlock refusal names replacement" "$(cat "$S/child.log")" \
		"LOCK-REPLACED unlock left foreign lock alone"
	assert_eq "2d injected same-token foreign owner preserved" "$(cat "$PROOF_ROOT/lock.d/owner")" "$token"
	assert_eq "2d stop generation was published before unlock check" "$(count_finals "$PROOF_ROOT/gen")" "1"
}

# --- case 3: concurrency, stop precedence, clear rules, monotone generations ------------------
case3() {
	local i p c pid out rc events_rc accepted refused files expected ids unique pre_id
	local -a pids=()
	local -A rc_of=()
	local -A reg_pid=()
	local -A cancel_pid=()
	init_state case3a
	run_worker "$S/pre.log" register worker pre
	rc=$?
	assert_eq "3a pre-register exit 0" "$rc" "0"
	assert_contains "3a pre-register succeeded" "$(cat "$S/pre.log")" "OK register id=evt-000001"
	pre_id=$(sed -n 's/^OK register id=//p' "$S/pre.log")
	: >"$S/ids.txt"
	printf '%s\n' "$pre_id" >>"$S/ids.txt"
	run_worker "$S/events.log" events
	events_rc=$?
	local pre_line="v1 kind=register actor=worker id=$pre_id payload=pre at_gen=0"
	assert_eq "3a pre-register links to its exact stored record" \
		"$(grep -Fxc -- "$pre_line" "$S/events.log")" "1"

	for i in 1 2 3 4 5 6; do
		spawn_bg start "$S/reg$i.log" register worker "p$i"
		reg_pid[$i]=$BG_PID
		pids+=("$BG_PID")
	done
	for c in 1 2; do
		spawn_bg start "$S/cancel$c.log" cancel worker "$pre_id"
		cancel_pid[$c]=$BG_PID
		pids+=("$BG_PID")
	done
	spawn_bg start "$S/stop.log" stop interactive
	local stop_pid=$BG_PID
	pids+=("$stop_pid")
	for p in "${pids[@]}"; do
		wait_ready_for "$p" || return 0
	done
	for p in "${pids[@]}"; do
		release_child "$p" || return 0
	done
	for p in "${pids[@]}"; do
		wait_bounded "$p" 30
		rc_of[$p]=$?
	done
	run_worker "$S/events.log" events
	events_rc=$?

	accepted=0
	refused=0
	for i in 1 2 3 4 5 6; do
		p=${reg_pid[$i]}
		rc=${rc_of[$p]}
		out=$(cat "$S/reg$i.log")
		if [ "$rc" = 0 ]; then
			if [[ $out =~ ^OK\ register\ id=(evt-[0-9]{6})$ ]]; then
				ids=${BASH_REMATCH[1]}
				printf '%s\n' "$ids" >>"$S/ids.txt"
				local expected_line="v1 kind=register actor=worker id=$ids payload=p$i at_gen=0"
				assert_eq "3a accepted register $i links to its exact stored record" \
					"$(grep -Fxc -- "$expected_line" "$S/events.log")" "1"
				local stored_line
				stored_line=$(grep -Fc -- "payload=p$i " "$S/events.log")
				assert_eq "3a accepted register $i is stored once" "$stored_line" "1"
				accepted=$((accepted + 1))
			else
				fail "3a register $i exit 0 with unexpected output: $out"
			fi
		elif [ "$rc" = 3 ]; then
			assert_eq "3a refused register $i exact refusal output" "$out" "REFUSED stopped gen=1"
			local stored_refused
			stored_refused=$(grep -Fc -- "payload=p$i " "$S/events.log")
			assert_eq "3a refused register $i is not stored" "$stored_refused" "0"
			refused=$((refused + 1))
		else
			fail "3a register $i unexpected exit $rc output: $out"
		fi
	done
	assert_eq "3a every register either accepted or refused by stop" "$((accepted + refused))" "6"

	rc=${rc_of[$stop_pid]}
	assert_eq "3a stop exit 0" "$rc" "0"
	assert_eq "3a stop concurrent with registers landed exact output" "$(cat "$S/stop.log")" "OK stop gen=000001"
	for c in 1 2; do
		p=${cancel_pid[$c]}
		rc=${rc_of[$p]}
		out=$(cat "$S/cancel$c.log")
		assert_eq "3a cancel $c exit 0" "$rc" "0"
		if [[ $out =~ ^OK\ cancel\ id=(evt-[0-9]{6})\ target=${pre_id}$ ]]; then
			ids=${BASH_REMATCH[1]}
			printf '%s\n' "$ids" >>"$S/ids.txt"
			local cancel_line
			cancel_line=$(grep -Ec -- "^v1 kind=cancel actor=worker id=$ids target=$pre_id at_gen=[0-9]+$" "$S/events.log")
			assert_eq "3a cancel $c links to its exact stored record" "$cancel_line" "1"
		else
			fail "3a cancel $c unexpected output: $out"
		fi
	done
	out=$(bash "$WORKER" state 2>&1)
	assert_contains "3a concurrent stop remains visible" "$out" "STATE stopped"

	expected=$((1 + accepted + 2))
	assert_eq "3a fresh event reader exit 0" "$events_rc" "0"
	assert_eq "3a fresh event reader count matches no lost updates" "$(head -n 1 "$S/events.log")" "EVENTS $expected"
	files=$(count_finals "$PROOF_ROOT/events")
	assert_eq "3a no lost updates (all accepted events persisted)" "$files" "$expected"
	ids=$(tail -n +2 "$S/events.log" | grep -o ' id=evt-[0-9][0-9][0-9][0-9][0-9][0-9] ' | sort -u | wc -l | tr -d ' ')
	unique=$ids
	assert_eq "3a no duplicate IDs" "$unique" "$expected"
	local confirmed_total confirmed_unique stored_ids stored_ids_unique
	confirmed_total=$(wc -l <"$S/ids.txt" | tr -d ' ')
	assert_eq "3a returned register+cancel confirmations match expected count" "$confirmed_total" "$expected"
	confirmed_unique=$(sort -u "$S/ids.txt")
	stored_ids=$(awk '{for (i=1; i<=NF; i++) if ($i ~ /^id=evt-[0-9][0-9][0-9][0-9][0-9][0-9]$/) { sub(/^id=/, "", $i); print $i } }' "$PROOF_ROOT/events"/[0-9][0-9][0-9][0-9][0-9][0-9] | sort -u)
	stored_ids_unique=$stored_ids
	assert_eq "3a confirmed register+cancel ID set matches stored event ID set" "$confirmed_unique" "$stored_ids_unique"
	local first_last expected_seq="" seq_i
	for ((seq_i = 1; seq_i <= expected; seq_i++)); do
		expected_seq+="$(printf '%06d ' "$seq_i")"
	done
	first_last=$(ls "$PROOF_ROOT/events" | grep -E '^[0-9]{6}$' | sort | tr '\n' ' ')
	assert_eq "3a event sequence contiguous 000001..$expected" "$first_last" "$expected_seq"
	local attached
	attached=$(tail -n +2 "$S/events.log" | grep -c ' kind=register .* at_gen=1$' || true)
	assert_eq "3a no accepted register attached to stopped generation" "$attached" "0"
	if [ "$(sort -u "$S/ids.txt" | wc -l | tr -d ' ')" = "$expected" ]; then
		pass "3a returned register+cancel IDs are unique per confirmation"
	else
		fail "3a returned register+cancel IDs are not unique"
	fi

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
	wait_ready_for "$pid" || return 0
	assert_contains "3c clear captured baseline before lock" "$READY_LINE" "clear-captured 0"
	run_worker "$S/stop.log" stop interactive
	assert_contains "3c stop landed while clear paused" "$(cat "$S/stop.log")" "OK stop gen=000001"
	release_child "$pid"
	wait_bounded "$pid" 10
	rc=$?
	assert_eq "3c paused clear finished after stop exit 0" "$rc" "0"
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
	local pid rc out tmp content
	init_state case4a
	spawn_bg lock-acquired "$S/child.log" stop interactive
	pid=$BG_PID
	wait_ready_for "$pid" || return 0
	assert_contains "4a barrier after lock acquired" "$READY_LINE" "lock-acquired "
	kill_bg "$pid" "4a" || return 0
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
	wait_ready_for "$pid" || return 0
	tmp=${READY_LINE#during-tempwrite }
	assert_contains "4b barrier during temp write" "$READY_LINE" "during-tempwrite "
	if [ -f "$tmp" ]; then pass "4b partial temp exists before crash"; else fail "4b partial temp missing"; fi
	kill_bg "$pid" "4b" || return 0
	assert_eq "4b SIGKILL mid-tempwrite leaves no final event" "$(count_finals "$PROOF_ROOT/events")" "0"
	assert_eq "4b partial temp remains but is not a numbered event" "$(count_temps "$PROOF_ROOT/events")" "1"
	run_worker "$S/events0.log" events
	rc=$?
	assert_eq "4b fresh event reader exits 0 with only partial temp" "$rc" "0"
	assert_eq "4b partial event not recognized as valid record" "$(cat "$S/events0.log")" "EVENTS 0"
	age_lock_stale
	run_worker "$S/next.log" register worker next
	rc=$?
	assert_eq "4b next register exit 0 after stale recovery" "$rc" "0"
	assert_contains "4b next register succeeds" "$(cat "$S/next.log")" "OK register id=evt-000001"
	run_worker "$S/events1.log" events
	rc=$?
	assert_eq "4b fresh event reader after recovery exits 0" "$rc" "0"
	assert_eq "4b recovery yields exactly the new complete event" "$(cat "$S/events1.log")" \
		"EVENTS 1
v1 kind=register actor=worker id=evt-000001 payload=next at_gen=0"

	init_state case4c
	spawn_bg before-publish "$S/child.log" stop interactive
	pid=$BG_PID
	wait_ready_for "$pid" || return 0
	assert_contains "4c barrier before publication" "$READY_LINE" "before-publish "
	kill_bg "$pid" "4c" || return 0
	assert_eq "4c SIGKILL before publish leaves no stop generation" "$(count_finals "$PROOF_ROOT/gen")" "0"
	if grep -q 'OK stop' "$S/child.log"; then fail "4c killed stop claimed success"; else pass "4c killed stop never claimed success"; fi
	age_lock_stale
	run_worker "$S/retry.log" stop interactive
	rc=$?
	assert_eq "4c retry stop exit 0" "$rc" "0"
	assert_contains "4c retry stop succeeds durably" "$(cat "$S/retry.log")" "OK stop gen=000001"
	out=$(bash "$WORKER" state 2>&1)
	assert_contains "4c retry stop visible" "$out" "STATE stopped gen=000001"

	init_state case4d
	spawn_bg during-publish "$S/child.log" stop interactive
	pid=$BG_PID
	wait_ready_for "$pid" || return 0
	assert_contains "4d barrier during publication" "$READY_LINE" "during-publish "
	kill_bg "$pid" "4d" || return 0
	assert_eq "4d SIGKILL during publish leaves complete atomic generation" "$(count_finals "$PROOF_ROOT/gen")" "1"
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
	local pid rc out expected orig_id foreign_id target_id tmp final
	expected="v1 kind=stop actor=interactive gen=000001 through=000000"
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
	wait_ready_for "$pid" || return 0
	tmp=${READY_LINE#before-publish }
	orig_id=$(file_id "$tmp")
	printf '%s\n' "$expected" >"$S/foreign-identical"
	foreign_id=$(file_id "$S/foreign-identical")
	assert_ne "5b identical-content replacement is a different inode" "$foreign_id" "$orig_id"
	mv -f "$S/foreign-identical" "$tmp"
	release_child "$pid"
	wait_bounded "$pid" 10
	rc=$?
	assert_eq "5b byte-identical temp replacement before publish rejected exit 7" "$rc" "7"
	assert_contains "5b rejection names temp id change" "$(cat "$S/child.log")" "temp id changed before publish"
	assert_eq "5b replacement caused no final generation" "$(count_finals "$PROOF_ROOT/gen")" "0"
	assert_eq "5b foreign inode preserved" "$(file_id "$tmp")" "$foreign_id"
	if printf '%s\n' "$expected" | cmp -s - "$tmp"; then
		pass "5b foreign byte-identical content preserved"
	else
		fail "5b foreign byte-identical content preserved"
	fi
	if [ -d "$PROOF_ROOT/lock.d" ]; then fail "5b lock not released after rejected publish"; else pass "5b lock released after rejected publish"; fi

	init_state case5b2
	spawn_bg before-publish "$S/child.log" stop interactive
	pid=$BG_PID
	wait_ready_for "$pid" || return 0
	tmp=${READY_LINE#before-publish }
	orig_id=$(file_id "$tmp")
	printf '%s\nCORRUPT\n' "$expected" >"$tmp"
	assert_eq "5b2 in-place content change kept the same inode" "$(file_id "$tmp")" "$orig_id"
	release_child "$pid"
	wait_bounded "$pid" 10
	rc=$?
	assert_eq "5b2 content change without inode replacement rejected exit 7" "$rc" "7"
	assert_contains "5b2 rejection names temp content change" "$(cat "$S/child.log")" "temp content changed before publish"
	assert_eq "5b2 content change caused no final generation" "$(count_finals "$PROOF_ROOT/gen")" "0"
	if [ -e "$tmp" ]; then fail "5b2 own modified temp not cleaned"; else pass "5b2 own modified temp cleaned"; fi

	init_state case5c
	spawn_bg during-publish "$S/child.log" stop interactive
	pid=$BG_PID
	wait_ready_for "$pid" || return 0
	final=${READY_LINE#during-publish }
	orig_id=$(file_id "$final")
	printf '%s\n' "$expected" >"$S/foreign-final-identical"
	foreign_id=$(file_id "$S/foreign-final-identical")
	assert_ne "5c identical-content final replacement is a different inode" "$foreign_id" "$orig_id"
	mv -f "$S/foreign-final-identical" "$final"
	release_child "$pid"
	wait_bounded "$pid" 10
	rc=$?
	assert_eq "5c byte-identical final inode replacement detected exit 7" "$rc" "7"
	assert_contains "5c rejection names post-publish verification" "$(cat "$S/child.log")" "post-publish verification failed"
	assert_eq "5c foreign inode preserved at final" "$(file_id "$final")" "$foreign_id"
	if printf '%s\n' "$expected" | cmp -s - "$final"; then
		pass "5c foreign byte-identical content preserved"
	else
		fail "5c foreign byte-identical content preserved"
	fi
	assert_eq "5c own temp cleaned after rejection" "$(count_temps "$PROOF_ROOT/gen")" "0"
	if [ -d "$PROOF_ROOT/lock.d" ]; then fail "5c lock not released after rejected publish"; else pass "5c lock released after rejected publish"; fi

	init_state case5d
	spawn_bg during-publish "$S/child.log" stop interactive
	pid=$BG_PID
	wait_ready_for "$pid" || return 0
	final=${READY_LINE#during-publish }
	orig_id=$(file_id "$final")
	printf 'TAMPERED\n' >"$final"
	assert_eq "5d post-publish content tamper kept same inode" "$(file_id "$final")" "$orig_id"
	release_child "$pid"
	wait_bounded "$pid" 10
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

	# B4: during-tempwrite path replacement/symlink is never written through; rejection preserves
	# the foreign symlink and its target, while the already-open original inode gets the second half.
	init_state case5g
	spawn_bg during-tempwrite "$S/child.log" stop interactive
	pid=$BG_PID
	wait_ready_for "$pid" || return 0
	tmp=${READY_LINE#during-tempwrite }
	orig_id=$(file_id "$tmp")
	mv "$tmp" "$S/original-temp"
	printf 'FOREIGN-SYMLINK-TARGET\n' >"$S/foreign-target"
	target_id=$(file_id "$S/foreign-target")
	ln -s "$S/foreign-target" "$tmp"
	assert_ne "5g during-tempwrite replacement points at a different inode" "$target_id" "$orig_id"
	release_child "$pid"
	wait_bounded "$pid" 10
	rc=$?
	assert_eq "5g during-tempwrite replacement rejected exit 7" "$rc" "7"
	assert_contains "5g rejection names temp id change after tempwrite" "$(cat "$S/child.log")" "temp id changed after tempwrite"
	assert_eq "5g no final generation after during-tempwrite replacement" "$(count_finals "$PROOF_ROOT/gen")" "0"
	if [ -L "$tmp" ]; then pass "5g foreign symlink preserved"; else fail "5g foreign symlink not preserved"; fi
	assert_eq "5g foreign target inode preserved" "$(file_id "$S/foreign-target")" "$target_id"
	if printf 'FOREIGN-SYMLINK-TARGET\n' | cmp -s - "$S/foreign-target"; then
		pass "5g foreign target content unchanged"
	else
		fail "5g foreign target content unchanged"
	fi
	assert_eq "5g original opened inode received second half through its fd" "$(cat "$S/original-temp")" "$expected"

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
printf 'LIMITATION: stale-lock breaking uses wall-clock mtime, so a slow or paused live owner can be misclassified as stale and have its lock broken; clock skew is outside the model.\n'
printf 'LIMITATION: platform boundaries: mkdir/ln/stat/touch POSIX-ish assumptions tested on Linux only; no Windows/git-bash or macOS run here, no fsync/power-loss durability proof.\n'
printf 'LIMITATION: not covered: production ledger implementation, bin/delegate/bin/work integration, network/ports, cross-user/root/kernel attacks, CI wiring of this proof directory.\n'
printf 'RESULT proof-p0-progress-lock: %d passed, %d failed\n' "$PASSED" "$FAILED"
[ "$FAILED" -eq 0 ]
