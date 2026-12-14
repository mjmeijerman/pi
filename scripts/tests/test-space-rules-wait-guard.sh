#!/usr/bin/env bash
# Tests for the one rule a space's own rules file must never break: a boss does not block.
#
# Why these exist: #339 changed the harness template (`agent/space-rules.md`) so a boss ends its turn
# and the report arrives by itself. The spaces created before that kept their frozen copies, so
# `meatproxies-meat` went on telling its boss "then `delegate wait <slug> --forever` until the report
# file exists" for three days and that boss blocked instead of working. They were patched by hand;
# nothing caught the drift, and nothing would catch the next one. This suite is that guard: every
# `state/spaces/*/space-rules.md` and the template are read, and a line that contains `delegate wait`
# without a qualifier making the wait optional or script-only is a failure, named `file:line`.
#
# Markdown hard-wraps, so a rule line can end inside an open code span (`delegate wait` on this line,
# the qualifier on the next). The audit joins exactly those lines back together — an unclosed backtick
# — and nothing else, so a wrapped wanted line passes and a wrapped unwanted one still fails.
#
# CI has no `state/` (it is gitignored), so the checkout is checked for the template only and the
# skip says why: never a silent pass. The five cases below drive the same audit function against a
# temp `PI_SPACE_ROOT`, so the guard is proved to bite without touching a real space.
#
# Run it directly, or through scripts/ci-offline.sh, which globs scripts/tests/test-*.sh.
set -uo pipefail
# The suite reads rules files; no space or worker record is involved. Pinned anyway so a run inside a
# worker tab reads the same tree a CI run does.
unset AGENT_SLUG

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
TEMPLATE="${PI_SPACE_RULES_TEMPLATE:-$ROOT/agent/space-rules.md}"
# Where the live record is: the checkout this suite lives in, unless the caller points it elsewhere
# (`bin/space-lib.sh` reads `PI_SPACE_ROOT` the same way). CI's checkout has no `state/` at all.
STATE_SPACES="${PI_SPACE_ROOT:-$ROOT}/state/spaces"

WORK="$(mktemp -d)"
trap 'rm -rf -- "$WORK"' EXIT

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
	while [ "$#" -gt 0 ]; do printf '     %s\n' "$1"; shift; done
}
case_start() { CASE_N=$((CASE_N + 1)); CASE=$1; printf '\n== %s\n' "$CASE"; }
out_has() { # <text> <why>
	if printf '%s\n' "$OUT" | grep -Fq -- "$1"; then pass "$2"; else fail "$2" "missing: $1" "$OUT"; fi
}
out_hasnt() { # <text> <why>
	if printf '%s\n' "$OUT" | grep -Fq -- "$1"; then fail "$2" "unexpected: $1" "$OUT"; else pass "$2"; fi
}
expect_rc() { # <why> <0|1>
	if [ "$RC" -eq "$2" ]; then pass "$1"; else fail "$1" "exit $RC, expected $2" "$OUT"; fi
}

# ---------------------------------------------------------------- the audit --

# wait_line_is_qualified <text> — 0 when the line may stand as written.
#
# The wanted shape is `… and end your turn: the report arrives as a delegate: <slug> is reported
# message`, and the only wait allowed is the one a script that cannot end its turn needs. A line that
# tells a boss to wait for the report file is a failure whatever else it carries.
wait_line_is_qualified() {
	local text=$1
	case $text in
	*"until the report file exists"* | *"until the report"*) return 1 ;;
	esac
	printf '%s' "$text" | grep -Fq 'end your turn' && return 0
	printf '%s' "$text" | grep -Fq 'end the turn' && return 0
	printf '%s' "$text" | grep -Eiq 'only for a script|nothing else to do|a script|cannot end its turn' && return 0
	case $text in
	*--forever*)
		printf '%s' "$text" | grep -Eiq 'script' && return 0
		;;
	esac
	return 1
}

