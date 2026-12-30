#!/usr/bin/env bash
# Tests for `delegate clean`: a finished worker takes its debris with it, and nothing that is not
# debris is touched.
#
# Why these exist: `finish` is four steps — preflight, publish, wipe, close — and not one of them
# removed anything from disk. Measured 2026-12-09 in one project a space names: 51 worker
# worktrees, 863 MB, 49 local branches already merged into main, 79 directories under
# `$TMPDIR/pi-ci`. So the person cleaned by hand, twice in one day, because `AGENTS.md` told them
# to — a rule standing in for a missing verb. So:
#
#   1. `clean <slug>` removes that worker's worktree and its merged branch, and prints both lines;
#   2. a branch main does not have is kept, its worktree stays, and the count is printed;
#   3. `--force` deletes that same branch;
#   4. a worker with a live terminal (or an open record) is not touched, even by `--all`;
#   5. `--all` sweeps every space's project and prunes `git worktree list` to the clone alone;
#   6. `$TMPDIR/pi-ci` loses what is older than a week and keeps the newest five;
#   7. a stack whose working_dir is inside the removed worktree gets `compose -p <name> down`;
#   8. a stack outside every removed worktree is named and never composed down;
#   9. `--volumes` reaches that one argv and nothing else;
#  10. a network is a candidate only when its name starts with the stack, and one with a container
#      attached is left alone;
#  11. 49 merged branches go and the unmerged one stays, with its count.
#
# Everything runs against fixtures in $WORK: no network, no herdr, no real docker, and nothing
# written outside $WORK.
set -uo pipefail
# Not a worker's own suite: `clean` is the boss's side of the debris.
unset AGENT_SLUG

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
DELEGATE="$ROOT/bin/delegate"
[ -x "$DELEGATE" ] || {
	printf 'FATAL: %s is not executable\n' "$DELEGATE" >&2
	exit 1
}
for prog in node bash git awk find du; do
	command -v "$prog" >/dev/null 2>&1 || {
		printf 'FATAL: %s is not on PATH\n' "$prog" >&2
		exit 1
	}
done

WORK="$(mktemp -d)"
trap 'rm -rf -- "$WORK"' EXIT
export HOME="$WORK/home"
export PI_SPACE_ROOT="$WORK/root"
export PI_BOSS_ROOT="$WORK/root"
export PI_SPACE_RULES_TEMPLATE="$ROOT/agent/space-rules.md"
export DELEGATE_NO_REAP=1
# The CI logs are swept under $TMPDIR, so the fixture's own tmp is what gets swept.
export TMPDIR="$WORK/tmp"
SPACES="$PI_SPACE_ROOT/state/spaces"
mkdir -p "$HOME" "$WORK/stub" "$TMPDIR" "$WORK/projects" "$SPACES"

# A fake docker: every call is appended to $DOCKER_LOG, so a case can prove what was asked and, more
# importantly, what was not. Nothing here touches the machine's docker.
cat >"$WORK/stub/docker" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"${DOCKER_LOG:-/dev/null}"
case "$1 $2" in
"ps -a")
	printf '%s\t%s\n' "vakproef-inside" "${STACK_IN:-}"
	printf '%s\t%s\n' "vakproef-outside" "${STACK_OUT:-}"
	;;
"compose -p") exit 0 ;;
"volume ls") printf '%s\n' "vakproef-inside_pgdata" ;;
"network ls") printf 'bridge\nvakproef-inside_default\nhost\nnone\n' ;;
"network inspect") printf '%s\n' "${NET_ATTACHED:-1}" ;;
"network rm") exit 0 ;;
esac
exit 0
STUB
chmod +x "$WORK/stub/docker"

# herdr, saying one terminal is live and nothing about any other. `read` is what a spawn waits on;
# no case here spawns, but the answer is kept so the stub is the same shape as the real one.
cat >"$WORK/stub/hc" <<'STUB'
#!/usr/bin/env bash
case "$1" in
ls) printf '{"terminals":[{"address":"t1yy","agent":"pi","cwd":"/tmp","state":"live"}]}\n' ;;
read) printf 'escape interrupt\n' ;;
esac
exit 0
STUB
chmod +x "$WORK/stub/hc"

