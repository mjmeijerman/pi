#!/usr/bin/env bash
# Tests for the paths `bin/stats.mjs` reads: every space's own record, and the legacy document only
# as a fallback.
#
# Why these exist: workers and reports moved under state/spaces/<slug>/ and `stats` kept reading
# state/delegations.json and reports/, which no longer exist on a migrated install. Nothing failed:
# the review queue printed "0 unread reports" and the futures panel printed "0 of 0 finished
# reports" on a machine with 112 finished reports and one unread one. A number that reads zero
# because its file is gone is worse than no number, so the paths are asserted here on a fixture.
#
#   1. a per-space record with a non-empty report and no read marker is one unread report;
#   2. a read marker for that slug clears it;
#   3. a report file that exists but is empty is still working, not unread;
#   4. every space's reports/ counts as a finished report, and the legacy reports/ still does;
#   5. the same slug in two spaces is two finished reports, labelled by its space, and
#   6. the legacy state/delegations.json is read for a slug no space claims.
#
# No network, nothing written outside $WORK. Set PI_STATS to another `bin/stats.mjs` (main's) to run
# the same cases against older code, which is how the proposal shows case 1 failing before the fix.
set -uo pipefail
unset AGENT_SLUG

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
STATS=${PI_STATS:-$ROOT/bin/stats.mjs}
[ -f "$STATS" ] || {
	printf 'FATAL: %s is not a file\n' "$STATS" >&2
	exit 1
}
command -v node >/dev/null 2>&1 || {
	printf 'FATAL: node is not on PATH\n' >&2
	exit 1
}

WORK="$(mktemp -d)"
trap 'rm -rf -- "$WORK"' EXIT
export PI_BOSS_ROOT="$WORK/root"
unset PI_MASTER_ROOT

FAIL=0
pass() { printf 'ok   %s\n' "$1"; }
fail() {
	printf 'FAIL %s\n' "$1"
	[ -n "${2:-}" ] && printf '     %s\n' "$2"
	FAIL=1
}

# jq is not a dependency of this repo; node is, and it is already required above.
j() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const o=JSON.parse(s);const v=process.argv[1].split(".").reduce((a,k)=>a==null?a:a[k],o);process.stdout.write(v===undefined||v===null?"":String(v))})' "$1"; }

stats_json() { node "$STATS" --json 2>&1; }

mkdir -p "$WORK/root/state/spaces/s1/reports" "$WORK/root/state/spaces/s2/reports" \
	"$WORK/root/state/read" "$WORK/root/reports" "$WORK/root/state"

report="$WORK/root/state/spaces/s1/reports/w1.md"
printf '# w1\n\n**Mission:** fixture\n' >"$report"
cat >"$WORK/root/state/spaces/s1/delegations.json" <<JSON
{"w1":{"slug":"w1","spaceName":"s1","report":"$report"}}
JSON

# Case 1: the record is per space, so the queue has to be read from there.
out="$(stats_json)"
n="$(printf '%s' "$out" | j review_queue.unread_reports)"
[ "$n" = 1 ] && pass 'a per-space record with an unread report is counted' ||
	fail 'a per-space record with an unread report is counted' "review_queue.unread_reports=$n, want 1"

# Case 2: a read marker covers it.
: >"$WORK/root/state/read/w1"
n="$(stats_json | j review_queue.unread_reports)"
[ "$n" = 0 ] && pass 'a read marker clears the report from the queue' ||
	fail 'a read marker clears the report from the queue' "review_queue.unread_reports=$n, want 0"
rm -f "$WORK/root/state/read/w1"

# Case 3: an empty report is a worker still writing, not an unread one.
: >"$WORK/root/state/spaces/s1/reports/w2.md"
node -e 'const fs=require("fs"),p=process.argv[1];const j=JSON.parse(fs.readFileSync(p,"utf8"));j.w2={slug:"w2",report:process.argv[2]};fs.writeFileSync(p,JSON.stringify(j))' \
	"$WORK/root/state/spaces/s1/delegations.json" "$WORK/root/state/spaces/s1/reports/w2.md"
n="$(stats_json | j review_queue.unread_reports)"
[ "$n" = 1 ] && pass 'an empty report is not an unread one' ||
	fail 'an empty report is not an unread one' "review_queue.unread_reports=$n, want 1"

