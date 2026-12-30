#!/usr/bin/env bash
# ledger-model.sh — isolated proof model for phase-1 autonomous-progress redesign.
#
# This is NOT production code and is not imported by anything outside this proof directory.
# It demonstrates the four small primitives the redesign asks for:
#
#   1. a private ledger lock using the same mkdir/owner/stale rules as bin/records-lib.sh,
#      beside $PROOF_ROOT instead of the shared records_lock; stop never waits on records_lock;
#   2. immutable numbered stop/clear generations: clear records the maximum generation it
#      observed before it started as `through`, state uses the maximum `through` over all clear
#      generations, so a clear only clears stops it observed before it started (a concurrent or
#      late stop is never cleared); versioned events are immutable numbered files;
#   3. one private publish primitive under a trusted root: no symlink components below the
#      root, the temp file is created with noclobber and both halves are written through that
#      single open descriptor, then dev/ino + full-byte-content are verified before and after
#      an exclusive `ln` publish; fail-closed on lock replacement/deletion, no chmod on any
#      path, cleanup only of the inode this writer created;
#   4. deterministic barrier hooks in the lock/publish seam (FIFOs, no wchan/sleep as proof).
#
# State layout under $PROOF_ROOT:
#   lock.d/owner                     mkdir lock + token
#   lock.d.break/                    one-breaker-at-a-time guard
#   gen/NNNNNN                       immutable control generation (stop|clear)
#   events/NNNNNN                    immutable versioned event (register|cancel)
#
# shellcheck shell=bash

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
	# Direct execution by a test-file runner: this is a sourced library, so a no-op is the pass.
	exit 0
fi

: "${PROOF_ROOT:?ledger-model.sh needs PROOF_ROOT}"

LEDGER_LOCK_WAIT=${LEDGER_LOCK_WAIT:-3}
LEDGER_LOCK_STALE=${LEDGER_LOCK_STALE:-2}
LEDGER_LOCK_REQUIRED=${LEDGER_LOCK_REQUIRED:-0}

abort() {
	printf 'MODEL-ERROR %s\n' "$*" >&2
	exit 2
}

barrier() { # <point> [detail]
	local point=$1 line
	[ "${PROOF_BARRIER_POINT:-}" = "$point" ] || return 0
	line=$point
	[ "$#" -lt 2 ] || line="$point $2"
	printf '%s\n' "$line" >"${PROOF_READY_FIFO:?barrier needs PROOF_READY_FIFO}"
	IFS= read -r _ <"${PROOF_GO_FIFO:?barrier needs PROOF_GO_FIFO}" || true
	return 0
}

