#!/usr/bin/env bash
# records-lib.sh — one lock, one atomic write, for the JSON records the harness keeps.
#
# state/spaces/<slug>/delegations.json is written by `delegate spawn`, `delegate close` and the
# tab bookkeeping, and two of those can run at the same moment: each one did read → modify →
# `writeFileSync`, so the second write dropped the first one's new entry. That is how a live
# worker lost its record 16 minutes after spawn and `delegate finish` refused it — "it has no
# delegation record, so there is no worker to publish, wipe or close". A reader could also observe
# a half-written file, which the `try/catch` read turned into "no records at all".
#
# So every mutation of such a file is lock → read → modify → write `<file>.tmp.$$` → `mv -f` →
# unlock, and reads stay lock-free: the rename means a reader sees the whole old file or the whole
# new one, never a partial one. The lock is held for the milliseconds of one read-modify-write and
# never across a network call, a `git` operation or an `hc send`.
#
# Sourced, never executed: this file defines functions and no variables that outlive a call.
#   records_lock <file>            take the lock held beside <file>
#   records_unlock <file>          release the one records_lock took
#   records_read <file>            the file's JSON, or {} — never a hard failure
#   records_write <file>           stdin is the new JSON: temp file beside it, then mv -f
#   records_mutate <file> <node> [args…]   lock, run <node> with (file, args…), its stdout is the
#                                  new JSON, write it, unlock. One lock at a time, never nested.

# A lock directory (or file) older than this is broken: a killed process must not wedge a space
# forever. The critical section is milliseconds, so 30 s is generous rather than tight.
: "${RECORDS_STALE_SECONDS:=30}"
# How long records_lock waits before giving up: a writer that cannot get in 30 s is not waiting for
# milliseconds of work any more, and a silent wait is worse than the refusal that names the lock.
: "${RECORDS_LOCK_WAIT:=30}"

# records_age <path> — whole seconds since <path> was last modified, 0 when it cannot be read, so a
# lock that cannot be aged is treated as fresh and waited for rather than stolen.
#
# No `node` here, on purpose: this runs once per retry of the mkdir lock, and eight workers polling it
# is dozens of interpreters for one integer. That is the fork storm a four-vCPU CI runner has to
# survive while it is also running three other suites, and the only silent way this lock loses a
# write is a writer whose `node` was killed by it — measured 2026-11-26 on harness-check job
# 140154780368, where eight writers left seven entries and said nothing. `stat`/`date` are forks too,
# but they are coreutils measured in milliseconds, not an interpreter measured in tens of them.
records_age() {
	local path=${1:-} mtime now
	[ -n "$path" ] || {
		printf '0'
		return 0
	}
	# GNU (Linux, CI) first, then BSD/macOS, then `date -r` as git-bash's answer.
	if mtime=$(stat -c %Y -- "$path" 2>/dev/null) && [ -n "$mtime" ]; then :
	elif mtime=$(stat -f %m -- "$path" 2>/dev/null) && [ -n "$mtime" ]; then :
	elif mtime=$(date -r "$path" +%s 2>/dev/null) && [ -n "$mtime" ]; then :
	else
		printf '0'
		return 0
	fi
	now=$(date +%s 2>/dev/null) || now=""
	case $mtime${now:-x} in
	*[!0-9]*) printf '0'; return 0 ;;
	esac
	if [ "$now" -le "$mtime" ]; then
		printf '0'
		return 0
	fi
	printf '%s' "$((now - mtime))"
}

# records_owner <dir> — the stamp the writer that made <dir> wrote inside it, or empty when the
# directory has no owner file yet (a writer between `mkdir` and its stamp write).
records_owner() { cat "${1:?records_owner needs a directory}/owner" 2>/dev/null; }

