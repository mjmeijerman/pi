#!/usr/bin/env bash
# worker.sh — one operation per fresh process for the isolated proof model.
# shellcheck shell=bash
set -uo pipefail

if [ "$#" -eq 0 ]; then
	# Direct execution by a test-file runner: this helper needs an operation, so a no-op is the pass.
	exit 0
fi

HERE=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd) || exit 2
# shellcheck source=ledger-model.sh
. "$HERE/ledger-model.sh"

op_hold_records() { # <records-file>
	local records=$1 repo
	repo=$(cd -- "$HERE/../../.." && pwd) || exit 2
	RECORDS_LOCK_WAIT=${RECORDS_LOCK_WAIT:-30}
	RECORDS_STALE_SECONDS=${RECORDS_STALE_SECONDS:-30}
	# shellcheck source=../../../bin/records-lib.sh
	. "$repo/bin/records-lib.sh"
	records_lock "$records" || exit 6
	printf 'OK records_lock\n'
	barrier records-held
	records_unlock "$records"
	printf 'OK records_unlock\n'
}

barrier start

cmd=${1:?worker.sh needs an operation}
shift
case $cmd in
stop) op_stop "$@" ;;
clear) op_clear "$@" ;;
register) op_register "$@" ;;
cancel) op_cancel "$@" ;;
state) op_state "$@" ;;
events) op_events "$@" ;;
publish-test) op_publish_test "$@" ;;
hold-records) op_hold_records "$@" ;;
*)
	printf 'unknown op %s\n' "$cmd" >&2
	exit 2
	;;
esac
