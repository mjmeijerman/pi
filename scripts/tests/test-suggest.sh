#!/usr/bin/env bash
# Tests for `bin/suggest` — a worker's own line about what the harness made hard.
#
# Why these exist (Radar Vol. 35 blip 29, harness quality evaluation): a worker's only channels were
# its report (read by the Boss after the fact) and `delegate tell` (which reaches the Boss, not the
# harness). A worker that found a harness bug mid-flight worked around it silently or derailed, and
# `agent/suggestions.jsonl` — which `scripts/retro.mjs` already clusters — only ever got agents' own
# `/suggest` notes. What this pins is that the line a worker writes is one retro can actually see.
#
#   1. one call writes exactly one parseable row with the eight keys, kind `worker-suggest`, and a
#      16-hex signature;
#   2. the same sentence twice is refused as a duplicate: exit 0 and `already recorded: <signature>`,
#      because a worker retrying must not double-count;
#   3. an empty sentence exits 2, and 3000 characters is cut to 2000 at a word boundary with the
#      stderr note;
#   4. run from a worktree the row lands in that worktree's `agent/suggestions.jsonl`, and the copy in
#      `~/.pi` is untouched;
#   5. `scripts/retro.mjs`'s aggregation returns the row under its signature, which is what "retro can
#      see it" means.
#   6. that check survives a long aggregate: `grep -q` quitting early kills `tr` with SIGPIPE, and under
#      `pipefail` the match reads as a failure — the runner was red 5/5 on exactly that, green here.
#
# The suites never write in the checkout: `bin/suggest` and `bin/records-lib.sh` are copied into
# throwaway "checkouts" under $WORK, which is also the only honest way to test the rule that the log
# follows the *script's* path and not the current directory.
set -uo pipefail
unset AGENT_SLUG
unset PI_WORKER_SLUG
unset PI_SPACE

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SUGGEST="${PI_SUGGEST:-$ROOT/bin/suggest}"
[ -x "$SUGGEST" ] || {
	printf 'FATAL: %s is not executable\n' "$SUGGEST" >&2
	exit 1
}
for tool in node jq; do
	command -v "$tool" >/dev/null 2>&1 || {
		printf 'FATAL: %s is not on PATH\n' "$tool" >&2
		exit 1
	}
done

WORK="$(mktemp -d)"
trap 'rm -rf -- "$WORK"' EXIT
export HOME="$WORK/home"
# PI_HOME is the fallback a copy on PATH uses; a suite about "the checkout the script lives in" must
# not have the machine's own answer in the environment.
unset PI_HOME

# fake_checkout <dir> — a checkout-shaped folder with the two files `suggest` needs beside it.
fake_checkout() {
	mkdir -p "$1/bin" "$1/agent"
	cp "$SUGGEST" "$1/bin/suggest"
	cp "$ROOT/bin/records-lib.sh" "$1/bin/records-lib.sh"
	chmod +x "$1/bin/suggest"
}

REPO="$WORK/repo"
fake_checkout "$REPO"
LOG="$REPO/agent/suggestions.jsonl"

PASS_N=0
FAIL_N=0
CASE=""
new_case() {
	CASE="$1"
	printf '\n== %s\n' "$CASE"
}
pass() { PASS_N=$((PASS_N + 1)); printf 'ok   %s: %s\n' "$CASE" "$1"; }
fail() {
	FAIL_N=$((FAIL_N + 1))
	printf 'FAIL %s: %s\n' "$CASE" "$1"
	shift
	[ "$#" -eq 0 ] || printf '%s\n' "$@" | sed 's/^/     /'
}
# A here-string, never a pipe: `grep -q` quits at the first match and the writer dies of SIGPIPE,
# which `set -o pipefail` then reports as a failed match.
has_stdout() { grep -Fq -- "$1" <<<"$OUT"; }
has_stderr() { grep -Fq -- "$1" "$ERR" 2>/dev/null; }

# carries <comma-separated list> <word> — is the word one of the list's fields?
# `awk` reads the whole stream and decides at its END; no reader here quits early, so no writer can
# be killed by SIGPIPE and the verdict cannot depend on buffer sizes.
carries() {
	printf '%s' "$1" | awk -v want="$2" 'BEGIN { RS = "," } $0 == want { found = 1 } END { exit !found }'
}

