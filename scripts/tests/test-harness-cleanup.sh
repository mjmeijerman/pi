#!/usr/bin/env bash
# bin/harness-cleanup has to be safe by default and lossless when it does act.
#
# Why these exist: the tool archives sessions and reports, deletes old proposals and trims logs —
# a wrong rule either destroys an active/resume session or open-PR evidence, or archives something
# it cannot restore. Every case builds a temp root with known mtimes and asserts the exact files
# that must stay, the exact files that must go, and that every archive extracts byte-for-byte to
# what was there before (sha256). The live state of this checkout is never touched: all runs pass
# --root to a temp fixture, and the default dry-run case proves nothing is written or removed.
#
# Cheap on purpose: no network, no model, only tar/node (used by the tool itself) and touch -d.
# Run it by hand, or through scripts/ci-offline.sh / make scripts-test.
set -uo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
TOOL="$ROOT_DIR/bin/harness-cleanup"
DOC="$ROOT_DIR/docs/harness-cleanup.md"

WORK="$(mktemp -d)"
trap 'rm -rf -- "$WORK"' EXIT

PASS_N=0
FAIL_N=0
CASE_N=0
CASE=""
OUT=""
ERR=""
STATUS=0
ROOT=""

OLD="2026-11-01T12:00:00Z"
RECENT="2026-12-20T12:00:00Z"
NOW="2026-12-25T12:00:00Z"

pass() { PASS_N=$((PASS_N + 1)); printf 'ok   %s: %s\n' "$CASE" "$1"; }
fail() {
	FAIL_N=$((FAIL_N + 1))
	printf 'FAIL %s: %s\n' "$CASE" "$1"
	shift
	while [ "$#" -gt 0 ]; do printf '       %s\n' "$1"; shift; done
}

case_start() {
	CASE_N=$((CASE_N + 1))
	CASE=$1
	ROOT="$WORK/case$CASE_N"
	rm -rf -- "$ROOT"
	mkdir -p "$ROOT"
	OUT=""
	ERR=""
	STATUS=0
}

# run — the real tool against the current temp root.
run() {
	OUT="$("$TOOL" --root "$ROOT" --now "$NOW" "$@" 2>"$WORK/stderr")"
	STATUS=$?
	ERR="$(cat "$WORK/stderr")"
}

# file <relpath> <mtime> [content] — writes a fixture file and pins its mtime.
file() {
	local rel=$1 mtime=$2 content=${3-}
	mkdir -p "$ROOT/$(dirname "$rel")"
	printf '%s' "$content" >"$ROOT/$rel"
	touch -d "$mtime" "$ROOT/$rel"
}

empty_file() {
	local rel=$1 mtime=$2
	mkdir -p "$ROOT/$(dirname "$rel")"
	: >"$ROOT/$rel"
	touch -d "$mtime" "$ROOT/$rel"
}

exists() { [ -e "$ROOT/$1" ]; }
absent() { [ ! -e "$ROOT/$1" ]; }
sha() { sha256sum "$1" | awk '{print $1}'; }
out_has() {
	if grep -Fq -- "$1" <<<"$OUT"; then pass "$2"; else fail "$2" "missing: $1" "output: ${OUT:-<empty>}" "err: ${ERR:-<empty>}"; fi
}
out_lacks() {
	if grep -Fq -- "$1" <<<"$OUT"; then fail "$2" "unexpected: $1" "output: ${OUT:-<empty>}"; else pass "$2"; fi
}
expect_file() {
	if [ -f "$ROOT/$1" ]; then pass "$2"; else fail "$2" "missing $ROOT/$1" "output: ${OUT:-<empty>}"; fi
}
expect_absent() {
	if [ ! -e "$ROOT/$1" ]; then pass "$2"; else fail "$2" "$ROOT/$1 still exists"; fi
}
# archive_of <label> — the one archive created for a label in the current case.
archive_of() {
	local found
	found=$(find "$ROOT/state/archive/harness-cleanup" -maxdepth 1 -name "$1-*.tar.gz" 2>/dev/null | head -1)
	[ -n "$found" ] && printf '%s' "$found"
}
# tar_has_exact <tar> <relpath> <expected-file> — the archive member equals expected bytes.
tar_has_exact() {
	local tar=$1 rel=$2 expected=$3 got="$WORK/extract-$$"
	rm -rf -- "$got"
	mkdir -p "$got"
	if ! tar -xzf "$tar" -C "$got" 2>"$WORK/tarerr"; then
		fail "tar extracts" "$(cat "$WORK/tarerr")"
		return
	fi
	if [ ! -f "$got/$rel" ]; then
		fail "archive member present" "missing $rel in $tar" "list: $(tar -tzf "$tar" | head -5)"
	elif [ "$(sha "$got/$rel")" = "$(sha "$expected")" ]; then
		pass "archive member $rel is byte-for-byte lossless"
	else
		fail "archive member differs" "expected $(sha "$expected") got $(sha "$got/$rel")"
	fi
}
tar_lacks() {
	local tar=$1 rel=$2
	if tar -tzf "$tar" | grep -Fxq -- "$rel"; then
		fail "archive excludes $rel" "$(tar -tzf "$tar")"
	else
		pass "archive excludes $rel"
	fi
}

