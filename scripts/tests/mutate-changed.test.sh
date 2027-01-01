#!/usr/bin/env bash
# Tests for scripts/mutate-changed.sh — the branch-scoped mutation check.
#
# Why these exist: the target's whole point is that the mutant range is derived
# from the diff. Get the filter wrong and the run scores files the branch never
# touched (slow, and the number lies); read a hunk's old side instead of its new
# side and the gate mutates lines the branch deleted. Both are silent, so both
# are asserted here against the real script, on fixture patches.
#
# The second reason is today's two cancelled runs (PR #106, PR #110): a
# file-level scope mutates 1042 mutants in secret-guard.ts, ~20% of them
# survivors that predate the branch, so `break: 100` could not be satisfied by
# any small change and the job was killed by its own 25-minute budget at 68%.
# A case here pins the line-level contract that replaced it.
#
# Stryker is never started: --list-only prints the exact --mutate values, and
# the refusal case exits before any runner is picked.
#
# Run it directly, or through `make scripts-test` / `npm test` in agent/, which
# glob scripts/tests/*.test.sh the same way this file was picked up.
set -uo pipefail

SCRIPT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/mutate-changed.sh"
[ -x "$SCRIPT" ] || {
	printf 'FATAL: %s is missing or not executable\n' "$SCRIPT" >&2
	exit 1
}

WORK="$(mktemp -d)"
trap 'rm -rf -- "$WORK"' EXIT

PASS_N=0
FAIL_N=0
CASE_N=0
CASE=""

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
	PATCH="$WORK/case$CASE_N.patch"
	: >"$PATCH"
}

# run — runs the script against the case's fixture patch; sets OUT/ERR/STATUS.
run() {
	OUT="$("$SCRIPT" --patch-file "$PATCH" "$@" 2>"$WORK/err")"
	STATUS=$?
	ERR="$(cat "$WORK/err")"
}

# expect_list — the derived list equals the expected lines, in order.
expect_list() {
	local expected="$1"
	if [ "$OUT" != "$expected" ]; then
		fail "expected the mutate list" "want: $(printf '%s' "$expected" | paste -sd' ' -)" \
			"got:  $(printf '%s' "$OUT" | paste -sd' ' -)"
		return 1
	fi
	[ "$STATUS" -eq 0 ] || {
		fail "expected exit 0, got $STATUS" "$ERR"
		return 1
	}
	pass "list is ${expected//$'\n'/ }"
}