# records_lock <file> — take `<file>.lock` with flock where flock is on PATH (Linux, CI), else the
# atomic `mkdir <file>.lock.d` retry loop (macOS, git-bash).
#
# The mkdir path is identity-checked, and it has to be. `mkdir` alone says only that *somebody*
# made the directory; when a lock is broken or released it says nothing about *whose* directory is
# there, and those two gaps are how a write that reported success was lost:
#
#   - breaking a stale lock with `rm -rf $dir` removes whatever directory is at that path, so a
#     writer that mkdir'd between the age check and the `rm` loses its live lock and a second
#     writer walks in beside it;
#   - `records_unlock`'s bare `rmdir` removes whatever directory is there too, so a writer whose
#     lock was broken on its way out deletes the next writer's lock and a third walks in.
#
# So the writer stamps the directory it made (`$dir/owner`, its pid and two random words), and
# every later decision reads that stamp back:
#
#   - an unlock removes the owner file and the directory only while the stamp is still its own;
#   - a break happens only past RECORDS_STALE_SECONDS, only with the stamp unchanged across two
#     reads taken inside a one-breaker-at-a-time guard (`$dir.break`), and it drops the *claim*
#     (`$dir/owner`) and then the directory with `rmdir` instead of `rm -rf`-ing the path, so a
#     directory someone re-created in that window is left alone rather than deleted.
#
# The contract is unchanged: a lock taken here is held by one writer, and a writer that cannot take
# it returns non-zero and names the lock on stderr.
records_lock() {
	local file=${1:?records_lock needs a file} lock=$1.lock dir=$1.lock.d age broken=0 waited=0
	local token
	if command -v flock >/dev/null 2>&1; then
		eval "exec 9>>\"\$lock\"" || return 1
		if flock -w "$RECORDS_LOCK_WAIT" 9; then
			RECORDS_LOCK_KIND="flock"
			RECORDS_LOCK_TOKEN=""
			return 0
		fi
		exec 9>&-
		printf 'records: %s stayed locked for %ss, so nothing was written\n' "$lock" "$RECORDS_LOCK_WAIT" >&2
		return 1
	fi
	token="$$.${RANDOM:-$SECONDS}.${RANDOM:-$broken}"
	while :; do
		if mkdir "$dir" 2>/dev/null; then
			if printf '%s\n' "$token" >"$dir/owner" 2>/dev/null && [ "$(records_owner "$dir")" = "$token" ]; then
				RECORDS_LOCK_KIND="mkdir"
				RECORDS_LOCK_TOKEN="$token"
				return 0
			fi
			# Our directory went away under the stamp write. Only a directory that still carries our
			# own stamp may be cleaned up here.
			if [ "$(records_owner "$dir")" = "$token" ]; then
				rm -f "$dir/owner" 2>/dev/null
				rmdir "$dir" 2>/dev/null
			fi
		else
			age=$(records_age "$dir")
			# Only an age past the stale threshold breaks a lock: an empty stamp is a writer between
			# `mkdir` and its stamp write, and a live stamp is a writer inside. Both wait.
			if [ "${age:-0}" -ge "$RECORDS_STALE_SECONDS" ]; then
				broken=$((broken + 1))
				if [ "$broken" -gt 3 ]; then
					printf 'records: %s was stale three times running, so nothing was written\n' "$dir" >&2
					return 1
				fi
				records_break "$dir" "$file"
				sleep 0.05
				continue
			fi
		fi
		waited=$((waited + 1))
		if [ "$waited" -gt $((RECORDS_LOCK_WAIT * 10)) ]; then
			printf 'records: %s stayed locked for %ss, so nothing was written\n' "$dir" "$RECORDS_LOCK_WAIT" >&2
			return 1
		fi
		sleep 0.1
	done
}