# ---------------------------------------------------------- 1. dry-run default ---
case_start "dry-run is the default and writes, moves or deletes nothing"
file "agent/sessions/proj/old.jsonl" "$OLD" '{"old":1}
'
file "agent/sessions/proj/new.jsonl" "$RECENT" '{"new":1}
'
file "state/spaces/s/reports/old.md" "$OLD" 'old report
'
file "state/spaces/s/delegations.json" "$RECENT" '{}'
file "state/spaces/s/todos.jsonl" "$RECENT" ''
file "state/spaces/s/space.json" "$RECENT" '{}'
file "agent/proposals/old.md" "$OLD" '# old failed
'
file "agent/proposals/runs.jsonl" "$RECENT" '{"kind":"spawned","proposal":"x"}
'
file "agent/proposals/publish-log.jsonl" "$RECENT" ''
file "agent/snippets/code/unused.md" "$OLD" 'unused snippet
'
file "agent/prompts/old.md" "$OLD" 'old prompt
'
file "agent/secret-guard.log" "$OLD" '[2026-11-01T10:00:00.000Z] old log line
'
file "state/read/marker" "$OLD" ''
mkdir -p "$ROOT/agent/dictation/venv/bin"
file "agent/dictation/venv/bin/python" "$OLD" 'fake python
'
SUMS_BEFORE="$(cd "$ROOT" && find . -type f -print0 | sort -z | xargs -0 sha256sum)"
run
if [ "$STATUS" -eq 0 ]; then pass "exit 0"; else fail "exit 0 expected, got $STATUS" "$ERR"; fi
out_has 'dry-run' "says dry-run"
if [ ! -e "$ROOT/state/archive" ]; then pass "no archive directory created"; else fail "dry-run created state/archive" "$(find "$ROOT/state/archive" | head)"; fi
SUMS_AFTER="$(cd "$ROOT" && find . -type f -print0 | sort -z | xargs -0 sha256sum)"
if [ "$SUMS_BEFORE" = "$SUMS_AFTER" ]; then pass "every fixture byte is unchanged"; else fail "dry-run changed files" "$(diff <(printf '%s\n' "$SUMS_BEFORE") <(printf '%s\n' "$SUMS_AFTER") | head)"; fi

# --------------------------------------------------------- 2. sessions lossless ---
case_start "old inactive sessions archive losslessly; active, resume and recent sessions stay"
file "agent/sessions/proj/old.jsonl" "$OLD" 'old-session-content
second-line
'
cp "$ROOT/agent/sessions/proj/old.jsonl" "$WORK/expected-session"
file "agent/sessions/proj/resume.jsonl" "$OLD" 'resume-session
'
file "agent/sessions/proj/boss.jsonl" "$OLD" 'boss-session
'
file "agent/sessions/proj/new.jsonl" "$RECENT" 'new-session
'
file "agent/herdr-resume/t1.json" "$RECENT" "{\"session_path\":\"$ROOT/agent/sessions/proj/resume.jsonl\"}"
file "state/spaces/s/space.json" "$RECENT" "{\"tabs\":[{\"argv\":[\"pi\",\"--session\",\"$ROOT/agent/sessions/proj/boss.jsonl\"]}]}"
run --only sessions --apply
if [ "$STATUS" -eq 0 ]; then pass "exit 0"; else fail "exit 0 expected, got $STATUS" "$ERR"; fi
expect_absent "agent/sessions/proj/old.jsonl" "old inactive session removed"
expect_file "agent/sessions/proj/resume.jsonl" "herdr-resume session kept"
expect_file "agent/sessions/proj/boss.jsonl" "space.json active session kept"
expect_file "agent/sessions/proj/new.jsonl" "recent session kept"
TAR="$(archive_of sessions)"
if [ -n "$TAR" ]; then pass "sessions archive created"; else fail "no sessions archive" "$OUT"; fi
if [ -n "$TAR" ]; then
	tar_has_exact "$TAR" "agent/sessions/proj/old.jsonl" "$WORK/expected-session"
	tar_lacks "$TAR" "agent/sessions/proj/resume.jsonl"
	tar_lacks "$TAR" "agent/sessions/proj/boss.jsonl"
	tar_lacks "$TAR" "agent/sessions/proj/new.jsonl"
