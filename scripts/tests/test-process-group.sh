#!/usr/bin/env bash
# Tests for scripts/lib/test-process-group.sh and the runners that use it: scripts/scripts-test.sh,
# scripts/ci-offline.sh and bin/test-changed.
#
# Why these exist: each runner must own the process group of every suite/subprocess, stop that group
# on timeout or abort, and never report a group stopped while a grandchild still lives. `pg_stop` may
# return 0 only after the group is demonstrably empty (no false 0); TERM escalation to KILL must leave
# no survivor; and cleanup must stop groups before it removes the runner's root. These cases use
# sentinel-file handshakes instead of timing margins and keep the runner's own temp directories.
set -uo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
LIB="$REPO/scripts/lib/test-process-group.sh"
TC="$REPO/bin/test-changed"
ST_RUNNER="$REPO/scripts/scripts-test.sh"
CIO_RUNNER="$REPO/scripts/ci-offline.sh"
for f in "$LIB" "$TC" "$ST_RUNNER" "$CIO_RUNNER"; do
	[ -f "$f" ] || {
		printf 'FATAL: %s is missing\n' "$f" >&2
		exit 1
	}
done

# Keep the bounded waits short inside the fixtures; production defaults stay in the library.
export PG_TERM_TICKS=25 PG_KILL_TICKS=25 PG_TICK=0.02

WORK="$(mktemp -d)" || exit 1
trap 'rm -rf -- "$WORK"' EXIT

PASS_N=0
FAIL_N=0
CASE_N=0
CASE=""
OUT=""
RC=0
ELAPSED_MS=0

pass() { PASS_N=$((PASS_N + 1)); printf 'ok   %s: %s\n' "$CASE" "$1"; }
fail() {
	FAIL_N=$((FAIL_N + 1))
	printf 'FAIL %s: %s\n' "$CASE" "$1"
	shift
	while [ "$#" -gt 0 ]; do printf '       %s\n' "$1"; shift; done
}
case_start() { CASE_N=$((CASE_N + 1)); CASE=$1; }
expect_rc() { # <why> <0|nonzero>
	case $2 in
	0) [ "$RC" -eq 0 ] && pass "$1" || fail "$1" "exit $RC" "$OUT" ;;
	*) [ "$RC" -ne 0 ] && pass "$1" || fail "$1" "exit 0, expected a failure" "$OUT" ;;
	esac
}
out_has() { # <text> <why>
	if grep -Fq -- "$1" <<<"$OUT"; then pass "$2"; else fail "$2" "missing: $1" "$OUT"; fi
}

wait_for_file() { # <path> [ticks]
	local path=$1 max=${2:-250} i=0
	while [ ! -e "$path" ] && [ "$i" -lt "$max" ]; do
		sleep 0.02
		i=$((i + 1))
	done
	[ -e "$path" ]
}
wait_dead() { # <pid> [ticks]
	local pid=$1 max=${2:-250} i=0
	while kill -0 "$pid" 2>/dev/null && [ "$i" -lt "$max" ]; do
		sleep 0.02
		i=$((i + 1))
	done
	! kill -0 "$pid" 2>/dev/null
}
wait_group_dead() { # <pgid> [ticks]
	local pgid=$1 max=${2:-250} i=0
	while kill -0 -- "-$pgid" 2>/dev/null && [ "$i" -lt "$max" ]; do
		sleep 0.02
		i=$((i + 1))
	done
	! kill -0 -- "-$pgid" 2>/dev/null
}
await_runner() { # <pid> [ticks] — wait until the runner exits, bounded; sets RUNNER_RC
	local pid=$1 max=${2:-500} i=0
	while kill -0 "$pid" 2>/dev/null && [ "$i" -lt "$max" ]; do
		sleep 0.02
		i=$((i + 1))
	done
	if kill -0 "$pid" 2>/dev/null; then
		kill -KILL -- "-$pid" 2>/dev/null || kill -KILL "$pid" 2>/dev/null || true
		wait "$pid" 2>/dev/null
		RUNNER_RC=124
		return 1
	fi
	wait "$pid" 2>/dev/null
	RUNNER_RC=$?
	return 0
}