# records_break <dir> <file> — take a lock that cannot still be held away, once.
#
# Three rules keep the writers it wakes from becoming two inside at the same time:
#
#   - only an age past RECORDS_STALE_SECONDS breaks anything. A directory with no owner stamp yet is
#     a writer between `mkdir` and its stamp write, not a corpse: breaking on "no live owner" here
#     broke live locks a millisecond old;
#   - one breaker at a time (`mkdir $dir.break`), and the stamp is read twice inside that guard. An
#     owner that re-stamped in between is a writer making progress, and the break is dropped;
#   - the claim is dropped and the *directory* removed, not the path `rm -rf`'d. `rmdir` fails when
#     anything else is in there, and that is the answer: a directory somebody re-created a
#     millisecond before is left alone instead of deleted under its new owner.
records_break() {
	local dir=${1:?records_break needs a directory} file=${2:-} guard=$1.break stamp1 stamp2 age2
	if ! mkdir "$guard" 2>/dev/null; then
		# One breaker at a time. A guard left behind by a killed breaker is not worth waiting for:
		# a break is milliseconds of `rm`, so one older than the stale threshold is a corpse.
		if [ "$(records_age "$guard")" -ge "$RECORDS_STALE_SECONDS" ]; then
			rm -rf "$guard"
		fi
		sleep 0.05
		return 0
	fi
	age2=$(records_age "$dir")
	stamp1=$(records_owner "$dir")
	if [ -d "$dir" ] && [ "${age2:-0}" -ge "$RECORDS_STALE_SECONDS" ]; then
		sleep 0.05
		stamp2=$(records_owner "$dir")
		if [ "$stamp1" = "$stamp2" ] && [ -d "$dir" ]; then
			printf 'records: warning: breaking the stale lock %s (%ss old) on %s\n' "$dir" "$age2" "$file" >&2
			rm -f "$dir/owner" 2>/dev/null
			rmdir "$dir" 2>/dev/null
		fi
	fi
	rmdir "$guard" 2>/dev/null
	return 0
}

# records_unlock <file> — release exactly what records_lock took, and only then.
records_unlock() {
	local file=${1:?records_unlock needs a file} dir=$1.lock.d
	case ${RECORDS_LOCK_KIND:-} in
	flock)
		flock -u 9 2>/dev/null
		exec 9>&-
		;;
	mkdir)
		# The directory at that path may no longer be the one this writer made: a breaker moved it
		# aside and another writer made its own there. Removing it here is how the *next* writer's
		# lock was lost, so the stamp decides, and a stamp that is not ours (or no stamp at all,
		# which is also not ours) leaves the directory exactly as it is.
		if [ -n "${RECORDS_LOCK_TOKEN:-}" ] && [ "$(records_owner "$dir")" = "$RECORDS_LOCK_TOKEN" ]; then
			rm -f "$dir/owner" 2>/dev/null
			rmdir "$dir" 2>/dev/null
		elif [ -d "$dir" ]; then
			printf 'records: warning: %s is not ours any more, so it was left alone\n' "$dir" >&2
		fi
		;;
	esac
	RECORDS_LOCK_KIND=""
	RECORDS_LOCK_TOKEN=""
	return 0
}

# records_read <file> — the JSON in <file>, or `{}` when it is missing, empty or unparseable. A
# record that cannot be read is "no records", which is what every caller already handles; it is
# never a failure that stops a command.
records_read() {
	node -e '
		const fs = require("fs");
		let j = {};
		try { j = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); } catch {}
		if (j === null || typeof j !== "object" || Array.isArray(j)) j = {};
		process.stdout.write(JSON.stringify(j, null, 2) + "\n");
	' "${1:?records_read needs a file}"
}

# records_write <file> — the new JSON on stdin, written to `<file>.tmp.$$` in the same directory
# and renamed onto <file>. Same directory, so the rename is atomic and no reader sees a partial
# file; a failed write leaves the old file exactly as it was.
records_write() {
	local file=${1:?records_write needs a file} tmp=$1.tmp.$$
	if ! cat >"$tmp"; then
		rm -f "$tmp"
		return 1
	fi
	if ! mv -f "$tmp" "$file"; then
		rm -f "$tmp"
		return 1
	fi
	return 0
}

# records_mutate <file> <node-script> [args…] — lock <file>, run the node script with the file as
# its first argument and [args…] after it, take its stdout as the new JSON, write atomically,
# unlock. The script reads the old JSON itself (inside the lock) and prints the whole new document;
# a script that exits non-zero changes nothing. Never nest two of these: one lock at a time.
records_mutate() {
	local file=${1:?records_mutate needs a file} script=${2:?records_mutate needs a script} out rc
	shift 2
	records_lock "$file" || return 1
	out=$(node -e "$script" "$file" "$@") && rc=0 || rc=$?
	if [ "$rc" -eq 0 ]; then
		printf '%s\n' "$out" | records_write "$file" || rc=$?
	fi
	records_unlock "$file"
	return "$rc"
}
