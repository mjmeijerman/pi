#!/usr/bin/env bash
# Tests for the three refusals a space carries and for a space without git.
#
# Why these exist: "one worker per space" and "merged before the next" are the rules that keep two
# workers from editing the same project at once; a rule that is only prose is a rule that gets
# skipped. Each is refused here, by name, with the command that comes next. The
# non-git half is the same care the other way: a folder with no repository must not be sent
# looking for a branch, a worktree or a pull request it cannot have.
set -uo pipefail
# Not a worker's suite: `delegate spawn` and `delegate wait --forever` are refused for a worker
# (its own `AGENT_SLUG`), and this suite is the boss's side of both. Pinned here, beside $HOME and
# $PI_SPACE_ROOT, so a run inside a worker tab tests the same thing a CI run does.
unset AGENT_SLUG

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SPACE="$ROOT/bin/space"
DELEGATE="$ROOT/bin/delegate"
WORK="$(mktemp -d)"
trap 'rm -rf -- "$WORK"' EXIT
export HOME="$WORK/home"
export PI_SPACE_ROOT="$WORK/root"
export PI_BOSS_ROOT="$WORK/root"
export PI_LEGACY_BOSS_ROOT="$WORK/legacy"
export PI_SPACE_RULES_TEMPLATE="$ROOT/agent/space-rules.md"
mkdir -p "$HOME" "$PI_SPACE_ROOT/bin" "$WORK/stub" "$PI_LEGACY_BOSS_ROOT/state"
PATH="$WORK/stub:$PI_SPACE_ROOT/bin:$PATH"
export PATH
export HERDR_LOG="$WORK/herdr.log"
export GH_LOG="$WORK/gh.log"
export PF_LOG="$WORK/preflight.log"
export DELEGATE_POLL_SECONDS=0
# Fixture dates that must count as "recent" are derived from the clock at test start, never a
# literal day: the 30-day open-PR window in bin/delegate ages a fixed date into a broken test.
RECENT="${RECENT:-$(date -u -d '1 day ago' +%Y-%m-%dT%H:%M:%SZ)}"

cat >"$WORK/stub/herdr-app" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$HERDR_LOG"
case "$1 $2" in
"do space.new") printf '{"space":"sp1","tab":"tb1","pane":"p1","terminal":"t1"}\n' ;;
"do tab.new") printf '{"space":"sp1","tab":"tb2","pane":"p2","terminal":"t2"}\n' ;;
"do space.close") printf '{}\n' ;;
"do tab.close") printf '{}\n' ;;
"ls "*) if [ -f "${HERDR_SPACES:-/nonexistent}" ]; then cat "$HERDR_SPACES"; else printf '{"spaces":[]}\n'; fi ;;
*) printf '{}\n' ;;
esac
STUB
cat >"$WORK/stub/hc" <<'STUB'
#!/usr/bin/env bash
case "$1" in
# The boss's own terminal is always listed; the worker terminals come from $HC_TERMS, so one case
# can say "w1 is still running" and the next can say "it is gone".
ls)
	printf '{"terminals":[{"id":"t-boss","state":"idle"}'
	if [ -f "${HC_TERMS:-/nonexistent}" ]; then
		while IFS= read -r t; do [ -n "$t" ] && printf ',{"id":"%s","state":"idle"}' "$t"; done <"$HC_TERMS"
	fi
	printf ']}\n'
	;;
read) printf 'escape interrupt\n' ;;
send) exit 0 ;;
*) printf '{}\n' ;;
esac
STUB
cat >"$WORK/stub/gh" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$GH_LOG"
# `pr diff <n> --name-only` is the other half of a PR: which files it changes, asked once per open
# pull request so a spawn can prove its own files are disjoint. $GH_DIFF is that answer, empty
# unless a case says otherwise.
if [ "$1 $2" = "pr diff" ]; then
	[ -f "${GH_DIFF:-/nonexistent}" ] && cat "$GH_DIFF"
	exit 0
fi
# `pr view <n>` is one pull request, answered from the same fixture list `pr list` prints, so a
# case describes its PRs once. An unknown number is gh's own answer: nothing on stdout.
if [ "$1 $2" = "pr view" ]; then
	NUMBER=$3 node -e '
		const fs = require("fs");
		let j = [];
		try { j = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); } catch {}
		const p = (Array.isArray(j) ? j : []).find((x) => x && String(x.number) === process.env.NUMBER);
		if (p) process.stdout.write(JSON.stringify({ number: p.number, headRefName: p.headRefName, url: p.url, files: [] }));' \
		"${GH_PRS:-/nonexistent}"
	exit 0