# --- 1. pg_start precondition: the suite wrapper is the process-group leader -------------------
case_start "pg_start gives the wrapper its own session and process group (pgid == pid)"
# shellcheck source=scripts/lib/test-process-group.sh
. "$LIB"
pg_start bash -c 'printf "%s %s\n" "$$" "$(ps -o pgid= -p $$ | tr -d " ")" > "$1"; sleep 30' _ "$WORK/pgid"
PG=$(printf '%s' "$PG_PID")
if wait_for_file "$WORK/pgid"; then
	read -r child_pid child_pgid <"$WORK/pgid"
	if [ "$child_pid" = "$PG" ] && [ "$child_pgid" = "$PG" ]; then
		pass "pgid equals the recorded wrapper pid ($PG)"
	else
		fail "pgid precondition broken" "recorded pid=$PG, child pid=$child_pid pgid=$child_pgid"
	fi
else
	fail "the child never wrote its pid/pgid"
fi
pg_stop "$PG"
RC=$?
expect_rc "stopping the group returns 0" 0

# --- 2. pg_stop proves the group empty before returning 0 --------------------------------------
case_start "pg_stop kills a grandchild left behind after the wrapper exited normally"
cat >"$WORK/leftover.sh" <<'SUITE'
#!/usr/bin/env bash
sleep 30 &
printf '%s\n' "$!" >"$1"
exit 0
SUITE
chmod +x "$WORK/leftover.sh"
pg_start bash "$WORK/leftover.sh" "$WORK/grandchild.pid"
PG=$PG_PID
wait_for_file "$WORK/grandchild.pid"
GRAND=$(cat "$WORK/grandchild.pid" 2>/dev/null || true)
wait "$PG" 2>/dev/null || true
if kill -0 -- "-$PG" 2>/dev/null; then
	pass "the group is still alive after the wrapper exits (grandchild $GRAND)"
else
	fail "the grandchild did not keep the group alive" "$OUT"
fi
pg_stop "$PG"
RC=$?
expect_rc "pg_stop returns 0 only once the group is empty" 0
if wait_group_dead "$PG" 1 && wait_dead "$GRAND" 1; then
	pass "the grandchild is gone when pg_stop returns"
else
	fail "a grandchild survived pg_stop" "pgid=$PG grandchild=$GRAND"
fi
pg_stop "$PG"
RC=$?
expect_rc "pg_stop on an empty group is idempotent and still 0" 0

# --- 3. escalation to hard kill: a TERM-ignoring member does not survive ------------------------
case_start "pg_stop escalates TERM to KILL for a member that ignores TERM"
pg_start bash -c '
	trap "printf term >> \"\$1\"" TERM
	printf ready >"$2"
	while :; do sleep 0.05; done
' _ "$WORK/term.hit" "$WORK/term.ready"
PG=$PG_PID
wait_for_file "$WORK/term.ready"
pg_stop "$PG"
RC=$?
expect_rc "pg_stop returns 0 after the hard-kill escalation" 0
if [ -s "$WORK/term.hit" ]; then
	pass "TERM was delivered before the escalation"
else
	fail "TERM was never delivered"
fi
if wait_group_dead "$PG" 1; then
	pass "no member of the group survives"
else
	fail "the group still exists after pg_stop" "pgid=$PG"
	kill -KILL -- "-$PG" 2>/dev/null || true
fi

# --- 4. no false 0 when the group cannot be proven empty ----------------------------------------
case_start "pg_stop is nonzero when a stub keeps kill -0 reporting the group alive"
(
	# shellcheck source=scripts/lib/test-process-group.sh
	. "$LIB"
	PG_TERM_TICKS=2 PG_KILL_TICKS=2 PG_TICK=0.01
	kill() {
		if [ "$1" = "-0" ]; then return 0; fi
		builtin kill "$@"
	}
	pg_start sleep 30
	p=$PG_PID
	pg_stop "$p"
	rc=$?
	builtin kill -KILL -- "-$p" 2>/dev/null || true
	wait "$p" 2>/dev/null || true
	printf '%s %s\n' "$p" "$rc" >"$WORK/stub.result"
)
read -r STUB_PID STUB_RC <"$WORK/stub.result"
if [ "$STUB_RC" -ne 0 ]; then
	pass "a surviving group makes pg_stop nonzero (rc=$STUB_RC)"
else
	fail "pg_stop returned 0 even though kill -0 kept saying the group exists"
fi
wait_dead "$STUB_PID" 100 || kill -KILL "$STUB_PID" 2>/dev/null || true

# --- 5. pg_stop_all stops every registered group ------------------------------------------------
case_start "pg_stop_all stops multiple groups"
pg_start sleep 30
PG_A=$PG_PID
pg_start sleep 30
PG_B=$PG_PID
pg_stop_all "$PG_A" "$PG_B"
RC=$?
expect_rc "pg_stop_all returns 0 when both groups are empty" 0
if wait_group_dead "$PG_A" 1 && wait_group_dead "$PG_B" 1; then
	pass "both groups are gone"
