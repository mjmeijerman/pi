#!/usr/bin/env bash
# The audit has to fire on a planted rule and stay quiet on a good one.
#
# Why these exist: `bin/harness-audit` is a report a person acts on, so a false finding costs a
# review of a rule that was fine, and a missed finding is the reason the audit exists. Every case
# below plants a rule file in a throwaway tree and runs the real tool against it with `--root`, so
# the check is measured against text whose answer is known, not against this checkout's prose.
#
# Cheap on purpose: no network, no model, no git — one `mktemp -d`, and a node process per case.
# Run it by hand, or through `make scripts-test`.
set -uo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

WORK="$(mktemp -d)"
trap 'rm -rf -- "$WORK"' EXIT

PASS_N=0
FAIL_N=0
CASE_N=0
CASE=""
OUT=""
ERR=""
STATUS=0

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
	DIR="$WORK/case$CASE_N"
	mkdir -p "$DIR/root"
	OUT=""
	ERR=""
	STATUS=0
}

# run — the command's verdict in STATUS, its two streams in OUT and ERR.
run() {
	OUT="$("$@" 2>"$DIR/stderr")"
	STATUS=$?
	ERR="$(cat "$DIR/stderr")"
}

# doc — writes a file into the current case's tree, text on stdin.
doc() { # path
	mkdir -p "$DIR/root/$(dirname "$1")"
	cat >"$DIR/root/$1"
}

# audit — the real tool, against the current case's tree.
audit() { run "$ROOT_DIR/bin/harness-audit" --root "$DIR/root" "$@"; }

# jsonget — one dotted field of a JSON file, empty when absent.
jsonget() { # file, path
	node -e '
const fs = require("node:fs")
const doc = JSON.parse(fs.readFileSync(process.argv[1], "utf8"))
const value = process.argv[2].split(".").reduce((node, key) => (node == null ? undefined : node[key]), doc)
process.stdout.write(typeof value === "object" ? JSON.stringify(value) : String(value))' "$1" "$2"
}

# report_path — the dated report the run just wrote, found rather than assumed.
report_path() {
	local found
	found="$(ls -1 "$DIR"/root/state/audit/reports/*.md 2>/dev/null | head -1)"
	if [ -n "$found" ]; then
		printf '%s' "$found"
		return 0
	fi
	# a tree with a space record writes into that space's reports/
	found="$(ls -1 "$DIR"/root/state/spaces/*/reports/audit-*.md 2>/dev/null | head -1)"
	printf '%s' "$found"
}

say() { printf '%s' "$OUT" | grep -qF -- "$1"; }

# expect_out_no — no finding of this kind was reported. The summary line names only the kinds with
# a non-zero count, so absence is the assertion, not a zero.
expect_out_no() { # needle
	if [ "$STATUS" -ne 0 ]; then
		fail "expected exit 0, got $STATUS" "${OUT:-<empty>}" "${ERR:-<empty>}"
		return 1
	fi
	if say "$1"; then
		fail "the summary still names '$1'" "${OUT:-<empty>}"
		return 1
	fi
	return 0
}

expect_out() { # needle...	local needle
	if [ "$STATUS" -ne 0 ]; then
		fail "expected exit 0, got $STATUS" "${OUT:-<empty>}" "${ERR:-<empty>}"
		return 1
	fi
	for needle in "$@"; do
		if ! say "$needle"; then
			fail "the summary does not say '$needle'" "${OUT:-<empty>}"
			return 1
		fi
	done
}

# --------------------------------------------------------- 1. boosters counted ---
case_start "three boosters in one file are counted, and named as path:line"
doc AGENTS.md <<'DOC'
# Rules

- You MUST run the publish step yourself.
- NEVER push to main.
- Getting this wrong is CRITICAL.
DOC
audit --only boosters
expect_out '3 boosters' && {
	REPORT="$(report_path)"
	if [ -z "$REPORT" ]; then
		fail "no report was written" "$(printf '%s' "$OUT")"
	elif [ "$(grep -o 'AGENTS\.md:[0-9]*' "$REPORT" | sort -u | wc -l | tr -d ' ')" -eq 3 ]; then
		pass "3 boosters, and three matches at AGENTS.md:3, :4, :5"
	else
		fail "the report does not name three matches" "$(grep -n 'AGENTS.md:' "$REPORT" | head -3)"
	fi
}

# ------------------------------------------------------------- 2. step lists -----
case_start "a four-item numbered list is prescribed steps; a two-item list is not"
doc AGENTS.md <<'DOC'
# Rules

1. Open the file.
2. Change the line.
3. Run the test.
4. Read the failure.

