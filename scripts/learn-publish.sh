#!/usr/bin/env bash
# ============================================================================
# learn-publish.sh — the learner's last step, as a verdict instead of a hope.
#
# Radar basis: #11 feedback flywheel (Trial), #18 self-improving harness
# (Trial), #42 human-in-the-loop theater (Caution).
#
# Why this exists: `agent/prompts/learn.md` ends with "publish, then close
# yourself" — prose, obeyed by nobody. By 2026-11-15 three `learn/*` branches
# existed (`learn/learn-20-27`, `learn/learn-10-07`, …) with one commit each and
# zero pull requests ever opened for any of them (`gh pr list --head
# learn/… --state all` → empty, while every other branch on the repo has one).
# The fix a learner wrote for the stale `/suggest` note sat unlanded on
# `learn/learn-10-07` while the same note started a fourth learner session. A
# branch nobody pushed is a turn spent and a lesson learned by nobody (#36).
#
# Why it hands off instead of pushing: the learner runs sandboxed, and the
# sandbox has no git credentials and no `gh` login (`gh auth status` → hosts.yml
# missing), so a push from there cannot succeed — which is exactly what the old
# version asked `pi-bare` to do, and then recorded the network failure as "the
# agent did not open a PR". The hand-off is now a pi agent space
# (`scripts/agent-pane.sh spawn <slug>-pr`) started in this checkout,
# where `gh` and the ssh key live: that agent pushes, opens the PR, appends the
# publish-log row and closes its own space. The learner closes its own space
# after the hand-off and never needs host access.
#
# The rule this file enforces: publication is not "hand the branch to an agent",
# it is "a pull request for that head exists" — and when this machine cannot ask
# GitHub, the script says so (exit 2) instead of claiming there is no PR.
#
# The second rule: a source change carries its own test. The PR gate mutates
# exactly the lines the diff adds and breaks at 100 (CI run 44377745621 on PR 159:
# 16 mutants on the added lines, 5 survived, score 68.75), so a source line with
# no test is a red build waiting for the reviewer — and the fix was a second
# worker writing the tests the first one skipped. A branch that changes a source
# file and adds no test is refused here, before a space is spawned. The escape
# hatch is the one docs/mutation-survivors.md uses for a survivor: `**No test:**`
# in the proposal with a named domain and a count (`2,431 cases, 0 differing`).
#
# Why it waits: "no PR" is only true once the agent has had time to push and
# open one, and the version before this one asked GitHub the instant the space
# was spawned. Every publish therefore recorded a failure it did not deserve —
# `agent/proposals/publish-log.jsonl`, 2026-11-18: four slugs, four
# "no PR after … was spawned" rows, each followed 12-16 s later by the row that
# named the PR number (the PRs are 126, 132, 135 and 144). A learner reads exit 1
# as "it never landed" and, because `agent/prompts/learn.md` says so, writes that
# line into its proposal. The verdict is asked again over a bounded window
# instead of once, and only the window's own expiry is recorded.
#
# Why the body is built here: the spec used to hand the agent a one-line literal,
# `--body 'Tier: Medium. Proposal: …'`, and `scripts/pr-gate.sh` rejects that
# three ways — no `Review tier:` line, no `Mission:` line, and no `Test change:`
# reason when a test moves with its source. So every learner PR opened with a red
# `pr-tier` (34 runs across 31 branches), and a reviewer had to ask for the body
# that the gate already knew was wrong (blips 17, 42: a gate that runs minutes
# after the author could have run it in seconds is theater). The body is a file
# now, built from the proposal, and the gate reads it before any space is
# spawned: red here costs a second, not a CI round trip.
#
# Usage:
#   scripts/learn-publish.sh <slug> --proposal FILE [--tier T]
#       spawn the pi agent space, then verify. Exit 0 = PR exists,
#       1 = no PR (and the row is appended here), 2 = gh could not be asked.
#   scripts/learn-publish.sh <slug> --check
#       verify only, spawn nothing. Exit 0 = PR exists, 1 = none, 2 = gh
#       could not be asked (read-only: no spawn, no log row).
#   scripts/learn-publish.sh <slug> --dry-run
#       print the spec the publishing agent would get; spawn nothing.
#   scripts/learn-publish.sh --drain N
#       walk the oldest N publish requests in agent/proposals/queue/, one at a
#       time, printing the verdict per file. Sequential on purpose: two
#       publishing agents at once is two PRs nobody asked for. A file that
#       published is moved out of the queue; one that failed stays, for the
#       host broker to retry after its window.
#
# Options:
#   --repo DIR     checkout holding the branch (default $LEARN_PUBLISH_ROOT or
#                  ~/.pi). The queue, the proposals, the publish log and the pane
#                  script stay in the workspace: a project learner's branch is in
#                  its project, the harness's bookkeeping is here.
#   --pane SCRIPT  agent-pane.sh (default $LEARN_PUBLISH_PANE or
#                  $LEARN_PUBLISH_HOME/scripts/agent-pane.sh); tests stub it
#   --pane-cwd DIR where the publishing agent starts (default
#                  $LEARN_PUBLISH_CWD or the repo above)
#   --gh CMD       gh command (default $LEARN_PUBLISH_GH or gh); tests stub it
#   --tier T       review tier, read from the proposal when omitted
#
# Environment:
#   LEARN_PUBLISH_WAIT  seconds to keep asking for the PR after a space is
#                       spawned (default 180). 0 asks once and gives up, which
#                       is what this script used to do unconditionally.
#   LEARN_PUBLISH_POLL  seconds between those asks (default 5)
#
# This script never pushes, never opens a PR and never merges: it starts the
# agent that may, then holds it to the PR.
# ============================================================================
set -uo pipefail