fi
if [ -f "${GH_PRS:-/nonexistent}" ]; then cat "$GH_PRS"; else printf '[]\n'; fi
STUB
cat >"$PI_SPACE_ROOT/bin/jev" <<'STUB'
#!/usr/bin/env bash
case "$1" in
plan) printf '{"mode":"bare","route":"remote","thinking":"medium","reason":"stub jev","answered":{"mode":"bare","route":"remote","thinking":"medium"}}\n' ;;
*) printf '{}\n' ;;
esac
STUB
printf '#!/usr/bin/env bash\nprintf "%%s\\n" "$*" >>"$PF_LOG"\nexit 0\n' >"$PI_SPACE_ROOT/bin/preflight"
printf '#!/usr/bin/env bash\nprintf "publish was called\\n" >>"$HERDR_LOG"\nexit 0\n' >"$PI_SPACE_ROOT/bin/publish"
printf '#!/usr/bin/env bash\nexit 0\n' >"$PI_SPACE_ROOT/bin/pi-bare"
# `finish` runs the programs in the tree it lives in (bin/preflight, bin/publish), never whichever
# copies PATH happens to hold, so the harness under test is a copy of that tree beside the stubs —
# the layout a real install has, where $PI_BOSS_ROOT/bin is the delegate's own bin.
# Everything `bin/delegate` sources beside itself: shell-resolve.sh (shell_mode_ok, the one place a
# host's platforms are asked) and worker-argv.sh (worker_tab_argv, the argv a tab is started with).
# A copy of the tree without them refused every spawn with "command not found".
cp "$ROOT/bin/delegate" "$ROOT/bin/space-lib.sh" "$ROOT/bin/records-lib.sh" \
	"$ROOT/bin/shell-resolve.sh" "$ROOT/bin/worker-argv.sh" "$PI_SPACE_ROOT/bin/"
DELEGATE="$PI_SPACE_ROOT/bin/delegate"
chmod +x "$WORK/stub/"* "$PI_SPACE_ROOT/bin/"*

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
run() { OUT=$("$@" 2>&1); RC=$?; }
sd() { printf '%s' "$PI_SPACE_ROOT/state/spaces/$1"; }

# A worker whose record exists, with a report that is still the unfilled skeleton — the shape a
# started worker has before it writes.
mkworker() {
	local space=$1 slug=$2 terminal=$3
	mkdir -p "$(sd "$space")/reports"
	printf '# Report — %s\n\nMission: <fill in: what shows it>\n\nReview tier: <fill in: High|Medium|Low>\n' \
		"$slug" >"$(sd "$space")/reports/$slug.md"
	SLUG=$slug TERM=$terminal SPACE=$space DIR=$(sd "$space") node -e '
		const fs=require("fs");const [file,slug,term,space]=process.argv.slice(1);
		let j={};try{j=JSON.parse(fs.readFileSync(file,"utf8"))}catch{}
		j[slug]={slug,space:"sp1",tab:"tb1",terminal:term,cwd:process.env.DIR,mode:"bare",
			thinking:"medium",spec:process.env.DIR+"/specs/"+slug+".md",
			report:process.env.DIR+"/reports/"+slug+".md"};
		fs.writeFileSync(file,JSON.stringify(j,null,2)+"\n");' "$(sd "$space")/delegations.json" "$slug" "$terminal" "$space"
	mkdir -p "$(sd "$space")/specs"
	printf '# Worker %s\n\nMission: test fixture\n' "$slug" >"$(sd "$space")/specs/$slug.md"
}

PROJ="$WORK/proj"
mkdir -p "$PROJ"
printf 'x\n' >"$PROJ/a.txt"
"$SPACE" new --name demo --project "$PROJ" >/dev/null

# ------------------------------------------------------- the worker limit per space --
# The limit is the space's own number (`worker_limit = max_open_prs`, three by default), so the
# one-worker rule is now a case of it: a space that says 1 refuses the second worker and names the
# number, the worker and the two ways out.
new_case 'a space at its worker limit of one'
run "$SPACE" policy demo --max-open-prs 1
printf 't1\n' >"$WORK/terms"
HC_TERMS="$WORK/terms"; export HC_TERMS
mkworker demo w1 t1
run "$DELEGATE" spawn w2 --space demo --cwd "$PROJ" --paths a.txt "write another line in a.txt"
if [ "$RC" -ne 0 ]; then pass 'the second spawn is refused'; else fail 'two workers were allowed in a space that allows one' "$OUT"; fi
case $OUT in
*"has 1 live worker(s): w1"*) pass 'the refusal names the live worker' ;;
*) fail 'the refusal does not name the live worker' "$OUT" ;;
esac
case $OUT in
*"worker limit is 1"*) pass 'the refusal names the limit' ;;
*) fail 'the refusal does not name the limit' "$OUT" ;;
esac
case $OUT in
*"wait w1 --forever"*) pass 'the refusal names the wait command' ;;
*) fail 'the refusal does not name delegate wait' "$OUT" ;;
esac
case $OUT in
*"--max-open-prs 2"*) pass 'the refusal names the way to raise the limit' ;;
*) fail 'the refusal does not name bin/space policy' "$OUT" ;;
esac

new_case 'the same space once that worker is gone'
printf '' >"$WORK/terms"
run "$DELEGATE" spawn w2 --space demo --cwd "$PROJ" --paths a.txt "write another line in a.txt"
if [ "$RC" -eq 0 ]; then pass 'the spawn goes ahead'; else fail 'a gone worker still blocked the space' "$OUT"; fi
run "$SPACE" policy demo --max-open-prs 3