# -------------------------------------------------- one added line, one range ---
case_start "one added line mutates that line and nothing else"
cat >"$PATCH" <<'EOF'
diff --git a/agent/extensions/secret-guard.ts b/agent/extensions/secret-guard.ts
index 1111111..2222222 100644
--- a/agent/extensions/secret-guard.ts
+++ b/agent/extensions/secret-guard.ts
@@ -712,0 +713 @@ export function mentions(text: string) {
+	return /\.env/.test(text);
EOF
run --list-only
expect_list "extensions/secret-guard.ts:713-713"

# ------------------------------------------------------- a block of added lines ---
case_start "a three-line addition is one range spanning them"
cat >"$PATCH" <<'EOF'
diff --git a/agent/extensions/lib/usage-format.ts b/agent/extensions/lib/usage-format.ts
--- a/agent/extensions/lib/usage-format.ts
+++ b/agent/extensions/lib/usage-format.ts
@@ -4,0 +5,3 @@
+const a = 1;
+const b = 2;
+const c = 3;
EOF
run --list-only
expect_list "extensions/lib/usage-format.ts:5-7"

# ------------------------------------------------------------- two hunks, one file ---
case_start "two hunks in one file stay two ranges, in diff order"
cat >"$PATCH" <<'EOF'
diff --git a/agent/extensions/merge-guard.ts b/agent/extensions/merge-guard.ts
--- a/agent/extensions/merge-guard.ts
+++ b/agent/extensions/merge-guard.ts
@@ -20 +20 @@
-	if (x) {
+	if (x && y) {
@@ -90,0 +91,2 @@
+	// note
+	return x;
EOF
run --list-only
expect_list "$(printf 'extensions/merge-guard.ts:20-20\nextensions/merge-guard.ts:91-92')"

# ------------------------------------------------------------ deletions add nothing ---
case_start "a hunk that only deletes lines contributes no mutant"
cat >"$PATCH" <<'EOF'
diff --git a/agent/extensions/config-guard.ts b/agent/extensions/config-guard.ts
--- a/agent/extensions/config-guard.ts
+++ b/agent/extensions/config-guard.ts
@@ -30,3 +29,0 @@ export function check() {
-	const a = 1;
-	const b = 2;
-	const c = 3;
EOF
run --list-only
[ -z "$OUT" ] && pass "deletion-only hunk is skipped" ||
	fail "deletion-only hunk produced a range" "$OUT"
[ "$STATUS" -eq 0 ] && pass "and --list-only still exits 0" ||
	fail "expected exit 0, got $STATUS" "$ERR"

# ------------------------------------------------------------- out of scope paths ---
case_start "docs, nested tests and other repos' files are filtered out"
cat >"$PATCH" <<'EOF'
diff --git a/agent/AGENTS.md b/agent/AGENTS.md
--- a/agent/AGENTS.md
+++ b/agent/AGENTS.md
@@ -1,0 +2 @@
+
diff --git a/agent/extensions/__tests__/merge-guard.test.ts b/agent/extensions/__tests__/merge-guard.test.ts
--- a/agent/extensions/__tests__/merge-guard.test.ts
+++ b/agent/extensions/__tests__/merge-guard.test.ts
@@ -5,0 +6 @@
+	assert.equal(1, 1);
diff --git a/agent/extensions/lib/nested/helper.ts b/agent/extensions/lib/nested/helper.ts
--- a/agent/extensions/lib/nested/helper.ts
+++ b/agent/extensions/lib/nested/helper.ts
@@ -1,0 +2 @@
+export const kept = true;
EOF
run --list-only
expect_list "extensions/lib/nested/helper.ts:2-2"

# ------------------------------------------------------- a test helper is out too ---
case_start "a test helper under __tests__ adds no mutant range"
cat >"$PATCH" <<'EOF'
diff --git a/agent/extensions/__tests__/helpers/fake-pi.ts b/agent/extensions/__tests__/helpers/fake-pi.ts
--- a/agent/extensions/__tests__/helpers/fake-pi.ts
+++ b/agent/extensions/__tests__/helpers/fake-pi.ts
@@ -199,0 +200,3 @@
+export async function whenChildrenIdle(): Promise<void> {
+	await Promise.resolve();
+}
EOF
run --list-only
[ -z "$OUT" ] && pass "the helper adds no range" ||
	fail "a test helper produced a mutant range" "$OUT"
[ "$STATUS" -eq 0 ] && pass "and list mode exits 0 so the caller skips green" ||
	fail "expected exit 0, got $STATUS" "$ERR"

# -------------------------------------------------- a +++ line inside the body ---
case_start "a body line that renders as +++ is not read as a new file header"
cat >"$PATCH" <<'EOF'
diff --git a/agent/extensions/self-learn.ts b/agent/extensions/self-learn.ts
--- a/agent/extensions/self-learn.ts
+++ b/agent/extensions/self-learn.ts
@@ -40,0 +41,2 @@
+const banner = "note";
++ + b/agent/AGENTS.md
EOF
run --list-only
expect_list "extensions/self-learn.ts:41-42"

# ----------------------------------------------------- an empty patch, list mode ---
case_start "nothing added anywhere is silent in list mode, never a widening"
: >"$PATCH"
run --list-only
[ -z "$OUT" ] && pass "empty patch prints nothing" || fail "empty patch printed a list" "$OUT"
[ "$STATUS" -eq 0 ] && pass "and exits 0 so the caller can skip green" ||
	fail "expected exit 0, got $STATUS" "$ERR"

# ------------------------------------------------- empty scope on a bare run ---
case_start "a bare run with nothing to mutate is refused, not widened"
cat >"$PATCH" <<'EOF'
diff --git a/README.md b/README.md
--- a/README.md
+++ b/README.md
@@ -1,0 +2 @@
+hello
EOF
run
if [ "$STATUS" -eq 0 ]; then
	fail "expected a nonzero exit for an empty scope, got 0" "stdout: $OUT"
else
	case "$ERR" in
	*"no added line in a mutable file"*) pass "refusal says why: $STATUS" ;;
	*) fail "refusal message does not say why" "$ERR" ;;
	esac
	case "$ERR" in
	*"whole stryker config"*) pass "refusal names the widening it prevents" ;;
	*) fail "refusal does not name the widening" "$ERR" ;;
	esac
fi

# ------------------------------------------------------------ duplicate hunks ---
case_start "a repeated identical range is printed once"
cat >"$PATCH" <<'EOF'
diff --git a/agent/extensions/usage-footer.ts b/agent/extensions/usage-footer.ts
--- a/agent/extensions/usage-footer.ts
+++ b/agent/extensions/usage-footer.ts
@@ -3,0 +4 @@
+x
@@ -3,0 +4 @@
+x
EOF
run --list-only
expect_list "extensions/usage-footer.ts:4-4"