fi

# ------------------------------------------------- 3. reports and open-PR evidence ---
case_start "old reports archive losslessly; running-worker and open-PR evidence stay"
file "state/spaces/s/reports/open-pr.md" "$OLD" 'Mission: PR #447 is open
'
file "state/spaces/s/reports/running.md" "$OLD" 'Mission: running worker report
'
file "state/spaces/s/reports/open-todo.md" "$OLD" 'Evidence: tracked as #448
'
file "state/spaces/s/reports/finished.md" "$OLD" 'Mission: old finished report
body line two
'
cp "$ROOT/state/spaces/s/reports/finished.md" "$WORK/expected-report"
file "state/spaces/s/reports/recent.md" "$RECENT" 'Mission: recent
'
file "state/cache/open-prs.json" "$RECENT" "{\"mjmeijerman/pi#447\":{\"state\":\"OPEN\"},\"mjmeijerman/pi#9\":{\"state\":\"MERGED\"}}"
file "state/spaces/s/delegations.json" "$RECENT" "{\"w\":{\"report\":\"$ROOT/state/spaces/s/reports/running.md\"}}"
file "state/spaces/s/todos.jsonl" "$RECENT" '{"status":"open","source":"pr:448"}
'
run --only reports --apply
if [ "$STATUS" -eq 0 ]; then pass "exit 0"; else fail "exit 0 expected, got $STATUS" "$ERR"; fi
expect_file "state/spaces/s/reports/open-pr.md" "open-PR report kept"
expect_file "state/spaces/s/reports/running.md" "live delegation report kept"
expect_file "state/spaces/s/reports/open-todo.md" "open pr:N todo report kept"
expect_file "state/spaces/s/reports/recent.md" "recent report kept"
expect_absent "state/spaces/s/reports/finished.md" "old finished report removed"
TAR="$(archive_of reports)"
if [ -n "$TAR" ]; then
	pass "reports archive created"
	tar_has_exact "$TAR" "state/spaces/s/reports/finished.md" "$WORK/expected-report"
	tar_lacks "$TAR" "state/spaces/s/reports/open-pr.md"
	tar_lacks "$TAR" "state/spaces/s/reports/running.md"
else
	fail "no reports archive" "$OUT"
fi