# --------------------------------------------------------- merged before the next --
GITPROJ="$WORK/gitproj"
mkdir -p "$GITPROJ"
printf 'x\n' >"$GITPROJ/a.txt"
git -C "$GITPROJ" init -q
git -C "$GITPROJ" -c core.hooksPath=/dev/null -c user.email=t@e -c user.name=t commit -q --allow-empty -m init
git -C "$GITPROJ" remote add origin git@github.com:me/gitproj.git
gh_set() { printf '%s\n' "${1//__RECENT__/$RECENT}" >"$WORK/prs"; GH_PRS="$WORK/prs"; export GH_PRS; }
: >"$GH_LOG"

new_case 'a git space with an open pull request'
"$SPACE" new --name gitdemo --project "$GITPROJ" >/dev/null
# One pull request at a time here, because the case is about the count and not about the default:
# the default of three is what the paths gate in test-delegate-paths.sh is asked about.
run "$SPACE" policy gitdemo --max-open-prs 1
gh_set '[{"number":7,"headRefName":"feat/elsewhere","updatedAt":"__RECENT__","url":"https://example.invalid/pull/7"}]'
run "$DELEGATE" spawn gw1 --space gitdemo --cwd "$GITPROJ" --paths a.txt "write one line"
if [ "$RC" -ne 0 ]; then pass 'the spawn is refused'; else fail 'a spawn went ahead with an open PR' "$OUT"; fi
case $OUT in
*"1 open pull requests (#7)"*) pass 'the refusal names the pull request' ;;
*) fail 'the refusal does not name the PR' "$OUT"; ;;
esac
case $OUT in
*"Merge one, raise the limit, or continue one of them"*) pass 'the refusal says what the next move is' ;;
*) fail 'the refusal does not name the ways out' "$OUT" ;;
esac
if grep -q 'pr list' "$GH_LOG"; then pass 'it asked gh for the open PRs'; else fail 'gh was never asked'; fi

new_case 'a pull request an old commit carries the trailer for'
# The branch is a real ref in the project with a real Agent-Slug trailer, so the trailer path — not
# the 30-day fallback — is what decides: the date is deliberately ancient.
(
	cd "$GITPROJ" || exit 1
	git -c core.hooksPath=/dev/null -c user.email=t@e -c user.name=t checkout -q -b feat/trailer
	git -c core.hooksPath=/dev/null -c user.email=t@e -c user.name=t commit -q --allow-empty \
		-m 'feat: a worker change' -m 'Agent-Slug: gw1'
	git checkout -q -
	git update-ref refs/remotes/origin/feat/trailer "$(git rev-parse feat/trailer)"
)
mkdir -p "$(sd gitdemo)/specs"
printf '# Worker gw1\n\nMission: the worker that opened PR #9\n' >"$(sd gitdemo)/specs/gw1.md"
gh_set '[{"number":9,"headRefName":"feat/trailer","updatedAt":"2020-01-01T00:00:00Z","url":"https://example.invalid/pull/9"}]'
run "$DELEGATE" spawn gw2 --space gitdemo --cwd "$GITPROJ" --paths a.txt "write two lines"
if [ "$RC" -ne 0 ]; then pass 'the spawn is refused'; else fail 'the trailer did not block the spawn' "$OUT"; fi
case $OUT in
*"open pull requests (#9)"*) pass 'the refusal names PR #9, found by its trailer' ;;
*) fail 'the refusal does not name PR #9' "$OUT" ;;
esac

new_case 'a pull request another space owns'
(
	cd "$GITPROJ" || exit 1
	git -c core.hooksPath=/dev/null -c user.email=t@e -c user.name=t checkout -q feat/trailer
	git -c core.hooksPath=/dev/null -c user.email=t@e -c user.name=t commit -q --allow-empty \
		-m 'fix: someone else' -m 'Agent-Slug: someone-else'
	SHA=$(git rev-parse HEAD)
	git checkout -q -
	git update-ref refs/remotes/origin/feat/trailer "$SHA"
)
run "$DELEGATE" spawn gw3 --space gitdemo --cwd "$GITPROJ" --paths a.txt "write three lines"
if [ "$RC" -eq 0 ]; then
	pass 'a PR whose trailer names another worker does not block'
else
	fail 'a PR that belongs to someone else blocked this space' "$OUT"
fi

# --------------------------------------------- more than one open PR, by policy --
# Two counted pull requests: #7 through the 30-day fallback, #12 through a real trailer.
(
	cd "$GITPROJ" || exit 1
	git -c core.hooksPath=/dev/null -c user.email=t@e -c user.name=t checkout -q -b feat/two
	git -c core.hooksPath=/dev/null -c user.email=t@e -c user.name=t commit -q --allow-empty \
		-m 'feat: a second pull request' -m 'Agent-Slug: gw1'
	SHA=$(git rev-parse HEAD)
	git checkout -q -
	git update-ref refs/remotes/origin/feat/two "$SHA"
)
TWO_PRS='[{"number":7,"headRefName":"feat/elsewhere","updatedAt":"__RECENT__","url":"https://example.invalid/pull/7"},
          {"number":12,"headRefName":"feat/two","updatedAt":"2020-01-01T00:00:00Z","url":"https://example.invalid/pull/12"}]'