# ---------------------------------------------------------------- the budget ---
# A pull request gets a mutant budget, not a line budget: 200 mutants is about
# five minutes at the measured 7.45 worker-seconds each, while a file's worth of
# mutants is the rest of an afternoon. The cap has to be (a) deterministic — the
# same diff must always test the same mutants, or a re-push scores a different
# question — and (b) loud: the number it deferred is the difference between a
# budget and a lie. These cases pin both, against a fixture mutant list so the
# arithmetic is checked without starting stryker.
# One fixture for every budget case: two files, seven mutants over four lines,
# handed over in a deliberately unsorted order so the cap has to sort. Lines 5
# and 20 carry more than one mutant each, so "the first N" cannot be met by
# slicing mid-line.
cat >"$WORK/budget.patch" <<'EOF'
diff --git a/agent/extensions/merge-guard.ts b/agent/extensions/merge-guard.ts
--- a/agent/extensions/merge-guard.ts
+++ b/agent/extensions/merge-guard.ts
@@ -19,0 +20,2 @@
+	if (a && b) {
+		return "x";
diff --git a/agent/extensions/lib/usage-format.ts b/agent/extensions/lib/usage-format.ts
--- a/agent/extensions/lib/usage-format.ts
+++ b/agent/extensions/lib/usage-format.ts
@@ -4,0 +5,3 @@
+const a = b * c;
+const d = 1;
+const e = a === d;
EOF
cat >"$WORK/mutants.jsonl" <<'EOF'
{"file":"extensions/merge-guard.ts","line":20,"column":5,"mutatorName":"EqualityOperator","replacement":"a >= b"}
{"file":"extensions/merge-guard.ts","line":20,"column":5,"mutatorName":"EqualityOperator","replacement":"a <= b"}
{"file":"extensions/merge-guard.ts","line":20,"column":5,"mutatorName":"ConditionalExpression","replacement":"true"}
{"file":"extensions/merge-guard.ts","line":21,"column":9,"mutatorName":"StringLiteral","replacement":"``"}
{"file":"extensions/lib/usage-format.ts","line":5,"column":11,"mutatorName":"ArithmeticOperator","replacement":"b / c"}
{"file":"extensions/lib/usage-format.ts","line":5,"column":11,"mutatorName":"ArithmeticOperator","replacement":"b - c"}
{"file":"extensions/lib/usage-format.ts","line":7,"column":11,"mutatorName":"EqualityOperator","replacement":"a !== d"}
EOF

case_start "a cap takes mutants in file-then-line order and says what it deferred"
run --patch-file "$WORK/budget.patch" --list-only --cap 6 --mutants-file "$WORK/mutants.jsonl"
expect_list "$(printf 'extensions/lib/usage-format.ts:5-5\nextensions/lib/usage-format.ts:7-7\nextensions/merge-guard.ts:20-20')"
case "$ERR" in
*"mutation: 6 of 7 mutants on changed lines (1 deferred to the weekly full run)"*)
	pass "the deferred count is printed, not swallowed"
	;;
*) fail "no budget line on stderr" "$ERR" ;;
esac

# A second run of the same diff must select the same set: a re-push that scores
# a different 6 mutants is not a gate, it is a lottery.
first_run="$OUT"
run --patch-file "$WORK/budget.patch" --list-only --cap 6 --mutants-file "$WORK/mutants.jsonl"
[ "$OUT" = "$first_run" ] && pass "a second run selects the identical set" ||
	fail "the cap is not deterministic" "first: $first_run" "second: $OUT"

case_start "a line is taken whole or not at all, so the cap is a ceiling"
# 3 of the 7 mutants fit; the two-mutant line 20 does not, and is not sliced.
run --patch-file "$WORK/budget.patch" --list-only --cap 4 --mutants-file "$WORK/mutants.jsonl"
expect_list "$(printf 'extensions/lib/usage-format.ts:5-5\nextensions/lib/usage-format.ts:7-7')"
case "$ERR" in
*"mutation: 3 of 7 mutants on changed lines (4 deferred to the weekly full run)"*)
	pass "a cap of 4 is reported as 3 selected, never 4"
	;;
*) fail "the cap overshot or did not report" "$ERR" ;;
esac

case_start "a cap larger than the mutant count takes everything and defers nothing"
run --patch-file "$WORK/budget.patch" --list-only --cap 100 --mutants-file "$WORK/mutants.jsonl"
expect_list "$(printf 'extensions/lib/usage-format.ts:5-5\nextensions/lib/usage-format.ts:7-7\nextensions/merge-guard.ts:20-21')"
case "$ERR" in
*"mutation: 7 of 7 mutants on changed lines (0 deferred to the weekly full run)"*)
	pass "nothing deferred is said out loud"
	;;
*) fail "no budget line for the uncapped-in-effect run" "$ERR" ;;
esac

case_start "no cap keeps the diff's own ranges and counts nothing"
run --patch-file "$WORK/budget.patch" --list-only --mutants-file "$WORK/mutants.jsonl"
expect_list "$(printf 'extensions/merge-guard.ts:20-21\nextensions/lib/usage-format.ts:5-7')"
[ -z "$ERR" ] && pass "a run with no cap prints no budget line" ||
	fail "--cap was not asked for but something was counted" "$ERR"

case_start "--cap that is not a number is refused before anything runs"
run --patch-file "$WORK/budget.patch" --list-only --cap two --mutants-file "$WORK/mutants.jsonl"
[ "$STATUS" -eq 2 ] && pass "exit 2 for a bad cap" || fail "expected exit 2, got $STATUS" "$ERR"
case "$ERR" in
*"--cap needs a whole number"*) pass "the refusal names the flag" ;;
*) fail "refusal does not name the flag" "$ERR" ;;
esac