REPO="${LEARN_PUBLISH_ROOT:-$HOME/.pi}"
# Where the harness's own side of a publish lives: the pane script, the proposals, the PR body
# files, the publish log and the queue. That is the workspace, and it is NOT the repo the
# branch lives in: a project learner's branch is in its project, while its proposal, its queue
# file and the agent that publishes it all belong to this checkout. `--repo` moves the first;
# this one does not move.
HOME_REPO="${LEARN_PUBLISH_HOME:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
# The publishing agent starts in the checkout whose gh and ssh credentials it uses. A project
# learner's branch is pushed from the project, so the pane starts there; the pane script itself
# is the harness's, wherever the branch lives.
CWD="${LEARN_PUBLISH_CWD:-$REPO}"
PANE="${LEARN_PUBLISH_PANE:-$HOME_REPO/scripts/agent-pane.sh}"
GH_CMD="${LEARN_PUBLISH_GH:-gh}"
PROPOSAL=""
TIER=""
MODE="run"
SLUG=""
DRAIN=""
WAIT="${LEARN_PUBLISH_WAIT:-180}"
POLL="${LEARN_PUBLISH_POLL:-5}"

die() { echo "learn-publish: $*" >&2; exit 2; }

# A sandboxed caller never publishes. It cannot see herdr-app, and a learner that
# reaches for this script instead of asking the host is the hand-off this refuses:
# the host's broker is the only caller. PI_SANDBOX_MODE is set by
# sandbox/pi-sandbox.sh, so "am I contained?" has one honest answer.
if [ -n "${PI_SANDBOX_MODE:-}" ]; then
	die "this shell is sandboxed ($PI_SANDBOX_MODE) — do not run this script here; write {\"slug\":\"<slug>\",\"branch\":\"learn/<slug>\",\"reason\":\"<one line>\",\"cwd\":\"<the checkout holding the branch>\"} to ${LEARN_PUBLISH_HOME:-$HOME/.pi}/agent/proposals/queue/<slug>.publish.json and the host's self-learn broker runs it"
fi