# audit <template> <spaces-dir> — read every rules file, print the offenders, the count and the fix.
#
# Prints `state/: not in this checkout, …` and checks the template alone when <spaces-dir> is absent,
# so a checkout without a record says so instead of passing silently. Exit 0 = nothing to fix,
# 1 = at least one rule line that blocks a boss.
audit() {
	local template=$1 spaces=$2 f n files=0 offenders=0 slug rel
	local -a fix=()
	if [ -d "$spaces" ]; then
		while IFS= read -r f; do
			[ -n "$f" ] || continue
			slug=$(basename -- "$(dirname -- "$f")")
			rel="state/spaces/$slug/space-rules.md"
			files=$((files + 1))
			while IFS= read -r hit; do
				[ -n "$hit" ] || continue
				n=${hit%%:*}
				if ! wait_line_is_qualified "${hit#*: }"; then
					offenders=$((offenders + 1))
					printf '%s:%s: %s\n' "$rel" "$n" "${hit#*: }"
					fix+=("Fix: $rel — replace the wait with \"and end your turn: the report arrives as a delegate: $slug is reported message\"")
				fi
			done < <(wait_lines_of "$f")
		done < <(find "$spaces" -mindepth 2 -maxdepth 2 -name space-rules.md -type f 2>/dev/null | sort)
	else
		printf 'state/: not in this checkout, so only agent/space-rules.md was checked\n'
	fi
	if [ -f "$template" ]; then
		files=$((files + 1))
		while IFS= read -r hit; do
			[ -n "$hit" ] || continue
			n=${hit%%:*}
			if ! wait_line_is_qualified "${hit#*: }"; then
				offenders=$((offenders + 1))
				printf 'agent/space-rules.md:%s: %s\n' "$n" "${hit#*: }"
				fix+=("Fix: agent/space-rules.md — replace the wait with \"and end your turn: the report arrives as a delegate: <slug> is reported message\"")
			fi
		done < <(wait_lines_of "$template")
	fi
	printf '%d space rule file(s) checked\n' "$files"
	for f in "${fix[@]+"${fix[@]}"}"; do printf '%s\n' "$f"; done
	[ "$offenders" -eq 0 ]
}

# wait_lines_of <file> — `<lineno>: <text>` for every logical line holding `delegate wait`.
#
# A logical line is a physical line plus the next ones until the code spans balance: markdown wraps
# inside a backtick span all the time, and the qualifier sits on the far side of the wrap.
wait_lines_of() {
	awk '
function ticks(s,  c, i) { c = 0; for (i = 1; i <= length(s); i++) if (substr(s, i, 1) == "`") c++; return c }
NF == 0 { next }
{
	line = $0
	start = NR
	while (ticks(line) % 2 == 1 && (getline nxt) > 0) line = line " " nxt
	if (line ~ /delegate wait/) printf "%d: %s\n", start, line
}
' "$1"
}

# write_rules <path> — a rules file in the shape a space gets from the template.
write_rules() {
	mkdir -p -- "$(dirname -- "$1")"
	cat >"$1"
}

new_root() { # <name> — a temp record root with the template beside it, as a checkout has it
	local r="$WORK/$1"
	mkdir -p "$r/agent" "$r/state/spaces"
	cp "$TEMPLATE" "$r/agent/space-rules.md" 2>/dev/null || printf '# template\n' >"$r/agent/space-rules.md"
	printf '%s' "$r"
}

# ------------------------------------------------------- the checkout's own rules --
case_start 'this checkout'"'"'s own rules files'
OUT=$(audit "$TEMPLATE" "$STATE_SPACES" 2>&1)
RC=$?
expect_rc 'every rules file in this checkout tells a boss to end its turn' 0
out_has 'space rule file(s) checked' 'it says how many files it read'
if [ -d "$STATE_SPACES" ]; then
	FILES=$(find "$STATE_SPACES" -mindepth 2 -maxdepth 2 -name space-rules.md -type f | wc -l | tr -d ' ')
	out_has "$((FILES + 1)) space rule file(s) checked" "it counts the $FILES space file(s) and the template"