new_case 'two open pull requests against a limit of one'
run "$SPACE" policy gitdemo --max-open-prs 1
gh_set "$TWO_PRS"
run "$DELEGATE" spawn gx1 --space gitdemo --cwd "$GITPROJ" --paths a.txt "write four lines"
if [ "$RC" -ne 0 ]; then pass 'the spawn is refused'; else fail 'a spawn started beside two open PRs' "$OUT"; fi
case $OUT in
*"has 2 open pull requests (#7, #12)"*) pass 'the refusal counts both and names both numbers' ;;
*) fail 'the refusal does not count and name both' "$OUT" ;;
esac
case $OUT in
*"max_open_prs is 1"*) pass 'the refusal names the limit' ;;
*) fail 'the refusal does not name the limit' "$OUT" ;;
esac
case $OUT in
*"bin/space policy gitdemo --max-open-prs 2"*) pass 'the refusal names the way to raise the limit' ;;
*) fail 'the refusal does not name bin/space policy' "$OUT" ;;
esac
case $OUT in
*"--updates 7"*) pass 'the refusal names the way to continue one' ;;
*) fail 'the refusal does not name --updates' "$OUT" ;;
esac

new_case 'two open pull requests against a limit of two'
run "$SPACE" policy gitdemo --max-open-prs 2
if [ "$RC" -eq 0 ]; then pass 'the limit is raised'; else fail 'space policy failed' "$OUT"; fi
run "$DELEGATE" spawn gx2 --space gitdemo --cwd "$GITPROJ" --paths a.txt "write five lines"
if [ "$RC" -ne 0 ]; then pass 'the spawn is refused at exactly the limit'; else fail 'the count reached the limit and was allowed' "$OUT"; fi
case $OUT in
*"has 2 open pull requests"*"max_open_prs is 2"*) pass 'the refusal names the count and the raised limit' ;;
*) fail 'the refusal does not name the count and the limit' "$OUT" ;;
esac
# One of them merged: the same space, same limit, one open PR — the spawn goes ahead.
gh_set '[{"number":7,"headRefName":"feat/elsewhere","updatedAt":"__RECENT__","url":"https://example.invalid/pull/7"}]'
run "$DELEGATE" spawn gx2 --space gitdemo --cwd "$GITPROJ" --paths a.txt "write five lines"
if [ "$RC" -eq 0 ]; then pass 'the spawn goes ahead at a limit of two with one open'; else fail 'one open PR blocked a limit of two' "$OUT"; fi

new_case 'unbounded never refuses for pull requests'
run "$SPACE" policy gitdemo --max-open-prs unbounded
if [ "$RC" -eq 0 ]; then pass 'the limit is unbounded'; else fail 'space policy failed' "$OUT"; fi
gh_set '[{"number":7,"headRefName":"feat/elsewhere","updatedAt":"__RECENT__","url":"https://example.invalid/pull/7"},
         {"number":9,"headRefName":"feat/trailer","updatedAt":"__RECENT__","url":"https://example.invalid/pull/9"},
         {"number":12,"headRefName":"feat/two","updatedAt":"__RECENT__","url":"https://example.invalid/pull/12"}]'
run "$DELEGATE" spawn gx3 --space gitdemo --cwd "$GITPROJ" --paths a.txt "write six lines"
if [ "$RC" -eq 0 ]; then pass 'three open PRs are allowed'; else fail 'unbounded still refused for pull requests' "$OUT"; fi

# ------------------------------------------------------------------ --updates --
new_case '--updates continues the PR instead of counting it'
(
	cd "$GITPROJ" || exit 1
	git -c core.hooksPath=/dev/null -c user.email=t@e -c user.name=t checkout -q -b feat/updates
	git -c core.hooksPath=/dev/null -c user.email=t@e -c user.name=t commit -q --allow-empty \
		-m 'feat: the open pull request' -m 'Agent-Slug: gw1'
	SHA=$(git rev-parse HEAD)
	git checkout -q -
	git update-ref refs/remotes/origin/feat/updates "$SHA"
	# No local branch left behind: the worktree below is the `-b` shape the spec names.
	git branch -q -D feat/updates
)
run "$SPACE" policy gitdemo --max-open-prs 1
gh_set '[{"number":7,"headRefName":"feat/updates","updatedAt":"__RECENT__","url":"https://example.invalid/pull/7"}]'
run "$DELEGATE" spawn gx4 --space gitdemo --cwd "$GITPROJ" --paths a.txt --updates 7 "write seven lines"
if [ "$RC" -eq 0 ]; then pass 'continuing the only open PR is allowed at a limit of one'; else fail '--updates was counted as a second PR' "$OUT"; fi
SPEC="$(sd gitdemo)/specs/gx4.spawn.md"
if grep -q 'continuing PR #7 on' "$SPEC" && grep -q 'feat/updates' "$SPEC"; then
	pass 'the worker is told it continues PR #7 on its branch'