while [ $# -gt 0 ]; do
	case "$1" in
		--repo) [ $# -ge 2 ] || die "--repo needs a value"; REPO="$2"; shift 2 ;;
		--pane) [ $# -ge 2 ] || die "--pane needs a value"; PANE="$2"; shift 2 ;;
		--pane-cwd) [ $# -ge 2 ] || die "--pane-cwd needs a value"; CWD="$2"; shift 2 ;;
		--gh) [ $# -ge 2 ] || die "--gh needs a value"; GH_CMD="$2"; shift 2 ;;
		--proposal) [ $# -ge 2 ] || die "--proposal needs a value"; PROPOSAL="$2"; shift 2 ;;
		--tier) [ $# -ge 2 ] || die "--tier needs a value"; TIER="$2"; shift 2 ;;
		--check) MODE="check"; shift ;;
		--dry-run) MODE="dry-run"; shift ;;
		--drain) [ $# -ge 2 ] || die "--drain needs a count"; DRAIN="$2"; MODE="drain"; shift 2 ;;
		-h|--help) sed -n '2,92p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
		-*) die "unknown option $1" ;;
		*) [ -z "$SLUG" ] || die "unexpected argument $1"; SLUG="$1"; shift ;;
	esac
done

[ -n "$SLUG" ] || [ "$MODE" = drain ] || die "usage: learn-publish.sh <slug> [--proposal FILE] [--check|--dry-run|--drain N]"

# --drain N: the oldest N publish requests, one file at a time.
#
# A publish request is a file the sandboxed learner wrote; the host broker drains them, and when
# the broker failed silently a backlog had no way out by hand. This is that way back: it reuses
# the single-slug path below, so nothing here can publish in a shape the broker would not, and it
# finishes one file before starting the next, so there is never more than one PR in flight.
drain_queue() {
	local n="$1" dir file name slug proposal cwd rc published=0 failed=0 unverified=0
	local -a args
	case "$n" in '' | *[!0-9]* | 0) die "--drain takes a positive count, not '$n'" ;; esac
	dir="$HOME_REPO/agent/proposals/queue"
	if [ ! -d "$dir" ]; then
		echo "learn-publish: no queue at $dir — nothing to drain"
		return 0
	fi
	# Oldest first by mtime: the file names carry no date, so the file's own age is the only
	# order that means anything.
	local names
	names=$(ls -1tr "$dir" 2>/dev/null | grep -E '\.publish\.json$' | head -n "$n")
	if [ -z "$names" ]; then
		echo "learn-publish: 0 publish requests queued — nothing to drain"
		return 0
	fi
	while IFS= read -r name; do
		[ -n "$name" ] || continue
		file="$dir/$name"
		slug=$(grep -o '"slug"[[:space:]]*:[[:space:]]*"[^"]*"' "$file" | head -1 | sed -E 's/.*"([^"]*)"$/\1/')
		proposal=$(grep -o '"proposal"[[:space:]]*:[[:space:]]*"[^"]*"' "$file" | head -1 | sed -E 's/.*"([^"]*)"$/\1/')
		if [ -z "$slug" ]; then
			echo "learn-publish: drain $name — no slug in the request; left in the queue" >&2
			failed=$((failed + 1))
			continue
		fi
		# The project the branch lives in, so `--drain` publishes where the broker would.
		cwd=$(grep -o '"cwd"[[:space:]]*:[[:space:]]*"[^"]*"' "$file" | head -1 | sed -E 's/.*"([^"]*)"$/\1/')
		args=("$slug" --repo "${cwd:-$REPO}" --pane "$PANE" --pane-cwd "${cwd:-$CWD}" --gh "$GH_CMD")
		[ -z "$proposal" ] || args+=(--proposal "$proposal")
		[ -z "$TIER" ] || args+=(--tier "$TIER")
		rc=0
		bash "${BASH_SOURCE[0]}" "${args[@]}" || rc=$?
		case $rc in
		0)
			published=$((published + 1))
			# Out of the queue: the broker would otherwise publish it a second time.
			mv -f "$file" "${file%.publish.json}.drained.json" 2>/dev/null
			echo "learn-publish: drain $name — published"
			;;
		2)
			unverified=$((unverified + 1))
			echo "learn-publish: drain $name — unverified (gh could not be asked); left in the queue" >&2
			;;
		*)
			failed=$((failed + 1))
			echo "learn-publish: drain $name — failed; left in the queue for the broker's next window" >&2
			;;
		esac
	done <<EOF