# ------------------------------------------- the cap lives in one job only ---
# "The weekly full run must still sweep everything" is a property of the
# workflow, not of this script, so it is asserted where the workflow says it:
# exactly one --cap in test.yml, it asks for 200, and it is not in the weekly
# `mutation` job. A second cap sneaking into the schedule path would quietly
# stop the full sweep while every unit case above stayed green.
case_start "the weekly job sweeps everything and only the PR job is capped"
WF="$(cd "$(dirname "$SCRIPT")/.." && pwd)/.github/workflows/test.yml"
# Comments name the flag too, so only real invocations count: a line that is not
# a YAML comment and passes a numeric cap.
cap_sites="$(grep -v '^[[:space:]]*#' "$WF" | grep -c -- '--cap [0-9]')"
[ "$cap_sites" -eq 1 ] && pass "one place in the workflow passes a cap" ||
	fail "expected exactly 1 capped invocation in test.yml, found $cap_sites"
cap_value="$(grep -v '^[[:space:]]*#' "$WF" | grep -o -- '--cap [0-9]*' | head -1)"
[ "$cap_value" = "--cap 200" ] && pass "the PR budget is 200 mutants" ||
	fail "the cap is not 200" "got: ${cap_value:-nothing}"
weekly="$(awk '/^  mutation:/{f=1;next} /^  [a-z-]+:/{f=0} f' "$WF")"
case "$weekly" in
*--cap*) fail "the weekly mutation job is capped" ;;
*) pass "the schedule/dispatch job passes no cap, so --cap 0 there" ;;
esac

# ------------------------------------------------ the local break-100 config ---
# agent/stryker.conf.json keeps break null for the weekly score while CI derives
# a break-100 config. A changed-run must give the same verdict locally, so it
# derives one temp config from the source with JSON tooling and removes it once
# stryker exits. These cases pin all three runner paths, the source left alone,
# the real exit status, cleanup on failure and signal, and no fallback on a
# malformed source config.
make_break_repo() {
	local repo="$WORK/break-repo-$1"
	rm -rf -- "$repo"
	mkdir -p "$repo/scripts" "$repo/bin" "$repo/agent/extensions"
	cp "$SCRIPT" "$repo/scripts/mutate-changed.sh"
	cp "$(dirname "$SCRIPT")/mutant-list.mjs" "$repo/scripts/mutant-list.mjs"
	chmod +x "$repo/scripts/mutate-changed.sh"
	cat >"$repo/agent/stryker.conf.json" <<'EOF'
{
  "$schema": "./node_modules/@stryker-mutator/core/schema/stryker-schema.json",
  "testRunner": "command",
  "commandRunner": { "command": "node --test ${STRYKER_TEST_FILES:-extensions/__tests__/*.test.ts}" },
  "mutate": ["extensions/lib/**/*.ts", "extensions/merge-guard.ts"],
  "incremental": false,
  "timeoutMS": 15000,
  "reporters": ["clear-text", "json"],
  "thresholds": { "high": 80, "low": 60, "break": null },
  "customKeep": { "relative": "reports/x.json" }
}
EOF
	(
		cd "$repo" || exit 1
		git init -q
		git config user.email t@example.test
		git config user.name test
		printf 'const a = 1;\n' >agent/extensions/x.ts
		git add -A
		git commit -qm base
		printf 'const a = 1;\nconst b = 2;\n' >agent/extensions/x.ts
		git add -A
		git commit -qm next
	)
	printf '%s' "$repo"
}

cat >"$WORK/inspect-stryker" <<'EOF'
#!/usr/bin/env bash
printf 'argc=%s\n' "$#"
i=0
for a in "$@"; do
	i=$((i + 1))
	printf 'arg%d=%s\n' "$i" "$a"
done
conf=""
prev=""
for a in "$@"; do
	if [ "$prev" = "run" ]; then conf="$a"; fi
	prev="$a"
done
printf 'conf=%s\n' "$conf"
node -e '
const fs = require("node:fs");
const c = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
const base = JSON.parse(fs.readFileSync("stryker.conf.json", "utf8"));
const expected = { ...base, thresholds: { ...base.thresholds, break: 100 } };
const b = c.thresholds || {};
console.log("exactMatch=" + (JSON.stringify(c) === JSON.stringify(expected)));
console.log("break=" + b.break);
console.log("baseBreak=" + (base.thresholds || {}).break);
console.log("derivedJson=" + JSON.stringify(c));
' "$conf"
if [ -n "${FAKE_STARTED:-}" ]; then : >"$FAKE_STARTED"; fi
exit "${FAKE_EXIT:-0}"
EOF
chmod +x "$WORK/inspect-stryker"

check_derived_output() {
	local out="$1" conf="$2" i=0
	case "$out" in
	*'exactMatch=true'*) pass "derived JSON equals source plus only thresholds.break=100" ;;
	*) fail "derived JSON differs from the source in more than break" "got: $out" ;;
	esac
	case "$out" in
	*'break=100'*) pass "thresholds.break is 100" ;;
	*) fail "derived config does not set break 100" "got: $out" ;;
	esac
	case "$out" in
	*'baseBreak=null'*) pass "source config still has break null" ;;
	*) fail "source config was modified" "got: $out" ;;
	esac
	printf '%s\n' "$out" | grep -Fxq 'argc=5' && pass "exactly five arguments reach stryker" || fail "argument count is not 5" "got: $out"
	for expected in run "$conf" --mutate extensions/x.ts:2-2 --force; do
		i=$((i + 1))
		printf '%s\n' "$out" | grep -Fxq "arg$i=$expected" || fail "argv[$i] is not $expected" "got: $out"
	done
	[ "$i" -eq 5 ] && pass "the full argument vector matches, with one config argument" || fail "argument vector mismatch" "got: $out"
}

