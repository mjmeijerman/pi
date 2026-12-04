#!/usr/bin/env bash
# migrate-max-open-prs.sh [--dry-run] — bring every space record up to the three-worker default.
#
# Why this exists: `space_max_open_prs` now reads an absent field as 3, so a space made under the
# old one-worker rule is three workers short until its record says so. The default alone is not
# enough — a record that literally holds `max_open_prs: 2` keeps 2, and nobody asked for 2; they
# asked for the default of the day. So each record whose value is an integer below 3 gets 3, and
# nothing else is touched:
#
#   * a value above 3 is somebody's deliberate choice and stays, byte for byte;
#   * `unbounded` stays, byte for byte;
#   * a record with no field is left with no field, because absent already means 3 and writing it
#     would turn every space's default into every space's decision;
#   * every other field keeps its order, its type and its bytes — the write is the record's own
#     temp-file-plus-rename path (`space_set_field`), never a re-serialisation of the whole file.
#
# The root is the same one `bin/space` reads: PI_SPACE_ROOT when set, else the checkout this script
# lives in. --dry-run prints what would change and writes nothing.
#
# Output, one line per record: `<slug>: <before> -> <after>` and, at the end, a count. Exit 0 when
# nothing failed, 1 when a record could not be written.
set -uo pipefail

HERE=$(cd -- "$(dirname -- "$(readlink -f -- "${BASH_SOURCE[0]}")")" && pwd)
# shellcheck source=../bin/space-lib.sh
. "$HERE/../bin/space-lib.sh"

dry=0
case ${1:-} in
--dry-run) dry=1 ;;
-h | --help)
	printf 'usage: migrate-max-open-prs.sh [--dry-run]\n'
	exit 0
	;;
"") ;;
*) printf 'unknown option %s\n' "$1" >&2; exit 1 ;;
esac

changed=0
failed=0
for slug in $(space_slugs); do
	record=$(space_record "$slug")
	before=$(space_field "$slug" max_open_prs)
	# 0: raise it to 3, 1: leave it exactly as it is.
	verdict=$(BEFORE=$before node -e 'const v=process.env.BEFORE||"";process.stdout.write(/^[0-9]+$/.test(v)&&Number(v)<3?"0":"1")')
	if [ "$verdict" != 0 ]; then
		printf '%s: %s (left as it is)\n' "$slug" "${before:-absent, reads as the default 3}"
		continue
	fi
	if [ "$dry" = 1 ]; then
		printf '%s: %s -> 3 (would change)\n' "$slug" "$before"
		changed=$((changed + 1))
		continue
	fi
	if space_set_field "$slug" max_open_prs 3; then
		printf '%s: %s -> 3\n' "$slug" "$before"
		changed=$((changed + 1))
	else
		printf '%s: %s -> 3 FAILED, %s is unchanged\n' "$slug" "$before" "$record" >&2
		failed=$((failed + 1))
	fi
done
printf '%s record(s) %s\n' "$changed" "$([ "$dry" = 1 ] && printf 'would change' || printf 'raised to 3')"
[ "$failed" -eq 0 ]