# ------------------------------------------- 1. one call, one retro-able row ----
new_case 'one sentence'
ERR="$WORK/err-one"
OUT=$(PI_AGENT_DIR="" "$REPO/bin/suggest" 'the words wait and poll are both words, and nothing says which one is cancelled' 2>"$ERR")
RC=$?
if [ "$RC" -eq 0 ]; then pass 'it exits 0'; else fail "exit $RC" "$OUT" "$(cat "$ERR")"; fi
if [ "$OUT" = "$LOG" ]; then pass 'it prints the absolute path it wrote'; else fail 'it printed something else' "$OUT"; fi
if [ "$(wc -l <"$LOG" 2>/dev/null || printf 0)" -eq 1 ]; then pass 'exactly one line landed'; else fail 'not one line' "$(cat "$LOG" 2>/dev/null)"; fi
LINE=$(head -1 "$LOG")
if printf '%s' "$LINE" | jq -e . >/dev/null 2>&1; then pass 'the line parses as JSON'; else fail 'the line is not JSON' "$LINE"; fi
KEYS=$(printf '%s' "$LINE" | jq -r 'keys_unsorted | sort | join(",")' 2>/dev/null)
if [ "$KEYS" = "context,cwd,kind,message,signature,slug,space,ts" ]; then
	pass 'the row carries exactly the eight keys retro reads'
else
	fail 'the row does not carry the eight keys' "keys: $KEYS"
fi
if [ "$(printf '%s' "$LINE" | jq -r .kind)" = worker-suggest ]; then pass 'the kind is worker-suggest'; else fail 'the kind is not worker-suggest' "$LINE"; fi
if printf '%s' "$LINE" | jq -re '.signature | test("^[0-9a-f]{16}$")' >/dev/null 2>&1; then
	pass 'the signature is 16 hex'
else
	fail 'the signature is not 16 hex' "$LINE"
fi
if printf '%s' "$LINE" | jq -re '.ts | test("^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$")' >/dev/null 2>&1; then
	pass 'the timestamp is ISO-8601 in UTC'
else
	fail 'the timestamp is not ISO-8601 Z' "$LINE"
fi
SIG=$(printf '%s' "$LINE" | jq -r .signature)

# ------------------------------------------------ 2. a retry is not a second row ----
new_case 'the same sentence twice'
ERR="$WORK/err-two"
OUT=$("$REPO/bin/suggest" 'the words wait and poll are both words, and nothing says which one is cancelled' 2>"$ERR")
RC=$?
if [ "$RC" -eq 0 ]; then pass 'it exits 0, a retry is not a failure'; else fail "exit $RC" "$OUT"; fi
if has_stdout "already recorded: $SIG"; then pass 'it names the signature already recorded'; else fail 'it does not say already recorded' "$OUT"; fi
if [ "$(wc -l <"$LOG")" -eq 1 ]; then pass 'the log still holds one line'; else fail 'the retry appended a line' "$(cat "$LOG")"; fi

# --------------------------------------------------- 3. nothing, and too much ----
new_case 'a sentence that is only blanks'
ERR="$WORK/err-empty"
OUT=$("$REPO/bin/suggest" '   ' 2>"$ERR")
RC=$?
if [ "$RC" -eq 2 ]; then pass 'blanks exit 2'; else fail "exit $RC" "$OUT"; fi
if has_stderr 'usage: suggest <one sentence>'; then pass 'it says how to call it'; else fail 'no usage line' "$(cat "$ERR")"; fi
if [ "$(wc -l <"$LOG")" -eq 1 ]; then pass 'nothing was written'; else fail 'a blank sentence was written' "$(cat "$LOG")"; fi

new_case 'three thousand characters'
ERR="$WORK/err-long"
LONG=$(printf 'word %.0s' {1..700})
if [ "${#LONG}" -le 2000 ]; then fail "the fixture is only ${#LONG} characters" "the case cannot test the cut"; fi
OUT=$("$REPO/bin/suggest" "$LONG" 2>"$ERR")
RC=$?
if [ "$RC" -eq 0 ]; then pass 'it still records what it can'; else fail "exit $RC" "$OUT"; fi
if has_stderr 'cut to 2000 characters'; then pass 'it says on stderr that it cut'; else fail 'the cut is silent' "$(cat "$ERR")"; fi
ROW=$(tail -1 "$LOG")
LEN=$(printf '%s' "$ROW" | jq -r '.message | length' 2>/dev/null)
if [ "${LEN:-0}" -le 2000 ] && [ "${LEN:-0}" -ge 1990 ]; then
	pass "the stored sentence is $LEN characters"
else
	fail "the stored sentence is ${LEN:-?} characters, expected 1990-2000"
fi
if printf '%s' "$ROW" | jq -re '.message | test("word$")' >/dev/null 2>&1; then
	pass 'the cut landed on a word boundary'
else
	fail 'the cut split a word' "$ROW"
fi

# -------------------------------------------- 4. a worktree writes to itself ----
new_case 'run from a worktree'
WT="$WORK/worktree"
fake_checkout "$WT"
mkdir -p "$HOME/.pi/agent"
printf '{"ts":"2026-12-09T00:00:00Z","kind":"note","signature":"aaaaaaaaaaaa","message":"the machine copy"}\n' \
	>"$HOME/.pi/agent/suggestions.jsonl"