check_no_temp_conf() {
	local repo="$1"
	if find "$repo/agent" -maxdepth 1 -name '.stryker-changed.*.conf.json' | grep -q .; then
		fail "temporary stryker config was left behind"
	else
		pass "temporary stryker config was removed"
	fi
}

case_start "a changed-run via STRYKER_BIN uses a derived break-100 config and keeps the exit status"
REPO="$(make_break_repo a)"
before="$(sha256sum "$REPO/agent/stryker.conf.json" | cut -d' ' -f1)"
OUT="$(FAKE_EXIT=7 STRYKER_BIN="$WORK/inspect-stryker" "$REPO/scripts/mutate-changed.sh" --base HEAD~1 2>"$WORK/err")"
STATUS=$?
[ "$STATUS" -eq 7 ] && pass "the real stryker exit status 7 is passed through" || fail "exit status was masked: got $STATUS" "$OUT"
conf_path="$(printf '%s\n' "$OUT" | sed -n 's/^conf=//p')"
case "$conf_path" in
"$REPO"/agent/.stryker-changed.*.conf.json) pass "the derived config lives in agent/ under a unique temp name" ;;
*) fail "derived config is not a unique agent/ temp file" "got: $conf_path" ;;
esac
check_derived_output "$OUT" "$conf_path"
after="$(sha256sum "$REPO/agent/stryker.conf.json" | cut -d' ' -f1)"
[ "$before" = "$after" ] && pass "source config bytes are untouched" || fail "source config changed"
check_no_temp_conf "$REPO"

case_start "two runs derive different unique temp config names"
REPO="$(make_break_repo u)"
out1="$(STRYKER_BIN="$WORK/inspect-stryker" "$REPO/scripts/mutate-changed.sh" --base HEAD~1 2>"$WORK/err")"
conf1="$(printf '%s\n' "$out1" | sed -n 's/^conf=//p')"
out2="$(STRYKER_BIN="$WORK/inspect-stryker" "$REPO/scripts/mutate-changed.sh" --base HEAD~1 2>"$WORK/err")"
conf2="$(printf '%s\n' "$out2" | sed -n 's/^conf=//p')"
case "$conf1" in "$REPO"/agent/.stryker-changed.*.conf.json) ;; *) fail "first temp name is not unique-patterned" "got: $conf1" ;; esac
case "$conf2" in "$REPO"/agent/.stryker-changed.*.conf.json) ;; *) fail "second temp name is not unique-patterned" "got: $conf2" ;; esac
[ -n "$conf1" ] && [ -n "$conf2" ] && [ "$conf1" != "$conf2" ] && pass "the two names are different: $(basename "$conf1") vs $(basename "$conf2")" || fail "temp config name was reused" "$conf1 | $conf2"
check_no_temp_conf "$REPO"

case_start "the local node_modules stryker runner gets the same break-100 config"
REPO="$(make_break_repo b)"
mkdir -p "$REPO/agent/node_modules/.bin"
cp "$WORK/inspect-stryker" "$REPO/agent/node_modules/.bin/stryker"
chmod +x "$REPO/agent/node_modules/.bin/stryker"
OUT="$(env -u STRYKER_BIN "$REPO/scripts/mutate-changed.sh" --base HEAD~1 2>"$WORK/err")"
STATUS=$?
[ "$STATUS" -eq 0 ] && pass "clean run exits 0" || fail "expected exit 0, got $STATUS" "$OUT"
conf_path="$(printf '%s\n' "$OUT" | sed -n 's/^conf=//p')"
check_derived_output "$OUT" "$conf_path"
check_no_temp_conf "$REPO"

case_start "the npx stryker runner gets the same break-100 config"
REPO="$(make_break_repo c)"
mkdir -p "$WORK/npxbin"
cat >"$WORK/npxbin/npx" <<EOF
#!/usr/bin/env bash
[ "\$1" = "stryker" ] || { printf 'npx expected stryker, got %s\n' "\$*" >&2; exit 97; }
shift
exec "$WORK/inspect-stryker" "\$@"
EOF
chmod +x "$WORK/npxbin/npx"
OUT="$(env -u STRYKER_BIN PATH="$WORK/npxbin:$PATH" "$REPO/scripts/mutate-changed.sh" --base HEAD~1 2>"$WORK/err")"
STATUS=$?
[ "$STATUS" -eq 0 ] && pass "clean npx run exits 0" || fail "expected exit 0, got $STATUS" "$OUT"
conf_path="$(printf '%s\n' "$OUT" | sed -n 's/^conf=//p')"
check_derived_output "$OUT" "$conf_path"
check_no_temp_conf "$REPO"