export PATH="$WORK/stub:$PATH"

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
word() { OUT=$("$@" 2>"$WORK/err"); RC=$?; ERR=$(cat "$WORK/err"); }
has() { case $OUT in *"$1"*) return 0 ;; esac; return 1; }

gitq() { git -c user.name=t -c user.email=t@example.invalid "$@"; }

# A project as a space names it: one commit on main, and nothing else.
mk_project() { # <dir>
	gitq init -q -b main "$1" >/dev/null 2>&1 || git -c init.defaultBranch=main init -q "$1"
	printf 'start\n' >"$1/a.txt"
	gitq -C "$1" add -A
	gitq -C "$1" commit -qm start
}

mk_space() { # <space> <project>
	mkdir -p "$SPACES/$1/reports" "$SPACES/$1/specs" "$SPACES/$1/state"
	printf '{"name":"%s","kind":"harness","project":"%s","git":true}\n' "$1" "$2" >"$SPACES/$1/space.json"
}

# A worktree at the convention every spec carries, with <n> commits on its branch.
mk_worktree() { # <project> <slug> <branch> [commits]
	local project=$1 slug=$2 branch=$3 n=${4:-1} i
	gitq -C "$project" worktree add -q ".worktrees/$slug" -b "$branch" >/dev/null 2>&1 || return 1
	i=1
	while [ "$i" -le "$n" ]; do
		printf '%s %s\n' "$slug" "$i" >"$project/.worktrees/$slug/$slug-$i.txt"
		gitq -C "$project/.worktrees/$slug" add -A
		gitq -C "$project/.worktrees/$slug" commit -qm "$slug work $i"
		i=$((i + 1))
	done
}

merge_into_main() { # <project> <branch>
	gitq -C "$1" merge -q --no-ff -m "merge $2 into main" "$2" >/dev/null 2>&1
}

# The archive a close leaves: the only record of a finished worker that names its project. `clean`
# runs after close, so this is the fixture that matches reality.
closed_rec() { # <space> <slug> <project>
	local f="$SPACES/$1/state/delegations.closed.json"
	mkdir -p "$(dirname "$f")"
	SPACE_NAME=$1 SLUG=$2 PROJ=$3 node -e '
		const fs = require("fs");
		const file = process.argv[1];
		let j = {};
		try { j = JSON.parse(fs.readFileSync(file, "utf8")); } catch {}
		j[process.env.SLUG] = { slug: process.env.SLUG, kind: "tab", spaceName: process.env.SPACE_NAME,
			cwd: process.env.PROJ, branch: "main", closedAt: "2026-12-09T00:00:00Z" };
		fs.writeFileSync(file, JSON.stringify(j, null, 2) + "\n");' "$f"
}

# An open record: a worker that has not been closed, with the terminal herdr answers for.
live_rec() { # <space> <slug> <project> <terminal>
	local f="$SPACES/$1/delegations.json"
	SPACE_NAME=$1 SLUG=$2 PROJ=$3 TERM=$4 node -e '
		const fs = require("fs");
		const file = process.argv[1];
		let j = {};
		try { j = JSON.parse(fs.readFileSync(file, "utf8")); } catch {}
		j[process.env.SLUG] = { slug: process.env.SLUG, kind: "tab", spaceName: process.env.SPACE_NAME,
			tab: "tb-" + process.env.SLUG, cwd: process.env.PROJ, terminal: process.env.TERM, branch: "main", attempt: 1 };
		fs.writeFileSync(file, JSON.stringify(j, null, 2) + "\n");' "$f"
}

wt_count() { git -C "$1" worktree list 2>/dev/null | wc -l | tr -d ' '; }
branch_exists() { git -C "$1" show-ref --verify --quiet "refs/heads/$2"; }