$names
EOF
	echo "learn-publish: drain: $published published, $failed failed, $unverified unverified"
	[ "$unverified" -eq 0 ] || return 2
	[ "$failed" -eq 0 ] || return 1
	return 0
}

if [ "$MODE" = drain ]; then
	drain_queue "$DRAIN"
	exit $?
fi
BRANCH="learn/$SLUG"
SPACE="$SLUG-pr"
PROPOSAL_DIR="$HOME_REPO/agent/proposals"
LOG="$PROPOSAL_DIR/publish-log.jsonl"
SPEC_DIR="$PROPOSAL_DIR/publish"
SPEC="$SPEC_DIR/$SPACE.md"
# The body the publishing agent passes to `gh pr create --body-file`.
BODY_FILE="$SPEC_DIR/$SPACE.pr.md"
# The project's own gate when it has one, else the harness's: a project learner's body is read
# by the rules of the project it lands in.
GATE="$REPO/scripts/pr-gate.sh"
[ -f "$GATE" ] || GATE="$HOME_REPO/scripts/pr-gate.sh"

git -C "$REPO" rev-parse --git-dir >/dev/null 2>&1 || die "$REPO is not a git checkout"
SHA=$(git -C "$REPO" rev-parse --verify --quiet "refs/heads/$BRANCH" 2>/dev/null) \
	|| die "no branch $BRANCH in $REPO — nothing to publish"
SHA=$(git -C "$REPO" rev-parse --short=12 "$SHA")

if [ -z "$TIER" ] && [ -n "$PROPOSAL" ] && [ -r "$PROPOSAL" ]; then
	TIER=$(grep -m1 -E '^\*\*Risk tier:\*\*' "$PROPOSAL" \
		| sed -E 's/^\*\*Risk tier:\*\*[[:space:]]*//; s/^[`"*]+//; s/[`"*(].*$//' \
		| awk '{print $1}')
fi
[ -n "$TIER" ] || TIER="Medium"
[ -n "$PROPOSAL" ] || PROPOSAL="(proposal not named — write it before publishing)"

# The first OPEN PR whose head is this branch. Empty array JSON = no PR yet.
# `--state open` and not `--state all`: a slug is `learn-<HH>-<MM>`, so two runs a
# day apart can share a branch name, and `--state all` answers with the MERGED pull
# request an earlier run of that name left behind. On 2026-11-21 10:19 that is
# exactly what happened — the merged pull request 135 (11-18, head
# `learn/learn-10-10`) was reported as "published" for commit a258e80, which
# `git ls-remote` says never
# reached the remote (zero `refs/heads/learn/*` there). The lesson died unlanded and
# the next two learners re-judged the same CI table, which is the repetition this
# run was started for.
# gh's stderr is kept: "gh could not be asked" is useless without its reason,
# and in a sandbox the reason is always the same missing credential.
GH_ERR=""
PR_JSON=""
pr_json() {
	local err rc
	GH_ERR=""
	PR_JSON=""
	err=$(mktemp) || return 2
	PR_JSON=$("$GH_CMD" pr list --head "$BRANCH" --state open --json number,url,state --limit 5 2>"$err")
	rc=$?
	GH_ERR=$(tr '\n' ' ' <"$err" | cut -c1-200)
	rm -f "$err"
	[ "$rc" -eq 0 ] || return 2
	[ -n "$PR_JSON" ] || return 2
	return 0
}

# Sets PR_NUM. 1 = gh answered and there is no PR; 2 = gh could not be asked.
PR_NUM=""
pr_number() {
	local num
	PR_NUM=""
	pr_json || return 2
	num=$(printf '%s' "$PR_JSON" | grep -o '"number": *[0-9]\+' | head -1 | grep -o '[0-9]\+')
	[ -n "$num" ] || return 1
	PR_NUM=$num
	return 0
}