else
	fail 'the spec does not say which PR and branch this worker continues' "$SPEC"
fi
if grep -q 'Agent-Slug' "$SPEC"; then pass 'the ordinary rules are still there'; else fail 'the spec lost its trailers rule'; fi
# The rule the worker follows, run here: the worktree goes on PR #7's head branch, not off main.
git -C "$GITPROJ" worktree add -q .worktrees/gx4 -b feat/updates origin/feat/updates 2>/dev/null
if [ "$(git -C "$GITPROJ/.worktrees/gx4" rev-parse --abbrev-ref HEAD 2>/dev/null)" = feat/updates ]; then
	pass 'the worktree is on PR #7 head branch'
else
	fail 'the worktree is not on the PR branch'
fi
if grep -q '"updates": 7' "$(sd gitdemo)/delegations.json"; then pass 'the record says which PR it continues'; else fail 'the record does not say --updates' "$(cat "$(sd gitdemo)/delegations.json")"; fi
git -C "$GITPROJ" worktree remove --force .worktrees/gx4 2>/dev/null

new_case '--updates with a PR that belongs to another space'
gh_set '[{"number":7,"headRefName":"feat/updates","updatedAt":"__RECENT__","url":"https://example.invalid/pull/7"}]'
run "$DELEGATE" spawn gx5 --space gitdemo --cwd "$GITPROJ" --paths a.txt --updates 9 "write eight lines"
if [ "$RC" -ne 0 ]; then pass 'it is refused'; else fail 'a PR of another space was continued' "$OUT"; fi
case $OUT in
*"PR #9 is not one of space 'gitdemo' open pull requests"*) pass 'the refusal names the PR and the space' ;;
*) fail 'the refusal does not name the PR and the space' "$OUT" ;;
esac
case $OUT in
*"saw: #7"*) pass 'it says what it saw' ;;
*) fail 'it does not say what it saw' "$OUT" ;;
esac

# ------------------------------------------------- a learner's PR is continuable --
# The filter that decides the count is not the filter that decides --updates: a number the caller
# named and `gh pr view` answers for is a pull request this space continues, whatever trailer its
# commit carries. Before this, a learner's PR — no tracked worker, no spec file — was dropped by
# the count and then refused by --updates, so both doors shut on the same number.
LEARNPROJ="$WORK/learnproj"
mkdir -p "$LEARNPROJ"
printf 'x\n' >"$LEARNPROJ/a.txt"
git -C "$LEARNPROJ" init -q
git -C "$LEARNPROJ" -c core.hooksPath=/dev/null -c user.email=t@e -c user.name=t commit -q --allow-empty -m init
# A remote that answers nothing: an unfetchable branch fails here at once instead of over a network.
git -C "$LEARNPROJ" remote add origin "$WORK/nowhere"
"$SPACE" new --name learners --project "$LEARNPROJ" >/dev/null
# A second project, because a folder belongs to one space and the count cases need a space with
# no live workers of its own.
COUNTERPROJ="$WORK/counterproj"
mkdir -p "$COUNTERPROJ"
printf 'x\n' >"$COUNTERPROJ/b.txt"
git -C "$COUNTERPROJ" init -q
git -C "$COUNTERPROJ" -c core.hooksPath=/dev/null -c user.email=t@e -c user.name=t commit -q --allow-empty -m init
git -C "$COUNTERPROJ" remote add origin "$WORK/nowhere"
"$SPACE" new --name counter --project "$COUNTERPROJ" >/dev/null
# A real branch with a real trailer, fetched here, and main left where it was.
mkbranch() {
	local repo=$1 branch=$2 trailer=$3
	(
		cd "$repo" || exit 1
		git -c core.hooksPath=/dev/null -c user.email=t@e -c user.name=t checkout -q -B "$branch"
		if [ -n "$trailer" ]; then
			git -c core.hooksPath=/dev/null -c user.email=t@e -c user.name=t commit -q --allow-empty \
				-m 'chore: a change' -m "Agent-Slug: $trailer"
		else
			git -c core.hooksPath=/dev/null -c user.email=t@e -c user.name=t commit -q --allow-empty -m 'chore: a change'
		fi
		git update-ref "refs/remotes/origin/$branch" "$(git rev-parse HEAD)"
		git checkout -q -
	)
}
mkbranch "$LEARNPROJ" feat/learner learn-10-52-h
gh_set '[{"number":21,"headRefName":"feat/learner","updatedAt":"2020-01-01T00:00:00Z","url":"https://example.invalid/pull/21"}]'

new_case '--updates for a learner PR the count can never see'
run "$DELEGATE" spawn ln1 --space learners --cwd "$LEARNPROJ" --paths a.txt --updates 21 "finish the learner work"
if [ "$RC" -eq 0 ]; then pass 'a learner PR is continued instead of refused'; else fail 'a learner PR could not be continued' "$OUT"; fi
SPEC="$(sd learners)/specs/ln1.spawn.md"
if grep -q 'continuing PR #21 on' "$SPEC" && grep -q 'feat/learner' "$SPEC"; then
	pass 'the worker is told it continues PR #21 on its branch'