case_start "list-only, capped list and empty selection never derive or start stryker"
REPO="$(make_break_repo d)"
before="$(sha256sum "$REPO/agent/stryker.conf.json" | cut -d' ' -f1)"
OUT="$(FAKE_STARTED="$WORK/never-started" STRYKER_BIN="$WORK/inspect-stryker" "$REPO/scripts/mutate-changed.sh" --base HEAD~1 --list-only 2>"$WORK/err")"
STATUS=$?
[ "$STATUS" -eq 0 ] && [ "$OUT" = "extensions/x.ts:2-2" ] && pass "list-only prints the range" || fail "list-only changed" "status=$STATUS out=$OUT"
[ ! -e "$WORK/never-started" ] && pass "list-only did not start stryker" || fail "list-only started stryker"
printf '{"file":"extensions/x.ts","line":2,"column":1,"mutatorName":"StringLiteral","replacement":"``"}\n' >"$WORK/break-mutants.jsonl"
OUT="$(FAKE_STARTED="$WORK/never-started" STRYKER_BIN="$WORK/inspect-stryker" "$REPO/scripts/mutate-changed.sh" --base HEAD~1 --cap 1 --list-only --mutants-file "$WORK/break-mutants.jsonl" 2>"$WORK/err")"
STATUS=$?
ERR="$(cat "$WORK/err")"
[ "$STATUS" -eq 0 ] && [ "$OUT" = "extensions/x.ts:2-2" ] && pass "capped list exits 0 and prints the capped range" || fail "capped list failed" "status=$STATUS out=$OUT err=$ERR"
case "$ERR" in
*"mutation: 1 of 1 mutants on changed lines"*) pass "capped list prints its budget line" ;;
*) fail "capped list did not print its budget line" "$ERR" ;;
esac
[ ! -e "$WORK/never-started" ] && pass "capped list did not start stryker" || fail "capped list started stryker"
: >"$WORK/no-mutants.jsonl"
OUT="$(FAKE_STARTED="$WORK/never-started" STRYKER_BIN="$WORK/inspect-stryker" "$REPO/scripts/mutate-changed.sh" --base HEAD~1 --cap 1 --list-only --mutants-file "$WORK/no-mutants.jsonl" 2>"$WORK/err")"
STATUS=$?
[ "$STATUS" -eq 0 ] && [ -z "$OUT" ] && pass "capped list with no mutants exits 0 silently" || fail "capped empty list changed" "status=$STATUS out=$OUT"
printf 'diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -1,0 +2 @@\n+hello\n' >"$WORK/empty.patch"
OUT="$(FAKE_STARTED="$WORK/never-started" STRYKER_BIN="$WORK/inspect-stryker" "$REPO/scripts/mutate-changed.sh" --patch-file "$WORK/empty.patch" 2>"$WORK/err")"
STATUS=$?
[ "$STATUS" -ne 0 ] && pass "empty selection still refuses loudly" || fail "empty selection unexpectedly succeeded"
[ ! -e "$WORK/never-started" ] && pass "empty selection did not start stryker" || fail "empty selection started stryker"
check_no_temp_conf "$REPO"
[ "$before" = "$(sha256sum "$REPO/agent/stryker.conf.json" | cut -d' ' -f1)" ] && pass "source config stayed untouched" || fail "source config changed"

case_start "list-only, capped list and empty selection succeed without a source config"
REPO="$(make_break_repo g)"
rm -f "$REPO/agent/stryker.conf.json"
OUT="$(FAKE_STARTED="$WORK/never-started" STRYKER_BIN="$WORK/inspect-stryker" "$REPO/scripts/mutate-changed.sh" --base HEAD~1 --list-only 2>"$WORK/err")"
STATUS=$?
[ "$STATUS" -eq 0 ] && [ "$OUT" = "extensions/x.ts:2-2" ] && pass "list-only works without a source config, so it never derives one" || fail "list-only tried the config" "status=$STATUS out=$OUT"
OUT="$(FAKE_STARTED="$WORK/never-started" STRYKER_BIN="$WORK/inspect-stryker" "$REPO/scripts/mutate-changed.sh" --base HEAD~1 --cap 1 --list-only --mutants-file "$WORK/break-mutants.jsonl" 2>"$WORK/err")"
STATUS=$?
[ "$STATUS" -eq 0 ] && [ "$OUT" = "extensions/x.ts:2-2" ] && pass "capped list works without a source config" || fail "capped list tried the config" "status=$STATUS out=$OUT"
OUT="$(FAKE_STARTED="$WORK/never-started" STRYKER_BIN="$WORK/inspect-stryker" "$REPO/scripts/mutate-changed.sh" --patch-file "$WORK/empty.patch" 2>"$WORK/err")"
STATUS=$?
ERR="$(cat "$WORK/err")"
[ "$STATUS" -ne 0 ] && pass "empty selection still refuses" || fail "empty selection succeeded"
case "$ERR" in
*"no added line in a mutable file"*) pass "empty refusal is the range refusal, not a config error" ;;
*) fail "empty selection reached config derivation" "$ERR" ;;
esac
[ ! -e "$WORK/never-started" ] && pass "no runner started without a source config" || fail "runner started"
check_no_temp_conf "$REPO"
find "$REPO/agent" -maxdepth 1 -name '.stryker-changed.*' | grep -q . && fail "a temp config path was created" || pass "no temp config was created on non-run paths"