BEFORE=$(cksum "$HOME/.pi/agent/suggestions.jsonl")
OUT=$(cd "$WORK" && "$WT/bin/suggest" 'the harness asked me for a worktree and then read the wrong one' 2>"$ERR")
RC=$?
if [ "$RC" -eq 0 ]; then pass 'it exits 0'; else fail "exit $RC" "$OUT"; fi
if [ "$OUT" = "$WT/agent/suggestions.jsonl" ]; then pass 'it names the worktree copy'; else fail 'it names another path' "$OUT"; fi
if [ -s "$WT/agent/suggestions.jsonl" ]; then pass 'the row landed in the worktree'; else fail 'nothing was written in the worktree'; fi
if [ "$(cksum "$HOME/.pi/agent/suggestions.jsonl")" = "$BEFORE" ]; then pass "the copy in ~/.pi is untouched"; else fail 'it wrote to ~/.pi from a worktree' "$(cat "$HOME/.pi/agent/suggestions.jsonl")"; fi
if grep -Fq 'worktree' "$WT/agent/suggestions.jsonl"; then pass 'the sentence came from the run, not from the cwd'; else fail 'the row does not carry the sentence' "$(cat "$WT/agent/suggestions.jsonl")"; fi

# ------------------------------------- 5. retro sees the row, under its signature ----
new_case 'retro aggregation'
ERR="$WORK/err-retro"
OUT=$(RETRO_SUGGESTIONS="$LOG" PI_RETRO_REPO="$REPO" node "$ROOT/scripts/retro.mjs" --json 2>"$ERR")
RC=$?
if [ "$RC" -eq 0 ]; then pass 'retro --json reads the log'; else fail "exit $RC" "$OUT" "$(cat "$ERR")"; fi
if printf '%s' "$OUT" | jq -e '.total >= 1' >/dev/null 2>&1; then pass 'the rows are counted'; else fail 'the rows are not counted' "$OUT"; fi
KIND=$(printf '%s' "$OUT" | jq -re '.clusters[0].kind' 2>/dev/null)
if [ "$KIND" = worker-suggest ]; then
	pass 'the cluster carries the kind a worker writes'
else
	fail 'no cluster came back with kind worker-suggest' "$OUT"
fi
# The signature the log holds, read back through the same `aggregate()` in scripts/retro-lib.mjs
# that retro imports: that is what "returns the row under its signature" means, and a
# signature-less row is invisible to it.
AGG=$(node --input-type=module -e '
	const fs = await import("node:fs");
	const { aggregate } = await import(process.argv[1]);
	const rows = fs
		.readFileSync(process.argv[2], "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line));
	process.stdout.write(aggregate(rows).map((group) => group.signature).join(","));
' "file://$ROOT/scripts/retro-lib.mjs" "$LOG" 2>"$WORK/err-agg")
RC=$?
if [ "$RC" -eq 0 ]; then pass 'the aggregation runs over the log'; else fail "the aggregation did not run (exit $RC)" "$(cat "$WORK/err-agg")"; fi
if carries "$AGG" "$SIG"; then
	pass "the row comes back under $SIG"
else
	fail 'the signature retro groups on is not there' "aggregated: $AGG"
fi

# ------------------------- 6. a match at the end of a long aggregate -------
# The old `printf | tr ',' '\n' | grep -qx` passed here 5/5 and failed on the runner: `grep -q` left as
# soon as it matched, `tr` still had a megabyte buffered, and SIGPIPE plus `pipefail` turned the match
# into exit 141. A list long enough for `tr` to still have work after the match is the only fixture
# that shows it: measured here, 5000 fields (~39 KB) never reproduced it, 200000 fields (~1.9 MB) does
# 5/5 with the wanted signature at position 4999.
new_case 'a match in a long aggregate'
AGG_LONG=$(awk -v want="$SIG" 'BEGIN { for (i = 1; i <= 200000; i++) printf "%s%s", (i > 1 ? "," : ""), (i == 4999 ? want : "sig" i) }')
if [ "${#AGG_LONG}" -ge 1000000 ]; then
	pass "the aggregate is ${#AGG_LONG} characters"
else
	fail "the aggregate is only ${#AGG_LONG} characters, too short to race"
fi
for attempt in 1 2 3; do
	if carries "$AGG_LONG" "$SIG"; then
		pass "attempt $attempt finds the signature at position 4999"
	else
		fail "attempt $attempt missed the signature at position 4999"
	fi
done
if carries "$AGG_LONG" 'sig5000x-not-there'; then
	fail 'a word the aggregate does not hold matched it'
else
	pass 'a word the aggregate does not hold does not match'
fi

printf '\n%s passed, %s failed\n' "$PASS_N" "$FAIL_N"
[ "$FAIL_N" -eq 0 ]