else
	fail 'the spec does not say which PR and branch this worker continues' "${SPEC:-missing}"
fi

new_case '--updates for a branch no record and no spec knows'
mkbranch "$LEARNPROJ" feat/nobody ghost-slug
gh_set '[{"number":22,"headRefName":"feat/nobody","updatedAt":"2020-01-01T00:00:00Z","url":"https://example.invalid/pull/22"}]'
run "$DELEGATE" spawn ln2 --space learners --cwd "$LEARNPROJ" --paths a.txt --updates 22 "finish that work"
if [ "$RC" -eq 0 ]; then pass 'the number gh answers for is enough'; else fail 'an unknown-slug PR was refused' "$OUT"; fi
if grep -q 'continuing PR #22 on' "$(sd learners)/specs/ln2.spawn.md"; then pass 'the spec names PR #22'; else fail 'the spec does not name PR #22'; fi

new_case '--updates for a number gh does not know'
gh_set '[{"number":21,"headRefName":"feat/learner","updatedAt":"2020-01-01T00:00:00Z","url":"https://example.invalid/pull/21"}]'
run "$DELEGATE" spawn ln3 --space learners --cwd "$LEARNPROJ" --paths a.txt --updates 99 "a PR that is not there"
if [ "$RC" -ne 0 ]; then pass 'it is refused'; else fail 'a number gh does not know was continued' "$OUT"; fi
case $OUT in
*"PR #99"*"gh does not know an open PR #99"*) pass 'the refusal names the number gh could not read' ;;
*) fail 'the refusal does not name the number' "$OUT" ;;
esac

new_case '--updates whose head branch cannot be fetched'
gh_set '[{"number":23,"headRefName":"feat/ghost","updatedAt":"2020-01-01T00:00:00Z","url":"https://example.invalid/pull/23"}]'
run "$DELEGATE" spawn ln4 --space learners --cwd "$LEARNPROJ" --paths a.txt --updates 23 "a branch that is nowhere"
if [ "$RC" -ne 0 ]; then pass 'it is refused'; else fail 'a branch that cannot be resolved was continued' "$OUT"; fi
case $OUT in
*"could not be fetched"*) pass 'the refusal says the branch is not fetchable' ;;
*) fail 'the refusal does not say the branch is not fetchable' "$OUT" ;;
esac
case $OUT in
*"git -C $LEARNPROJ fetch origin feat/ghost"*) pass 'the refusal names the fetch command' ;;
*) fail 'the refusal does not name the fetch command' "$OUT" ;;
esac

# ------------------------------------------------------- the count trusts the branch --
# Two PRs nothing here can classify: one learner trailer, one with no trailer at all. The branch
# is what decided, and both are counted — an over-count refuses a spawn and says why.
mkbranch "$COUNTERPROJ" feat/count1 learner-99
mkbranch "$COUNTERPROJ" feat/count2 ""
run "$SPACE" policy counter --max-open-prs 1
gh_set '[{"number":31,"headRefName":"feat/count1","updatedAt":"__RECENT__","url":"https://example.invalid/pull/31"},
         {"number":32,"headRefName":"feat/count2","updatedAt":"__RECENT__","url":"https://example.invalid/pull/32"}]'

new_case 'two unclassified pull requests are both counted'
run "$DELEGATE" spawn lc1 --space counter --cwd "$COUNTERPROJ" --paths b.txt "write b.txt"
if [ "$RC" -ne 0 ]; then pass 'the spawn is refused'; else fail 'two counted PRs did not stop a spawn' "$OUT"; fi
case $OUT in
*"has 2 open pull requests (#31, #32)"*) pass 'the refusal counts both and names both numbers' ;;
*) fail 'the refusal does not count and name both' "$OUT" ;;
esac
case $OUT in
*"--updates 31"*"--updates 32"*) pass 'it hands over the command that continues either one' ;;
*) fail 'it does not name --updates for both' "$OUT" ;;
esac

new_case 'delegate list marks the unclassified row'
run "$DELEGATE" list --space counter
case $OUT in
*"PR #31"*unclassified*) pass 'PR #31 is listed and marked unclassified' ;;
*) fail 'delegate list does not mark the unclassified PR' "$OUT" ;;
esac
case $OUT in
*"PR #32"*unclassified*) pass 'PR #32 is listed and marked unclassified' ;;
*) fail 'delegate list does not list PR #32' "$OUT" ;;
esac