case_start "a malformed source config stops the run with no fallback and no leftover"
REPO="$(make_break_repo e)"
printf '{not json\n' >"$REPO/agent/stryker.conf.json"
before="$(sha256sum "$REPO/agent/stryker.conf.json" | cut -d' ' -f1)"
OUT="$(FAKE_STARTED="$WORK/never-started" STRYKER_BIN="$WORK/inspect-stryker" "$REPO/scripts/mutate-changed.sh" --base HEAD~1 2>"$WORK/err")"
STATUS=$?
[ "$STATUS" -ne 0 ] && pass "config error exits nonzero: $STATUS" || fail "config error fell through with 0" "$OUT"
[ ! -e "$WORK/never-started" ] && pass "stryker was not started, so there is no fallback" || fail "stryker ran with a broken config"
case "$(cat "$WORK/err")" in
*"could not derive the break-100 config"*) pass "error names the failed derivation" ;;
*) fail "error does not name the config failure" "$(cat "$WORK/err")" ;;
esac
check_no_temp_conf "$REPO"
[ "$before" = "$(sha256sum "$REPO/agent/stryker.conf.json" | cut -d' ' -f1)" ] && pass "broken source config was not rewritten" || fail "broken source config changed"

case_start "INT and TERM stop the runner and wait before cleanup and exit"
REPO="$(make_break_repo f)"
cat >"$WORK/slow-stryker" <<'EOF'
#!/usr/bin/env bash
trap 'sleep 0.3; exit 0' INT
trap 'sleep 0.3; exit 0' TERM
printf '%s\n' "$$" >"$SLOW_PIDFILE"
while :; do sleep 0.05; done
EOF
chmod +x "$WORK/slow-stryker"
for spec in "INT 130" "TERM 143"; do
	set -- $spec
	sig="$1"
	code="$2"
	rm -f "$WORK/slow.pid"
	( trap - INT QUIT TERM; exec env SLOW_PIDFILE="$WORK/slow.pid" STRYKER_BIN="$WORK/slow-stryker" "$REPO/scripts/mutate-changed.sh" --base HEAD~1 ) >"$WORK/out" 2>"$WORK/err" &
	pid=$!
	i=0
	while [ ! -f "$WORK/slow.pid" ] && [ "$i" -lt 100 ]; do sleep 0.05; i=$((i + 1)); done
	if [ ! -f "$WORK/slow.pid" ]; then
		fail "$sig: stryker never started"
		continue
	fi
	runner_pid="$(cat "$WORK/slow.pid")"
	kill -"$sig" "$pid"
	sleep 0.1
	if kill -0 "$runner_pid" 2>/dev/null; then pass "$sig: runner is still alive while its handler finishes"; else fail "$sig: runner died before the delay" ; fi
	if find "$REPO/agent" -maxdepth 1 -name '.stryker-changed.*.conf.json' | grep -q .; then pass "$sig: temp config is kept while the runner is alive"; else fail "$sig: temp config was removed before runner exit" ; fi
	wait "$pid"
	STATUS=$?
	[ "$STATUS" -eq "$code" ] && pass "$sig: wrapper exits $code" || fail "$sig: expected $code, got $STATUS" "$(cat "$WORK/err")"
	if kill -0 "$runner_pid" 2>/dev/null; then fail "$sig: runner is still running after wrapper exit" ; else pass "$sig: runner is stopped before wrapper exits" ; fi
	check_no_temp_conf "$REPO"
done

# ---------------------------------------------------- the mutant test scope ---
# The per-mutant test command runs the suites bin/test-changed selects for the
# diff, handed to agent/stryker.conf.json as STRYKER_TEST_FILES. Empty means the
# full glob: nothing is ever silently skipped.
make_scope_repo() {
	local repo="$WORK/scope-repo-$1"
	rm -rf -- "$repo"
	mkdir -p "$repo/scripts" "$repo/bin" "$repo/agent/extensions"
	cp "$SCRIPT" "$repo/scripts/mutate-changed.sh"
	chmod +x "$repo/scripts/mutate-changed.sh"
	printf '{"thresholds":{"high":80,"low":60,"break":null}}\n' >"$repo/agent/stryker.conf.json"
	(
		cd "$repo" || exit 1
		git init -q
		git config user.email t@example.test
		git config user.name test
		printf 'const a = 1;\n' >agent/extensions/x.ts
		git add -A
		git commit -qm base
		printf 'const a = 1;\nconst b = 2;\n' >agent/extensions/x.ts
		git add -A
		git commit -qm next
	)
	printf '%s' "$repo"
}

case_start "the test scope lists only the selected node extension suites"
REPO="$(make_scope_repo a)"
cat >"$REPO/bin/test-changed" <<'EOF'
#!/usr/bin/env bash
printf '{"ran":["agent/extensions/__tests__/one.test.ts","agent/extensions/__tests__/two.test.ts","scripts/tests/t.sh"],"skipped":[],"unmapped":[],"seconds":0}\n'
EOF
chmod +x "$REPO/bin/test-changed"
OUT="$("$REPO/scripts/mutate-changed.sh" --base HEAD~1 --list-tests 2>/dev/null)"
if [ "$OUT" = "extensions/__tests__/one.test.ts extensions/__tests__/two.test.ts" ]; then
	pass "only node extension suites are listed"