1. Do the first thing.
2. Do the second thing.
DOC
audit --only steps
expect_out '1 prescribed step' && pass "one four-item list, and the two-item list is silent"

# ------------------------------------------------------------ 3. uncheckable -----
case_start "an obligation with nothing to run is uncheckable; the same line with a path is not"
doc AGENTS.md <<'DOC'
# Rules

- You must never merge without permission.
- You must never merge without permission: run bin/pr-ready first.
DOC
audit --only uncheckable
expect_out '1 uncheckable' && {
	REPORT="$(report_path)"
	if grep -qF 'AGENTS.md:4' <(grep -F 'AGENTS.md:' "$REPORT"); then
		fail "the line naming bin/pr-ready was reported" "$(grep -F 'AGENTS.md:' "$REPORT")"
	elif grep -qF 'AGENTS.md:3' <(grep -F 'AGENTS.md:' "$REPORT"); then
		pass "AGENTS.md:3 is uncheckable, AGENTS.md:4 is checkable"
	else
		fail "the uncheckable line is not named" "$(head -20 "$REPORT")"
	fi
}

case_start "the same rule in fourteen spaces is one finding, not fourteen"
for space in one two three; do
	doc "state/spaces/$space/space-rules.md" <<'DOC'
# Rules

- Never do another project's work in this space.
DOC
done
audit --only uncheckable
expect_out '1 uncheckable' && {
	REPORT="$(report_path)"
	if grep -qF 'and 2 more copies' "$REPORT"; then
		pass "one finding, and the report counts the copies"
	else
		fail "the copies are not counted" "$(grep -F 'space-rules.md:' "$REPORT")"
	fi
}

case_start "a wrapped rule is one rule, reported at the line it starts on"
doc AGENTS.md <<'DOC'
# Rules

- A worker stops when it has reported, and
  the boss publishes it, and this MUST hold
  for every worker.
DOC
audit --only boosters
expect_out '1 booster' && {
	REPORT="$(report_path)"
	if grep -qF 'AGENTS.md:3' "$REPORT" && ! grep -qF 'AGENTS.md:4' "$REPORT"; then
		pass "the booster on the wrapped line is reported at AGENTS.md:3"
	else
		fail "the wrapped rule was split" "$(grep -o 'AGENTS.md:[0-9]*' "$REPORT" | sort -u)"
	fi
}

# ------------------------------------------------------------ 4. duplicated ------
case_start "the same claim in two files is reported once, with both path:lines"
doc AGENTS.md <<'DOC'
# Rules

- You must run `bin/preflight` before every publish.
DOC
doc agent/AGENTS.md <<'DOC'
# Rules

- You must run bin/preflight before every publish.
DOC
audit --only duplicated
expect_out '1 duplicated' && {
	REPORT="$(report_path)"
	if grep -qF 'AGENTS.md:3' "$REPORT" && grep -qF 'agent/AGENTS.md:3' "$REPORT"; then
		pass "one finding, and both files are named"
	else
		fail "the finding does not carry both path:lines" "$(grep -F 'AGENTS.md:' "$REPORT")"
	fi
}

case_start "two lines that share a topic but not a claim are not duplicates"
doc AGENTS.md <<'DOC'
# Rules

- Never launch Firefox on this machine.
DOC
doc agent/AGENTS.md <<'DOC'
# Rules

- Never launch Firefox from a worker: run `brave-browser <url>` instead.
DOC
audit --only duplicated
expect_out_no 'duplicated' && pass "same topic, different claim: not reported"

# ---------------------------------------------------------------- 5. budget ------
case_start "AGENTS.md at 9000 B is over the 8192 B default, and within a raised limit"
head -c 9000 /dev/zero | tr '\0' 'x' >"$DIR/root/AGENTS.md"
audit --only budget
expect_out '1 over budget' && {
	run env AGENTS_MD_LIMIT=9000 "$ROOT_DIR/bin/harness-audit" --root "$DIR/root" --only budget
	if expect_out_no 'over budget'; then
		pass "9000 B is over 8192 B, and within AGENTS_MD_LIMIT=9000"
	else
		fail "the raised limit did not clear the finding" "${OUT:-<empty>}" "${ERR:-<empty>}"
	fi
}

# --------------------------------------------------------------- 6. the state ---
case_start "the run writes state/audit/last.json, and the report it names exists"
doc AGENTS.md <<'DOC'
# Rules

- You MUST run `bin/preflight` before you publish.
- Never merge without permission: `bin/pr-ready` is the gate.
DOC
audit
if [ "$STATUS" -ne 0 ]; then
	fail "expected exit 0, got $STATUS" "${OUT:-<empty>}" "${ERR:-<empty>}"