# ------------------------------------------- a space counts its own work, not the repo's --
# #298 counted every open row so an over-count would be visible, and then a fork and a bot crowded
# a space out of its limit: remote-agent-swarm held 8 rows against a limit of 3, every spawn
# refused. A fork branch cannot be pushed to and no worker opens a pull request as a bot, so both
# are dropped here — from the owner and author `gh pr list` reports, never from the branch name.
OWNPROJ="$WORK/ownproj"
mkdir -p "$OWNPROJ"
printf 'x\n' >"$OWNPROJ/c.txt"
git -C "$OWNPROJ" init -q
git -C "$OWNPROJ" -c core.hooksPath=/dev/null -c user.email=t@e -c user.name=t commit -q --allow-empty -m init
git -C "$OWNPROJ" remote add origin git@github.com:me/ownproj.git
"$SPACE" new --name ownwork --project "$OWNPROJ" >/dev/null
mkbranch "$OWNPROJ" feat/ours ""
# Eight rows, the shape of remote-agent-swarm: seven fork or bot, one in-repo row with no trailer.
# Every row shares the one branch, because the branch name is exactly what must not decide this.
OWN_PRS='[{"number":61,"headRefName":"feat/ours","updatedAt":"__RECENT__","url":"https://example.invalid/pull/61","isCrossRepository":true,"headRepositoryOwner":{"login":"See-Horse"},"author":{"login":"See-Horse"}},
          {"number":62,"headRefName":"feat/ours","updatedAt":"__RECENT__","url":"https://example.invalid/pull/62","headRepositoryOwner":{"login":"stranger"}},
          {"number":63,"headRefName":"feat/ours","updatedAt":"__RECENT__","url":"https://example.invalid/pull/63","author":{"login":"dependabot[bot]"}},
          {"number":64,"headRefName":"feat/ours","updatedAt":"__RECENT__","url":"https://example.invalid/pull/64","author":{"login":"app/dependabot"}},
          {"number":65,"headRefName":"feat/ours","updatedAt":"__RECENT__","url":"https://example.invalid/pull/65","author":{"login":"renovate"}},
          {"number":66,"headRefName":"feat/ours","updatedAt":"__RECENT__","url":"https://example.invalid/pull/66","author":{"login":"renovate[bot]"}},
          {"number":67,"headRefName":"feat/ours","updatedAt":"__RECENT__","url":"https://example.invalid/pull/67","isCrossRepository":true,"author":{"login":"someone"}},
          {"number":68,"headRefName":"feat/ours","updatedAt":"__RECENT__","url":"https://example.invalid/pull/68","isCrossRepository":false,"headRepositoryOwner":{"login":"me"},"author":{"login":"me"}}]'
gh_set "$OWN_PRS"
: >"$GH_LOG"

new_case 'a fork and a bot are never this space work'
run "$DELEGATE" list --space ownwork --prs
case $OUT in
*"PR #68"*) pass 'the in-repo row is listed' ;;
*) fail 'the in-repo row is missing' "$OUT" ;;
esac
for bad in 61 62 63 64 65 66 67; do
	case $OUT in
	*"PR #$bad"*) fail "fork or bot PR #$bad was listed and counted" "$OUT" ;;
	*) pass "PR #$bad (fork or bot) is neither listed nor counted" ;;
	esac
done

new_case 'eight rows of which seven are fork or bot count as one'
run "$SPACE" policy ownwork --max-open-prs 3
run "$DELEGATE" spawn ow1 --space ownwork --cwd "$OWNPROJ" --paths c.txt "write c.txt"
if [ "$RC" -eq 0 ]; then
	pass 'a limit of three is not reached by one row of the eight'
else
	fail 'the fork and bot rows still count against the limit' "$OUT"
fi

# Two counted rows in this space, so the default view has something to summarise and a scoped
# listing has another space to leave out.
mkbranch "$OWNPROJ" feat/ours2 ""
gh_set '[{"number":68,"headRefName":"feat/ours","updatedAt":"__RECENT__","url":"https://example.invalid/pull/68","author":{"login":"me"}},
         {"number":69,"headRefName":"feat/ours2","updatedAt":"__RECENT__","url":"https://example.invalid/pull/69","author":{"login":"me"}}]'

new_case 'delegate list with no flags is the worker table plus one summary line'
run "$DELEGATE" list
case $OUT in
*"PR #"*) fail 'the default view still prints pull-request rows' "$OUT" ;;
*) pass 'no PR # row is printed' ;;
esac
case $OUT in
*"space(s) hold"*"open pull request(s)"*) pass 'one summary line counts them' ;;
*) fail 'the summary line is missing' "$OUT" ;;
esac
case $OUT in
*"delegate list --space <slug> --prs"*) pass 'the summary line names the command that shows them' ;;
*) fail 'the summary line does not name the command' "$OUT" ;;
esac
case $OUT in
*"ownwork"*) pass 'the worker table is still printed' ;;
*) fail 'the worker table is gone' "$OUT" ;;
esac

new_case '--space --prs lists that space and no other'
run "$DELEGATE" list --space ownwork --prs
case $OUT in
*"PR #68"*"PR #69"*) pass 'both of this space rows are listed' ;;
*) fail 'a row of this space is missing' "$OUT" ;;
esac
case $OUT in
*"PR #7 "*|*"PR #21"*|*"PR #31"*) fail 'another space row was printed' "$OUT" ;;
*) pass 'no row of another space is printed' ;;
esac

