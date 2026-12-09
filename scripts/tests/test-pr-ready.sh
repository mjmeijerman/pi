#!/usr/bin/env bash
# Tests for bin/pr-ready — the one answer to "is this pull request green".
#
# Why these exist: `gh pr checks | grep -c pending` matches the word "pending" and nothing else, so
# IN_PROGRESS, QUEUED and a rollup that has not registered its workflows yet all read as zero
# pending. That is how a PR was called green three minutes before it went red. Every rule in this
# file is one the prose could not answer, run against a `gh` stub on PATH that returns JSON
# fixtures: the real gh is never called, so this test needs no network and no repository.
#
# PR_READY=<path> points the suite at another pr-ready, which is how a new rule is proved red on an
# older one: PR_READY=/tmp/main-pr-ready bash scripts/tests/test-pr-ready.sh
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
mkdir -p "$WORK/stub" "$WORK/home" "$WORK/nogh"

PASS_N=0
FAIL_N=0
CASE_N=0
CASE=""
OUT=""
RC=0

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
	*) [ "$RC" -ne 0 ] && pass "$1" || fail "$1" "exit 0, expected a refusal" "$OUT" ;;
	esac
}
out_has() { # <why> <text>
	if printf '%s\n' "$OUT" | grep -Fq -- "$1"; then
		pass "$2"
	else
		fail "$2" "missing: $1" "$OUT"
	fi
}
out_lacks() { # <why> <text> — a line that must NOT be there (a name, or a repeat)
	if printf '%s\n' "$OUT" | grep -Fq -- "$1"; then
		fail "$2" "unexpectedly present: $1" "$OUT"
	else
		pass "$2"
	fi
}
out_has_once() { # <why> <text> — exactly one line, so a per-poll announcement cannot repeat
	local n
	n=$(printf '%s\n' "$OUT" | grep -Fc -- "$1")
	if [ "$n" -eq 1 ]; then
		pass "$2"
	else
		fail "$2" "seen $n time(s), expected 1: $1" "$OUT"
	fi
}

out_is() { # <why> <exact text>
	if [ "$OUT" = "$2" ]; then
		pass "$1"
	else
		fail "$1" "expected: $2" "got:      $OUT"
	fi
}

# A gh stub. pr-ready makes two calls for the rollup — `gh repo view --json nameWithOwner` and
# `gh api graphql` — and `gh pr view` only for the changed files and the comments. A numbered sibling
# ($GH_FIXTURE.1, .2, ...) is used when it exists, so --wait can be given one fixture per poll.
#
# `gh pr view ... --json statusCheckRollup` is still answered, from GH_PR_FIXTURE: that fixture is the
# pull request's *whole* history, stale runs included, so a regression that reads it again names a
# check from an older commit and the head-only cases below go red instead of quietly passing.
cat >"$WORK/stub/gh" <<'STUB'
#!/usr/bin/env bash
count_poll() {
	n=$(( $(cat "$GH_COUNT" 2>/dev/null || printf 0) + 1 ))
	printf '%s\n' "$n" >"$GH_COUNT"
}
case ${1:-} in
repo)
	[ "${2:-}" = view ] || {
		printf 'gh stub: unexpected argv: %s\n' "$*" >&2
		exit 64
	}
	printf 'acme/widgets\n'
	exit 0
	;;
api)
	[ "${2:-}" = graphql ] || {
		printf 'gh stub: unexpected argv: %s\n' "$*" >&2
		exit 64
	}
	if [ -n "${GH_GRAPHQL_ERROR:-}" ]; then
		printf 'gh: GraphQL: %s\n' "$GH_GRAPHQL_ERROR" >&2
		exit 1
	fi
	count_poll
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
	[ "${2:-}" = view ] || {
		printf 'gh stub: unexpected argv: %s\n' "$*" >&2
		exit 64
	}
	f=$GH_FIXTURE
	for arg in "$@"; do
		case $arg in
		state*)
			# The state read: one `gh pr view <n> --json state,headRefOid` answer, pre-split as
			# real gh's -q would deliver it (`STATE <sha>`). GH_VIEW_FAIL stands in for a gh that
			# cannot answer at all.
			[ -z "${GH_VIEW_FAIL:-}" ] || {
				printf 'gh: Not Found\n' >&2
				exit 1
			}
			f=${GH_STATE:-}
			if [ -z "$f" ] || [ ! -f "$f" ]; then
				printf 'OPEN\n'
				exit 0
			fi
			;;
		*comments*) f=$GH_COMMENTS ;;
		*statusCheckRollup*) f=$GH_PR_FIXTURE ;;
		*files*) f=$GH_FILES ;;
		esac
	done
	cat "$f"
	exit $?
	;;
*)
	printf 'gh stub: unexpected argv: %s\n' "$*" >&2
	exit 64
	;;
esac
STUB
chmod +x "$WORK/stub/gh"

# write_comments <file> [body]... — the PR's comments, one comment per body, as gh returns them.
write_comments() {
	local file=$1 first=1 body
	shift
	printf '{"comments":[' >"$file"
	for body in "$@"; do
		[ "$first" = 1 ] || printf ',' >>"$file"
		first=0
		printf '{"body":%s}' "$(printf '%s' "$body" | jq -Rs .)" >>"$file"
	done
	printf ']}\n' >>"$file"
}

# write_thread <file> <login> <createdAt> <body> ... — the same comments with the two fields a reply
# is judged by: who wrote it and when. gh returns both; a comment without them cannot be told from
# the review it answers.
write_thread() {
	local file=$1 first=1
	shift
	printf '{"comments":[' >"$file"
	while [ "$#" -ge 3 ]; do
		[ "$first" = 1 ] || printf ',' >>"$file"
		first=0
		printf '{"author":{"login":%s},"createdAt":%s,"body":%s}' \
			"$(printf '%s' "$1" | jq -Rs .)" "$(printf '%s' "$2" | jq -Rs .)" "$(printf '%s' "$3" | jq -Rs .)" >>"$file"
		shift 3
	done
	printf ']}\n' >>"$file"
}

# A prose-review comment as .github/scripts/prose-review.mjs writes it: the marker, then one numbered
# line per question, a citation or the literal words "no finding".
prose_comment() { # <answer1> ... <answer5>
	local -a q=(contradiction "missing command" "uncheckable rule" "duplicated rule" "older sentence now false")
	local i=1 out="<!-- prose-review -->"
	out=$out$'\n**prose-review** — five questions about the instruction prose in this diff (`stub`).\n'
	for a in "$@"; do
		out=$out$'\n'"$i. **${q[$((i - 1))]}** — $a"
		i=$((i + 1))
	done
	printf '%s' "$out"
}

