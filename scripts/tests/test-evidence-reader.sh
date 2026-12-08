#!/usr/bin/env bash
# Tests for `report_has_preflight_evidence` — the reader that decides whether a report's
# `## Evidence` block names a `bin/preflight` run.
#
# Why these exist: the reader ended the block at the first line starting with `##`, and a code
# fence can hold one. `git status --short --branch` prints `## docs/melden`, so a report whose
# first command was that one stopped being read four lines in, and the real gate run below it was
# invisible. `bin/publish` then refused with "names no bin/preflight run under ## Evidence" while
# the run was literally in the file, and the only way out was `--skip-preflight` — the gate
# bypassed by a formatting accident, the exact failure it exists to prevent.
#
# Measured on `state/spaces/graive-robbers/reports/melden2.md` (case 1 copies it verbatim into
# `scripts/tests/fixtures/melden2-evidence-fence.md`; the copy is byte-for-byte, the original is
# not edited): `## Evidence` at line 30, fence at 36, `## docs/melden` at 40 inside the fence, the
# `bin/preflight` command at 46 with its green under it, the next real section at 69.
#
# The fix is read here directly, because it is a predicate: the block is read with fence tracking
# (report_placeholders' rule: three or more backticks or tildes, closed by the same character and
# at least the same length), and outside a fence only a section the skeleton knows
# (`## Thrown away`, `## What I would do differently`, `## Wat ik anders zou doen`, `## Still
# open`, `## Now possible`, a second `## Evidence`) ends it. Everything else under `##` is
# content.
#
# Run the same suite against main's delegate to see case 1..3 red before this change:
#   PI_EVIDENCE_DELEGATE=/home/mark/.pi/bin/delegate bash scripts/tests/test-evidence-reader.sh
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SRC=${PI_EVIDENCE_DELEGATE:-$HERE/bin/delegate}
[ -f "$SRC" ] || {
	printf 'FATAL: %s is not a file\n' "$SRC" >&2
	exit 1
}

WORK="$(mktemp -d)"
trap 'rm -rf -- "$WORK"' EXIT
# The reader falls back to `state/decisions.jsonl` under PI_BOSS_ROOT for a recorded skip; point it
# at the throwaway tree so nothing here reads this machine's decisions.
export PI_BOSS_ROOT="$WORK/root" PI_SPACE_ROOT="$WORK/root"
mkdir -p "$WORK/root/state"
DECISIONS="$WORK/root/state/decisions.jsonl"

# Sourcing the delegate is what a suite can do without a git repo, a herdr and a stub preflight:
# BASH_SOURCE[0] is set to this file when the script's own guard asks, so nothing runs but the
# function definitions.
# shellcheck source=../../bin/delegate
. "$SRC"
if ! declare -F report_has_preflight_evidence >/dev/null; then
	printf 'FATAL: %s defines no report_has_preflight_evidence\n' "$SRC" >&2
	exit 1
fi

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
}
# grep_ <report> [slug] — 0 when the reader accepts the report, 1 when it refuses.
grep_() { report_has_preflight_evidence "$@"; }

FIXTURE="$HERE/scripts/tests/fixtures/melden2-evidence-fence.md"

# ---------------------------------------------------------------- 1. the report that failed --
new_case 'the melden2 report, whose fence holds ## docs/melden, is read to its preflight run'
if [ -f "$FIXTURE" ]; then pass 'the melden2 report is in the tree verbatim'; else fail 'the fixture is missing'; fi
if cmp -s "$FIXTURE" /home/mark/.pi/state/spaces/graive-robbers/reports/melden2.md 2>/dev/null; then
	pass 'the fixture is still byte-for-byte the report it was copied from'
fi
if grep_ "$FIXTURE"; then
	pass 'the reader finds the preflight run below the fenced ## line'
else
	fail 'the reader still stops at the ## line inside the fence'
fi
# The two lines that decided it, quoted, so a failure says which half broke.
if awk '/^## Evidence/{b=1} b' "$FIXTURE" | grep -q '^## docs/melden$'; then
	pass 'the fenced ## line is still in the block, so the case is the real shape'
else
	fail 'the fixture no longer holds a fenced ## line'
fi

# ------------------------------------------------ 2. a longer fence, a shorter run inside --
new_case 'a ```` fence closed by a longer run is still one fence'
cat >"$WORK/longer.md" <<'REPORT'
## Evidence

Command: `git status --short --branch`

````
## docs/branch
```
still pasted output: a three-backtick run does not close a four-backtick fence
````

Command: `bin/preflight --slug x`

```
preflight: 1/1 passed
```
REPORT
if grep_ "$WORK/longer.md"; then pass 'the run below the fence is reached'; else fail 'the longer run was not read as one fence'; fi

# ------------------------------------------- 3. a known section after a real run, and before --
new_case '## Still open after the run ends the block, and the run before it still counts'
cat >"$WORK/open.md" <<'REPORT'
## Evidence

Command: `bin/preflight --slug x`

```
preflight: 1/1 passed
```

## Still open

nothing
REPORT
if grep_ "$WORK/open.md"; then pass 'the run before ## Still open is found'; else fail 'the run before ## Still open was lost'; fi

# ------------------------------------------------------------------- 4. no run, no gate --
new_case 'a report with no preflight run anywhere is still refused'
cat >"$WORK/none.md" <<'REPORT'
## Evidence

Command: `git status --short --branch`

```
## docs/branch
nothing to commit
```
REPORT
if grep_ "$WORK/none.md"; then fail 'a report with no run was accepted'; else pass 'it is refused'; fi
if grep -q "names no bin/preflight run under ## Evidence" "$SRC"; then
	pass 'the refusal the reader feeds still says the same thing'
else
	fail 'the close refusal message changed'
fi

# ------------------------------------- 5. an unfenced ## line before the run is content --
new_case 'a ## docs/branch line outside any fence does not end the block'
cat >"$WORK/unfenced.md" <<'REPORT'
## Evidence

Command: `git status --short --branch`

## docs/branch

Command: `bin/preflight --slug x`

```
preflight: 1/1 passed
```
REPORT
if grep_ "$WORK/unfenced.md"; then
	pass 'only the known sections end the block, so the run below is found'
else
	fail 'an unknown ## line ended the block outside a fence'
fi

# ----------------------------------------- 6. the recorded skip still opens the gate --
new_case 'a recorded --skip-preflight decision still stands in for the run'
printf '{"command": "preflight", "decision": "skipped", "slug": "skipped1"}\n' >"$DECISIONS"
if grep_ "$WORK/none.md" skipped1; then pass 'the recorded skip opens the gate for its slug'; else fail 'the recorded skip is not read'; fi
if grep_ "$WORK/none.md" other1; then fail 'a skip recorded for one slug opened the gate for another'; else pass "another slug's skip does not apply"; fi
if grep_ "$WORK/none.md"; then fail 'the skip opened the gate with no slug asked for'; else pass 'no slug, no skip'; fi

printf '\n%d passed, %d failed\n' "$PASS_N" "$FAIL_N"
[ "$FAIL_N" -eq 0 ]
