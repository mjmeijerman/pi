#!/usr/bin/env bash
# Tests for the pending half of bin/pr-ready: which check the wait is on, and how long it has been on.
#
# Why these exist: `pr-ready 321 --wait` printed `not ready: 15 check(s) pending or without a
# conclusion yet` — fifteen names it had read and did not say. A boss waiting on that line cannot tell
# `mutation on changed files (stryker)` (6.5 min) from `install (windows-latest)` (2 min) without a
# second `gh` call nobody remembers to make, so the wait is a silent block with a number on it. What
# is pinned here:
#
#   1. every pending check is named, IN_PROGRESS before QUEUED before EXPECTED, alphabetical inside
#      a group — the order a reader acts in, because the first name is the one that has to finish;
#   2. 20 names and `… and N more` past them, so a 25-check rollup is still one line;
#   3. a check pending at least PI_SLOW_CHECK minutes (default 5) carries its age, and one with no
#      `startedAt` carries none: an age that is not known is left out, never invented;
#   4. PI_SLOW_CHECK=0 ages every pending check, PI_SLOW_CHECK=999 ages none;
#   5. a --wait that turns green after a few seconds ticks `waiting …` on stderr, never on stdout,
#      and its final line carries `waited 0m03s`-shaped total;
#   6. --json on an open pull request appends one object with `pending` and `waited_seconds`;
#   7. a green pull request's output is byte-identical to the recorded fixture — the ages and the
#      names are new lines, never edits to an existing one.
#
# Everything runs against a `gh` stub in $WORK: no network, no repository, no real gh.
#
# Run it directly, or through scripts/ci-offline.sh, which globs scripts/tests/test-*.sh.
set -uo pipefail

BIN="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../bin" && pwd)"
PR_READY="${PR_READY:-$BIN/pr-ready}"
[ -f "$PR_READY" ] || {
	printf 'FATAL: %s is missing\n' "$PR_READY" >&2
	exit 1
}

WORK="$(mktemp -d)"
trap 'rm -rf -- "$WORK"' EXIT
mkdir -p "$WORK/stub" "$WORK/home"

PASS_N=0
FAIL_N=0
CASE=""
OUT=""
ERR=""
RC=0

pass() { PASS_N=$((PASS_N + 1)); printf 'ok   %s: %s\n' "$CASE" "$1"; }
fail() {
	FAIL_N=$((FAIL_N + 1))
	printf 'FAIL %s: %s\n' "$CASE" "$1"
	shift
	while [ "$#" -gt 0 ]; do printf '       %s\n' "$1"; shift; done
}
case_start() { CASE=$1; }

expect_rc() {
	case $2 in
	0) [ "$RC" -eq 0 ] && pass "$1" || fail "$1" "exit $RC" "$OUT" ;;
	*) [ "$RC" -ne 0 ] && pass "$1" || fail "$1" "exit 0, expected a refusal" "$OUT" ;;
	esac
}
out_has() {
	if printf '%s\n' "$OUT" | grep -Fq -- "$1"; then pass "$2"; else fail "$2" "missing: $1" "$OUT"; fi
}
out_lacks() {
	if printf '%s\n' "$OUT" | grep -Fq -- "$1"; then fail "$2" "unexpectedly present: $1" "$OUT"; else pass "$2"; fi
}
err_has() {
	if printf '%s\n' "$ERR" | grep -Fq -- "$1"; then pass "$2"; else fail "$2" "missing on stderr: $1" "$ERR"; fi
}

# The gh stub: three calls, each answered from a fixture the case names. `.1`, `.2`, … beside the
# rollup fixture are used one per poll, so a --wait can be given a rollup that turns green.
cat >"$WORK/stub/gh" <<'STUB'
#!/usr/bin/env bash
count_poll() {
	n=$(( $(cat "$GH_COUNT" 2>/dev/null || printf 0) + 1 ))
	printf '%s\n' "$n" >"$GH_COUNT"
}
case ${1:-} in
repo) printf 'acme/widgets\n'; exit 0 ;;
api)
	if [ -n "${GH_WAIT_TICK:-}" ]; then count_poll; fi
	f=$GH_FIXTURE
	[ -f "$f.$n" ] && f=$f.$n
	jq -c '{
	  data: {
	    repository: {
	      pullRequest: {
	        headRefOid: .headRefOid,
	        commits: {
	          nodes: [
	            {
	              commit: {
	                oid: .headRefOid,
	                statusCheckRollup: {
	                  contexts: {
	                    pageInfo: { hasNextPage: false },
	                    nodes: [ (.statusCheckRollup // [])[] ]
	                  }
	                }
	              }
	            }
	          ]
	        }
	      }
	    }
	  }
	}' "$f"
	exit $?
	;;
pr)
	for arg in "$@"; do
		case $arg in
		state*) printf 'OPEN\n'; exit 0 ;;
		*comments*) printf '{"comments":[]}\n'; exit 0 ;;
		*files*) printf '{"files":[{"path":"bin/ci"}]}\n'; exit 0 ;;
		esac
	done
	printf '{}\n'
	exit 0
	;;