else
	fail "a group survived pg_stop_all" "a=$PG_A b=$PG_B"
fi

# --- fixture helpers for the three runners -----------------------------------------------------
make_st_fixture() { # <dir> <name> <body-file>
	local dir=$1 name=$2 body=$3
	mkdir -p "$dir/lib" "$dir/suites"
	cp "$ST_RUNNER" "$dir/scripts-test.sh"
	cp "$LIB" "$dir/lib/test-process-group.sh"
	cp "$body" "$dir/suites/$name.test.sh"
	chmod +x "$dir/suites/$name.test.sh"
}
make_cio_fixture() { # <dir> <name> <body-file>
	local dir=$1 name=$2 body=$3
	mkdir -p "$dir/scripts/tests" "$dir/scripts/lib"
	cp "$CIO_RUNNER" "$dir/scripts/ci-offline.sh"
	cp "$LIB" "$dir/scripts/lib/test-process-group.sh"
	cp "$body" "$dir/scripts/tests/test-$name.sh"
	chmod +x "$dir/scripts/tests/test-$name.sh"
}
make_tc_repo() { # <dir> <body-file>
	local dir=$1 body=$2
	mkdir -p "$dir/scripts/tests" "$dir/bin"
	printf 'a\n' >"$dir/bin/a"
	cp "$body" "$dir/scripts/tests/a.test.sh"
	chmod +x "$dir/scripts/tests/a.test.sh"
	git -C "$dir" init -q -b main
	git -C "$dir" config user.email t@example.com
	git -C "$dir" config user.name t
	git -C "$dir" add -A
	git -C "$dir" commit -qm init
	printf 'change\n' >>"$dir/bin/a"
}

# --- 6/7. pool runners clean up leftover grandchildren on exit 0 and exit 3 ---------------------
body_leftover() { # <body-file> <pidfile> <exit-code>
	cat >"$1" <<SUITE
#!/usr/bin/env bash
# exercises bin/a
sleep 30 &
printf '%s\n' "\$!" >"$2"
exit $3
SUITE
}