report() {
	local rc
	pr_number; rc=$?
	case $rc in
		0) echo "learn-publish: PR #$PR_NUM exists for $BRANCH — published"; return 0 ;;
		1) echo "learn-publish: no PR for $BRANCH yet"; return 1 ;;
		*)
			echo "learn-publish: could not ask $GH_CMD for a PR on $BRANCH from here${GH_ERR:+ — $GH_ERR}" >&2
			echo "learn-publish: that is unverified, not unpublished" >&2
			return 2
			;;
	esac
}

# The verdict, asked repeatedly for a bounded window. A space that has just
# started has pushed nothing yet: one ask immediately after `spawn` measures the
# latency of the hand-off, not whether the branch was published.
# 0 = a PR exists (PR_NUM), 1 = the window expired with none, 2 = gh cannot be asked.
wait_for_pr() {
	local deadline rc
	deadline=$((SECONDS + WAIT))
	while :; do
		rc=0
		pr_number || rc=$?
		case $rc in
			0) return 0 ;;
			2) return 2 ;;
		esac
		[ "$SECONDS" -lt "$deadline" ] || return 1
		sleep "$POLL"
	done
}

record() {
	local why="$1"
	mkdir -p "$PROPOSAL_DIR" 2>/dev/null
	printf '{"ts":"%s","slug":"%s","branch":"%s","sha":"%s","pr":null,"reason":"%s"}\n' \
		"$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$SLUG" "$BRANCH" "$SHA" "${why//\"/\'}" >>"$LOG"
}

# owner/name, so the agent can open the PR from its own workspace with --repo.
# Both remote forms end in the same two path segments: git@host:owner/name.git
# and https://host/owner/name.
ORIGIN=$(git -C "$REPO" remote get-url origin 2>/dev/null | sed -e 's#\.git$##')
ORIGIN=$(printf '%s' "$ORIGIN" | awk -F'[/:]' 'NF >= 2 { print $(NF-1)"/"$NF }')
[ -n "$ORIGIN" ] || ORIGIN="(no origin remote in $REPO — push before you open the PR)"

# What the base of this branch is, for the diff the gate reads. Empty when the
# history cannot answer: "cannot tell which files changed" must not become "the
# diff is empty" (pr-gate treats an empty list as red for the same reason).
BASE_REV=""
for base in origin/main main; do
	base_try=$(git -C "$REPO" merge-base "$base" "$BRANCH" 2>/dev/null) || continue
	[ -n "$base_try" ] || continue
	BASE_REV="$base_try"
	break
done

# A mission is "who is better off, and how we would see it". The proposal's H1 is
# one line saying what changes, which is the closest thing to a mission a learner
# writes; when it is missing or too short to mean anything, the sentence below is
# true of every learner branch. The gate still reads whichever line lands, and
# can still go red — this fills the line, it does not bless it.
FALLBACK_MISSION="a repeated failure a learner diagnosed reaches main as a reviewed fix, instead of dying on a branch nobody opens"
mission_line() {
	local title=""
	if [ -n "$PROPOSAL" ] && [ -r "$PROPOSAL" ]; then
		title=$(grep -m1 -E '^#[[:space:]]+' "$PROPOSAL" | sed -E 's/^#[[:space:]]+//; s/[*`]//g')
		title=$(printf '%s' "$title" | sed -E 's/[[:space:]]*$//')
	fi
	if [ "${#title}" -ge 20 ]; then
		printf '%s' "$title"
		return 0
	fi
	printf '%s' "$FALLBACK_MISSION"
}