# ---------------------------------------- 1. a closed worker's merged debris goes --
new_case 'clean <slug> removes the worktree and its merged branch'
A="$WORK/projects/alpha"
mk_project "$A"
mk_space alpha "$A"
mk_worktree "$A" w-merged feat/merged 1 || fail 'could not cut the merged worktree'
merge_into_main "$A" feat/merged
closed_rec alpha w-merged "$A"
word "$DELEGATE" clean w-merged
if [ "$RC" -eq 0 ]; then pass 'clean exited 0'; else fail "clean exited $RC" "$OUT" "$ERR"; fi
if has "removed worktree $A/.worktrees/w-merged"; then pass 'the worktree removal is printed'; else fail 'no removed-worktree line' "$OUT"; fi
if has 'deleted branch feat/merged'; then pass 'the merged branch deletion is printed'; else fail 'no deleted-branch line' "$OUT"; fi
if has 'cleaned 1 worktrees, 1 branches, 0 tmp dirs'; then pass 'the summary counts both'; else fail 'the summary does not count both' "$OUT"; fi
if [ -d "$A/.worktrees/w-merged" ]; then fail 'the worktree is still on disk' "$OUT"; else pass 'the worktree is gone from disk'; fi
if branch_exists "$A" feat/merged; then fail 'the merged branch is still on disk' "$OUT"; else pass 'the merged branch is gone'; fi
if [ "$(wt_count "$A")" = 1 ]; then pass 'git worktree list is pruned to the clone'; else fail "worktree list still has $(wt_count "$A") entries" "$(git -C "$A" worktree list)"; fi

# ---------------------------------------- 2. an unmerged branch keeps its worktree --
new_case 'a branch with commits main does not have is kept, with its count'
mk_worktree "$A" w-ahead feat/ahead 3 || fail 'could not cut the ahead worktree'
closed_rec alpha w-ahead "$A"
word "$DELEGATE" clean w-ahead
if has 'kept branch feat/ahead: 3 commits not in main'; then pass 'the refusal names the count'; else fail 'the count is not printed' "$OUT"; fi
if has 'kept worktree'; then pass 'the worktree is said to be kept'; else fail 'nothing says the worktree was kept' "$OUT"; fi
if [ -d "$A/.worktrees/w-ahead" ]; then pass 'the worktree is still on disk'; else fail 'the worktree was removed anyway'; fi
if branch_exists "$A" feat/ahead; then pass 'the branch is still on disk'; else fail 'the branch was deleted anyway'; fi

# ---------------------------------------- 3. --force deletes it --
new_case '--force deletes that same branch'
word "$DELEGATE" clean w-ahead --force
if [ "$RC" -eq 0 ]; then pass 'clean --force exited 0'; else fail "clean --force exited $RC" "$OUT" "$ERR"; fi
if has 'deleted branch feat/ahead (3 commits not in main, forced)'; then pass 'the forced deletion is printed'; else fail 'no forced-deletion line' "$OUT"; fi
if [ -d "$A/.worktrees/w-ahead" ]; then fail 'the worktree survived --force' "$OUT"; else pass 'the worktree is gone'; fi
if branch_exists "$A" feat/ahead; then fail 'the branch survived --force' "$OUT"; else pass 'the branch is gone'; fi

# ---------------------------------------- 4. a live worker is never touched --
new_case 'a worker with a live terminal is not touched, even by --all'
mk_worktree "$A" w-live feat/live 1 || fail 'could not cut the live worktree'
merge_into_main "$A" feat/live
live_rec alpha w-live "$A" t1yy
word "$DELEGATE" clean --all --space alpha
if [ -d "$A/.worktrees/w-live" ]; then pass 'the live worker keeps its worktree'; else fail 'the live worker lost its worktree' "$OUT"; fi
if branch_exists "$A" feat/live; then pass 'the live worker keeps its branch'; else fail 'the live worker lost its branch' "$OUT"; fi
if has "kept worktree $A/.worktrees/w-live (worker w-live is still open"; then pass 'the sweep says why it was kept'; else fail 'the kept worktree is not named' "$OUT"; fi

