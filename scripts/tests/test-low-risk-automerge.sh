#!/usr/bin/env bash
# Tests for the low-risk auto-merge rule: a `Review tier: Low` pull request may merge
# without the user's yes only when all checks are green, GitHub says MERGEABLE and every
# prose-review finding is answered. Medium/High need the user; an unknown tier, a
# pending or red check, a missing MERGEABLE, an open finding and a `gh` that cannot
# answer all fail closed.
#
# These are integration cases through the real extension and a stand-in `gh` on PATH:
# agent/extensions/merge-guard.ts is loaded by node, its default handler is fired with a
# `gh pr merge 4` bash tool call, and the real `defaultGhRun` runs the fake `gh`. The
# offline unit cases live in agent/extensions/__tests__/merge-guard.test.ts.
#
# No network, no model: a temp PATH, temp fixture JSON and a temp cwd outside a repository.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
GUARD="$ROOT/agent/extensions/merge-guard.ts"
AGENTS="$ROOT/agent/AGENTS.md"
[ -f "$GUARD" ] || {
	printf 'FATAL: %s is missing\n' "$GUARD" >&2
	exit 1
}
command -v node >/dev/null 2>&1 || {
	printf 'FATAL: node is not on PATH\n' >&2
	exit 1
}

WORK="$(mktemp -d)"
trap 'rm -rf -- "$WORK"' EXIT

mkdir -p "$WORK/bin" "$WORK/repo" "$WORK/root"
export PI_BOSS_ROOT="$WORK/root"
export PI_MASTER_ROOT=""
export PI_HOME=""
unset PI_SPACE_SLUG
export CASE_CWD="$WORK/repo"
export GH_FIXTURE="$WORK/view.json"
export PATH="$WORK/bin:$PATH"
export REPO_ROOT="$ROOT"

# The stand-in gh: prints the fixture for every call, or fails when GH_FAIL=1.
cat >"$WORK/bin/gh" <<'SH'
#!/bin/sh
if [ "${GH_FAIL:-0}" = 1 ]; then
	printf 'gh: simulated failure\n' >&2
	exit 1
fi
cat "$GH_FIXTURE"
SH
chmod +x "$WORK/bin/gh"

# The driver: loads the extension, fires one bash tool_call for `gh pr merge 4`, prints
# three lines the assertions read: blocked flag, notice, reason.
cat >"$WORK/driver.mjs" <<'JS'
import { pathToFileURL } from "node:url";
const root = process.env.REPO_ROOT;
await import(pathToFileURL(`${root}/agent/extensions/__tests__/helpers/hooks.ts`).href);
const { createFakePi, createFakeCtx } = await import(
	pathToFileURL(`${root}/agent/extensions/__tests__/helpers/fake-pi.ts`).href
);
const mod = await import(pathToFileURL(`${root}/agent/extensions/merge-guard.ts`).href);
const fake = createFakePi();
mod.default(fake.pi);
const { ctx, notices } = createFakeCtx({ cwd: process.env.CASE_CWD });
const command = process.argv[2] ?? "gh pr merge 4 --squash";
const [result] = await fake.emit("tool_call", { toolName: "bash", input: { command } }, ctx);
const last = notices.at(-1) ?? {};
console.log(`blocked=${result?.block ? 1 : 0}`);
console.log(`notice=${last.message ?? ""}`);
console.log(`reason=${String(result?.reason ?? "").replace(/\n/g, " ")}`);
JS

PASS_N=0
FAIL_N=0
CASE_N=0
CASE=""
BLOCKED=""
NOTICE=""
REASON=""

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
	export GH_FAIL=0
	BLOCKED=""
	NOTICE=""
	REASON=""
}

# view <body> [check] [mergeable] [comments-json] — write the gh pr view fixture.
view() {
	printf '%s' "$1" | node -e '
		const fs = require("fs");
		const [body, check, mergeable, comments] = process.argv.slice(1);
		fs.writeFileSync(process.env.GH_FIXTURE, JSON.stringify({
			body,
			mergeable: mergeable || "MERGEABLE",
			reviewDecision: null,
			statusCheckRollup: check ? [check === "pending"
				? { __typename: "CheckRun", name: "suites", status: "IN_PROGRESS", conclusion: null }
				: check === "red"
					? { __typename: "CheckRun", name: "lint", status: "COMPLETED", conclusion: "FAILURE" }
					: { __typename: "CheckRun", name: "pr-tier", status: "COMPLETED", conclusion: "SUCCESS" }] : [],
			comments: comments ? JSON.parse(comments) : [],
		}));
	' "$@"
}