# Case 4: the futures panel reads reports from every space, and the legacy dir still counts.
printf '# w3\n\n**Mission:** fixture\n' >"$WORK/root/state/spaces/s2/reports/w3.md"
printf '# old\n\n**Mission:** fixture\n' >"$WORK/root/reports/old.md"
n="$(stats_json | j futures.finished_reports)"
[ "$n" = 3 ] && pass 'two spaces plus the legacy dir are three non-empty reports, the empty one excluded' ||
	fail 'every space reports/ counts as a finished report' "futures.finished_reports=$n, want 3"

# Case 5: the same slug in two spaces is two reports, and neither hides the other.
printf '# w1 again\n\n**Mission:** fixture\n' >"$WORK/root/state/spaces/s2/reports/w1.md"
labels="$(stats_json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const o=JSON.parse(s);process.stdout.write((o.futures.cycles_stated||[]).map(c=>c.slug).join(","))})')"
out="$(stats_json)"
n="$(printf '%s' "$out" | j futures.finished_reports)"
[ "$n" = 4 ] && pass 'a slug in two spaces is two finished reports' ||
	fail 'a slug in two spaces is two finished reports' "futures.finished_reports=$n, want 4"
printf '%s' "$out" | grep -q 's2/w1\|s1/w1' && pass 'a shared slug is labelled by its space' ||
	fail 'a shared slug is labelled by its space' "no space-qualified slug in the output"
rm -f "$WORK/root/state/spaces/s2/reports/w1.md"

# Case 6: the legacy single document is still read for a slug no space claims.
legacy_report="$WORK/root/reports/legacy-worker.md"
printf '# legacy\n\n**Mission:** fixture\n' >"$legacy_report"
cat >"$WORK/root/state/delegations.json" <<JSON
{"legacy-worker":{"slug":"legacy-worker","report":"$legacy_report"}}
JSON
out="$(stats_json)"
n="$(printf '%s' "$out" | j review_queue.unread_reports)"
[ "$n" = 2 ] && pass 'the legacy state/delegations.json is read as a fallback' ||
	fail 'the legacy state/delegations.json is read as a fallback' "review_queue.unread_reports=$n, want 2"
printf '%s' "$out" | grep -q 'legacy-worker' && pass 'the legacy slug reaches the queue line' ||
	fail 'the legacy slug reaches the queue line' "no legacy-worker in the queue"

# Case 7: the learner's publish queue is counted where it lives, and the requests the broker gave
# up on are counted apart from the ones still waiting. A `failed/` file is not "queued": the
# line that said only `unpublished` could not tell a ghost from a branch nobody has published.
QUEUE="$WORK/root/agent/proposals/queue"
mkdir -p "$QUEUE/failed"
printf '{"slug":"learn-0800","branch":"learn/learn-0800","reason":"fixture"}\n' >"$QUEUE/learn-0800.publish.json"
printf '{"slug":"learn-0900","branch":"learn/learn-0900","reason":"fixture"}\n' >"$QUEUE/learn-0900.publish.json"
printf '{"slug":"learn-0700","branch":"learn/learn-0700","reason":"fixture"}\n' >"$QUEUE/failed/learn-0700.publish.json"
printf 'learn-publish: no branch learn/learn-0700 in /home/x/.pi\n' >"$QUEUE/failed/learn-0700.publish.json.failed.log"
out="$(stats_json)"
n="$(printf '%s' "$out" | j learn_queue.unpublished)"
[ "$n" = 2 ] && pass 'two requests are queued, and the quarantined one is not one of them' ||
	fail 'two requests are queued, and the quarantined one is not one of them' "learn_queue.unpublished=$n, want 2"
m="$(printf '%s' "$out" | j learn_queue.failed)"
[ "$m" = 1 ] && pass 'the quarantined request is counted as failed' ||
	fail 'the quarantined request is counted as failed' "learn_queue.failed=$m, want 1"
line="$(node "$STATS" 2>&1 | grep '^learn publish:')"
case "$line" in
"learn publish: 2 queued, 1 failed (oldest "????-??-??")") pass 'the line says how many wait, how many failed and how old the oldest is' ;;
*) fail 'the line says how many wait, how many failed and how old the oldest is' "$line" ;;
esac

[ "$FAIL" = 0 ] && printf '\nall cases passed\n'
exit "$FAIL"