esac
printf 'gh stub: unexpected argv: %s\n' "$*" >&2
exit 64
STUB
chmod +x "$WORK/stub/gh"

# write_rollup <file> <head> <spec>... — one statusCheckRollup as the GraphQL answer carries it.
#   run:<status>:<conclusion|empty>[:<name>[:<startedAt>]]
#   ctx:<state>[:<name>]
write_rollup() {
	local file=$1 head=$2 items="" spec i=0 rest status conclusion name start when blob
	shift 2
	for arg in "$@"; do
		blob=$arg
		while [ -n "$blob" ]; do
			spec=${blob%%|*}
			if [ "$spec" = "$blob" ]; then blob=""; else blob=${blob#*|}; fi
			[ -n "$spec" ] || continue
			i=$((i + 1))
			case $spec in
			run:*)
				rest=${spec#run:}
				status=${rest%%:*}
				rest=${rest#*:}
				case $rest in
				*:*)
					conclusion=${rest%%:*}
					rest=${rest#*:}
					;;
				*) conclusion=$rest rest="" ;;
				esac
				name=${rest%%:*}
				if [ "$name" = "$rest" ]; then start=""; else start=${rest#*:}; fi
				[ -n "$name" ] || name="c$i"
				if [ -z "$conclusion" ]; then conclusion=null; else conclusion="\"$conclusion\""; fi
				when=""
				[ -z "$start" ] || when=",\"startedAt\":\"$start\""
				items="$items${items:+,}{\"__typename\":\"CheckRun\",\"name\":\"$name\",\"status\":\"$status\",\"conclusion\":$conclusion$when}"
				;;
			ctx:*)
				rest=${spec#ctx:}
				name=${rest#*:}
				[ "$name" = "$rest" ] && name="s$i"
				items="$items${items:+,}{\"__typename\":\"StatusContext\",\"context\":\"$name\",\"state\":\"${rest%%:*}\"}"
				;;
			esac
		done
	done
	printf '{"headRefOid":"%s","statusCheckRollup":[%s]}\n' "$head" "$items" >"$file"
}

repeat_spec() {
	local spec=$1 n=$2 out="" i=1 sep=""
	while [ "$i" -le "$n" ]; do out="$out$sep$spec"; sep="|"; i=$((i + 1)); done
	printf '%s' "$out"
}

all_success() {
	local file=$1 head=$2 n=${3:-12} i specs=()
	for ((i = 0; i < n; i++)); do specs+=("run:COMPLETED:SUCCESS"); done
	write_rollup "$file" "$head" "${specs[@]}"
}

FULL=0123456789abcdef0123456789abcdef01234567
# minutes_ago <n> — an ISO-8601 Z timestamp n minutes before now, the shape GitHub's `startedAt` has.
minutes_ago() { date -u -d "@$(( $(date +%s) - $1 * 60 ))" +%Y-%m-%dT%H:%M:%SZ; }

run_pr_ready() { # <fixture> [args...]
	local fixture=$1
	shift
	OUT=$(env -i PATH="$WORK/stub:/usr/bin:/bin" HOME="$WORK/home" TMPDIR="$WORK" \
		GH_FIXTURE="$fixture" GH_COUNT="$WORK/count" GH_WAIT_TICK=1 \
		"${PI_ENV[@]}" bash "$PR_READY" "$@" 2>"$WORK/err")
	RC=$?
	ERR=$(cat "$WORK/err")
	rm -f "$WORK/count"
}

PI_ENV=()

# ---------------------------------------------------------------------------
# 1. names, ordered by how a reader acts on them: IN_PROGRESS, QUEUED, EXPECTED, alphabetical.
case_start "every pending check is named, most-informative first"
write_rollup "$WORK/names.json" "$FULL" \
	"$(repeat_spec run:COMPLETED:SUCCESS 11)" \
	"run:QUEUED::queued-b" "run:QUEUED::queued-a" \
	"run:IN_PROGRESS::running-b" "run:IN_PROGRESS::running-a" \
	run:COMPLETED:SUCCESS
run_pr_ready "$WORK/names.json" 209 --sha "$FULL"
expect_rc "a rollup with pending checks is a refusal" nonzero
out_has "not ready: 4 check(s) pending or without a conclusion yet (IN_PROGRESS, QUEUED, EXPECTED): running-a, running-b, queued-a, queued-b" \
	"the four names are on one line, in-progress first and alphabetical inside a group"

# 2. twenty names, then a count. A 25-check rollup must not become twenty-five lines. The names are
# zero-padded so "alphabetical" and "numerical" are the same order and the cap is visible.
case_start "25 pending checks are 20 names and a count"
specs=()
for i in $(seq -w 1 25); do specs+=("run:IN_PROGRESS::p$i"); done
write_rollup "$WORK/many.json" "$FULL" "${specs[@]}"
run_pr_ready "$WORK/many.json" 209 --sha "$FULL"
expect_rc "25 pending checks are a refusal" nonzero
out_has "p01, p02, p03" "the first names are printed"
out_has "p20… and 5 more" "the twenty first names end in the count of the rest"
out_lacks "p21" "no name past the cap is printed"

# 3. an age, from startedAt, and only when there is one.
case_start "a check pending for minutes carries its age"
write_rollup "$WORK/aged.json" "$FULL" \
	"$(repeat_spec run:COMPLETED:SUCCESS 11)" \
	"run:IN_PROGRESS::mutation on changed files (stryker):$(minutes_ago 7)" \
	"run:IN_PROGRESS::no start time"
run_pr_ready "$WORK/aged.json" 209 --sha "$FULL"
expect_rc "a check in progress is a refusal" nonzero
out_has "mutation on changed files (stryker) (7m)" "the check that has been running for seven minutes says so"
out_lacks "no start time (" "a check with no startedAt gets no age"

# 4. the threshold is PI_SLOW_CHECK: 0 ages everything, a large number ages nothing.
case_start "PI_SLOW_CHECK moves the age threshold"
PI_ENV=(PI_SLOW_CHECK=0)
write_rollup "$WORK/fresh.json" "$FULL" \
	"$(repeat_spec run:COMPLETED:SUCCESS 11)" \
	"run:IN_PROGRESS::just started:$(minutes_ago 0)" \
	"run:QUEUED::queued a moment ago:$(minutes_ago 0)"
run_pr_ready "$WORK/fresh.json" 209 --sha "$FULL"
out_has "just started (0m)" "PI_SLOW_CHECK=0 ages a check that just started"
out_has "queued a moment ago (0m)" "PI_SLOW_CHECK=0 ages a queued check too"
PI_ENV=(PI_SLOW_CHECK=999)
run_pr_ready "$WORK/aged.json" 209 --sha "$FULL"
out_lacks "(7m)" "PI_SLOW_CHECK=999 ages nothing"

# 5. the tick: a wait that turns green after a few seconds says so on stderr, never on stdout.
case_start "a --wait ticks on stderr and its last line carries the total"
PI_ENV=(PI_WAIT_TICK=1)
write_rollup "$WORK/turn.json" "$FULL" "$(repeat_spec run:COMPLETED:SUCCESS 11)" "run:IN_PROGRESS::slow-check"
cp "$WORK/turn.json" "$WORK/turn.json.2"
cp "$WORK/turn.json" "$WORK/turn.json.3"
all_success "$WORK/turn.json.4" "$FULL"
run_pr_ready "$WORK/turn.json" 209 --sha "$FULL" --wait --interval 1 --max 20
expect_rc "a rollup that turns green inside --max is a pass" 0
n_ticks=$(printf '%s\n' "$ERR" | grep -c '^waiting ')
if [ "$n_ticks" -ge 2 ] && [ "$n_ticks" -le 3 ]; then
	pass "it ticks while it blocks ($n_ticks waiting lines)"
else
	fail "it ticks while it blocks" "seen $n_ticks waiting lines" "$ERR"
fi
err_has "slow-check" "the tick names the check it is waiting on"
out_lacks "waiting " "nothing about the clock goes on stdout"
err_has "waited 0m" "the last line of stderr carries the total"

# 6. --json gains the pending names and the wait's clock.
case_start "--json names the pending checks"
PI_ENV=()
write_rollup "$WORK/json.json" "$FULL" "$(repeat_spec run:COMPLETED:SUCCESS 11)" "run:IN_PROGRESS::slow-check"
run_pr_ready "$WORK/json.json" 209 --sha "$FULL" --json
jline=$(printf '%s\n' "$OUT" | grep -F '"state":"OPEN"' | tail -1)
if printf '%s' "$jline" | jq -e '.pending[0].name == "slow-check" and .pending[0].status == "IN_PROGRESS" and .pending[0].minutes == null' >/dev/null 2>&1; then
	pass "the object carries the pending check by name, with a null age when GitHub gave none"
else
	fail "the object carries the pending check by name" "got: $jline" "$OUT"
fi
if printf '%s' "$jline" | jq -e 'has("waited_seconds")' >/dev/null 2>&1; then
	pass "the object carries waited_seconds"
else
	fail "the object carries waited_seconds" "got: $jline"
fi

# 7. a green pull request is unchanged, byte for byte.
case_start "a green pull request's output is byte-identical to the fixture"
all_success "$WORK/green.json" "$FULL"
cat >"$WORK/green.expected" <<EOF
pr 209: head 0123456, checks 12, pending 0, fail 0
prose review: not expected — this diff touches no prose path
EOF
PI_ENV=()
run_pr_ready "$WORK/green.json" 209 --sha "$FULL"
out_file="$OUT"
if [ "$out_file" = "$(cat "$WORK/green.expected")" ]; then
	pass "the green output is the recorded fixture, byte for byte"
else
	fail "the green output is the recorded fixture" "got: $out_file" "expected: $(cat "$WORK/green.expected")"
fi

printf '\n%d passed, %d failed\n' "$PASS_N" "$FAIL_N"
[ "$FAIL_N" -eq 0 ]