# `Test change:` is asked for only when a test file moves beside its source, and
# only the proposal knows why. When it does not say, the line states what is true
# of a learner branch by construction (the new test pins the failure the branch
# fixes). A test-only diff needs no line, so none is written then.
test_change_line() {
	local reason="" changed
	if [ -n "$PROPOSAL" ] && [ -r "$PROPOSAL" ]; then
		reason=$(grep -im1 -E '^[*[:space:]]*test[[:space:]]+change:' "$PROPOSAL" \
			| sed -E 's/^[*[:space:]]*[Tt]est[[:space:]]+[Cc]hange:[[:space:]]*//; s/[*`]//g; s/[[:space:]]*$//')
	fi
	if [ -z "$reason" ] && [ -n "$BASE_REV" ]; then
		changed=$(git -C "$REPO" diff --name-only "$BASE_REV".."$BRANCH" 2>/dev/null)
		case "$changed" in
			*.test.*) reason="the learner's new test pins the failure this branch fixes, so the fix cannot quietly regress" ;;
		esac
	fi
	printf '%s' "$reason"
}

# The differential proof accepted above is carried into the body: taking it as
# the reason to publish and then printing a source-only diff with no reason is
# the reviewer reading an unexplained change. The label is reduced to the gate's
# spelling the same way `Test change:` is, so a body rebuilt downstream keeps it.
no_test_line() {
	local proof
	no_test_proof || return 0
	proof=$(grep -m1 -E '^\*\*No test:\*\*' "$PROPOSAL" \
		| sed -E 's/^\*\*No test:\*\*[[:space:]]*//; s/\*\*//g; s/[[:space:]]*$//')
	[ -n "$proof" ] || return 0
	printf '%s' "$proof"
}

# A code diff needs a Radar citation (agent/AGENTS.md, checked by
# `scripts/pr-gate.sh --gate radar`). Only the proposal knows which blip this
# learner answers, so its line is carried when it has one; a learner branch is
# the feedback flywheel itself, so that blip and the learner's own test are the
# honest default rather than an invented number.
RADAR_BLIP=11
radar_line() {
	local claim=""
	if [ -n "$PROPOSAL" ] && [ -r "$PROPOSAL" ]; then
		claim=$(grep -im1 -E '^[*[:space:]]*radar:' "$PROPOSAL" \
			| sed -E 's/^[*[:space:]]*[Rr]adar[*[:space:]]*:[[:space:]]*[*[:space:]]*//; s/[*`]//g; s/[[:space:]]*$//')
	fi
	if [ -z "$claim" ]; then
		claim="blip $RADAR_BLIP — the failure a learner diagnosed reaches main as a reviewed pull request, checked by the learner's own test"
	fi
	printf '%s' "$claim"
}

# The pull request body, as the gate reads it. Plain lines and no backticks: the
# spec may be read in a shell, and the gate strips emphasis instead.
pr_body_body() {
	local reason proof
	printf 'Mission: %s\n' "$(mission_line)"
	printf 'Review tier: %s\n' "$TIER"
	reason=$(test_change_line)
	[ -z "$reason" ] || printf 'Test change: %s\n' "$reason"
	proof=$(no_test_line)
	[ -z "$proof" ] || printf 'No test: %s\n' "$proof"
	printf 'Radar: %s\n' "$(radar_line)"
	printf 'Proposal: %s\n' "$PROPOSAL"
	printf 'Written by a self-learn learner; published by a pi agent space.\n'
}