# ------------------------------------------------------- no global worker ceiling --
new_case 'workers in different spaces coexist with no global ceiling'
# There is no machine-wide worker ceiling: each space's own max_open_prs is the only limit. Eight
# tracked workers in demo must not stop a worker in a second space, and demo itself may hold more
# than eight when its own policy is unbounded.
EXTRA="$WORK/extra"
mkdir -p "$EXTRA"
printf 'y\n' >"$EXTRA/e.txt"
git -C "$EXTRA" init -q
git -C "$EXTRA" -c core.hooksPath=/dev/null -c user.email=t@e -c user.name=t commit -q --allow-empty -m init
"$SPACE" new --name extra --project "$EXTRA" >/dev/null
run "$SPACE" policy demo --max-open-prs unbounded
gh_set '[]'
for n in 1 2 3 4 5 6 7 8; do
	mkworker demo "c$n" "t-c$n"
done
printf 't-boss\n' >"$WORK/terms"
run "$DELEGATE" spawn e1 --space extra --cwd "$EXTRA" --paths e.txt "write one line in e.txt"
if [ "$RC" -eq 0 ]; then pass 'a worker in another space is allowed beside eight tracked workers'; else fail 'a global ceiling still refuses another space' "$OUT"; fi
run "$DELEGATE" spawn c9 --space demo --cwd "$PROJ" --paths a.txt "write nine lines"
if [ "$RC" -eq 0 ]; then pass 'a ninth worker in demo is allowed under its unbounded policy'; else fail 'a ninth worker in demo was still refused' "$OUT"; fi

# ------------------------------------------------------------- a space without git --
new_case 'a non-git space never looks for a branch'
NG="$WORK/nogit"
mkdir -p "$NG"
printf 'x\n' >"$NG/note.txt"
"$SPACE" new --name nogit --project "$NG" >/dev/null
rm -f "$(sd demo)/delegations.json"
run "$DELEGATE" spawn ng1 --space nogit --cwd "$NG" --paths note.txt "append one line to note.txt"
if [ "$RC" -eq 0 ]; then pass 'the spawn succeeds'; else fail 'the spawn failed' "$OUT"; fi
SPEC="$(sd nogit)/specs/ng1.spawn.md"
if grep -qi 'work directly in' "$SPEC"; then pass 'the spec says work directly in the folder'; else fail 'the spec does not say work directly in the folder'; fi
if grep -qi 'worktree add' "$SPEC"; then fail 'the spec still asks for a worktree'; else pass 'the spec asks for no worktree'; fi
if grep -q 'no git; the changed files' "$(sd nogit)/reports/ng1.md" || [ ! -f "$(sd nogit)/reports/ng1.md" ]; then
	pass 'the report skeleton asks for files, not a sha'
else
	fail 'the skeleton still asks for a commit sha'
fi
if grep -qi 'Agent-Slug' "$SPEC"; then fail 'the spec still asks for the commit trailers'; else pass 'the spec asks for no commit trailers'; fi

new_case 'finish on a non-git space records the change and closes'
sleep 1
printf 'changed\n' >>"$NG/note.txt"
mkdir -p "$(sd nogit)/reports"
cat >"$(sd nogit)/reports/ng1.md" <<'REPORT'
Mission: one line appended to note.txt, checked by reading it back

Review tier: Low

Test change: none: the folder has no test suite

## Evidence

Command: `cat note.txt`

Output (last 20 lines):

```
x
changed
```

Commit: none — the change is in the folder
REPORT
: >"$PF_LOG"
run "$DELEGATE" finish ng1
if [ "$RC" -eq 0 ]; then pass 'finish succeeds without git'; else fail 'finish failed on a non-git space' "$OUT"; fi
case $OUT in
*"no git"*) pass 'it says there is no git' ;;
*) fail 'it does not say why publish was skipped' "$OUT" ;;
esac
case $OUT in
*note.txt*) pass 'it lists the changed file' ;;
*) fail 'it does not name the changed file' "$OUT" ;;
esac
if grep -q -- '--only syntax' "$PF_LOG"; then pass 'preflight ran the code checks'; else fail 'preflight was not asked for the code checks' "$PF_LOG"; fi
if grep -q -- '--only behind' "$PF_LOG" || grep -q -- '--only body' "$PF_LOG"; then
	fail 'preflight was asked for the branch and PR checks' "$PF_LOG"
else
	pass 'preflight was not asked for behind or body'
fi
if grep -q 'publish was called' "$HERDR_LOG"; then fail 'publish ran without git'; else pass 'publish never ran'; fi
if [ -s "$(sd nogit)/delegations.json" ] && grep -q '"ng1"' "$(sd nogit)/delegations.json"; then
	fail 'the worker is still recorded after finish'
else
	pass 'the worker record is closed'
fi
DEC="$(sd nogit)/state/decisions.jsonl"
if grep -q '"publish".*"none"' "$DEC"; then pass 'the decision log records that nothing was published'; else fail 'no publish decision was recorded'; fi

printf '\n%d passed, %d failed\n' "$PASS_N" "$FAIL_N"
[ "$FAIL_N" -eq 0 ]