else
	out_has 'state/: not in this checkout, so only agent/space-rules.md was checked' 'a checkout with no state/ says why it checked the template only'
	out_has '1 space rule file(s) checked' 'it counts the template alone'
	out_hasnt '0 space rule file(s) checked' 'a skip is a check, not a silent pass'
fi

# --------------------------------------------------------------- case 1: blocks --
case_start 'a rules file that tells the boss to wait for the report file'
R=$(new_root blocks)
write_rules "$R/state/spaces/meatproxies-meat/space-rules.md" <<'RULES'
- A space runs up to `max_open_prs` workers at once; start one with `delegate spawn <slug> --cwd /p "<task>"`,
  then `delegate wait <slug> --forever` until the report file exists.
RULES
OUT=$(audit "$R/agent/space-rules.md" "$R/state/spaces" 2>&1)
RC=$?
expect_rc 'the blocking line fails the suite' 1
out_has 'state/spaces/meatproxies-meat/space-rules.md:2:' 'the failure names file:line'
out_has 'until the report file exists' 'the failure quotes the offending line'
out_has 'Fix: state/spaces/meatproxies-meat/space-rules.md — replace the wait with "and end your turn: the report arrives as a delegate: meatproxies-meat is reported message"' 'the last line says what to write instead'

# ------------------------------------------------------------ case 2: wanted --
case_start 'a rules file with the current wording'
R=$(new_root current)
write_rules "$R/state/spaces/harness/space-rules.md" <<'RULES'
- A space runs up to `max_open_prs` workers at once; start one with `delegate spawn <slug> --cwd /p "<task>"`,
  and end your turn: the report arrives as a `delegate: <slug> is reported` message, and `delegate wait
  <slug> --forever` is only for a script or a boss with nothing else to do. A worker that dies before it
  reports is restarted with the same spec.
RULES
OUT=$(audit "$R/agent/space-rules.md" "$R/state/spaces" 2>&1)
RC=$?
expect_rc 'the wanted wording passes' 0
out_has '2 space rule file(s) checked' 'it counts the space file and the template'
out_hasnt 'Fix:' 'nothing is reported to fix'

# ------------------------------------------------------------ case 3: graive --
case_start 'the old ritual: spawn, then wait forever'
R=$(new_root ritual)
write_rules "$R/state/spaces/graive-robbers/space-rules.md" <<'RULES'
- Start a worker with `delegate spawn`, then `delegate wait <slug> --forever`.
RULES
OUT=$(audit "$R/agent/space-rules.md" "$R/state/spaces" 2>&1)
RC=$?
expect_rc 'a bare wait-forever ritual fails the suite' 1
out_has 'state/spaces/graive-robbers/space-rules.md:1:' 'the failure names file:line'
out_has 'Fix: state/spaces/graive-robbers/space-rules.md' 'it names the file to fix'

# ------------------------------------------------------- case 4: the template --
case_start 'the template with the wanted wording'
R="$WORK/template"
mkdir -p "$R"
M=$(audit "$TEMPLATE" "$R/state/spaces" 2>&1)
RC=$?
OUT=$M
expect_rc 'the repository template passes' 0
out_has 'state/: not in this checkout, so only agent/space-rules.md was checked' 'a missing state/ is said out loud'
out_has '1 space rule file(s) checked' 'only the template was checked'

# ---------------------------------------------------------- case 5: no state/ --
case_start 'a checkout with no state/ at all'
EMPTY="$WORK/empty"
mkdir -p "$EMPTY/agent"
cp "$TEMPLATE" "$EMPTY/agent/space-rules.md"
OUT=$(audit "$EMPTY/agent/space-rules.md" "$EMPTY/state/spaces" 2>&1)
RC=$?
expect_rc 'no state/ is a skip, not a failure' 0
out_has 'state/: not in this checkout, so only agent/space-rules.md was checked' 'the skip line says why'
out_has '1 space rule file(s) checked' 'the template is still counted as checked'

printf '\n%d passed, %d failed in %d cases\n' "$PASS_N" "$FAIL_N" "$CASE_N"
[ "$FAIL_N" -eq 0 ]