# Run the repo's own gate over the body before anything is spawned. Exit 1 is a
# red body: CI would fail on a check that already answered, so publishing stops
# here with the line that names the defect. Exit 2 is "could not check" (no
# origin/main, no diff): that is unverified, and it does not block — it is said
# in the spec so the agent and the reviewer know nobody read the body.
GATE_VERDICT="not checked"
preflight_gate() {
	local rc
	if [ ! -f "$GATE" ]; then
		echo "learn-publish: no $GATE here — the PR body was not gate-checked" >&2
		return 0
	fi
	if [ -n "$BASE_REV" ]; then
		set -- --body "$BODY_FILE" --base "$BASE_REV" --head "$BRANCH"
	else
		set -- --body "$BODY_FILE" --branch "$BRANCH"
	fi
	rc=0
	( cd "$REPO" && bash "$GATE" "$@" ) >"$SPEC_DIR/.$SPACE.gate.log" 2>&1 || rc=$?
	case $rc in
		0)
			GATE_VERDICT="green (scripts/pr-gate.sh)"
			echo "learn-publish: the PR body passes scripts/pr-gate.sh"
			;;
		1)
			echo "learn-publish: the PR body would fail pr-tier. scripts/pr-gate.sh said:" >&2
			sed -e 's/^/  /' "$SPEC_DIR/.$SPACE.gate.log" >&2
			die "$BODY_FILE is red; fix the proposal ($PROPOSAL) or the body and run again"
			;;
		*)
			GATE_VERDICT="not checked (scripts/pr-gate.sh could not read the diff)"
			echo "learn-publish: scripts/pr-gate.sh could not check the body from here — unverified, not passed" >&2
			sed -e 's/^/  /' "$SPEC_DIR/.$SPACE.gate.log" >&2
			;;
	esac
}

# The spec the publishing agent reads. Written without backticks so a shell
# never expands them, and named loudly: this agent is the only one here that may
# push, and it has to close its own space.
spec_body() {
	printf '%s\n' \
		"# Publish $BRANCH" \
		"" \
		"You are a pi agent space, started by scripts/learn-publish.sh." \
		"The learner that wrote this branch runs sandboxed and has no git or gh" \
		"credentials, so it could commit and nothing more. You run on the host," \
		"where gh and the ssh key live: push, open the pull request, log it, and" \
		"close your own space." \
		"" \
		"- repo: $REPO (read and push from it; never switch its checkout)" \
		"- branch: $BRANCH" \
		"- commit: $SHA" \
		"- review tier: $TIER — carry this tier in the pull request body" \
		"- proposal: $PROPOSAL" \
		"- body: $BODY_FILE ($GATE_VERDICT) — pass it with --body-file, do not retype it" \
		"" \
		"## Do this" \
		"" \
		"1. Push the branch:" \
		"" \
		"    git -C $REPO push -u origin $BRANCH" \
		"" \
		"2. Open the pull request for $BRANCH against main. The body is already" \
		"   written and already read by scripts/pr-gate.sh ($GATE_VERDICT): pass the" \
		"   file, so the Mission, Review tier and Test change lines stay as checked:" \
		"" \
		"    gh pr create --repo $ORIGIN --head $BRANCH --title 'learn: $SLUG' --body-file $BODY_FILE" \
		"" \
		"3. Append the row to $LOG (one line, pr filled in):" \
		"" \
		"    {\"ts\":\"<UTC now>\",\"slug\":\"$SLUG\",\"branch\":\"$BRANCH\",\"sha\":\"$SHA\",\"pr\":<number>,\"reason\":\"published\"}" \
		"" \
		"4. Close your own space, whatever the outcome:" \
		"" \
		"    $PANE close $SPACE || true" \
		"" \
		"Never merge. Never push onto main."
}

# The test a source change owes, read off the diff. A branch that changes a
# source file and ships no test is the red mutation build the PR gate would find
# minutes later: it mutates exactly the added lines and breaks at 100. Refusing
# it here costs the learner a second and one turn, not a reviewer's afternoon.
#
# Not every change is observable, so the escape hatch is the standard
# docs/mutation-survivors.md sets for a survivor: a differential run over a named
# domain with a count, written in the proposal as
#   **No test:** <domain>, 2,431 cases, 0 differing verdicts
DIFF_FILES=""
diff_files() {
	[ -n "$BASE_REV" ] || return 1
	DIFF_FILES=$(git -C "$REPO" diff --name-only "$BASE_REV".."$BRANCH" 2>/dev/null) || return 1
	return 0
}

is_test_path() {
	case "$1" in
		__tests__/*|*/__tests__/*|tests/*|*/tests/*|*.test.*|*.spec.*|*_test.*|test_*|*/test_*) return 0 ;;
	esac
	return 1
}

