# shellcheck shell=bash
# scripts/lib/test-process-group.sh — process-group ownership and stop contract for test runners.
#
# Every suite or Node process group starts through `setsid` in its own session, so its process-group
# id equals the wrapper pid. `pg_stop` owns the whole shutdown contract: TERM to the group, a bounded
# wait, KILL to the group, a bounded wait, reap the wrapper, and only then check that
# `kill -0 -- -<pgid>` reports ESRCH. It returns 0 only when the group is demonstrably empty; a
# surviving grandchild (or a stub that keeps `kill -0` succeeding) yields nonzero.
#
# A group stays registered with the caller until pg_stop returns 0; callers must stop registered
# groups before removing the directory or log root those groups were writing to.

# shellcheck disable=SC2034 # callers read PG_PID after pg_start
PG_PID=""
PG_TERM_TICKS=${PG_TERM_TICKS:-50}
PG_KILL_TICKS=${PG_KILL_TICKS:-50}
PG_TICK=${PG_TICK:-0.02}

pg_start() { # <command...> — start in a new session/process group; sets PG_PID
	local old_m=0
	case $- in *m*)
		old_m=1
		set +m
		;;
	esac
	setsid "$@" &
	PG_PID=$!
	[ "$old_m" = 0 ] || set -m
	return 0
}

pg_start_with_timeout() { # <seconds> <command...> — 0 disables the timeout
	local secs=$1
	shift
	case $secs in '' | *[!0-9]*) return 2 ;; esac
	if [ "$secs" -gt 0 ] && command -v timeout >/dev/null 2>&1; then
		# --foreground keeps the command in this process group; timeout does not create its own.
		pg_start timeout --foreground --kill-after=2 "$secs" "$@"
	else
		pg_start "$@"
	fi
}

pg_stop() { # <pgid> — 0 only when the process group is gone
	local pgid=$1 i ticks
	case $pgid in '' | *[!0-9]*) return 2 ;; esac

	if kill -0 -- "-$pgid" 2>/dev/null; then
		kill -TERM -- "-$pgid" 2>/dev/null || true
		ticks=${PG_TERM_TICKS:-50}
		i=0
		while [ "$i" -lt "$ticks" ]; do
			kill -0 -- "-$pgid" 2>/dev/null || break
			sleep "${PG_TICK:-0.02}"
			i=$((i + 1))
		done
		if kill -0 -- "-$pgid" 2>/dev/null; then
			kill -KILL -- "-$pgid" 2>/dev/null || true
			ticks=${PG_KILL_TICKS:-50}
			i=0
			while [ "$i" -lt "$ticks" ]; do
				kill -0 -- "-$pgid" 2>/dev/null || break
				sleep "${PG_TICK:-0.02}"
				i=$((i + 1))
			done
		fi
	fi

	# Reap the wrapper, then prove emptiness: a zombie leader must not count as a live group.
	wait "$pgid" 2>/dev/null || true
	ticks=${PG_KILL_TICKS:-50}
	i=0
	while kill -0 -- "-$pgid" 2>/dev/null; do
		[ "$i" -lt "$ticks" ] || return 1
		sleep "${PG_TICK:-0.02}"
		i=$((i + 1))
	done
	return 0
}

pg_stop_all() { # <pgid...> — stop every group; nonzero if any group is not proven empty
	local p rc=0
	for p in "$@"; do
		[ -n "$p" ] || continue
		pg_stop "$p" || rc=1
	done
	return "$rc"
}