# ---------------------------------------- 5. --all sweeps two projects --
new_case '--all removes both fixture worktrees and prunes each list to the clone'
B="$WORK/projects/beta"
mk_project "$B"
mk_space beta "$B"
mk_worktree "$B" w-b feat/b 1 || fail 'could not cut the beta worktree'
merge_into_main "$B" feat/b
closed_rec beta w-b "$B"
mk_worktree "$A" w-a2 feat/a2 1 || fail 'could not cut the second alpha worktree'
merge_into_main "$A" feat/a2
closed_rec alpha w-a2 "$A"
word "$DELEGATE" clean --all
if [ "$RC" -eq 0 ]; then pass 'clean --all exited 0'; else fail "clean --all exited $RC" "$OUT" "$ERR"; fi
if [ -d "$B/.worktrees/w-b" ]; then fail 'beta still holds its worktree' "$OUT"; else pass 'beta worktree removed'; fi
if [ -d "$A/.worktrees/w-a2" ]; then fail 'alpha still holds its worktree' "$OUT"; else pass 'alpha worktree removed'; fi
if [ "$(wt_count "$B")" = 1 ]; then pass 'beta worktree list is bare'; else fail "beta still lists $(wt_count "$B")" "$(git -C "$B" worktree list)"; fi
if [ "$(wt_count "$A")" = 1 ]; then fail "alpha still lists $(wt_count "$A") — the live worker should be the only extra" "$(git -C "$A" worktree list)"; else pass 'alpha lists only what it may not touch'; fi
if [ -d "$A/.worktrees/w-live" ]; then pass 'the live worker survived a second sweep'; else fail 'the live worker was removed by --all' "$OUT"; fi

# ---------------------------------------- 6. $TMPDIR/pi-ci keeps the newest five --
new_case 'the CI logs lose what is older than a week and keep the newest five'
CI="$TMPDIR/pi-ci"
mkdir -p "$CI"
i=0
while [ "$i" -lt 70 ]; do
	i=$((i + 1))
	mkdir -p "$CI/old-$i"
	printf 'log line\n' >"$CI/old-$i/log.txt"
	touch -d '30 days ago' "$CI/old-$i"
done
i=0
while [ "$i" -lt 6 ]; do
	i=$((i + 1))
	mkdir -p "$CI/new-$i"
done
word "$DELEGATE" clean --all
if has 'tmp: freed '; then pass 'the sweep prints what the logs cost'; else fail 'no tmp line' "$OUT"; fi
if has '(kept 5)' || has '(kept 6)'; then pass 'the kept count is printed'; else fail 'the kept count is missing' "$OUT"; fi
REM=$(ls "$CI" | wc -l | tr -d ' ')
if [ "$REM" = 6 ]; then pass 'the 70 old directories are gone and the 6 fresh ones stay'; else fail "$REM directories are left, not 6" "$(ls "$CI" | head -5)"; fi
if [ -d "$CI/new-6" ] && [ -d "$CI/new-1" ]; then pass 'the newest directories are still there'; else fail 'a fresh directory was swept'; fi
if [ -d "$CI/old-1" ]; then fail 'the oldest fixture survived' "$OUT"; else pass 'the oldest fixture is gone'; fi

# ---------------------------------------- 7-9. docker, exactly --
new_case 'a stack inside the removed worktree is composed down, one outside is named'
C="$WORK/projects/gamma"
mk_project "$C"
mk_space gamma "$C"
mkdir -p "$C/docker"
printf 'services: {}\n' >"$C/docker/compose.yaml"
mk_worktree "$C" w-docker feat/docker 1 || fail 'could not cut the docker worktree'
merge_into_main "$C" feat/docker
mkdir -p "$C/.worktrees/w-docker/docker"
printf 'services: {}\n' >"$C/.worktrees/w-docker/docker/compose.yaml"
closed_rec gamma w-docker "$C"
DOCKER_LOG="$WORK/docker.log"
export DOCKER_LOG
: >"$DOCKER_LOG"
STACK_IN="$C/.worktrees/w-docker/docker"
STACK_OUT="$C/docker"
export STACK_IN STACK_OUT
word "$DELEGATE" clean w-docker
if has 'down stack vakproef-inside'; then pass 'the stack inside the worktree is taken down'; else fail 'no down line for the inside stack' "$OUT" "$(cat "$DOCKER_LOG")"; fi
if grep -q 'compose -p vakproef-inside down$' "$DOCKER_LOG"; then pass 'the argv is compose -p <name> down'; else fail 'the compose argv is not compose -p <name> down' "$(cat "$DOCKER_LOG")"; fi
if grep -q -- '--volumes' "$DOCKER_LOG"; then fail 'down was called with --volumes by default' "$(cat "$DOCKER_LOG")"; else pass 'no --volumes by default'; fi
if has "kept stack vakproef-outside (working_dir $C/docker, not a worktree)"; then pass 'the stack outside a worktree is named and kept'; else fail 'the kept stack is not printed' "$OUT"; fi
if grep -q 'compose -p vakproef-outside' "$DOCKER_LOG"; then fail 'the outside stack was composed down' "$(cat "$DOCKER_LOG")"; else pass 'no docker call takes the outside stack down'; fi