is_source_path() {
	case "$1" in
		*.ts|*.tsx|*.js|*.jsx|*.mjs|*.cjs|*.sh|*.bash|*.py|*.rs|*.go) return 0 ;;
	esac
	return 1
}

# A differential proof in the proposal stands in for a test.
no_test_proof() {
	[ -n "$PROPOSAL" ] && [ -r "$PROPOSAL" ] || return 1
	grep -E '^\*\*No test:\*\*' "$PROPOSAL" 2>/dev/null | grep -qiE '[0-9][0-9,]* ?cases.*0 differing'
}

# The source files that arrived without a test. Empty also means "cannot tell"
# (no base rev, no diff): unverified is not a miss and must not block.
untested_source() {
	local f source="" tests=0
	diff_files || return 0
	while IFS= read -r f; do
		[ -n "$f" ] || continue
		if is_test_path "$f"; then tests=$((tests + 1)); continue; fi
		is_source_path "$f" && source="$source $f"
	done <<<"$DIFF_FILES"
	[ "$tests" -eq 0 ] || return 0
	printf '%s' "${source# }"
}

test_requirement() {
	local missing
	missing=$(untested_source)
	[ -n "$missing" ] || return 0
	if no_test_proof; then
		echo "learn-publish: $BRANCH changes source without a test; the proposal's No test: line is the proof taken instead" >&2
		return 0
	fi
	echo "learn-publish: $BRANCH changes source files with no test in the diff: $missing" >&2
	die "add the test that pins $(printf '%s' "$missing" | cut -d' ' -f1), or write **No test:** <domain>, <N cases, 0 differing verdicts> in $PROPOSAL, then ask the host to publish again"
}

case "$MODE" in
	check)
		# Read-only: no spawn, no log row, and exit 2 when gh cannot answer.
		report
		exit $?
		;;
	dry-run)
		echo "learn-publish: would run: $PANE spawn $SPACE $SPEC --cwd $CWD"
		echo "learn-publish: the spec would say:"
		spec_body
		echo "learn-publish: the pull request body would be:"
		pr_body_body
		exit 0
		;;
esac

# Already published: do not spawn a second agent to open a second PR.
RC=0
report || RC=$?
[ "$RC" = 0 ] && exit 0

mkdir -p "$SPEC_DIR" 2>/dev/null || die "cannot write $SPEC_DIR"
pr_body_body >"$BODY_FILE" || die "cannot write $BODY_FILE"
preflight_gate
test_requirement
spec_body >"$SPEC" || die "cannot write $SPEC"

# The publishing agent is only bare because it starts in the checkout whose gh and
# ssh credentials are the host's. A missing directory means an agent without them,
# so it is an error here and not a "no PR" later.
[ -d "$CWD" ] || die "$CWD is not a directory — no checkout to hand $BRANCH to"

echo "learn-publish: handing $BRANCH ($SHA) to a pi agent space $SPACE"
if ! "$PANE" spawn "$SPACE" "$SPEC" --cwd "$CWD"; then
	echo "learn-publish: the pane script could not start $SPACE (see above)" >&2
	echo "learn-publish: $BRANCH is unverified and unpublished; run $PANE spawn $SPACE $SPEC --cwd $CWD by hand" >&2
	exit 2
fi

RC=0
wait_for_pr || RC=$?
case $RC in
	0) echo "learn-publish: PR #$PR_NUM exists for $BRANCH — published"; exit 0 ;;
	1)
		record "no PR after $SPACE was spawned (waited ${WAIT}s)"
		echo "learn-publish: FAIL — $BRANCH is still unpublished ${WAIT}s after $SPACE started; the row is in $LOG and $SPACE may still be working: $PANE show $SPACE" >&2
		exit 1
		;;
	*)
		echo "learn-publish: handed $BRANCH ($SHA) to $SPACE; this machine cannot ask GitHub, so the PR is unverified — check from the host: bash $0 $SLUG --check" >&2
		exit 2
		;;
esac
