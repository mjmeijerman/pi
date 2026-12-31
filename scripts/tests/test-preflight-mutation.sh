#!/usr/bin/env bash
# Tests pinning the local mutation cleanup: `bin/preflight` has no second, misleading
# `mutation` check, while the real gates (the pre-push hook and the CI changed-line job)
# stay in place and in scope.
#
# Why these exist: `bin/preflight --only mutation` ran `scripts/mutate-changed.sh` against
# the base config (`break: null`), so it could pass with survivors while reading like a
# gate. The pre-push hook `git-hooks/scan-mutation.sh` and the CI `mutation-changed` job
# (`cap 200`, `break: 100`) are the real local and CI gates. These cases pin that the
# preflight check is gone, that its opt-in plumbing is gone with it, and that neither
# gate was narrowed — and that the two dead `actions/cache` incremental steps stay gone.
#
# Run it directly, or through scripts/ci-offline.sh, which globs scripts/tests/test-*.sh.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
PREFLIGHT="$ROOT/bin/preflight"
WORKFLOW="$ROOT/.github/workflows/test.yml"
HOOK="$ROOT/git-hooks/scan-mutation.sh"
for f in "$PREFLIGHT" "$WORKFLOW" "$HOOK"; do
	[ -f "$f" ] || {
		printf 'FATAL: %s is missing\n' "$f" >&2
		exit 1
	}
done

WORK="$(mktemp -d)"
trap 'rm -rf -- "$WORK"' EXIT
mkdir -p "$WORK/stub" "$WORK/home"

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
case_start() {
	CASE_N=$((CASE_N + 1))
	CASE=$1
}
out_has() {
	if grep -Fq -- "$1" <<<"$OUT"; then
		pass "$2"
	else
		fail "$2" "missing: $1" "$OUT"
	fi
}
out_lacks() {
	if grep -Fq -- "$1" <<<"$OUT"; then
		fail "$2" "unexpected: $1" "$OUT"
	else
		pass "$2"
	fi
}
file_has() { # file_has <file> <literal> <why>
	if grep -Fq -- "$2" "$1"; then
		pass "$3"
	else
		fail "$3" "missing in ${1#"$ROOT"/}: $2"
	fi
}
file_lacks() { # file_lacks <file> <literal> <why>
	if grep -Fq -- "$2" "$1"; then
		fail "$3" "unexpected in ${1#"$ROOT"/}: $2"
	else
		pass "$3"
	fi
}

# ---------------------------------------------------------------------------
case_start "preflight no longer names a mutation check"
OUT=$(env -i PATH="$WORK/stub:/usr/bin:/bin" HOME="$WORK/home" TMPDIR="$WORK" \
	bash "$PREFLIGHT" --list 2>&1)
RC=$?
out_lacks "mutation" "the check list has no mutation entry"
out_has "behind" "the check list still carries the real checks"
out_has "ci" "the check list still carries the CI check"

# ---------------------------------------------------------------------------
case_start "--only mutation is refused, not quietly run"
OUT=$(env -i PATH="$WORK/stub:/usr/bin:/bin" HOME="$WORK/home" TMPDIR="$WORK" \
	bash "$PREFLIGHT" --only mutation 2>&1)
RC=$?
if [ "$RC" -ne 0 ]; then
	pass "--only mutation exits nonzero"
else
	fail "--only mutation exits nonzero" "exit 0"
fi
out_has "no such check: mutation" "the refusal names the missing check"
out_lacks "mutate-changed.sh exited" "no stryker run was attempted"

# ---------------------------------------------------------------------------
case_start "the opt-in plumbing is gone from bin/preflight"
for sym in PF_MUTATION pf_check_mutation pf_mutation_scope "--only mutation"; do
	file_lacks "$PREFLIGHT" "$sym" "$sym is gone from bin/preflight"
done
file_lacks "$PREFLIGHT" "mutation (stryker on the changed extensions lines)" "the named mutation check is gone"

# ---------------------------------------------------------------------------
case_start "the CI changed-line gate keeps its scope and its break 100"
file_has "$WORKFLOW" "--cap 200" "the PR job still caps at 200 mutants"
file_has "$WORKFLOW" "thresholds: { ...base.thresholds, break: 100 }" "the PR job still breaks at 100"
file_has "$WORKFLOW" "scripts/mutate-changed.sh" "the PR job still uses the shared range rule"
file_has "$WORKFLOW" "if: github.event_name == 'pull_request'" "the changed-line gate is still PR-only"
file_has "$WORKFLOW" "mutation-changed:" "the changed-line job still exists"

# ---------------------------------------------------------------------------
case_start "the weekly run and the pre-push hook are still there"
file_has "$WORKFLOW" "schedule:" "the weekly schedule is retained (usage unknown, not removed)"
file_has "$WORKFLOW" "workflow_dispatch:" "the manual trigger is retained"
file_has "$WORKFLOW" "if: github.event_name == 'schedule' || github.event_name == 'workflow_dispatch'" "the weekly mutation job is retained"
if [ -x "$HOOK" ]; then
	pass "the pre-push hook is executable"
else
	fail "the pre-push hook is executable" "not executable: ${HOOK#"$ROOT"/}"
fi
file_has "$HOOK" "scripts/mutate-changed.sh" "the hook still calls the shared range rule"
file_has "$HOOK" "MUTATION_PREPUSH_CAP" "the hook still carries its cap"

# ---------------------------------------------------------------------------
case_start "both dead incremental cache steps stay gone"
file_lacks "$WORKFLOW" "restore incremental state" "no restore incremental state step"
file_lacks "$WORKFLOW" "stryker-incremental.json" "no incremental file cached"

# ---------------------------------------------------------------------------
printf '\n%d passed, %d failed in %d cases\n' "$PASS_N" "$FAIL_N" "$CASE_N"
[ "$FAIL_N" -eq 0 ]