else
	LAST="$DIR/root/state/audit/last.json"
	TS="$(jsonget "$LAST" ts)"
	FINDINGS="$(jsonget "$LAST" findings)"
	BY="$(jsonget "$LAST" byKind.boosters)"
	REPORT_REL="$(jsonget "$LAST" report)"
	if [ -z "$TS" ] || [ "$TS" = 'undefined' ]; then
		fail "last.json carries no ts" "$(cat "$LAST" 2>/dev/null)"
	elif [ "$FINDINGS" != '2' ] || [ "$BY" != '2' ]; then
		fail "last.json miscounts (findings=$FINDINGS boosters=$BY, want 2 and 2)" "$(cat "$LAST")"
	elif [ ! -f "$DIR/root/$REPORT_REL" ]; then
		fail "the report named in last.json does not exist: $REPORT_REL" "$(ls -R "$DIR/root/state" | head -20)"
	else
		pass "ts, findings=2, byKind.boosters=2, report=$REPORT_REL"
	fi
fi

# ----------------------------------------------------------------- 7. --json -----
case_start "--json parses, and carries the finding count the summary line printed"
DOC_TEXT='# Rules

- You MUST keep this line.
- Never merge without permission.
'
doc AGENTS.md <<<"$DOC_TEXT"
audit
SUMMARY_COUNT="$(printf '%s' "$OUT" | sed -n '1s/^harness-audit: \([0-9]*\) findings.*/\1/p')"
audit --json
JSON_COUNT="$(printf '%s' "$OUT" | node -e '
let raw = ""
process.stdin.on("data", (chunk) => (raw += chunk))
process.stdin.on("end", () => {
	const doc = JSON.parse(raw)
	process.stdout.write(`${doc.findings}:${doc.byKind.boosters}:${doc.files}`)
})')"
if [ -z "$SUMMARY_COUNT" ] || [ -z "$JSON_COUNT" ]; then
	fail "one of the two runs printed nothing countable (summary=$SUMMARY_COUNT json=$JSON_COUNT)" "${OUT:-<empty>}" "${ERR:-<empty>}"
elif [ "${JSON_COUNT%%:*}" = "$SUMMARY_COUNT" ]; then
	pass "--json and the summary agree on $SUMMARY_COUNT findings, and it parses"
else
	fail "--json says ${JSON_COUNT%%:*} and the summary says $SUMMARY_COUNT" "${OUT:-<empty>}"
fi

# ------------------------------------------------------------- 8. exit codes -----
case_start "exit 0 with findings present, exit 2 on an unknown --only, exit 0 on --help"
doc AGENTS.md <<'DOC'
# Rules

- You MUST keep this line.
DOC
audit
if [ "$STATUS" -ne 0 ] || ! say '1 booster'; then
	fail "findings did not exit 0" "exit=$STATUS" "${OUT:-<empty>}"
else
	audit --only nonsense
	if [ "$STATUS" -ne 2 ]; then
		fail "an unknown --only exited $STATUS, not 2" "${OUT:-<empty>}" "${ERR:-<empty>}"
	else
		audit --help
		if [ "$STATUS" -eq 0 ] && say 'bin/harness-audit'; then
			pass "0 with findings, 2 on an unknown check, 0 on --help"
		else
			fail "--help did not exit 0 with its usage" "exit=$STATUS" "${OUT:-<empty>}"
		fi
	fi
fi

# ------------------------------------------------------- 9. the real checkout ----
case_start "this checkout's own rule files audit cleanly: exit 0 and a report"
# A copy, not the checkout: an audit writes state/, and a test that writes into the tree it is
# testing is a test whose second run reads its own output.
for rel in AGENTS.md agent/AGENTS.md agent/space-rules.md README.md; do
	[ -f "$ROOT_DIR/$rel" ] || continue
	mkdir -p "$DIR/root/$(dirname "$rel")"
	cp "$ROOT_DIR/$rel" "$DIR/root/$rel"
done
run "$ROOT_DIR/bin/harness-audit" --root "$DIR/root"
if [ "$STATUS" -ne 0 ]; then
	fail "the audit of this checkout's files exited $STATUS" "${OUT:-<empty>}" "${ERR:-<empty>}"
elif ! say 'harness-audit: report '; then
	fail "the run named no report" "${OUT:-<empty>}"
else
	pass "exit 0, and $(printf '%s' "$OUT" | head -1)"
fi

# ------------------------------------------------------------------- summary ---
printf '\n== harness-audit: %d case(s), %d ok, %d failed\n' "$CASE_N" "$PASS_N" "$FAIL_N"
[ "$FAIL_N" -eq 0 ]