# write_rollup <file> <head> <spec>... — one statusCheckRollup, in the shape `gh pr view --json
# statusCheckRollup` returns (the stub turns it into the GraphQL answer).
#   run:<status>:<conclusion|empty for null>[:<name>[:<startedAt>]]   a CheckRun
#   ctx:<state>[:<name>]                                             a StatusContext
# The name defaults to cN / sN, and the two trailing fields exist for the re-run cases: two runs of one
# name on the head, where `startedAt` decides which is the newest. One argument is one spec — a name
# holds spaces, so `run:COMPLETED:CANCELLED:review tier` is one quoted argument — and specs produced
# by repeat_spec arrive joined on `|`, which no check name holds.
write_rollup() {
	local file=$1 head=$2 items="" spec blob i=0 name=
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
				local rest=${spec#run:} status conclusion start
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
				local when=""
				[ -z "$start" ] || when=",\"startedAt\":\"$start\""
				items="$items${items:+,}{\"__typename\":\"CheckRun\",\"name\":\"$name\",\"status\":\"$status\",\"conclusion\":$conclusion$when}"
				;;
			ctx:*)
				local state
				rest=${spec#ctx:}
				state=${rest%%:*}
				name=${rest#*:}
				[ "$name" = "$rest" ] && name="s$i"
				[ -n "$name" ] || name="s$i"
				items="$items${items:+,}{\"__typename\":\"StatusContext\",\"context\":\"$name\",\"state\":\"$state\"}"
				;;
			esac
		done
	done
	printf '{"headRefOid":"%s","statusCheckRollup":[%s]}\n' "$head" "$items" >"$file"
}

# repeat_spec <spec> <count> — the same spec <count> times, joined on `|` for one quoted argument.
repeat_spec() {
	local spec=$1 n=$2 out="" i=1 sep=""
	while [ "$i" -le "$n" ]; do
		out="$out$sep$spec"
		sep="|"
		i=$((i + 1))
	done
	printf '%s' "$out"
}

# all_success <file> <head> [count] — a rollup every rule says yes to.
all_success() {
	local file=$1 head=$2 n=${3:-12} i specs=()
	for ((i = 0; i < n; i++)); do specs+=("run:COMPLETED:SUCCESS"); done
	write_rollup "$file" "$head" "${specs[@]}"
}

FULL=0123456789abcdef0123456789abcdef01234567
SHORT=0123456

run_pr_ready() { # <fixture> [args...]
	local fixture=$1
	shift
	OUT=$(env -i PATH="$WORK/stub:/usr/bin:/bin" HOME="$WORK/home" TMPDIR="$WORK" \
		GH_FIXTURE="$fixture" GH_COMMENTS="${COMMENTS_FIXTURE:-$WORK/comments-none.json}" \
		GH_FILES="${FILES_FIXTURE:-$WORK/files-code.json}" \
		GH_PR_FIXTURE="${PR_FIXTURE:-$fixture}" \
		GH_STATE="${STATE_FIXTURE:-$WORK/state-open}" \
		GH_VIEW_FAIL="${VIEW_FAIL:-}" \
		GH_GRAPHQL_ERROR="${GRAPHQL_ERROR:-}" \
		GH_COUNT="$WORK/count" \
		bash "$PR_READY" "$@" 2>&1)
	RC=$?
	rm -f "$WORK/count"
}

# write_files <file> <path>... — the PR's changed files, as `gh pr view <n> --json files` returns them.
write_files() {
	local file=$1 first=1 path
	shift
	printf '{"files":[' >"$file"
	for path in "$@"; do
		[ "$first" = 1 ] || printf ',' >>"$file"
		first=0
		printf '{"path":%s}' "$(printf '%s' "$path" | jq -Rs .)" >>"$file"
	done
	printf ']}\n' >>"$file"
}

# The default: a pull request whose instructions nobody had to read, so nobody wrote a review. Its
# changed files are code, so the review was never going to run: the workflow's `paths:` filter says
# so, and `pr-ready` reads that filter instead of waiting for a comment nobody posts.
write_comments "$WORK/comments-none.json"
write_files "$WORK/files-code.json" bin/ci scripts/ci-offline.sh
write_files "$WORK/files-prose.json" agent/AGENTS.md
# The pull request's state, as `gh pr view <n> --json state,headRefOid -q ...` prints it: `STATE <sha>`.
# OPEN is the default, so every case below that predates the state read is judged exactly as before.
printf 'OPEN %s\n' "$FULL" >"$WORK/state-open"
printf 'MERGED %s\n' "$FULL" >"$WORK/state-merged"
printf 'CLOSED %s\n' "$FULL" >"$WORK/state-closed"

# ---------------------------------------------------------------------------
case_start "an empty rollup is not a green one"
printf '{"headRefOid":"%s","statusCheckRollup":[]}\n' "$FULL" >"$WORK/empty.json"
run_pr_ready "$WORK/empty.json" 209 --sha "$FULL"
expect_rc "the empty rollup is refused" nonzero
out_has "no checks" "the refusal says there are no checks"
out_has "pending 0" "the status line still carries the numbers"

# ---------------------------------------------------------------------------
case_start "a check still running is not a green one"
write_rollup "$WORK/inprogress.json" "$FULL" "$(repeat_spec run:COMPLETED:SUCCESS 11)" "run:IN_PROGRESS:"
run_pr_ready "$WORK/inprogress.json" 209 --sha "$FULL"
expect_rc "IN_PROGRESS is refused" nonzero
out_has "pending 1" "the status line counts it as pending"
out_has "not ready" "the refusal is printed"

# ---------------------------------------------------------------------------
case_start "a check with no conclusion at all is not a green one"
write_rollup "$WORK/noconclusion.json" "$FULL" run:COMPLETED:SUCCESS run:COMPLETED:SUCCESS run:COMPLETED:SUCCESS run:COMPLETED: run:COMPLETED:SUCCESS run:COMPLETED:SUCCESS run:COMPLETED:SUCCESS run:COMPLETED:SUCCESS run:COMPLETED:SUCCESS run:COMPLETED:SUCCESS run:COMPLETED:SUCCESS run:COMPLETED:SUCCESS
run_pr_ready "$WORK/noconclusion.json" 209 --sha "$FULL"
expect_rc "an empty conclusion is refused" nonzero
out_has "pending 1" "an empty conclusion reads as pending"

# ---------------------------------------------------------------------------
case_start "a queued check is not a green one"
write_rollup "$WORK/queued.json" "$FULL" "$(repeat_spec run:COMPLETED:SUCCESS 11)" run:QUEUED:
run_pr_ready "$WORK/queued.json" 209 --sha "$FULL"
expect_rc "QUEUED is refused" nonzero
out_has "pending 1" "QUEUED reads as pending"

# ---------------------------------------------------------------------------
# The conclusion is the verdict, and only SUCCESS, SKIPPED and NEUTRAL are passes.
#
# Why these exist: `bin/pr-ready` counted a check as failed only when its conclusion was the word
# FAILURE, so a `cancelled` job (and `timed_out`, `action_required`, `stale`) was neither failed nor
# pending — its status is COMPLETED, so it made the count of nothing. PR #281 was reported
# `checks 21, pending 0, fail 0`, exit 0, while `install (macos-latest)` (job 143473182271) was
# cancelled after 15m1s. Every case below is that shape.
case_start "a cancelled check is not a green one"
write_rollup "$WORK/cancelled.json" "$FULL" "$(repeat_spec run:COMPLETED:SUCCESS 11)" run:COMPLETED:CANCELLED
run_pr_ready "$WORK/cancelled.json" 209 --sha "$FULL"
expect_rc "a COMPLETED check with conclusion CANCELLED is refused" nonzero
out_has "fail 1" "the status line counts it as a failure"
out_has "c12 cancelled" "the failing name is printed with its conclusion, not just FAILURE"
out_has "pending 0" "it is not counted as pending"

# ---------------------------------------------------------------------------
# A conclusion outranks a lagging status.
#
# Why these exist: GitHub served PR #308 a CheckRun for `mission stated` with `completedAt` set,
# `conclusion: SUCCESS` and `status: IN_PROGRESS` five hours after the five-second job finished
# (`gh run view --json jobs` said success), so `bin/pr-ready` refused with `not ready: 1 check(s)
# pending` while `gh pr view --json mergeable` already said MERGEABLE. The same hole in the other
# direction hides a real failure behind a status that never updates.
case_start "a SUCCESS whose status still lags is not pending"
write_rollup "$WORK/stale-success.json" "$FULL" "$(repeat_spec run:COMPLETED:SUCCESS 11)" "run:IN_PROGRESS:SUCCESS:mission stated"
run_pr_ready "$WORK/stale-success.json" 308 --sha "$FULL"
expect_rc "a conclusion of SUCCESS is a pass whatever the status says" 0
out_has "checks 12, pending 0, fail 0" "it is counted as a pass, not as pending"
out_lacks "not ready" "there is nothing to refuse"

# ---------------------------------------------------------------------------
case_start "a FAILURE whose status still lags is a failure, not pending"
# Before this rule this fixture read `pending 1`: a real failure could wait forever behind a status
# GitHub never updated.
write_rollup "$WORK/stale-failure.json" "$FULL" "$(repeat_spec run:COMPLETED:SUCCESS 11)" "run:IN_PROGRESS:FAILURE:mission stated"
run_pr_ready "$WORK/stale-failure.json" 308 --sha "$FULL"
expect_rc "a conclusion of FAILURE is refused whatever the status says" nonzero
out_has "fail 1" "the status line counts it as a failure"
out_has "pending 0" "it is not counted as pending"
out_has "mission stated failure" "the failing check is named with its conclusion"

# ---------------------------------------------------------------------------
case_start "a CANCELLED check with a COMPLETED status is still a failure"
write_rollup "$WORK/cancelled-completed.json" "$FULL" "$(repeat_spec run:COMPLETED:SUCCESS 11)" run:COMPLETED:CANCELLED
run_pr_ready "$WORK/cancelled-completed.json" 308 --sha "$FULL"
expect_rc "no regression: CANCELLED is refused" nonzero
out_has "c12 cancelled" "it is named with its conclusion"
out_has "pending 0" "it is not counted as pending"

# ---------------------------------------------------------------------------
case_start "a status context that is PENDING is still pending"
write_rollup "$WORK/ctx-pending-stale.json" "$FULL" "$(repeat_spec ctx:SUCCESS 11)" ctx:PENDING
run_pr_ready "$WORK/ctx-pending-stale.json" 308 --sha "$FULL"
expect_rc "a StatusContext has no conclusion, so PENDING still refuses" nonzero
out_has "pending 1" "it is counted as pending"

# ---------------------------------------------------------------------------
case_start "no conclusion and a QUEUED status is still pending"
write_rollup "$WORK/ctx-success-queued.json" "$FULL" "$(repeat_spec ctx:SUCCESS 11)" run:QUEUED:
run_pr_ready "$WORK/ctx-success-queued.json" 308 --sha "$FULL"
expect_rc "an empty conclusion is pending, not a pass" nonzero
out_has "pending 1" "the queued run is counted as pending"

# ---------------------------------------------------------------------------
case_start "a re-run whose newest attempt concludes SUCCESS behind a lagging status"
write_rollup "$WORK/rerun-stale.json" "$FULL" "$(repeat_spec run:COMPLETED:SUCCESS 11)" \
	"run:COMPLETED:SUCCESS:mission stated:2026-12-08T10:00:00Z" "run:IN_PROGRESS:SUCCESS:mission stated:2026-12-08T10:05:00Z"
run_pr_ready "$WORK/rerun-stale.json" 308 --sha "$FULL"
expect_rc "the newest run's conclusion is the verdict" 0
out_has "checks 12, pending 0, fail 0" "the superseded run is not counted and nothing is pending"
out_has_once "superseded: judging the newest run of mission stated" "the choice is printed once, not per poll"

# ---------------------------------------------------------------------------
case_start "timed_out, action_required and stale are failures too"
for conclusion in TIMED_OUT ACTION_REQUIRED STALE STARTUP_FAILURE ERROR; do
	write_rollup "$WORK/$conclusion.json" "$FULL" "$(repeat_spec run:COMPLETED:SUCCESS 11)" "run:COMPLETED:$conclusion"
	run_pr_ready "$WORK/$conclusion.json" 209 --sha "$FULL"
	expect_rc "$conclusion is refused" nonzero
	out_has "c12 $(printf '%s' "$conclusion" | tr '[:upper:]' '[:lower:]')" "$conclusion is named with its conclusion"
done

# ---------------------------------------------------------------------------
case_start "a status context in ERROR or FAILURE is a failure, not a silent pass"
write_rollup "$WORK/ctx-error.json" "$FULL" "$(repeat_spec ctx:SUCCESS 11)" ctx:ERROR
run_pr_ready "$WORK/ctx-error.json" 209 --sha "$FULL"
expect_rc "an ERROR status context is refused" nonzero
out_has "s12 error" "the context is named with its state"

# ---------------------------------------------------------------------------
case_start "skipped and neutral are still passes"
write_rollup "$WORK/skip-neutral.json" "$FULL" "$(repeat_spec run:COMPLETED:SUCCESS 10)" run:COMPLETED:SKIPPED run:COMPLETED:NEUTRAL
run_pr_ready "$WORK/skip-neutral.json" 209 --sha "$FULL"
expect_rc "SKIPPED and NEUTRAL are passes" 0
out_has "checks 12, pending 0, fail 0" "the status line says so"

# ---------------------------------------------------------------------------
case_start "one success and one cancelled is not a mix that passes"
write_rollup "$WORK/success-and-cancelled.json" "$FULL" "$(repeat_spec run:COMPLETED:SUCCESS 10)" run:COMPLETED:SUCCESS run:COMPLETED:CANCELLED
run_pr_ready "$WORK/success-and-cancelled.json" 209 --sha "$FULL"
expect_rc "a single cancelled check among successes is refused" nonzero
out_has "fail 1" "the count is the cancelled one"

# ---------------------------------------------------------------------------
case_start "a rollup of nothing but cancelled checks is not a green one"
# The shape #281 nearly had: every check completed, none pending, none FAILURE, and none of them
# work that happened. It must not read as an empty rollup either.
write_rollup "$WORK/all-cancelled.json" "$FULL" "$(repeat_spec run:COMPLETED:CANCELLED 12)"
run_pr_ready "$WORK/all-cancelled.json" 209 --sha "$FULL"
expect_rc "twelve cancelled checks are refused" nonzero
out_has "checks 12, pending 0, fail 12" "the total is reported as twelve, never as zero checks"
out_lacks "no checks" "it is not told as a rollup nobody reported on"
out_has "c1 cancelled" "every failing check is named with its conclusion"

# ---------------------------------------------------------------------------
case_start "a failed check is not a green one"
write_rollup "$WORK/failure.json" "$FULL" "$(repeat_spec run:COMPLETED:SUCCESS 11)" run:COMPLETED:FAILURE
run_pr_ready "$WORK/failure.json" 209 --sha "$FULL"
expect_rc "FAILURE is refused" nonzero
out_has "fail 1" "the status line counts the failure"
out_has "FAILED" "the refusal says a check failed"

# ---------------------------------------------------------------------------
# The head commit's rollup, and not the pull request's history.
#
# Measured: `bin/pr-ready 287 --sha f25832f` printed `checks 29, pending 0, fail 3` and refused while
# `gh pr checks 287` listed 18 rows, all SUCCESS or skipped, and GitHub said MERGEABLE CLEAN. The
# three it named were `review tier`, `test change justified` and `radar blip cited` on *earlier*
# commits of the same branch. #288 read `checks 22, fail 4`, all four the previous head's pr-tier
# jobs. A pull request's statusCheckRollup is every run on every commit the branch ever had.
case_start "an older commit's cancelled run is not the head's verdict"
# The head: twelve passes, one of them named `review tier`. The pull request's history: the same
# twelve plus a cancelled `review tier` and a failed `test change justified` from an earlier commit.
write_rollup "$WORK/head-only.json" "$FULL" "$(repeat_spec run:COMPLETED:SUCCESS 11)" "run:COMPLETED:SUCCESS:review tier"
write_rollup "$WORK/stale-history.json" "$FULL" "$(repeat_spec run:COMPLETED:SUCCESS 11)" \
	"run:COMPLETED:SUCCESS:review tier" "run:COMPLETED:CANCELLED:review tier" "run:COMPLETED:FAILURE:test change justified"
PR_FIXTURE=$WORK/stale-history.json
run_pr_ready "$WORK/head-only.json" 287 --sha "$FULL"
PR_FIXTURE=""
expect_rc "a green head behind a stale history passes" 0
out_has "checks 12, pending 0, fail 0" "only the head's twelve checks are counted"
out_lacks "review tier cancelled" "the superseded cancelled run is not named"
out_lacks "test change justified" "the superseded failure is not named"

# ---------------------------------------------------------------------------
case_start "a failure on the head itself is still refused, named with its conclusion"
write_rollup "$WORK/head-failure.json" "$FULL" "$(repeat_spec run:COMPLETED:SUCCESS 11)" "run:COMPLETED:FAILURE:review tier"
run_pr_ready "$WORK/head-failure.json" 287 --sha "$FULL"
expect_rc "a head-only FAILURE is refused" nonzero
out_has "review tier failure" "it is named with its conclusion, not just as FAILURE"
out_has "fail 1" "exactly one check failed"

# ---------------------------------------------------------------------------
# A re-run puts two runs of one name on the same commit. The newest is the verdict, and the choice is
# printed once so a count that dropped an entry is not silent.
case_start "two runs of one name on the head: the newer SUCCESS is the verdict"
write_rollup "$WORK/rerun-green.json" "$FULL" "$(repeat_spec run:COMPLETED:SUCCESS 11)" \
	"run:COMPLETED:FAILURE:review tier:2026-01-01T00:00:00Z" "run:COMPLETED:SUCCESS:review tier:2026-01-01T01:00:00Z"
run_pr_ready "$WORK/rerun-green.json" 287 --sha "$FULL"
expect_rc "a re-run whose newest attempt passed is ready" 0
out_has "superseded: judging the newest run of review tier" "it says which run was judged"
out_has "checks 12, pending 0, fail 0" "the superseded run is not counted"
out_lacks "review tier failure" "the older failure is not named"

# ---------------------------------------------------------------------------
case_start "two runs of one name on the head: the newer CANCELLED is the verdict"
write_rollup "$WORK/rerun-cancelled.json" "$FULL" "$(repeat_spec run:COMPLETED:SUCCESS 11)" \
	"run:COMPLETED:SUCCESS:review tier:2026-01-01T00:00:00Z" "run:COMPLETED:CANCELLED:review tier:2026-01-01T01:00:00Z"
run_pr_ready "$WORK/rerun-cancelled.json" 287 --sha "$FULL"
expect_rc "a re-run that was cancelled is refused, even behind a SUCCESS" nonzero
out_has "review tier cancelled" "the newest run is the one named"
out_has "fail 1" "exactly one check failed"

# ---------------------------------------------------------------------------
case_start "a GraphQL error is a refusal, never a green one"
GRAPHQL_ERROR='Could not resolve to a PullRequest with the number of 287.'
run_pr_ready "$WORK/head-only.json" 287 --sha "$FULL"
GRAPHQL_ERROR=""
expect_rc "an unreadable head is refused" nonzero
out_has "not ready" "the refusal says it is not ready"
out_lacks "checks 12" "no count is printed for a rollup nobody read"
out_has "GraphQL" "the error gh returned is quoted"

# ---------------------------------------------------------------------------
case_start "the head's rollup is read, never the pull request's history"
# The stub serves the history fixture for `--json statusCheckRollup`; the head differs from it. If
# the gate read the history again, the cancelled `review tier` above would be named and this passes
# would become a refusal — so both halves are asserted here.
all_success "$WORK/head-plain.json" "$FULL"
PR_FIXTURE=$WORK/stale-history.json
run_pr_ready "$WORK/head-plain.json" 287 --sha "$FULL"
PR_FIXTURE=""
expect_rc "a stale history does not turn a green head red" 0
out_lacks "review tier" "nothing from the older commits is named"
out_has "checks 12, pending 0, fail 0" "the head's twelve are the whole count"

# ---------------------------------------------------------------------------
case_start "all green on the asked-about commit is the only pass"
all_success "$WORK/green.json" "$FULL"
run_pr_ready "$WORK/green.json" 209 --sha "$FULL"
expect_rc "twelve successes on the full sha pass" 0
out_has "checks 12, pending 0, fail 0" "the status line is the whole verdict"

# ---------------------------------------------------------------------------
case_start "green on another commit is not green on this one"
run_pr_ready "$WORK/green.json" 209 --sha deadbeefdeadbeefdeadbeefdeadbeefdeadbeef
expect_rc "a different head is refused" nonzero
out_has "head is" "the refusal names the head"

# ---------------------------------------------------------------------------
case_start "--sha matches short or full"
run_pr_ready "$WORK/green.json" 209 --sha "$SHORT"
expect_rc "a short sha matching the head passes" 0
run_pr_ready "$WORK/green.json" 209 --sha "$FULL"
expect_rc "the full sha passes too" 0
run_pr_ready "$WORK/green.json" 209
expect_rc "no --sha puts no constraint on the head" 0

# ---------------------------------------------------------------------------
case_start "the rollup must hold at least --min-checks"
all_success "$WORK/three.json" "$FULL" 3
run_pr_ready "$WORK/three.json" 209 --sha "$FULL"
expect_rc "three checks are refused by the default 12" nonzero
out_has "min-checks is 12" "the refusal names the floor"
run_pr_ready "$WORK/three.json" 209 --sha "$FULL" --min-checks 3
expect_rc "--min-checks 3 accepts them" 0

# ---------------------------------------------------------------------------
case_start "a status context is read by its state, not by its absent conclusion"
write_rollup "$WORK/contexts.json" "$FULL" "$(repeat_spec ctx:SUCCESS 11)" ctx:SUCCESS
run_pr_ready "$WORK/contexts.json" 209 --sha "$FULL"
expect_rc "twelve SUCCESS status contexts pass" 0
write_rollup "$WORK/context-pending.json" "$FULL" "$(repeat_spec ctx:SUCCESS 11)" ctx:PENDING
run_pr_ready "$WORK/context-pending.json" 209 --sha "$FULL"
expect_rc "a PENDING status context is refused" nonzero

# ---------------------------------------------------------------------------
case_start "--wait polls until the rollup is green"
write_rollup "$WORK/wait.json.1" "$FULL" "$(repeat_spec run:COMPLETED:SUCCESS 11)" run:IN_PROGRESS:
all_success "$WORK/wait.json.2" "$FULL"
run_pr_ready "$WORK/wait.json" 209 --sha "$FULL" --wait --interval 1 --max 10
expect_rc "the second poll is green, so --wait exits 0" 0
out_has "pending 0, fail 0" "the verdict printed is the green one"

# ---------------------------------------------------------------------------
case_start "--wait that never goes green gives up and fails"
write_rollup "$WORK/wait-never.json" "$FULL" "$(repeat_spec run:COMPLETED:SUCCESS 11)" run:IN_PROGRESS:
run_pr_ready "$WORK/wait-never.json" 209 --sha "$FULL" --wait --interval 1 --max 2
expect_rc "a wait that runs out is not a pass" nonzero
out_has "gave up" "the refusal says the wait ran out"

# ---------------------------------------------------------------------------
case_start "gh missing is a FAIL, never a pass"
OUT=$(env -i PATH="$WORK/nogh:/usr/bin:/bin" HOME="$WORK/home" TMPDIR="$WORK" \
	PR_READY_GH="$WORK/no-such-gh" bash "$PR_READY" 209 --sha "$FULL" 2>&1)
RC=$?
expect_rc "no gh, no green" nonzero
out_has "gh is not installed" "the refusal names the missing tool"

# ---------------------------------------------------------------------------
case_start "one failure does not end the wait: the rest of the rollup does"
# Measured: a check failed three seconds in while fourteen were still QUEUED and the old --wait
# exited at once, so nobody learned whether the other fourteen passed. A failure says waiting cannot
# turn *that* check green; the verdict is the whole rollup, so --wait keeps polling until every
# check has a conclusion and then judges once.
write_rollup "$WORK/late-fail.json.1" "$FULL" "$(repeat_spec run:COMPLETED:SUCCESS 11)" run:COMPLETED:FAILURE run:IN_PROGRESS:
write_rollup "$WORK/late-fail.json.2" "$FULL" "$(repeat_spec run:COMPLETED:SUCCESS 11)" run:COMPLETED:FAILURE run:COMPLETED:FAILURE
start=$(date +%s)
run_pr_ready "$WORK/late-fail.json" 209 --sha "$FULL" --wait --interval 2 --max 30
end=$(date +%s)
elapsed=$((end - start))
expect_rc "a rollup with a concluded failure is not green" nonzero
out_has "check c12 failed; still waiting for 1" "the first failure is announced as it appears, with what is still running"
out_has "check c13 failed; still waiting for 0" "the second failure is announced when its check concludes"
out_has_once "check c12 failed" "the announcement for c12 appears once, not once per poll"
out_has "checks 13, pending 0, fail 2, finished" "the last line carries the whole completed rollup"
if [ "$elapsed" -ge 2 ]; then pass "it kept polling after the first failure ($elapsed s, not the instant exit)"
else fail "it exited after $elapsed s, before the second poll could look"; fi

# ---------------------------------------------------------------------------
case_start "--fail-fast is the impatient mode: the first failure, and only it"
start=$(date +%s)
run_pr_ready "$WORK/late-fail.json" 209 --sha "$FULL" --wait --fail-fast --interval 5 --max 60
end=$(date +%s)
expect_rc "--fail-fast refuses on the first failure" nonzero
out_has "check c12 failed" "it names the check that failed"
# The still-running check is counted and named, and the run stops anyway: naming it is the new rule
# (a wait says what it waits for), stopping is --fail-fast's, and this case pins the second.
out_has "not ready: 1 check(s) pending" "the check still running is counted, and it stopped anyway"
elapsed=$((end - start))
if [ "$elapsed" -lt 5 ]; then pass "it stopped before the next interval ($elapsed s)"
else fail "it waited $elapsed s with a failure on the board"; fi

# ---------------------------------------------------------------------------
case_start "a rollup that has not registered yet waits instead of refusing"
printf '{"headRefOid":"%s","statusCheckRollup":[]}\n' "$FULL" >"$WORK/unregistered.json.1"
all_success "$WORK/unregistered.json.2" "$FULL"
run_pr_ready "$WORK/unregistered.json" 209 --sha "$FULL" --wait --interval 1 --max 15
expect_rc "the rollup appears on the next poll, so --wait passes" 0
out_has "no check has registered yet" "the empty rollup is named as unregistered, not as no checks"
out_has "checks 12, pending 0, fail 0, finished" "the pass carries the finished rollup"

# ---------------------------------------------------------------------------
case_start "--fail-fast stops at the first failure"
# A gate that keeps polling after a failure never ends and never helps: --fail-fast must return on
# the first failed run, not after --max. The default --wait does the opposite (the case above).
write_rollup "$WORK/wait-fail.json" "$FULL" "$(repeat_spec run:COMPLETED:SUCCESS 11)" run:COMPLETED:IN_PROGRESS
write_rollup "$WORK/wait-fail-2.json" "$FULL" "$(repeat_spec run:COMPLETED:SUCCESS 11)" run:COMPLETED:FAILURE
start=$(date +%s)
OUT=$(env -i PATH="$WORK/stub:/usr/bin:/bin" HOME="$WORK/home" TMPDIR="$WORK" \
	GH_FIXTURE="$WORK/wait-fail-2.json" GH_COUNT="$WORK/count" \
	bash "$PR_READY" 209 --sha "$FULL" --wait --fail-fast --interval 5 --max 60 2>&1)
RC=$?
rm -f "$WORK/count"
end=$(date +%s)
expect_rc "a failure ends the wait" nonzero
out_has "waiting cannot turn a failure green" "it says why it stopped"
elapsed=$((end - start))
if [ "$elapsed" -lt 5 ]; then pass "it stopped before the next interval ($elapsed s)"
else fail "it waited $elapsed s with a failure on the board"; fi

# ---------------------------------------------------------------------------
case_start "a PR gh cannot read is a FAIL, never a pass"
OUT=$(env -i PATH="$WORK/stub:/usr/bin:/bin" HOME="$WORK/home" TMPDIR="$WORK" \
	GH_FIXTURE="$WORK/does-not-exist.json" bash "$PR_READY" 209 2>&1)
RC=$?
expect_rc "an unreadable PR is refused" nonzero
out_has "not ready" "the refusal says it is not ready"

# ---------------------------------------------------------------------------
# The prose review. `prose-review` posts one comment on a PR that touches an instruction file, and
# that comment is green in CI whether it holds five findings or five "no finding" lines: the check
# says the review ran, never that there is nothing left to do. A finding is a change to the diff, so
# a PR carrying one is not ready to hand over.
case_start "a prose-review finding is not a green one"
all_success "$WORK/prose-green.json" "$FULL"
write_comments "$WORK/prose-found.json" \
	"$(prose_comment "agent/AGENTS.md:16 makes --wait required, and agent/AGENTS.md:17 requires delegate wait" "no finding" "no finding" "agent/AGENTS.md:16 repeats 'not news'" "no finding")"
COMMENTS_FIXTURE=$WORK/prose-found.json
run_pr_ready "$WORK/prose-green.json" 209 --sha "$FULL"
COMMENTS_FIXTURE=""
expect_rc "five green checks and a finding is refused" nonzero
out_has "checks 12, pending 0, fail 0" "the status line keeps its shape"
out_has "prose review: 2 finding(s) open — contradiction" "the verdict counts the findings and names the first"
out_has "open: contradiction — agent/AGENTS.md:16 makes --wait required" "the first finding is quoted in the review's own words"
out_has "open: duplicated rule — agent/AGENTS.md:16 repeats" "every finding is named, not only the first"
out_lacks "missing command —" "a question answered 'no finding' is not printed as a finding"

# ---------------------------------------------------------------------------
case_start "five 'no finding' answers leave the PR ready"
write_comments "$WORK/prose-clean.json" "$(prose_comment "no finding" "no finding" "no finding" "No finding." "no finding")"
COMMENTS_FIXTURE=$WORK/prose-clean.json
run_pr_ready "$WORK/prose-green.json" 209 --sha "$FULL"
COMMENTS_FIXTURE=""
expect_rc "a review with nothing to answer passes" 0
out_lacks "not ready" "the pass says nothing about the review"
out_has "prose review: clean (5 checks)" "the pass counts the questions the review answered"

# ---------------------------------------------------------------------------
case_start "no prose-review comment is nothing to answer"
write_comments "$WORK/comments-chatter.json" "looks good to me" "1. **contradiction** — a finding in a comment that is not the review"
COMMENTS_FIXTURE=$WORK/comments-chatter.json
FILES_FIXTURE=$WORK/files-prose.json
run_pr_ready "$WORK/prose-green.json" 209 --sha "$FULL"
COMMENTS_FIXTURE=""
FILES_FIXTURE=""
expect_rc "a prose diff with no review comment yet passes" 0
out_has "prose review: none yet" "the pass says there was no review to answer"

# ---------------------------------------------------------------------------
case_start "the marker is what makes a comment the review"
write_comments "$WORK/prose-unmarked.json" \
	"1. **contradiction** — agent/AGENTS.md:16 contradicts itself, and this comment is not the review"
COMMENTS_FIXTURE=$WORK/prose-unmarked.json
run_pr_ready "$WORK/prose-green.json" 209 --sha "$FULL"
COMMENTS_FIXTURE=""
expect_rc "a person quoting a finding is not a review" 0

# ---------------------------------------------------------------------------
case_start "a review this cannot read is not a pass"
write_comments "$WORK/prose-garbled.json" "$(printf '<!-- prose-review -->\n**prose-review** — five questions (stub).\n\nI could not answer these.')"
COMMENTS_FIXTURE=$WORK/prose-garbled.json
run_pr_ready "$WORK/prose-green.json" 209 --sha "$FULL"
COMMENTS_FIXTURE=""
expect_rc "a marked comment with no numbered answer line is refused" nonzero
out_has "answered nothing this gate can read" "the refusal says the review was unreadable, not clean"

# ---------------------------------------------------------------------------
case_start "comments gh cannot read are a FAIL, never a pass"
printf 'not json at all\n' >"$WORK/comments-broken.json"
COMMENTS_FIXTURE=$WORK/comments-broken.json
run_pr_ready "$WORK/prose-green.json" 209 --sha "$FULL"
COMMENTS_FIXTURE=""
expect_rc "an unreadable comments payload is refused" nonzero
out_has "did not parse" "the refusal names the parse failure"

# ---------------------------------------------------------------------------
case_start "--wait does not wait for a finding"
# A finding is answered by a commit. Polling cannot write one, so a wait that kept polling would
# burn --max minutes and end in the same refusal; it stops at once and names the finding.
COMMENTS_FIXTURE=$WORK/prose-found.json
start=$(date +%s)
run_pr_ready "$WORK/prose-green.json" 209 --sha "$FULL" --wait --interval 5 --max 60
COMMENTS_FIXTURE=""
end=$(date +%s)
expect_rc "a green rollup with a finding is not a pass" nonzero
out_has "checks 12, pending 0, fail 0, finished" "the rollup is reported as finished, not as still running"
out_has "waiting does not write one" "it says why waiting cannot help"
elapsed=$((end - start))
if [ "$elapsed" -lt 5 ]; then pass "it stopped before the next interval ($elapsed s)"
else fail "it waited $elapsed s on a finding no poll can answer"; fi


# ---------------------------------------------------------------------------
# A finding a person can answer. AGENTS.md states the rule as "answer every finding in the diff or in
# a reply", and the review comment is posted by a workflow, so a reply is the only way a person can
# answer one. Measured on main: `bin/pr-ready 229 --sha d5ce1e4` refused with "the prose review has
# 2 answer(s) to write into the diff" while a comment answering both findings sat on the PR two
# minutes later — the gate took the first marked comment and only that one, and refused on any
# finding at all, so a PR whose review found something could never be handed over.
T1=2026-01-01T00:00:00Z
T2=2026-01-01T00:10:00Z
T3=2026-01-01T00:20:00Z

case_start "a finding a person answered in a later reply is answered"
write_thread "$WORK/thread-answered.json" \
	github-actions "$T1" "$(prose_comment "agent/AGENTS.md:16 makes --wait required" "no finding" "no finding" "no finding" "no finding")" \
	octocat "$T2" "Finding 1: fixed in cff5699 — agent/AGENTS.md:16 says --wait is optional again."
COMMENTS_FIXTURE=$WORK/thread-answered.json
run_pr_ready "$WORK/prose-green.json" 209 --sha "$FULL"
COMMENTS_FIXTURE=""
expect_rc "a reply naming the finding is a pass" 0
out_has "prose review: 1 finding(s) answered by octocat" "the verdict names who answered it"

# ---------------------------------------------------------------------------
case_start "a reply that names nothing answers nothing"
write_thread "$WORK/thread-thanks.json" \
	github-actions "$T1" "$(prose_comment "agent/AGENTS.md:16 makes --wait required" "no finding" "no finding" "no finding" "no finding")" \
	octocat "$T2" "Thanks, looks good to me!"
COMMENTS_FIXTURE=$WORK/thread-thanks.json
run_pr_ready "$WORK/prose-green.json" 209 --sha "$FULL"
COMMENTS_FIXTURE=""
expect_rc "a plain thanks is not an answer" nonzero
out_has "prose review: 1 finding(s) open — contradiction" "the finding is still open"

# ---------------------------------------------------------------------------
case_start "a reply from a bot answers nothing"
# A CI comment that happens to quote a finding is not a person deciding it is handled.
write_thread "$WORK/thread-bot.json" \
	github-actions "$T1" "$(prose_comment "agent/AGENTS.md:16 makes --wait required" "no finding" "no finding" "no finding" "no finding")" \
	"prose-review[bot]" "$T2" "finding 1: fixed (this is a bot quoting itself)"
COMMENTS_FIXTURE=$WORK/thread-bot.json
run_pr_ready "$WORK/prose-green.json" 209 --sha "$FULL"
COMMENTS_FIXTURE=""
expect_rc "a bot reply is not an answer" nonzero
out_has "prose review: 1 finding(s) open — contradiction" "the finding stays open against a bot"

# ---------------------------------------------------------------------------
case_start "a newer clean review supersedes the one with findings"
# The review is the latest marked comment: a re-run that finds nothing is the review that stands, and
# an older one with findings must not keep the PR red forever.
write_thread "$WORK/thread-superseded.json" \
	github-actions "$T1" "$(prose_comment "agent/AGENTS.md:16 makes --wait required" "no finding" "no finding" "no finding" "no finding")" \
	github-actions "$T3" "$(prose_comment "no finding" "no finding" "no finding" "no finding" "no finding")"
COMMENTS_FIXTURE=$WORK/thread-superseded.json
run_pr_ready "$WORK/prose-green.json" 209 --sha "$FULL"
COMMENTS_FIXTURE=""
expect_rc "the newest review is the one judged" 0
out_has "prose review: clean (5 checks)" "the newer review's five clean answers are the verdict"

# ---------------------------------------------------------------------------
case_start "--no-prose-review skips rule 5 and says so"
COMMENTS_FIXTURE=$WORK/thread-thanks.json
run_pr_ready "$WORK/prose-green.json" 209 --sha "$FULL" --no-prose-review
COMMENTS_FIXTURE=""
expect_rc "a skipped review does not block a green rollup" 0
out_has "prose review: skipped" "the run says the rule was skipped, not that it passed"

# ---------------------------------------------------------------------------
# ---------------------------------------------------------------------------
# The workflow's `paths:` filter, read instead of guessed. Measured: a boss ran `pr-ready <n> --wait`
# on a branch that touched only bin/ and scripts/, and waited the full 90s for a prose review that
# the workflow's filter had ruled out before it started. Waiting is not free, and the line said
# `none yet` about a comment nobody was going to post.
case_start "a diff that touches no prose path is not waiting for a review"
start=$(date +%s)
run_pr_ready "$WORK/prose-green.json" 209 --sha "$FULL" --wait --interval 5 --max 60
end=$(date +%s)
expect_rc "a green rollup on a code-only diff passes" 0
out_has "prose review: not expected — this diff touches no prose path" "the line says why there is no review"
out_lacks "none yet" "it does not claim a review is still coming"
elapsed=$((end - start))
if [ "$elapsed" -lt 5 ]; then pass "it returned without sleeping ($elapsed s)"
else fail "it waited $elapsed s for a comment the filter rules out"; fi

# ---------------------------------------------------------------------------
case_start "a diff that touches agent/AGENTS.md is still waiting for one"
FILES_FIXTURE=$WORK/files-prose.json
run_pr_ready "$WORK/prose-green.json" 209 --sha "$FULL"
FILES_FIXTURE=""
expect_rc "no review comment is nothing to answer" 0
out_has "prose review: none yet" "it keeps the old words for a review that is coming"
out_lacks "not expected" "it does not claim the review was ruled out"
# ...and --wait polls it, with the same --max, instead of exiting on the first green rollup.
FILES_FIXTURE=$WORK/files-prose.json
start=$(date +%s)
run_pr_ready "$WORK/prose-green.json" 209 --sha "$FULL" --wait --interval 1 --max 2
FILES_FIXTURE=""
end=$(date +%s)
expect_rc "a wait for a review that never comes gives up" nonzero
out_has "gave up after --max 2s without a prose review comment" "it says what it waited for and that it gave up"
elapsed=$((end - start))
if [ "$elapsed" -ge 1 ]; then pass "it polled for the review ($elapsed s)"
else fail "it exited after $elapsed s, so it never waited"; fi

# ---------------------------------------------------------------------------
case_start "the same prose diff with a posted review keeps the existing verdicts"
write_comments "$WORK/prose-clean.json" "$(prose_comment "no finding" "no finding" "no finding" "no finding" "no finding")"
write_thread "$WORK/thread-prose-answered.json" \
	github-actions "$T1" "$(prose_comment "agent/AGENTS.md:16 makes --wait required" "no finding" "no finding" "no finding" "no finding")" \
	octocat "$T2" "Finding 1: fixed in cff5699 — agent/AGENTS.md:16 says --wait is optional again."
FILES_FIXTURE=$WORK/files-prose.json
COMMENTS_FIXTURE=$WORK/prose-clean.json
run_pr_ready "$WORK/prose-green.json" 209 --sha "$FULL"
COMMENTS_FIXTURE=$WORK/thread-prose-answered.json
run_pr_ready "$WORK/prose-green.json" 209 --sha "$FULL"
FILES_FIXTURE=""
COMMENTS_FIXTURE=""
expect_rc "an answered finding is a pass" 0
out_has "prose review: 1 finding(s) answered by octocat" "the answered verdict is unchanged"

# ---------------------------------------------------------------------------
# A finding carries the citation that makes it checkable, so a rebuttal has to quote that citation.
# On #302 a finding claimed `bin/publish` did not exist (it does, 59 kB) and the reply "2. rebutted"
# read as an answer: nothing in it could be checked, and the round was spent on it. The number or the
# label still says which finding is meant; the citation says what was checked.

case_start "a finding with a citation is not answered by its number alone"
CITE_FINDING="bin/publish:12 does not exist, so the rule it cites is uncheckable"
write_thread "$WORK/thread-cite-number.json" \
	github-actions "$T1" "$(prose_comment "$CITE_FINDING" "no finding" "no finding" "no finding" "no finding")" \
	octocat "$T2" "1. rebutted"
FILES_FIXTURE=$WORK/files-prose.json
COMMENTS_FIXTURE=$WORK/thread-cite-number.json
run_pr_ready "$WORK/prose-green.json" 209 --sha "$FULL"
FILES_FIXTURE=""
COMMENTS_FIXTURE=""
expect_rc "a number and 'rebutted' without the citation is not an answer" nonzero
out_has "prose review: 1 finding(s) open — contradiction" "the finding stays open"
out_has "(answer it by quoting bin/publish:12)" "the open line names the citation an answer needs"

# ---------------------------------------------------------------------------
case_start "a finding with a citation is answered by a reply quoting it"
write_thread "$WORK/thread-cite-quoted.json" \
	github-actions "$T1" "$(prose_comment "$CITE_FINDING" "no finding" "no finding" "no finding" "no finding")" \
	octocat "$T2" "1. rebutted — bin/publish:12 exists, the file is 59 kB"
FILES_FIXTURE=$WORK/files-prose.json
COMMENTS_FIXTURE=$WORK/thread-cite-quoted.json
run_pr_ready "$WORK/prose-green.json" 209 --sha "$FULL"
FILES_FIXTURE=""
COMMENTS_FIXTURE=""
expect_rc "a reply quoting the citation answers the finding" 0
out_has "prose review: 1 finding(s) answered by octocat" "the verdict names who answered it"

# ---------------------------------------------------------------------------
case_start "a finding written before citations existed is still answered by its label"
write_thread "$WORK/thread-label-only.json" \
	github-actions "$T1" "$(prose_comment "The rule contradicts the global rules without saying which" "no finding" "no finding" "no finding" "no finding")" \
	octocat "$T2" "contradiction: fixed in cff5699"
FILES_FIXTURE=$WORK/files-prose.json
COMMENTS_FIXTURE=$WORK/thread-label-only.json
run_pr_ready "$WORK/prose-green.json" 209 --sha "$FULL"
FILES_FIXTURE=""
COMMENTS_FIXTURE=""
expect_rc "a label-only finding is answered by its label" 0
out_has "prose review: 1 finding(s) answered by octocat" "the label route still answers a finding with no citation"

# ---------------------------------------------------------------------------
# The pull request's state, read before its checks. Measured on 2026-12-09: #318 had been merged
# minutes when `bin/pr-ready 318` printed `checks 16, pending 0, fail 0` and the Boss said "green,
# merge it". `gh pr view 318 --json state` said MERGED and nothing here did. A merged pull request has
# no checks to wait for; the answer is the cleanup after it.
case_start "a merged pull request says so, and stops"
STATE_FIXTURE=$WORK/state-merged
run_pr_ready "$WORK/green.json" 318
STATE_FIXTURE=""
	expect_rc "a merged pull request exits 0" 0
out_is "it prints one line, and it is the cleanup" \
	"pr 318: MERGED ${SHORT} — nothing to do; pull main and remove the worker's worktree"
out_lacks "fail" "no rollup count is printed"
out_lacks "checks" "no check list is printed"

# ---------------------------------------------------------------------------
case_start "a closed pull request names the branch as the only copy"
state_closed=$WORK/state-closed
STATE_FIXTURE=$state_closed
run_pr_ready "$WORK/green.json" 318
STATE_FIXTURE=""
expect_rc "a closed pull request exits 4" 4
out_is "the one line says the branch is the only copy" \
	"pr 318: CLOSED without merging — the branch is the only copy"

# ---------------------------------------------------------------------------
case_start "an open pull request is judged exactly as before, byte for byte"
STATE_FIXTURE=$WORK/state-open
run_pr_ready "$WORK/green.json" 209 --sha "$FULL"
STATE_FIXTURE=""
	expect_rc "an open, green pull request still exits 0" 0
out_is "the green output carries no state line" \
	"pr 209: head ${SHORT}, checks 12, pending 0, fail 0
prose review: not expected — this diff touches no prose path"

# ---------------------------------------------------------------------------
case_start "--json on a merged pull request is one object, with the state and no checks"
STATE_FIXTURE=$WORK/state-merged
run_pr_ready "$WORK/green.json" 318 --json
STATE_FIXTURE=""
expect_rc "--json on a merged pull request exits 0" 0
out_is "the object is the state and the sha" "{\"pr\":318,\"state\":\"MERGED\",\"sha\":\"$SHORT\"}"
if printf '%s' "$OUT" | jq -e 'has("state") and (has("checks") | not)' >/dev/null 2>&1; then
	pass "it parses, and holds no checks key"
else
	fail "it parses, and holds no checks key" "$OUT"
fi

# ---------------------------------------------------------------------------
case_start "--json on a closed pull request is the state alone"
STATE_FIXTURE=$WORK/state-closed
run_pr_ready "$WORK/green.json" 318 --json
STATE_FIXTURE=""
expect_rc "--json on a closed pull request exits 4" 4
out_is "the object names the state" "{\"pr\":318,\"state\":\"CLOSED\"}"

# ---------------------------------------------------------------------------
case_start "a gh that cannot read the state is a refusal, never a green"
VIEW_FAIL=1
run_pr_ready "$WORK/green.json" 209 --sha "$FULL"
VIEW_FAIL=""
expect_rc "an unreadable state is refused" nonzero
out_has "pr 209: not ready: gh could not read PR 209" "the existing refusal shape is kept"
out_has "gh: Not Found" "gh's own error is quoted"
out_lacks "checks 12" "no rollup is read after the state failed"

printf '\n%d passed, %d failed in %d cases\n'  "$PASS_N" "$FAIL_N" "$CASE_N"
[ "$FAIL_N" -eq 0 ]