for spec in "scripts-test:$ST_RUNNER:st" "ci-offline:$CIO_RUNNER:cio"; do
	label=${spec%%:*}
	rest=${spec#*:}
	runner=${rest%%:*}
	kind=${rest##*:}
	for code in 0 3; do
		case_start "$label: exit $code with a background grandchild leaves no survivor"
		dir="$WORK/$kind-$code"
		body="$WORK/$kind-$code.body"
		body_leftover "$body" "$WORK/$kind-$code.pid" "$code"
		if [ "$kind" = st ]; then
			make_st_fixture "$dir" a "$body"
			OUT=$(env -i PATH=/usr/bin:/bin HOME="$WORK" TMPDIR="$WORK" \
				PG_TERM_TICKS="$PG_TERM_TICKS" PG_KILL_TICKS="$PG_KILL_TICKS" PG_TICK="$PG_TICK" \
				bash "$dir/scripts-test.sh" --dir "$dir/suites" --jobs 2 2>&1)
		else
			make_cio_fixture "$dir" a "$body"
			OUT=$(env -i PATH=/usr/bin:/bin HOME="$WORK" TMPDIR="$WORK" \
				PG_TERM_TICKS="$PG_TERM_TICKS" PG_KILL_TICKS="$PG_KILL_TICKS" PG_TICK="$PG_TICK" \
				bash "$dir/scripts/ci-offline.sh" --jobs 2 2>&1)
		fi
		RC=$?
		if [ "$code" = 0 ]; then
			expect_rc "the runner exits 0" 0
		else
			expect_rc "the runner exits nonzero for exit 3" nonzero
		fi
		if wait_for_file "$WORK/$kind-$code.pid" 100; then
			CHILD=$(cat "$WORK/$kind-$code.pid")
			if wait_dead "$CHILD" 1; then
				pass "the background grandchild ($CHILD) is gone when the runner returns"
			else
				fail "the background grandchild ($CHILD) survived the runner" "$OUT"
				kill -KILL "$CHILD" 2>/dev/null || true
			fi
		else
			fail "the suite never recorded its background child"
		fi
	done
done

# --- 8. runner abort (SIGTERM) stops the active group with its grandchild -----------------------
for spec in "scripts-test:$ST_RUNNER:st" "ci-offline:$CIO_RUNNER:cio"; do
	label=${spec%%:*}
	rest=${spec#*:}
	kind=${rest##*:}
	# label/runner vars kept explicit per branch below
	case_start "$label: SIGTERM to the runner stops the running group"
	dir=$WORK/$kind-abort
	body=$WORK/$kind-abort.body
	cat >"$body" <<SUITE
#!/usr/bin/env bash
sleep 30 &
printf '%s\n' "\$!" >"$WORK/$kind-abort.child"
printf '%s\n' "\$\$" >"$WORK/$kind-abort.suite"
printf ready >"$WORK/$kind-abort.ready"
wait
SUITE
	if [ "$kind" = st ]; then
		make_st_fixture "$dir" a "$body"
		env -i PATH=/usr/bin:/bin HOME="$WORK" TMPDIR="$WORK" \
			PG_TERM_TICKS="$PG_TERM_TICKS" PG_KILL_TICKS="$PG_KILL_TICKS" PG_TICK="$PG_TICK" \
			bash "$dir/scripts-test.sh" --dir "$dir/suites" --jobs 2 >"$WORK/$kind-abort.out" 2>&1 &
	else
		make_cio_fixture "$dir" a "$body"
		env -i PATH=/usr/bin:/bin HOME="$WORK" TMPDIR="$WORK" \
			PG_TERM_TICKS="$PG_TERM_TICKS" PG_KILL_TICKS="$PG_KILL_TICKS" PG_TICK="$PG_TICK" \
			bash "$dir/scripts/ci-offline.sh" --jobs 2 >"$WORK/$kind-abort.out" 2>&1 &
	fi
	RP=$!
	if wait_for_file "$WORK/$kind-abort.ready"; then
		kill -TERM "$RP" 2>/dev/null || true
		if await_runner "$RP" 500; then
			OUT=$(cat "$WORK/$kind-abort.out" 2>/dev/null || true)
			RC=$RUNNER_RC
			expect_rc "the runner exits nonzero after SIGTERM" nonzero
			CHILD=$(cat "$WORK/$kind-abort.child" 2>/dev/null || true)
			SUITEPID=$(cat "$WORK/$kind-abort.suite" 2>/dev/null || true)
			if wait_dead "$CHILD" 1 && wait_dead "$SUITEPID" 1; then
				pass "the suite and its grandchild are gone before the runner returns"
			else
				fail "a process survived the aborted runner" "suite=$SUITEPID child=$CHILD" "$OUT"
				[ -n "$CHILD" ] && kill -KILL "$CHILD" 2>/dev/null || true
			fi
		else
			fail "the runner did not exit within the bounded wait"
		fi
	else
		fail "the slow suite never became ready"
		kill -KILL "$RP" 2>/dev/null || true
		wait "$RP" 2>/dev/null || true
	fi
done

# --- 9. nonzero stop makes each pool runner red and names the group ----------------------------
cat >"$WORK/kill-stub.bash" <<'STUB'
kill() {
	if [ "$1" = "-0" ]; then return 0; fi
	builtin kill "$@"
}
STUB
body_short() {
	cat >"$1" <<'SUITE'
#!/usr/bin/env bash
sleep 0.2
exit 0
SUITE
}
body_short "$WORK/short.body"
for spec in "scripts-test:st" "ci-offline:cio"; do
	label=${spec%%:*}
	kind=${spec##*:}
	case_start "$label: a group that cannot be proven empty makes the runner red"
	dir=$WORK/$kind-stub
	if [ "$kind" = st ]; then
		make_st_fixture "$dir" a "$WORK/short.body"
		OUT=$(env -i PATH=/usr/bin:/bin HOME="$WORK" TMPDIR="$WORK" \
			BASH_ENV="$WORK/kill-stub.bash" \
			PG_TERM_TICKS=2 PG_KILL_TICKS=2 PG_TICK=0.01 \
			bash "$dir/scripts-test.sh" --dir "$dir/suites" --jobs 1 2>&1)
	else
		make_cio_fixture "$dir" a "$WORK/short.body"
		OUT=$(env -i PATH=/usr/bin:/bin HOME="$WORK" TMPDIR="$WORK" \
			BASH_ENV="$WORK/kill-stub.bash" \
			PG_TERM_TICKS=2 PG_KILL_TICKS=2 PG_TICK=0.01 \
			bash "$dir/scripts/ci-offline.sh" --jobs 1 2>&1)
	fi
	RC=$?
	expect_rc "the runner exits nonzero, never silently green" nonzero
	out_has "== $label: FAILED stop" "the runner reports the group that would not stop"
done

# --- 10. bin/test-changed normal exit 0 and exit 3 clean up the grandchild ---------------------
for code in 0 3; do
	case_start "bin/test-changed: exit $code with a background grandchild leaves no survivor"
	fx=$WORK/tc-$code
	body=$WORK/tc-$code.body
	body_leftover "$body" "\$PI_TEST_CHILD_PID" "$code"
	# The suite body needs the env var expanded at run time, not copy time.
	sed -i 's#"$PI_TEST_CHILD_PID"#"$PI_TEST_CHILD_PID"#' "$body" 2>/dev/null || true
	make_tc_repo "$fx" "$body"
	OUT=$(env -i PATH=/usr/bin:/bin HOME="$WORK" TMPDIR="$WORK" \
		PI_CHANGED_ROOT="$fx" PI_TEST_CHILD_PID="$WORK/tc-$code.pid" \
		PG_TERM_TICKS="$PG_TERM_TICKS" PG_KILL_TICKS="$PG_KILL_TICKS" PG_TICK="$PG_TICK" \
		bash "$TC" --base main 2>&1)
	RC=$?
	if [ "$code" = 0 ]; then
		expect_rc "the runner exits 0" 0
	else
		expect_rc "the runner exits nonzero for exit 3" nonzero
	fi
	if wait_for_file "$WORK/tc-$code.pid" 100; then
		CHILD=$(cat "$WORK/tc-$code.pid")
		if wait_dead "$CHILD" 1; then
			pass "the background grandchild ($CHILD) is gone when test-changed returns"
		else
			fail "the background grandchild ($CHILD) survived test-changed" "$OUT"
			kill -KILL "$CHILD" 2>/dev/null || true
		fi
	else
		fail "the suite never recorded its background child"
	fi
done

# --- 11. bin/test-changed timeout kills the group, including a grandchild ----------------------
case_start "bin/test-changed --timeout stops the group and its grandchild"
fx=$WORK/tc-timeout
cat >"$WORK/tc-timeout.body" <<'SUITE'
#!/usr/bin/env bash
# exercises bin/a
sleep 30 &
printf '%s\n' "$!" >"$PI_TEST_CHILD_PID"
printf 'ready\n' >"$PI_TEST_READY"
wait
SUITE
make_tc_repo "$fx" "$WORK/tc-timeout.body"
START=$(date +%s)
OUT=$(env -i PATH=/usr/bin:/bin HOME="$WORK" TMPDIR="$WORK" \
	PI_CHANGED_ROOT="$fx" PI_TEST_CHILD_PID="$WORK/tc-timeout.pid" PI_TEST_READY="$WORK/tc-timeout.ready" \
	PG_TERM_TICKS="$PG_TERM_TICKS" PG_KILL_TICKS="$PG_KILL_TICKS" PG_TICK="$PG_TICK" \
	bash "$TC" --base main --timeout 1 2>&1)
RC=$?
END=$(date +%s)
ELAPSED_MS=$(((END - START) * 1000))
expect_rc "a timed-out suite makes test-changed nonzero" nonzero
out_has 'FAILED (exit 124)' "the timeout verdict is reported"
if [ "$ELAPSED_MS" -lt 10000 ]; then
	pass "the timeout finished in bounded time (${ELAPSED_MS}ms)"
else
	fail "the timeout took ${ELAPSED_MS}ms"
fi
if wait_for_file "$WORK/tc-timeout.pid" 100; then
	CHILD=$(cat "$WORK/tc-timeout.pid")
	if wait_dead "$CHILD" 1; then
		pass "the timed-out suite's grandchild ($CHILD) is gone"
	else
		fail "the timed-out grandchild ($CHILD) survived" "$OUT"
		kill -KILL "$CHILD" 2>/dev/null || true
	fi
else
	fail "the timed-out suite never recorded its background child"
fi

# --- 12. bin/test-changed abort: stop the group before removing its work root ------------------
case_start "bin/test-changed SIGTERM stops the group before removing the work root"
fx=$WORK/tc-abort
CASE_TMP=$WORK/tc-abort-tmp
mkdir -p "$CASE_TMP"
cat >"$WORK/tc-abort.body" <<'SUITE'
#!/usr/bin/env bash
# exercises bin/a
trap '
	found=$(find "$TMPDIR" -maxdepth 1 -name "test-changed.*" -print -quit 2>/dev/null)
	if [ -n "$found" ]; then printf alive >"$PI_TEST_SENTINEL"; else printf gone >"$PI_TEST_SENTINEL"; fi
	exit 0
' TERM
sleep 30 &
printf '%s\n' "$!" >"$PI_TEST_CHILD_PID"
printf ready >"$PI_TEST_READY"
while :; do sleep 0.05; done
SUITE
make_tc_repo "$fx" "$WORK/tc-abort.body"
env -i PATH=/usr/bin:/bin HOME="$WORK" TMPDIR="$CASE_TMP" \
	PI_CHANGED_ROOT="$fx" PI_TEST_CHILD_PID="$WORK/tc-abort.pid" \
	PI_TEST_READY="$WORK/tc-abort.ready" PI_TEST_SENTINEL="$WORK/tc-abort.sentinel" \
	PG_TERM_TICKS="$PG_TERM_TICKS" PG_KILL_TICKS="$PG_KILL_TICKS" PG_TICK="$PG_TICK" \
	bash "$TC" --base main >"$WORK/tc-abort.out" 2>&1 &
RP=$!
if wait_for_file "$WORK/tc-abort.ready"; then
	kill -TERM "$RP" 2>/dev/null || true
	if await_runner "$RP" 500; then
		OUT=$(cat "$WORK/tc-abort.out" 2>/dev/null || true)
		RC=$RUNNER_RC
		expect_rc "test-changed exits nonzero after SIGTERM" nonzero
		if wait_for_file "$WORK/tc-abort.sentinel" 250; then
			SENT=$(cat "$WORK/tc-abort.sentinel" 2>/dev/null || true)
			if [ "$SENT" = alive ]; then
				pass "the suite saw its work root alive while it was being stopped"
			else
				fail "the work root was gone before the group was stopped" "sentinel=$SENT"
			fi
		else
			fail "the TERM handler never wrote its sentinel"
		fi
		CHILD=$(cat "$WORK/tc-abort.pid" 2>/dev/null || true)
		if wait_dead "$CHILD" 1; then
			pass "the aborted suite's grandchild ($CHILD) is gone"
		else
			fail "the aborted grandchild ($CHILD) survived" "$OUT"
			[ -n "$CHILD" ] && kill -KILL "$CHILD" 2>/dev/null || true
		fi
		if [ -z "$(find "$CASE_TMP" -maxdepth 1 -name 'test-changed.*' -print -quit 2>/dev/null)" ]; then
			pass "the work root is removed after the group is stopped"
		else
			fail "a test-changed work root was left behind"
		fi
	else
		fail "test-changed did not exit within the bounded wait"
	fi
else
	fail "the slow suite never became ready"
	kill -KILL "$RP" 2>/dev/null || true
	wait "$RP" 2>/dev/null || true
fi

# --- 13. bin/test-changed: a group that cannot be proven empty keeps the run red and the root ----
case_start "bin/test-changed: nonzero stop makes the runner red and keeps the work root"
fx=$WORK/tc-stub
CASE_TMP2=$WORK/tc-stub-tmp
mkdir -p "$CASE_TMP2"
cat >"$WORK/tc-stub.body" <<'SUITE'
#!/usr/bin/env bash
# exercises bin/a
exit 0
SUITE
make_tc_repo "$fx" "$WORK/tc-stub.body"
OUT=$(env -i PATH=/usr/bin:/bin HOME="$WORK" TMPDIR="$CASE_TMP2" \
	PI_CHANGED_ROOT="$fx" BASH_ENV="$WORK/kill-stub.bash" \
	PG_TERM_TICKS=2 PG_KILL_TICKS=2 PG_TICK=0.01 \
	bash "$TC" --base main 2>&1)
RC=$?
expect_rc "a surviving group makes test-changed nonzero, never silently green" nonzero
out_has "test-changed: FAILED stop" "the runner reports the group that would not stop"
LEFT=$(find "$CASE_TMP2" -maxdepth 1 -name 'test-changed.*' -print -quit 2>/dev/null)
if [ -n "$LEFT" ]; then
	pass "the work root is kept when a group was not proven stopped"
	rm -rf -- "$LEFT"
else
	fail "the work root was removed although a group was not stopped"
fi

# --- summary -----------------------------------------------------------------------------------
printf '\n%d passed, %d failed in %d cases\n' "$PASS_N" "$FAIL_N" "$CASE_N"
[ "$FAIL_N" -eq 0 ]