# merge — fire the handler; BLOCKED/NOTICE/REASON are filled in.
merge() {
	local out
	out="$(node "$WORK/driver.mjs" "${1:-gh pr merge 4 --squash}")" || {
		FAIL_N=$((FAIL_N + 1))
		printf 'FAIL %s: the driver crashed\n' "$CASE"
		return
	}
	BLOCKED="$(printf '%s\n' "$out" | sed -n 's/^blocked=//p')"
	NOTICE="$(printf '%s\n' "$out" | sed -n 's/^notice=//p')"
	REASON="$(printf '%s\n' "$out" | sed -n 's/^reason=//p')"
}
expect_blocked() {
	if [ "$BLOCKED" = 1 ] && printf '%s' "$REASON" | grep -qF -- "$1"; then
		pass "blocked, reason says: $1"
	else
		fail "expected a block mentioning '$1'" "blocked=$BLOCKED notice=$NOTICE reason=$REASON"
	fi
}
expect_allowed() {
	if [ "$BLOCKED" = 0 ] && printf '%s' "$NOTICE" | grep -qF -- "low-risk, green, mergeable and no open finding"; then
		pass "merged without asking"
	else
		fail 'expected the low-risk merge to pass' "blocked=$BLOCKED notice=$NOTICE reason=$REASON"
	fi
}

LOW='Mission: a docs-only change.
Review tier: Low'

# --- allowed low-risk case ----------------------------------------------------------------
case_start 'Low tier, all green, MERGEABLE, no prose finding is merged'
view "$LOW" green MERGEABLE '[]'
merge
expect_allowed

# --- blocked cases ------------------------------------------------------------------------
case_start 'Low tier with an open prose-review finding is blocked'
view "$LOW" green MERGEABLE '[{"author":{"login":"github-actions[bot]"},"body":"<!-- prose-review -->\n\n1. **too long** — agent/AGENTS.md:23 says it twice","createdAt":"2026-12-24T00:00:01Z"}]'
merge
expect_blocked 'open finding'

case_start 'an answered prose-review finding clears the Low merge'
view "$LOW" green MERGEABLE '[{"author":{"login":"github-actions[bot]"},"body":"<!-- prose-review -->\n\n1. **too long** — agent/AGENTS.md:23 says it twice","createdAt":"2026-12-24T00:00:01Z"},{"author":{"login":"mark"},"body":"finding 1 fixed: agent/AGENTS.md:23 now says it once","createdAt":"2026-12-24T00:00:05Z"}]'
merge
expect_allowed

case_start 'a pending check blocks a Low tier merge'
view "$LOW" pending MERGEABLE '[]'
merge
expect_blocked 'pending'

case_start 'a red check blocks a Low tier merge'
view "$LOW" red MERGEABLE '[]'
merge
expect_blocked 'not green'

case_start 'a mergeable conflict blocks a Low tier merge'
view "$LOW" green CONFLICTING '[]'
merge
expect_blocked 'CONFLICTING rather than MERGEABLE'

case_start 'Medium tier needs the user and is blocked'
printf 'Mission: code change.\nReview tier: Medium' | node -e 'require("fs").writeFileSync(process.env.GH_FIXTURE, JSON.stringify({body: require("fs").readFileSync(0,"utf8"), mergeable:"MERGEABLE", reviewDecision:null, statusCheckRollup:[{__typename:"CheckRun",name:"pr-tier",status:"COMPLETED",conclusion:"SUCCESS"}], comments:[]}))'
merge
expect_blocked "explicit permission"

case_start 'High tier is never auto-merged'
printf 'Mission: guard change.\nReview tier: High' | node -e 'require("fs").writeFileSync(process.env.GH_FIXTURE, JSON.stringify({body: require("fs").readFileSync(0,"utf8"), mergeable:"MERGEABLE", reviewDecision:null, statusCheckRollup:[{__typename:"CheckRun",name:"pr-tier",status:"COMPLETED",conclusion:"SUCCESS"}], comments:[]}))'
merge
expect_blocked 'never auto-merged'

case_start 'an unknown tier fails closed'
printf 'Mission: no tier line.' | node -e 'require("fs").writeFileSync(process.env.GH_FIXTURE, JSON.stringify({body: require("fs").readFileSync(0,"utf8"), mergeable:"MERGEABLE", reviewDecision:null, statusCheckRollup:[{__typename:"CheckRun",name:"pr-tier",status:"COMPLETED",conclusion:"SUCCESS"}], comments:[]}))'
merge
expect_blocked 'states no review tier'

case_start 'a gh that cannot answer fails closed'
view "$LOW" green MERGEABLE '[]'
export GH_FAIL=1
merge
expect_blocked 'could not read the review tier and gates'

# --- the AGENTS.md rule and its docs budget -----------------------------------------------
case_start 'AGENTS.md states the Low exception and keeps Medium/High on the user'
if grep -qF 'Review tier: Low' "$AGENTS" &&
	grep -qF 'High is never auto-merged' "$AGENTS" &&
	grep -qF 'Medium/High need a yes' "$AGENTS"; then
	pass 'the permission rule names the Low exception and keeps Medium/High'
else
	fail 'AGENTS.md does not carry the low-risk exception rule'
fi
bytes="$(wc -c <"$AGENTS" | tr -d ' ')"
if [ "$bytes" -le 3840 ]; then
	pass "AGENTS.md is $bytes bytes, within the 3840-byte budget"
else
	fail "AGENTS.md is $bytes bytes, over the 3840-byte budget"
fi

printf '\n== test-low-risk-automerge: %d case(s), %d ok, %d failed\n' "$CASE_N" "$PASS_N" "$FAIL_N"
[ "$FAIL_N" -eq 0 ]