new_case '--volumes reaches that one argv and nothing else'
: >"$DOCKER_LOG"
mk_worktree "$C" w-docker2 feat/docker2 1 || fail 'could not cut the second docker worktree'
merge_into_main "$C" feat/docker2
mkdir -p "$C/.worktrees/w-docker2/docker"
printf 'services: {}\n' >"$C/.worktrees/w-docker2/docker/compose.yaml"
closed_rec gamma w-docker2 "$C"
STACK_IN="$C/.worktrees/w-docker2/docker"
word "$DELEGATE" clean w-docker2 --volumes
if grep -q 'compose -p vakproef-inside down --volumes' "$DOCKER_LOG"; then pass 'the one argv carries --volumes'; else fail 'down did not get --volumes' "$(cat "$DOCKER_LOG")"; fi
VOL=$(grep -c -- '--volumes' "$DOCKER_LOG")
if [ "$VOL" = 1 ]; then pass 'no other argv carries --volumes'; else fail "--volumes appears $VOL times" "$(cat "$DOCKER_LOG")"; fi

# ---------------------------------------- 10. networks, exactly --
new_case 'a network is a candidate only by name, and one with a container attached stays'
: >"$DOCKER_LOG"
mk_worktree "$C" w-net feat/net 1 || fail 'could not cut the network worktree'
merge_into_main "$C" feat/net
mkdir -p "$C/.worktrees/w-net/docker"
printf 'services: {}\n' >"$C/.worktrees/w-net/docker/compose.yaml"
closed_rec gamma w-net "$C"
STACK_IN="$C/.worktrees/w-net/docker"
NET_ATTACHED=1
export NET_ATTACHED
word "$DELEGATE" clean w-net
if has 'kept network vakproef-inside_default: 1 container attached'; then pass 'the attached network is kept and named'; else fail 'the attached network is not named as kept' "$OUT"; fi
if grep -q 'network rm' "$DOCKER_LOG"; then fail 'a network with a container attached was removed' "$(cat "$DOCKER_LOG")"; else pass 'nothing was removed'; fi
if grep -qE 'network inspect.* (bridge|host|none)$' "$DOCKER_LOG"; then fail 'bridge, host or none was inspected' "$(cat "$DOCKER_LOG")"; else pass 'bridge, host and none are never candidates'; fi

# ---------------------------------------- 11. 49 merged branches, one unmerged --
new_case '49 merged branches go and the unmerged one stays with its count'
E="$WORK/projects/eps"
mk_project "$E"
mk_space eps "$E"
i=1
while [ "$i" -le 49 ]; do
	gitq -C "$E" branch "merged-$i" main
	i=$((i + 1))
done
mk_worktree "$E" scratch feat/eps-unmerged 3 || fail 'could not cut the unmerged worktree'
gitq -C "$E" worktree remove --force "$E/.worktrees/scratch" >/dev/null 2>&1
word "$DELEGATE" clean --all --space eps
if has '49 branches'; then pass 'the summary counts 49 deleted branches'; else fail 'the summary does not count 49 branches' "$OUT"; fi
if has 'kept branch feat/eps-unmerged: 3 commits not in main'; then pass 'the unmerged branch is kept with its count'; else fail 'the unmerged branch is not named with its count' "$OUT"; fi
LEFT=$(git -C "$E" for-each-ref --format='%(refname:short)' refs/heads/ | grep -c '^merged-' || true)
if [ "$LEFT" = 0 ]; then pass 'every merged branch is gone'; else fail "$LEFT merged branches are left" "$(git -C "$E" branch --list 'merged-*' | head -3)"; fi
if branch_exists "$E" feat/eps-unmerged; then pass 'the unmerged branch is still on disk'; else fail 'the unmerged branch was deleted'; fi

printf '\n%d passed, %d failed\n' "$PASS_N" "$FAIL_N"
[ "$FAIL_N" -eq 0 ]