else
	fail "unexpected scope list" "got: $OUT"
fi

case_start "an unmapped changed path keeps the full glob (no scope)"
REPO="$(make_scope_repo b)"
cat >"$REPO/bin/test-changed" <<'EOF'
#!/usr/bin/env bash
printf '{"ran":["agent/extensions/__tests__/one.test.ts"],"skipped":[],"unmapped":["agent/extensions/x.ts"],"seconds":0}\n'
EOF
chmod +x "$REPO/bin/test-changed"
OUT="$("$REPO/scripts/mutate-changed.sh" --base HEAD~1 --list-tests 2>/dev/null)"
[ -z "$OUT" ] && pass "unmapped paths produce no scope line" || fail "unmapped paths still scoped" "got: $OUT"

case_start "a failing bin/test-changed or a missing one keeps the full glob"
REPO="$(make_scope_repo c)"
cat >"$REPO/bin/test-changed" <<'EOF'
#!/usr/bin/env bash
exit 1
EOF
chmod +x "$REPO/bin/test-changed"
OUT="$("$REPO/scripts/mutate-changed.sh" --base HEAD~1 --list-tests 2>/dev/null)"
[ -z "$OUT" ] && pass "a failing test-changed leaves the scope empty" || fail "scope leaked from a failing tool" "got: $OUT"
rm -f "$REPO/bin/test-changed"
OUT="$("$REPO/scripts/mutate-changed.sh" --base HEAD~1 --list-tests 2>/dev/null)"
[ -z "$OUT" ] && pass "a missing test-changed leaves the scope empty" || fail "scope leaked without the tool" "got: $OUT"

case_start "no extension suite selected keeps the full glob"
REPO="$(make_scope_repo d)"
cat >"$REPO/bin/test-changed" <<'EOF'
#!/usr/bin/env bash
printf '{"ran":["scripts/tests/t.sh"],"skipped":[],"unmapped":[],"seconds":0}\n'
EOF
chmod +x "$REPO/bin/test-changed"
OUT="$("$REPO/scripts/mutate-changed.sh" --base HEAD~1 --list-tests 2>/dev/null)"
[ -z "$OUT" ] && pass "shell-only selection produces no STRYKER_TEST_FILES" || fail "shell tests leaked into the node scope" "got: $OUT"

case_start "a patch-file run never scopes from the git tree"
REPO="$(make_scope_repo e)"
cat >"$REPO/bin/test-changed" <<'EOF'
#!/usr/bin/env bash
printf '{"ran":["agent/extensions/__tests__/one.test.ts"],"skipped":[],"unmapped":[],"seconds":0}\n'
EOF
chmod +x "$REPO/bin/test-changed"
printf 'diff --git a/agent/extensions/x.ts b/agent/extensions/x.ts\n--- a/agent/extensions/x.ts\n+++ b/agent/extensions/x.ts\n@@ -1,0 +2 @@\n+const b = 2;\n' >"$WORK/scope.patch"
OUT="$("$REPO/scripts/mutate-changed.sh" --patch-file "$WORK/scope.patch" --list-tests 2>/dev/null)"
[ -z "$OUT" ] && pass "patch-file runs keep the full glob" || fail "patch-file run was scoped" "got: $OUT"

case_start "a real run exports the scope to stryker and prints the files"
REPO="$(make_scope_repo f)"
cat >"$REPO/bin/test-changed" <<'EOF'
#!/usr/bin/env bash
printf '{"ran":["agent/extensions/__tests__/one.test.ts","agent/extensions/__tests__/two.test.ts"],"skipped":[],"unmapped":[],"seconds":0}\n'
EOF
chmod +x "$REPO/bin/test-changed"
cat >"$WORK/scope-stryker" <<'EOF'
#!/usr/bin/env bash
printf 'scope=%s\n' "${STRYKER_TEST_FILES:-unset}"
printf 'args=%s\n' "$*"
EOF
chmod +x "$WORK/scope-stryker"
OUT="$(STRYKER_BIN="$WORK/scope-stryker" "$REPO/scripts/mutate-changed.sh" --base HEAD~1 2>"$WORK/err")"
ERR="$(cat "$WORK/err")"
case "$OUT" in
*"scope=extensions/__tests__/one.test.ts extensions/__tests__/two.test.ts"*) pass "STRYKER_TEST_FILES is exported to stryker" ;;
*) fail "stryker did not receive the scope" "got: $OUT" ;;
esac
case "$OUT" in
*"mutant tests scoped to 2 file(s)"*) pass "the scope is printed, not silent" ;;
*) fail "the run did not print the scope" "stdout: $OUT" ;;
esac

printf '\n== mutate-changed: %d case(s), %d ok, %d failed\n' \
	"$CASE_N" "$PASS_N" "$FAIL_N"
[ "$FAIL_N" -eq 0 ]