# ----------------------------------------- 4. proposals and the kept audit log ---
case_start "empty/# Nothing and old failed proposals go; successful ones and the audit log stay"
empty_file "agent/proposals/empty.md" "$OLD"
file "agent/proposals/nothing.md" "$OLD" '# Nothing: duplicate of #1
'
file "agent/proposals/verdict.md" "$OLD" '# Something
**Verdict:** nothing
'
file "agent/proposals/failed-old.md" "$OLD" '# Old failed fix
'
file "agent/proposals/success-old.md" "$OLD" '# Old published fix
'
file "agent/proposals/recent-failed.md" "$RECENT" '# Recent
'
file "agent/proposals/open-pr-old.md" "$OLD" '# Old open PR fix
'
RUNS="{\"kind\":\"spawned\",\"slug\":\"learn-old\",\"proposal\":\"$ROOT/agent/proposals/failed-old.md\"}
{\"kind\":\"publish\",\"publish\":\"published\",\"slug\":\"learn-ok\",\"proposal\":\"$ROOT/agent/proposals/success-old.md\"}
{\"kind\":\"spawned\",\"slug\":\"learn-open\",\"proposal\":\"$ROOT/agent/proposals/open-pr-old.md\"}
"
PUBLISH="{\"ts\":\"2026-12-01T00:00:00Z\",\"slug\":\"learn-open\",\"pr\":447,\"reason\":\"published PR #447\"}
"
file "agent/proposals/runs.jsonl" "$RECENT" "$RUNS"
file "agent/proposals/publish-log.jsonl" "$RECENT" "$PUBLISH"
file "state/cache/open-prs.json" "$RECENT" "{\"mjmeijerman/pi#447\":{\"state\":\"OPEN\"}}"
RUNS_SHA="$(sha "$ROOT/agent/proposals/runs.jsonl")"
PUB_SHA="$(sha "$ROOT/agent/proposals/publish-log.jsonl")"
run --only proposals --apply
if [ "$STATUS" -eq 0 ]; then pass "exit 0"; else fail "exit 0 expected, got $STATUS" "$ERR"; fi
expect_absent "agent/proposals/empty.md" "empty proposal deleted"
expect_absent "agent/proposals/nothing.md" "# Nothing proposal deleted"
expect_absent "agent/proposals/verdict.md" "Verdict nothing proposal deleted"
expect_absent "agent/proposals/failed-old.md" "old failed proposal deleted"
expect_file "agent/proposals/success-old.md" "published proposal kept"
expect_file "agent/proposals/recent-failed.md" "recent proposal kept"
expect_file "agent/proposals/open-pr-old.md" "open-PR proposal kept"
if [ "$(sha "$ROOT/agent/proposals/runs.jsonl")" = "$RUNS_SHA" ] && [ "$(sha "$ROOT/agent/proposals/publish-log.jsonl")" = "$PUB_SHA" ]; then
	pass "runs.jsonl and publish-log.jsonl are byte-identical"
else
	fail "proposals audit log changed"
fi

# ----------------------------------------- 5. unused snippets and stale prompts ---
case_start "unused snippets and old unused prompts archive losslessly; referenced ones stay"
file "agent/snippets/code/unused.md" "$OLD" '---
name: Unused snippet
---
unused
'
file "agent/snippets/code/used.md" "$OLD" '---
name: Used snippet
---
used
'
cp "$ROOT/agent/snippets/code/unused.md" "$WORK/expected-snippet"
file "agent/prompts/old-unused.md" "$OLD" '# Old unused prompt
'
cp "$ROOT/agent/prompts/old-unused.md" "$WORK/expected-prompt"
file "agent/prompts/keep.md" "$OLD" '# Kept prompt
'
file "agent/prompts/retired.md" "$RECENT" '---
retired: true
---
# Retired prompt
'
cp "$ROOT/agent/prompts/retired.md" "$WORK/expected-retired"
file "agent/prompts/new-unused.md" "$RECENT" '# New unused prompt
'
file "docs/readme.md" "$RECENT" 'See agent/snippets/code/used.md and agent/prompts/keep.md.
'
run --only snippets --only prompts --apply
if [ "$STATUS" -eq 0 ]; then pass "exit 0"; else fail "exit 0 expected, got $STATUS" "$ERR"; fi
expect_absent "agent/snippets/code/unused.md" "unused snippet removed"
expect_file "agent/snippets/code/used.md" "referenced snippet kept"
expect_absent "agent/prompts/old-unused.md" "old unreferenced prompt removed"
expect_file "agent/prompts/keep.md" "referenced old prompt kept"
expect_absent "agent/prompts/retired.md" "retired prompt removed"
expect_file "agent/prompts/new-unused.md" "recent unreferenced prompt kept"
TAR="$(archive_of snippets)"
if [ -n "$TAR" ]; then
	pass "snippets archive created"
	tar_has_exact "$TAR" "agent/snippets/code/unused.md" "$WORK/expected-snippet"
	tar_lacks "$TAR" "agent/snippets/code/used.md"
else
	fail "no snippets archive" "$OUT"
fi
TAR="$(archive_of prompts)"
if [ -n "$TAR" ]; then
	pass "prompts archive created"
	tar_has_exact "$TAR" "agent/prompts/old-unused.md" "$WORK/expected-prompt"
	tar_has_exact "$TAR" "agent/prompts/retired.md" "$WORK/expected-retired"
	tar_lacks "$TAR" "agent/prompts/keep.md"
else
	fail "no prompts archive" "$OUT"
fi

# ----------------------------------------------- 6. log retention 30 days / 5 MB ---
case_start "log retention drops lines older than 30 days and caps the file at 5 MB"
file "agent/secret-guard.log" "$RECENT" '[2026-11-01T10:00:00.000Z] old line
[2026-12-20T10:00:00.000Z] new line
'
file "state/notify.log" "$OLD" 'no timestamp in this old file
'
mkdir -p "$ROOT/state"
yes '2026-12-20T10:00:00Z guard: line 0123456789abcdef' | head -n 120000 >"$ROOT/state/guard.log"
touch -d "$RECENT" "$ROOT/state/guard.log"
BIG_BEFORE=$(wc -c <"$ROOT/state/guard.log")
run --only logs --apply
if [ "$STATUS" -eq 0 ]; then pass "exit 0"; else fail "exit 0 expected, got $STATUS" "$ERR"; fi
if grep -Fq '2026-11-01T10:00:00.000Z' "$ROOT/agent/secret-guard.log"; then fail "old log line kept"; else pass "old log line dropped"; fi
if grep -Fq '[2026-12-20T10:00:00.000Z] new line' "$ROOT/agent/secret-guard.log"; then pass "new log line kept"; else fail "new log line lost" "$(cat "$ROOT/agent/secret-guard.log")"; fi
if [ ! -s "$ROOT/state/notify.log" ]; then pass "undated file older than 30 days emptied"; else fail "old undated log kept" "$(wc -c <"$ROOT/state/notify.log")"; fi
BIG_AFTER=$(wc -c <"$ROOT/state/guard.log")
if [ "$BIG_AFTER" -le 5242880 ]; then pass "oversized log capped at <= 5 MB ($BIG_BEFORE -> $BIG_AFTER)"; else fail "log still over 5 MB" "$BIG_AFTER"; fi
if tail -1 "$ROOT/state/guard.log" | grep -Fq '2026-12-20T10:00:00Z guard: line 0123456789abcdef'; then pass "last line preserved"; else fail "last line lost" "$(tail -1 "$ROOT/state/guard.log")"; fi

# -------------------------------------------- 7. dictation venv only without ext ---
case_start "dictation venv stays while the extension exists and goes when it is gone"
file "agent/dictation/venv/bin/python" "$OLD" 'fake python
'
file "agent/extensions/dictation.ts" "$RECENT" 'export default {}
'
run --only dictation --apply
if [ "$STATUS" -eq 0 ] && [ -d "$ROOT/agent/dictation/venv" ]; then pass "venv kept with extension present"; else fail "venv removed despite extension" "status=$STATUS" "$OUT"; fi
out_has 'dictation.ts still exists' "reason names the live extension"
rm "$ROOT/agent/extensions/dictation.ts"
run --only dictation --apply
if [ "$STATUS" -eq 0 ] && [ ! -e "$ROOT/agent/dictation/venv" ]; then pass "venv removed with extension gone"; else fail "venv stayed after extension removal" "status=$STATUS" "$OUT"; fi

# --------------------------------------------------- 8. state assets and markers ---
case_start "old state assets archive losslessly; empty old read markers are cleaned"
file "state/preflight/old.receipt" "$OLD" 'old receipt
'
cp "$ROOT/state/preflight/old.receipt" "$WORK/expected-receipt"
file "state/preflight/new.receipt" "$RECENT" 'new receipt
'
file "state/spaces/s/state/preflight/old.json" "$OLD" '{"old":true}
'
file "state/backups/bak/old.bin" "$OLD" 'backup bytes
'
empty_file "state/read/old-marker" "$OLD"
empty_file "state/read/new-marker" "$RECENT"
file "state/read/old-nonempty" "$OLD" 'not a marker
'
run --only state --apply
if [ "$STATUS" -eq 0 ]; then pass "exit 0"; else fail "exit 0 expected, got $STATUS" "$ERR"; fi
expect_absent "state/preflight/old.receipt" "old receipt removed"
expect_file "state/preflight/new.receipt" "new receipt kept"
expect_absent "state/spaces/s/state/preflight/old.json" "old nested receipt removed"
expect_absent "state/backups/bak/old.bin" "old backup removed"
expect_absent "state/read/old-marker" "empty old marker deleted"
expect_file "state/read/new-marker" "new empty marker kept"
expect_file "state/read/old-nonempty" "non-empty marker kept"
TAR="$(archive_of state-assets)"
if [ -n "$TAR" ]; then
	pass "state assets archive created"
	tar_has_exact "$TAR" "state/preflight/old.receipt" "$WORK/expected-receipt"
	tar_lacks "$TAR" "state/preflight/new.receipt"
else
	fail "no state-assets archive" "$OUT"
fi

# ---------------------------------------------------- 9. usage, JSON and help -----
case_start "help exits 0, a bad flag or section exits 2, and --json parses"
OUT="$("$TOOL" --help 2>"$WORK/stderr")"; STATUS=$?; ERR="$(cat "$WORK/stderr")"
if [ "$STATUS" -eq 0 ] && grep -Fq 'bin/harness-cleanup' <<<"$OUT" && grep -Fq -- '--apply' <<<"$OUT"; then
	pass "help names the tool and --apply"
else
	fail "--help wrong" "exit=$STATUS" "$OUT"
fi
run --only nonsense
if [ "$STATUS" -eq 2 ]; then pass "unknown section exits 2"; else fail "unknown section exit $STATUS" "$ERR"; fi
run --bogus
if [ "$STATUS" -eq 2 ]; then pass "unknown flag exits 2"; else fail "unknown flag exit $STATUS" "$ERR"; fi
OUT="$("$TOOL" --root "$WORK/does-not-exist" 2>"$WORK/stderr")"; STATUS=$?
if [ "$STATUS" -eq 2 ]; then pass "missing root exits 2"; else fail "missing root exit $STATUS"; fi
file "agent/sessions/proj/old.jsonl" "$OLD" 'old
'
run --only sessions --json
if [ "$STATUS" -eq 0 ] && node -e '
const fs = require("node:fs")
const doc = JSON.parse(fs.readFileSync(0, "utf8"))
if (doc.dryRun !== true || !Array.isArray(doc.actions)) process.exit(1)
const a = doc.actions.find((x) => x.section === "sessions" && x.action === "archive")
if (!a || a.count !== 1) process.exit(1)
' <<<"$OUT"; then pass "--json parses and reports the dry-run session archive"; else fail "--json invalid" "${OUT:0:400}"; fi

# ------------------------------------------------- 10. the checkout after cleanup ---
case_start "the unused snippets are gone, used prompts and the relocated audit reminder stay"
if [ ! -e "$ROOT_DIR/agent/snippets" ]; then pass "agent/snippets removed from the checkout"; else fail "agent/snippets still present" "$(find "$ROOT_DIR/agent/snippets" -type f | head)"; fi
# Name every deleted snippets path literally: bin/test-changed maps each changed path to the
# test that names it, so these deletions select this suite instead of falling back to all suites.
for rel in \
	agent/snippets/code/minimal-diff.md \
	agent/snippets/code/review-checklist.md \
	agent/snippets/communication/concise.md \
	agent/snippets/git/commit-and-pull-request.md \
	agent/snippets/research/bounded.md \
	agent/snippets/research/evidence.md \
	agent/snippets/research/read-only.md \
	agent/snippets/safety/production-change.md \
	agent/snippets/workflow/report-when-done.md; do
	if [ ! -e "$ROOT_DIR/$rel" ]; then pass "removed $rel"; else fail "$rel still present"; fi
done
for p in grill.md learn.md learn-space.md; do
	if [ -f "$ROOT_DIR/agent/prompts/$p" ]; then pass "prompt $p kept"; else fail "prompt $p missing"; fi
done
if [ -f "$DOC" ] && grep -Fq 'state/audit/last.json' "$DOC" && grep -Fq 'bin/harness-audit' "$DOC" && grep -Fq 'audit-due' "$DOC"; then
	pass "docs/harness-cleanup.md carries the relocated audit reminder"
else
	fail "audit reminder missing from docs/harness-cleanup.md"
fi
if [ -f "$DOC" ] && grep -qE '^Owner:' "$DOC" && grep -qE '^Review:' "$DOC"; then
	pass "docs/harness-cleanup.md has Owner and Review metadata"
else
	fail "docs/harness-cleanup.md missing Owner/Review metadata"
fi

# ------------------------------------------------------------------- summary ---
printf '\n== harness-cleanup: %d case(s), %d ok, %d failed\n' "$CASE_N" "$PASS_N" "$FAIL_N"
[ "$FAIL_N" -eq 0 ]