file_id() { # <path> -> dev:ino, or non-zero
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

age_seconds() { # <path> -> whole seconds since mtime, 0 when unknown
	local path=${1:-} mtime now
	[ -n "$path" ] || {
		printf '0'
		return 0
	}
	if mtime=$(stat -c %Y -- "$path" 2>/dev/null) && [ -n "$mtime" ]; then
		:
	elif mtime=$(stat -f %m -- "$path" 2>/dev/null) && [ -n "$mtime" ]; then
		:
	elif mtime=$(date -r "$path" +%s 2>/dev/null) && [ -n "$mtime" ]; then
		:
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

lock_break() { # <dir>
	local dir=$1 guard=$1.break stamp1 stamp2 age2
	if ! mkdir "$guard" 2>/dev/null; then
		if [ "$(age_seconds "$guard")" -ge "$LEDGER_LOCK_STALE" ]; then
			rm -rf -- "$guard" 2>/dev/null || true
		fi
		return 0
	fi
	age2=$(age_seconds "$dir")
	stamp1=$(cat "$dir/owner" 2>/dev/null || true)
	if [ -d "$dir" ] && [ "${age2:-0}" -ge "$LEDGER_LOCK_STALE" ]; then
		stamp2=$(cat "$dir/owner" 2>/dev/null || true)
		if [ "$stamp1" = "$stamp2" ] && [ -d "$dir" ]; then
			printf 'ledger: breaking stale lock %s (%ss old)\n' "$dir" "$age2" >&2
			[ -f "$dir/owner" ] && rm -f -- "$dir/owner" 2>/dev/null
			rmdir -- "$dir" 2>/dev/null || true
		fi
	fi
	rmdir -- "$guard" 2>/dev/null || true
	return 0
}

lock_acquire() {
	local dir token age broken=0 waited=0
	dir="$PROOF_ROOT/lock.d"
	token="$$.${RANDOM:-0}.${RANDOM:-0}"
	while :; do
		if mkdir "$dir" 2>/dev/null; then
			if printf '%s\n' "$token" >"$dir/owner" 2>/dev/null &&
				[ "$(cat "$dir/owner" 2>/dev/null || true)" = "$token" ]; then
				LOCK_DIR=$dir
				LOCK_TOKEN=$token
				LOCK_ID=$(file_id "$dir") || abort "cannot stat lock dir"
				barrier lock-acquired "$LOCK_ID"
				return 0
			fi
			if [ "$(cat "$dir/owner" 2>/dev/null || true)" = "$token" ]; then
				rm -f -- "$dir/owner" 2>/dev/null
				rmdir -- "$dir" 2>/dev/null
			fi
		else
			age=$(age_seconds "$dir")
			if [ "${age:-0}" -ge "$LEDGER_LOCK_STALE" ]; then
				broken=$((broken + 1))
				if [ "$broken" -gt 3 ]; then
					printf 'LOCK stale-three-times %s\n' "$dir" >&2
					return 1
				fi
				lock_break "$dir"
				sleep 0.05
				continue
			fi
			if [ "$waited" -eq 0 ] && [ "${PROOF_BARRIER_POINT:-}" = "lock-busy" ]; then
				barrier lock-busy "$dir"
			fi
		fi
		waited=$((waited + 1))
		if [ "$waited" -gt $((LEDGER_LOCK_WAIT * 20)) ]; then
			printf 'LOCK busy %s\n' "$dir" >&2
			return 1
		fi
		sleep 0.05
	done
}

lock_verify() {
	local id owner
	[ -n "${LOCK_DIR:-}" ] || return 1
	[ ! -L "$LOCK_DIR" ] && [ -d "$LOCK_DIR" ] || return 1
	id=$(file_id "$LOCK_DIR") || return 1
	[ "$id" = "$LOCK_ID" ] || return 1
	owner=$(cat "$LOCK_DIR/owner" 2>/dev/null || true)
	[ "$owner" = "$LOCK_TOKEN" ] || return 1
	return 0
}

lock_require() {
	if ! lock_verify; then
		printf 'LOCK-REPLACED fail-closed\n' >&2
		exit 4
	fi
}

lock_release() {
	barrier before-unlock "$LOCK_TOKEN $LOCK_ID"
	if ! lock_verify; then
		printf 'LOCK-REPLACED unlock left foreign lock alone\n' >&2
		return 4
	fi
	[ "$(cat "$LOCK_DIR/owner" 2>/dev/null || true)" = "$LOCK_TOKEN" ] || return 4
	rm -f -- "$LOCK_DIR/owner" 2>/dev/null || true
	rmdir -- "$LOCK_DIR" 2>/dev/null || true
	LOCK_DIR=""
	LOCK_TOKEN=""
	LOCK_ID=""
	return 0
}

check_no_symlink_under_root() { # <root_real> <rel-dir>
	local base=$1 rel=$2 comp real
	local -a comps=()
	[ ! -L "$base" ] && [ -d "$base" ] || return 1
	[ -n "$rel" ] || return 0
	IFS='/' read -r -a comps <<<"$rel"
	for comp in "${comps[@]}"; do
		[ -n "$comp" ] || continue
		[ ! -L "$base/$comp" ] || return 1
		[ -d "$base/$comp" ] || return 1
		base="$base/$comp"
	done
	real=$(readlink -f -- "$base" 2>/dev/null) || return 1
	[ "$real" = "$base" ] || return 1
	return 0
}

cleanup_own_inode() {
	local path=$1 id=$2
	if [ "$(file_id "$path" 2>/dev/null)" = "$id" ]; then
		rm -f -- "$path" 2>/dev/null || true
	fi
}

publish_exclusive() { # <rel-dir> <final-name> <content>
	local rel=$1 name=$2 content=$3
	local root_real dest root_id dir_id tmp tmp_id tmp_fd final first rest
	root_real=$(cd "$PROOF_ROOT" && pwd -P) || abort "cannot canonicalize PROOF_ROOT"
	if ! check_no_symlink_under_root "$root_real" "$rel"; then
		printf 'PUBLISH-REJECTED symlink-or-missing-component %s/%s\n' "$root_real" "$rel" >&2
		return 1
	fi
	case $name in
	'' | */* | .*) printf 'PUBLISH-REJECTED bad final name %s\n' "$name" >&2; return 1 ;;
	esac
	dest="$root_real/$rel"
	root_id=$(file_id "$root_real") || abort "cannot stat root"
	dir_id=$(file_id "$dest") || abort "cannot stat $dest"
	tmp="$dest/.tmp.$$.$RANDOM"
	set -C
	if ! exec {tmp_fd}>"$tmp"; then
		set +C
		printf 'PUBLISH-REJECTED temp exists %s\n' "$tmp" >&2
		return 1
	fi
	set +C
	tmp_id=$(file_id "$tmp") || abort "cannot stat temp"
	first=${content:0:${#content}/2}
	rest=${content:${#content}/2}
	# Both halves go through the descriptor opened exclusively above; the path is never reopened
	# for writing, so a replacement/symlink at $tmp during the barrier is not written through.
	printf '%s' "$first" >&"$tmp_fd" || abort "temp write failed"
	barrier during-tempwrite "$tmp"
	printf '%s\n' "$rest" >&"$tmp_fd" || abort "temp append failed"
	if [ "$(file_id "$tmp" 2>/dev/null)" != "$tmp_id" ]; then
		printf 'PUBLISH-REJECTED temp id changed after tempwrite %s\n' "$tmp" >&2
		exec {tmp_fd}>&-
		return 1
	fi
	if ! printf '%s\n' "$content" | cmp -s - "$tmp"; then
		printf 'PUBLISH-REJECTED temp content mismatch %s\n' "$tmp" >&2
		cleanup_own_inode "$tmp" "$tmp_id"
		exec {tmp_fd}>&-
		return 1
	fi
	barrier before-publish "$tmp"
	if [ "$LEDGER_LOCK_REQUIRED" = 1 ]; then
		lock_require
	fi
	if [ "$(file_id "$root_real" 2>/dev/null)" != "$root_id" ]; then
		printf 'PUBLISH-REJECTED trusted root replaced\n' >&2
		exec {tmp_fd}>&-
		return 1
	fi
	if ! check_no_symlink_under_root "$root_real" "$rel"; then
		printf 'PUBLISH-REJECTED symlink component before publish\n' >&2
		exec {tmp_fd}>&-
		return 1
	fi
	if [ "$(file_id "$dest" 2>/dev/null)" != "$dir_id" ]; then
		printf 'PUBLISH-REJECTED destination directory replaced\n' >&2
		exec {tmp_fd}>&-
		return 1
	fi
	if [ "$(file_id "$tmp" 2>/dev/null)" != "$tmp_id" ]; then
		printf 'PUBLISH-REJECTED temp id changed before publish %s\n' "$tmp" >&2
		exec {tmp_fd}>&-
		return 1
	fi
	if ! printf '%s\n' "$content" | cmp -s - "$tmp"; then
		printf 'PUBLISH-REJECTED temp content changed before publish %s\n' "$tmp" >&2
		cleanup_own_inode "$tmp" "$tmp_id"
		exec {tmp_fd}>&-
		return 1
	fi
	final="$dest/$name"
	if ! ln -- "$tmp" "$final" 2>/dev/null; then
		printf 'PUBLISH-REJECTED final exists or link failed %s\n' "$final" >&2
		cleanup_own_inode "$tmp" "$tmp_id"
		exec {tmp_fd}>&-
		return 1
	fi
	exec {tmp_fd}>&-
	barrier during-publish "$final"
	if [ "$LEDGER_LOCK_REQUIRED" = 1 ]; then
		lock_require
	fi
	if [ "$(file_id "$final" 2>/dev/null)" != "$tmp_id" ] ||
		! printf '%s\n' "$content" | cmp -s - "$final"; then
		printf 'PUBLISH-REJECTED post-publish verification failed %s\n' "$final" >&2
		cleanup_own_inode "$final" "$tmp_id"
		cleanup_own_inode "$tmp" "$tmp_id"
		return 1
	fi
	cleanup_own_inode "$tmp" "$tmp_id"
	return 0
}

max_control_gen() {
	local dir=$PROOF_ROOT/gen f name max=0 num
	shopt -s nullglob
	for f in "$dir"/[0-9]*; do
		name=${f##*/}
		[ "$name" = 000000 ] && continue
		case $name in
		*[!0-9]*) continue ;;
		esac
		num=$((10#$name))
		[ "$num" -gt "$max" ] && max=$num
	done
	shopt -u nullglob
	printf '%s' "$max"
}

next_control_gen() {
	local max next
	max=$(max_control_gen)
	next=$((max + 1))
	printf '%06d' "$next"
}

read_gen_state() { # sets STATE_STOPPED STATE_GEN STATE_STOP STATE_THROUGH
	local dir=$PROOF_ROOT/gen f name line v k a g t gen_num have_clear=0
	local maxgen=0 maxstop=0 maxthrough=0
	STATE_STOPPED=0
	STATE_GEN=0
	STATE_STOP=0
	STATE_THROUGH=0
	shopt -s nullglob
	for f in "$dir"/[0-9]*; do
		name=${f##*/}
		case $name in
		[0-9][0-9][0-9][0-9][0-9][0-9]) ;;
		*) continue ;;
		esac
		line=$(cat "$f" 2>/dev/null) || return 2
		read -r v k a g t <<<"$line"
		[ "$v" = v1 ] || return 2
		[ "${a#actor=}" != "$a" ] || return 2
		[ "$g" = "gen=$name" ] || return 2
		[ "${t#through=}" != "$t" ] || return 2
		gen_num=$((10#$name))
		[ "$gen_num" -gt "$maxgen" ] && maxgen=$gen_num
		case $k in
		kind=stop)
			[ "$t" = through=000000 ] || return 2
			[ "$gen_num" -gt "$maxstop" ] && maxstop=$gen_num
			;;
		kind=clear)
			have_clear=1
			local thr
			thr=$((10#${t#through=}))
			[ "$thr" -gt "$maxthrough" ] && maxthrough=$thr
			;;
		*)
			return 2
			;;
		esac
	done
	shopt -u nullglob
	STATE_GEN=$maxgen
	STATE_STOP=$maxstop
	STATE_THROUGH=$maxthrough
	if [ "$maxstop" -gt "$maxthrough" ] || { [ "$have_clear" = 0 ] && [ "$maxstop" -gt 0 ]; }; then
		STATE_STOPPED=1
	fi
	return 0
}

next_event_seq() {
	local dir=$PROOF_ROOT/events f name max=0 num
	shopt -s nullglob
	for f in "$dir"/[0-9]*; do
		name=${f##*/}
		case $name in
		*[!0-9]*) continue ;;
		esac
		num=$((10#$name))
		[ "$num" -gt "$max" ] && max=$num
	done
	shopt -u nullglob
	printf '%06d' "$((max + 1))"
}

op_state() {
	read_gen_state || {
		printf 'STATE corrupt\n' >&2
		exit 2
	}
	if [ "$STATE_STOPPED" = 1 ]; then
		printf 'STATE stopped gen=%06d stop=%06d through=%06d\n' "$STATE_GEN" "$STATE_STOP" "$STATE_THROUGH"
	else
		printf 'STATE running gen=%06d stop=%06d through=%06d\n' "$STATE_GEN" "$STATE_STOP" "$STATE_THROUGH"
	fi
}

op_stop() { # <actor>
	local actor=$1 gen line
	LEDGER_LOCK_REQUIRED=1
	lock_acquire || exit 6
	lock_require
	gen=$(next_control_gen)
	line="v1 kind=stop actor=$actor gen=$gen through=000000"
	if ! publish_exclusive gen "$gen" "$line"; then
		lock_release || true
		exit 7
	fi
	lock_require
	lock_release || exit 4
	printf 'OK stop gen=%s\n' "$gen"
}

op_clear() { # <actor>
	local actor=$1 through_gen gen line
	case $actor in
	interactive | rpc) ;;
	*)
		printf 'DENIED clear actor=%s\n' "$actor" >&2
		exit 5
		;;
	esac
	through_gen=$(max_control_gen)
	barrier clear-captured "$through_gen"
	LEDGER_LOCK_REQUIRED=1
	lock_acquire || exit 6
	lock_require
	gen=$(next_control_gen)
	line="v1 kind=clear actor=$actor gen=$gen through=$(printf '%06d' "$through_gen")"
	if ! publish_exclusive gen "$gen" "$line"; then
		lock_release || true
		exit 7
	fi
	lock_require
	lock_release || exit 4
	printf 'OK clear gen=%s through=%06d\n' "$gen" "$through_gen"
}

event_id_exists() { # <id>
	local dir=$PROOF_ROOT/events f
	shopt -s nullglob
	for f in "$dir"/[0-9][0-9][0-9][0-9][0-9][0-9]; do
		if grep -q " id=$1 " "$f" 2>/dev/null; then
			shopt -u nullglob
			return 0
		fi
	done
	shopt -u nullglob
	return 1
}

op_register() { # <actor> <payload>
	local actor=$1 payload=$2 state_gen=0 seq seq_name line id
	LEDGER_LOCK_REQUIRED=1
	lock_acquire || exit 6
	lock_require
	read_gen_state || {
		lock_release || true
		exit 2
	}
	state_gen=$STATE_GEN
	if [ "$STATE_STOPPED" = 1 ]; then
		lock_release || true
		printf 'REFUSED stopped gen=%s\n' "$STATE_GEN" >&2
		exit 3
	fi
	seq=$(next_event_seq)
	seq_name=$seq
	id="evt-$seq"
	line="v1 kind=register actor=$actor id=$id payload=$payload at_gen=$state_gen"
	if ! publish_exclusive events "$seq_name" "$line"; then
		lock_release || true
		exit 7
	fi
	lock_require
	lock_release || exit 4
	printf 'OK register id=%s\n' "$id"
}

op_cancel() { # <actor> <target-id>
	local actor=$1 target=$2 seq seq_name line id state_gen=0
	LEDGER_LOCK_REQUIRED=1
	lock_acquire || exit 6
	lock_require
	if ! event_id_exists "$target"; then
		lock_release || true
		printf 'REFUSED unknown event %s\n' "$target" >&2
		exit 8
	fi
	read_gen_state || {
		lock_release || true
		exit 2
	}
	state_gen=$STATE_GEN
	seq=$(next_event_seq)
	seq_name=$seq
	id="evt-$seq"
	line="v1 kind=cancel actor=$actor id=$id target=$target at_gen=$state_gen"
	if ! publish_exclusive events "$seq_name" "$line"; then
		lock_release || true
		exit 7
	fi
	lock_require
	lock_release || exit 4
	printf 'OK cancel id=%s target=%s\n' "$id" "$target"
}

read_events() { # prints validated versioned events in numbered order
	local dir=$PROOF_ROOT/events f name line v k rest actor id target payload at_gen extra
	shopt -s nullglob
	for f in "$dir"/[0-9][0-9][0-9][0-9][0-9][0-9]; do
		name=${f##*/}
		line=$(cat "$f" 2>/dev/null) || return 2
		read -r v k rest <<<"$line" || return 2
		[ "$v" = v1 ] || return 2
		case $k in
		kind=register)
			IFS=' ' read -r v k actor id payload at_gen extra <<<"$line" || return 2
			[ -z "${extra:-}" ] || return 2
			[ "${actor#actor=}" != "$actor" ] || return 2
			[ "$id" = "id=evt-$name" ] || return 2
			[ "${payload#payload=}" != "$payload" ] || return 2
			[ "${at_gen#at_gen=}" != "$at_gen" ] || return 2
			case ${at_gen#at_gen=} in '' | *[!0-9]*) return 2 ;; esac
			;;
		kind=cancel)
			IFS=' ' read -r v k actor id target at_gen extra <<<"$line" || return 2
			[ -z "${extra:-}" ] || return 2
			[ "${actor#actor=}" != "$actor" ] || return 2
			[ "$id" = "id=evt-$name" ] || return 2
			[ "${target#target=}" != "$target" ] || return 2
			[ "${at_gen#at_gen=}" != "$at_gen" ] || return 2
			case ${at_gen#at_gen=} in '' | *[!0-9]*) return 2 ;; esac
			;;
		*) return 2 ;;
		esac
		printf '%s\n' "$line"
	done
	shopt -u nullglob
	return 0
}

op_events() {
	local out count
	out=$(read_events) || {
		printf 'EVENTS corrupt\n' >&2
		exit 2
	}
	if [ -z "$out" ]; then
		printf 'EVENTS 0\n'
		return 0
	fi
	count=$(printf '%s\n' "$out" | wc -l | tr -d ' ')
	printf 'EVENTS %s\n%s\n' "$count" "$out"
}

op_publish_test() { # <rel> <name> <content>
	LEDGER_LOCK_REQUIRED=0
	if publish_exclusive "$1" "$2" "$3"; then
		printf 'OK publish %s/%s\n' "$1" "$2"
	else
		exit 7
	fi
}
