#!/usr/bin/env bash
# P1-3 redesign B: lossless paths and claims.
#
# These cases pin the three properties the redesign exists for:
#   F3 — complete non-Git change derivation (no `head -100` truncation) and a legacy record with
#        no declared paths is derived from its spec + changed files, failing closed when the spec
#        is missing/unreadable instead of answering "nothing held";
#   F6 — path sets cross every boundary losslessly: complete branch diffs, NUL-separated Git
#        status/diff output (UTF-8, octal-quoted names, embedded newlines, leading/trailing spaces),
#        structured PR file lists (and an explicit refusal when only a lossy/quoted list exists),
#        and comma/pipe names that the legacy comma/pipe record format cannot represent are refused
#        instead of truncated or re-split;
#   N1 — the reserved `-` sentinel conflict is gone: `-` and normalized `./-` are ordinary declared
#        path claims, recorded as `-` and held like any other path.
#
# No network, no desktop app, no pi: herdr, hc, gh, jev and the runner are stubs, and everything is
# written under $WORK.
set -uo pipefail
unset AGENT_SLUG

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
DELEGATE=${PI_LOSSLESS_DELEGATE:-$ROOT/bin/delegate}
SPACE=${PI_LOSSLESS_SPACE:-$ROOT/bin/space}
for f in "$DELEGATE" "$SPACE"; do
	[ -x "$f" ] || {
		printf 'FATAL: %s is not executable\n' "$f" >&2
		exit 1
	}
done

WORK="$(mktemp -d)"
trap 'rm -rf -- "$WORK"' EXIT
export HOME="$WORK/home"
export PI_SPACE_ROOT="$WORK/root"
export PI_BOSS_ROOT="$WORK/root"
export PI_LEGACY_BOSS_ROOT="$WORK/legacy"
export PI_SPACE_RULES_TEMPLATE="$ROOT/agent/space-rules.md"
mkdir -p "$HOME" "$PI_SPACE_ROOT/bin" "$WORK/stub" "$WORK/legacy/state" "$WORK/terms" "$WORK/diffs" "$WORK/files"
export DELEGATE_POLL_SECONDS=0
export PATH="$WORK/stub:$PI_SPACE_ROOT/bin:$PATH"
export HERDR_LOG="$WORK/herdr.log"
export GH_LOG="$WORK/gh.log"
export GH_PRS="$WORK/prs.json"
export GH_DIFF_DIR="$WORK/diffs"
export GH_FILES_DIR="$WORK/files"
export HC_TERMS="$WORK/terms/live"
printf '[]\n' >"$GH_PRS"
: >"$GH_LOG"
: >"$HC_TERMS"
: >"$HERDR_LOG"

printf '#!/bin/sh\nexit 0\n' >"$WORK/stub/sleep"
cat >"$WORK/stub/herdr-app" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$HERDR_LOG"
case "$1 $2" in
"do space.new") printf '{"space":"s1","tab":"tb1","pane":"p1","terminal":"t1"}\n' ;;
"do tab.new")
	slug=$(printf '%s\n' "$*" | sed -n 's/.*--name \([^ ]*\).*/\1/p')
	printf '%s\n' "$slug" >>"$HC_TERMS"
	if [ -n "${RES_SNAPSHOT_RECORD:-}" ] && [ -n "${RES_SNAPSHOT_DIR:-}" ]; then
		mkdir -p "$RES_SNAPSHOT_DIR"
		[ -f "$RES_SNAPSHOT_RECORD" ] && cp "$RES_SNAPSHOT_RECORD" "$RES_SNAPSHOT_DIR/$slug.json"
	fi
	if [ -n "${RES_PROBE_CMD:-}" ] && [ "${RES_PROBE_ACTIVE:-0}" != 1 ]; then
		( cd "${RES_PROBE_CWD:-$PWD}" && RES_PROBE_ACTIVE=1 "$RES_PROBE_CMD" spawn "$RES_PROBE_SLUG" \
			--cwd "$RES_PROBE_CWD" --paths "$RES_PROBE_PATHS" "probe an overlapping spawn on a starting reservation" \
			>"$RES_PROBE_LOG" 2>&1 ) || true
	fi
	printf '{"space":"s1","tab":"tb-%s","pane":"p-%s","terminal":"t-%s"}\n' "$slug" "$slug" "$slug"
	;;
"do tab.close") printf '{}\n' ;;
"ls "*) printf '{"spaces":[]}\n' ;;
*) printf '{}\n' ;;
esac
STUB
cat >"$WORK/stub/hc" <<'STUB'
#!/usr/bin/env bash
case "$1" in
ls)
	printf '{"terminals":[{"id":"t-boss","state":"idle"}'
	if [ -f "${HC_TERMS:-/nonexistent}" ]; then
		while IFS= read -r t; do [ -n "$t" ] && printf ',{"id":"t-%s","state":"idle"}' "$t"; done <"$HC_TERMS"
	fi
	printf ']}\n'
	;;
read) printf 'escape interrupt\n' ;;
send) exit 0 ;;
*) printf '{}\n' ;;
esac
STUB
cat >"$WORK/stub/ss" <<'STUB'
#!/usr/bin/env bash
case "$1" in
-ltn) printf 'State  Recv-Q Send-Q Local Address:Port Peer Address:Port Process\n' ;;
esac
exit 0
STUB
cat >"$WORK/stub/gh" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$GH_LOG"
if [ "$1 $2" = "pr diff" ]; then
	if [ -f "${GH_DIFF_DIR:-/nonexistent}/$3" ]; then cat "${GH_DIFF_DIR:-/nonexistent}/$3"; exit 0; fi
	exit 1
fi
if [ "$1 $2" = "pr view" ]; then
	if [ -f "${GH_FILES_DIR:-/nonexistent}/$3" ]; then cat "${GH_FILES_DIR:-/nonexistent}/$3"; exit 0; fi
	exit 1
fi
cat "${GH_PRS:-/dev/null}"
STUB
cat >"$PI_SPACE_ROOT/bin/jev" <<'STUB'
#!/usr/bin/env bash
case "$1" in
plan) printf '{"mode":"bare","route":"remote","thinking":"medium","reason":"stub jev","answered":{"mode":"bare","route":"remote","thinking":"medium"}}\n' ;;
*) printf '{}\n' ;;
esac
STUB
printf '#!/usr/bin/env bash\nexit 0\n' >"$PI_SPACE_ROOT/bin/pi-bare"
chmod +x "$WORK/stub/"* "$PI_SPACE_ROOT/bin/"*

# Deterministic fault injection for the offline races below: wrappers are only put on PATH for
# the one spawn under test, and pass every normal call straight through to the real tool.
REAL_NODE=$(command -v node)
if [ -x /usr/bin/git ]; then REAL_GIT=/usr/bin/git; else REAL_GIT=$(command -v git); fi
REAL_FIND=$(command -v find)
export REAL_NODE REAL_GIT REAL_FIND
WRAP="$WORK/wrap"
mkdir -p "$WRAP"
cat >"$WRAP/node" <<'WRAP'
#!/usr/bin/env bash
if [ -n "${NODE_REMOVE_PROJECT:-}" ] && [ "${1:-}" = "-e" ] && [ "${3:-}" = "worker-claim" ] && [ ! -f "${NODE_MARK:-/nonexistent}" ]; then
	touch "$NODE_MARK"
	mv "$NODE_REMOVE_PROJECT" "$NODE_REMOVE_BACKUP"
fi
exec "$REAL_NODE" "$@"
WRAP
cat >"$WRAP/find" <<'WRAP'
#!/usr/bin/env bash
if [ -n "${FIND_MUTATE_SPEC:-}" ] && [ ! -f "${FIND_MARK:-/nonexistent}" ] && grep -q -- '-print0' <<<"$*" && grep -q -- '-newer' <<<"$*"; then
	touch "$FIND_MARK"
	case "${FIND_MUTATE_MODE:-change}" in
	change) printf 'changed during derivation\n' >>"$FIND_MUTATE_SPEC" ;;
	remove) rm -f "$FIND_MUTATE_SPEC" ;;
	esac
fi
exec "$REAL_FIND" "$@"
WRAP
cat >"$WRAP/git" <<'WRAP'
#!/usr/bin/env bash
if [ -n "${RACE_RECORD_FILE:-}" ] && [ ! -f "${RACE_MARK:-/nonexistent}" ] && grep -q -- 'diff --name-only -z' <<<"$*"; then
	touch "$RACE_MARK"
	RACE_RECORD_FILE="$RACE_RECORD_FILE" "$REAL_NODE" -e '
		const fs = require("fs");
		const file = process.env.RACE_RECORD_FILE;
		const j = JSON.parse(fs.readFileSync(file, "utf8"));
		for (const k of Object.keys(j)) {
			const e = j[k];
			e.kind = "tab";
			e.state = "starting";
			e.startingToken = "replacement-token";
			delete e.paths;
		}
		fs.writeFileSync(file, JSON.stringify(j, null, 2) + "\n");
	' || exit 1
fi
exec "$REAL_GIT" "$@"
WRAP
chmod +x "$WRAP/"*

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
has() { case $OUT in *"$1"*) return 0 ;; *) return 1 ;; esac; }
tabs() { grep -cF 'do tab.new' "$HERDR_LOG" 2>/dev/null || true; }

# space_make <name> <project> — create a fresh space record on a project that already exists.
space_make() {
	local name=$1 proj=$2
	run "$SPACE" new --name "$name" --project "$proj"
	if [ "$RC" -ne 0 ]; then
		fail "space $name could not be made" "$OUT"
		return 1
	fi
	mkdir -p "$(sd "$name")/specs" "$(sd "$name")/reports"
	printf '# Worker fixture\n\nMission: fixture\n' >"$(sd "$name")/specs/fixture.md"
	touch -t 202001010000 "$(sd "$name")/specs/fixture.md"
}

# add_record <space> <slug> <cwd> <branch-or-empty> <spec-or-empty> [<paths>]
# Write a worker record directly: the legacy shape without `paths`, or with an explicit claim.
add_record() {
	local space=$1 slug=$2 cwd=$3 branch=$4 spec=$5 paths=${6-__ABSENT__}
	mkdir -p "$(sd "$space")/reports"
	local report
	report=$(sd "$space")/reports/$slug.md
	rm -f "$report"
	SD_FILE="$(sd "$space")/delegations.json" SLUG="$slug" CWD="$cwd" BRANCH="$branch" \
		SPEC="$spec" PATHS="$paths" REPORT="$report" node -e '
		const fs = require("fs");
		const [file, slug] = process.argv.slice(1);
		let j = {};
		try { j = JSON.parse(fs.readFileSync(file, "utf8")); } catch (e) {}
		const e = {
			slug,
			space: "s1",
			spaceName: process.env.SPACE_NAME || "fixture",
			tab: "tb-" + slug,
			pane: "p-" + slug,
			terminal: "t-" + slug,
			cwd: process.env.CWD,
			mode: "bare",
			thinking: "medium",
			spec: process.env.SPEC,
			report: process.env.REPORT
		};
		if (process.env.BRANCH) e.branch = process.env.BRANCH;
		if (process.env.PATHS !== "__ABSENT__") e.paths = process.env.PATHS;
		j[slug] = e;
		fs.writeFileSync(file, JSON.stringify(j, null, 2) + "\n");
	' "$(sd "$space")/delegations.json" "$slug"
	printf '%s\n' "$slug" >>"$HC_TERMS"
}

# add_starting_record <space> <slug> <cwd> <spec> [<paths>] — a valid not-yet-started reservation.
add_starting_record() {
	local space=$1 slug=$2 cwd=$3 spec=$4 paths=${5-__ABSENT__}
	mkdir -p "$(sd "$space")/reports"
	START_FILE="$(sd "$space")/delegations.json" START_SLUG="$slug" START_CWD="$cwd" \
		START_SPEC="$spec" START_PATHS="$paths" \
		START_REPORT="$(sd "$space")/reports/$slug.md" node -e '
		const fs = require("fs");
		const [file, slug] = process.argv.slice(1);
		let j = {};
		try { j = JSON.parse(fs.readFileSync(file, "utf8")); } catch (e) {}
		const e = {
			slug, kind: "tab", state: "starting", startingToken: "start-token-" + slug,
			started: "2020-01-01T00:00:00.000Z",
			space: "s1", spaceName: "fixture", cwd: process.env.START_CWD,
			spec: process.env.START_SPEC, report: process.env.START_REPORT,
			branch: null
		};
		if (process.env.START_PATHS !== "__ABSENT__") e.paths = process.env.START_PATHS;
		j[slug] = e;
		fs.writeFileSync(file, JSON.stringify(j, null, 2) + "\n");
	' "$(sd "$space")/delegations.json" "$slug"
}

git_project() { # <dir> — init a git project with a committed base on main and an origin remote.
	local dir=$1
	mkdir -p "$dir"
	printf 'base\n' >"$dir/base.txt"
	git -C "$dir" init -q -b main
	git -C "$dir" -c core.hooksPath=/dev/null -c user.email=t@e -c user.name=t add -A
	git -C "$dir" -c core.hooksPath=/dev/null -c user.email=t@e -c user.name=t commit -q -m base
	git -C "$dir" remote add origin git@github.com:me/lossless.git
}

# ============================================================ F3: complete non-Git change derivation

new_case 'F3: a non-Git legacy claim sees all 101 changed paths, including the last'
PROJ101="$WORK/proj101"
mkdir -p "$PROJ101"
"$SPACE" new --name ng101 --project "$PROJ101" >/dev/null 2>&1
mkdir -p "$(sd ng101)/specs" "$(sd ng101)/reports"
printf '# legacy\n' >"$(sd ng101)/specs/leg101.md"
touch -t 202001010000 "$(sd ng101)/specs/leg101.md"
for n in $(seq -w 1 100); do printf 'x\n' >"$PROJ101/a$n.txt"; done
printf 'overlap\n' >"$PROJ101/zz-last.txt"
add_record ng101 leg101 "$PROJ101" "" "$(sd ng101)/specs/leg101.md"
before_tabs=$(tabs)
run "$DELEGATE" spawn new101 --cwd "$PROJ101" --paths zz-last.txt "change a disjoint file"
if [ "$RC" -ne 0 ]; then pass 'the spawn is refused by the 101st changed path'; else fail 'the 101st path was hidden by a 100-line cap' "$OUT"; fi
if has 'zz-last.txt' && has 'worker leg101'; then pass 'the refusal names the holder and its last path'; else fail 'the refusal does not name the worker and path' "$OUT"; fi
if [ "$(tabs)" = "$before_tabs" ]; then pass 'no tab was opened for the refused spawn'; else fail 'a tab was opened for a refused spawn'; fi

new_case 'F3: a legacy non-Git claim with a missing spec fails closed'
PROJMISS="$WORK/projmiss"
mkdir -p "$PROJMISS"
"$SPACE" new --name ngmiss --project "$PROJMISS" >/dev/null 2>&1
add_record ngmiss legmiss "$PROJMISS" "" "$(sd ngmiss)/specs/does-not-exist.md"
before_tabs=$(tabs)
run "$DELEGATE" spawn nex --cwd "$PROJMISS" --paths fresh.txt "write something new"
if [ "$RC" -ne 0 ]; then pass 'the spawn is refused instead of treating the claim as empty'; else fail 'a missing spec derived as no held path' "$OUT"; fi
if has 'spec' && has 'is missing' && has 'worker legmiss'; then pass 'the refusal names the missing spec and the worker'; else fail 'the refusal lacks the specific missing-spec cause' "$OUT"; fi
if [ "$(tabs)" = "$before_tabs" ]; then pass 'no tab was opened for the missing-spec refusal'; else fail 'a tab was opened despite the missing spec'; fi

new_case 'F3: an unreadable project, spec, changed spec or changed record fail closed with a cause'
# Unreadable project directory at derivation time.
PROJUNR="$WORK/projunreadable"
mkdir -p "$PROJUNR"
space_make ngunread "$PROJUNR"
printf 'x\n' >"$PROJUNR/changed.txt"
add_record ngunread legunread "$PROJUNR" "" "$(sd ngunread)/specs/fixture.md"
chmod 000 "$PROJUNR"
before_tabs=$(tabs)
run "$DELEGATE" spawn nexunread --cwd "$PROJUNR" --paths other.txt "write something new"
chmod 755 "$PROJUNR"
if [ "$RC" -ne 0 ] && has 'project' && has 'missing or unreadable'; then pass 'an unreadable project refuses with its specific cause'; else fail 'an unreadable project was not refused specifically' "$OUT"; fi
if [ "$(tabs)" = "$before_tabs" ]; then pass 'no tab was opened for the unreadable project'; else fail 'a tab was opened despite the unreadable project'; fi

# Project disappearing during worker-claim after spawn's own directory check.
PROJMV="$WORK/projmissingduring"
mkdir -p "$PROJMV"
space_make ngmv "$PROJMV"
printf 'x\n' >"$PROJMV/changed.txt"
add_record ngmv legmv "$PROJMV" "" "$(sd ngmv)/specs/fixture.md"
rm -f "$WORK/node-mv.mark"
before_tabs=$(tabs)
run env PATH="$WRAP:$PATH" NODE_REMOVE_PROJECT="$PROJMV" NODE_REMOVE_BACKUP="$WORK/projmissingduring.bak" \
	NODE_MARK="$WORK/node-mv.mark" "$DELEGATE" spawn nexmv --cwd "$PROJMV" --paths other.txt "write something new"
[ -d "$WORK/projmissingduring.bak" ] && mv "$WORK/projmissingduring.bak" "$PROJMV"
if [ "$RC" -ne 0 ] && has 'project' && has 'missing or unreadable'; then pass 'a project missing during derivation refuses with its specific cause'; else fail 'a project disappearing during derivation was not refused specifically' "$OUT"; fi
if [ "$(tabs)" = "$before_tabs" ]; then pass 'no tab was opened for the missing project'; else fail 'a tab was opened despite the missing project'; fi

# Existing but unreadable spec file.
PROJSPECU="$WORK/projspecunread"
mkdir -p "$PROJSPECU"
space_make ngspecu "$PROJSPECU"
printf '# unreadable\n' >"$(sd ngspecu)/specs/unreadable.md"
touch -t 202001010000 "$(sd ngspecu)/specs/unreadable.md"
printf 'x\n' >"$PROJSPECU/changed.txt"
add_record ngspecu leguread "$PROJSPECU" "" "$(sd ngspecu)/specs/unreadable.md"
chmod 000 "$(sd ngspecu)/specs/unreadable.md"
before_tabs=$(tabs)
run "$DELEGATE" spawn nexspecu --cwd "$PROJSPECU" --paths other.txt "write something new"
chmod 644 "$(sd ngspecu)/specs/unreadable.md"
if [ "$RC" -ne 0 ] && has 'spec' && has 'is unreadable' && has 'leguread'; then pass 'an existing unreadable spec refuses with its specific cause'; else fail 'an unreadable spec was not refused specifically' "$OUT"; fi
if [ "$(tabs)" = "$before_tabs" ]; then pass 'no tab was opened for the unreadable spec'; else fail 'a tab was opened despite the unreadable spec'; fi

# Spec changing during the non-Git find.
PROJSON="$WORK/projspecchanged"
mkdir -p "$PROJSON"
space_make ngchange "$PROJSON"
printf '# original\n' >"$(sd ngchange)/specs/changing.md"
touch -t 202001010000 "$(sd ngchange)/specs/changing.md"
printf 'x\n' >"$PROJSON/changed.txt"
add_record ngchange legspecchange "$PROJSON" "" "$(sd ngchange)/specs/changing.md"
rm -f "$WORK/find-change.mark"
before_tabs=$(tabs)
run env PATH="$WRAP:$PATH" FIND_MUTATE_SPEC="$(sd ngchange)/specs/changing.md" FIND_MUTATE_MODE=change \
	FIND_MARK="$WORK/find-change.mark" "$DELEGATE" spawn nexspecchange --cwd "$PROJSON" --paths other.txt "write something new"
if [ "$RC" -ne 0 ] && has 'spec' && has 'changed while' && has 'legspecchange'; then pass 'a spec changing during derivation refuses with its specific cause'; else fail 'a changing spec was not refused specifically' "$OUT"; fi
if [ "$(tabs)" = "$before_tabs" ]; then pass 'no tab was opened for the changing spec'; else fail 'a tab was opened despite the changing spec'; fi

# Spec disappearing during the non-Git find.
PROJDIS="$WORK/projspecgone"
mkdir -p "$PROJDIS"
space_make nggone "$PROJDIS"
printf '# original\n' >"$(sd nggone)/specs/gone.md"
touch -t 202001010000 "$(sd nggone)/specs/gone.md"
printf 'x\n' >"$PROJDIS/changed.txt"
add_record nggone legspecgone "$PROJDIS" "" "$(sd nggone)/specs/gone.md"
rm -f "$WORK/find-gone.mark"
before_tabs=$(tabs)
run env PATH="$WRAP:$PATH" FIND_MUTATE_SPEC="$(sd nggone)/specs/gone.md" FIND_MUTATE_MODE=remove \
	FIND_MARK="$WORK/find-gone.mark" "$DELEGATE" spawn nexspecgone --cwd "$PROJDIS" --paths other.txt "write something new"
if [ "$RC" -ne 0 ] && has 'spec' && has 'disappeared or became unreadable while' && has 'legspecgone'; then pass 'a spec disappearing during derivation refuses with its specific cause'; else fail 'a disappearing spec was not refused specifically' "$OUT"; fi
if [ "$(tabs)" = "$before_tabs" ]; then pass 'no tab was opened for the disappearing spec'; else fail 'a tab was opened despite the disappearing spec'; fi

# Worker record changing state/token during a Git branch claim derivation.
PROJRACE="$WORK/projrecordrace"
git_project "$PROJRACE"
git -C "$PROJRACE" branch -q feat/race
space_make ngrecordrace "$PROJRACE"
add_record ngrecordrace legrace "$PROJRACE" feat/race "$(sd ngrecordrace)/specs/fixture.md"
rm -f "$WORK/git-race.mark"
cp "$(sd ngrecordrace)/delegations.json" "$WORK/record-race-backup.json"
before_tabs=$(tabs)
run env PATH="$WRAP:$PATH" RACE_RECORD_FILE="$(sd ngrecordrace)/delegations.json" \
	RACE_MARK="$WORK/git-race.mark" "$DELEGATE" spawn nexrecordrace --cwd "$PROJRACE" --paths other.txt "write something new"
cp "$WORK/record-race-backup.json" "$(sd ngrecordrace)/delegations.json"
if [ "$RC" -ne 0 ] && has 'starting reservation has no declared paths' && has 'legrace'; then pass 'a record changing state/token during derivation is re-read and refuses fail-closed'; else fail 'a record changing during derivation was accepted from the stale snapshot' "$OUT"; fi
if [ "$(tabs)" = "$before_tabs" ]; then pass 'no tab was opened for the changed-record race'; else fail 'a tab was opened despite the changed-record race'; fi

new_case 'F3: non-Git find exclusions are project-relative, not parent-directory matches'
idx=0
for parent in .worktrees node_modules .git .venv __pycache__; do
	idx=$((idx + 1))
	P="$WORK/parents/$parent/proj"
	mkdir -p "$P"
	space_make "ngparent$idx" "$P"
	printf '# spec\n' >"$(sd "ngparent$idx")/specs/old.md"
	touch -t 202001010000 "$(sd "ngparent$idx")/specs/old.md"
	printf 'x\n' >"$P/changed.txt"
	add_record "ngparent$idx" "legparent$idx" "$P" "" "$(sd "ngparent$idx")/specs/old.md"
	run "$DELEGATE" spawn "nexparent$idx" --cwd "$P" --paths changed.txt "write a disjoint file"
	if [ "$RC" -ne 0 ] && has "worker legparent$idx" && has 'changed.txt'; then
		pass "project under parent $parent finds and holds changed.txt"
	else
		fail "project under parent $parent lost its changed path" "$OUT"
	fi
done

new_case 'F3/N1: non-Git explicit records combine declared and derived paths; starting reservations keep declared paths'
PROJCOMBO="$WORK/projcombo"
mkdir -p "$PROJCOMBO/docs"
space_make ngcombo "$PROJCOMBO"
printf '# old\n' >"$(sd ngcombo)/specs/old.md"
touch -t 202001010000 "$(sd ngcombo)/specs/old.md"
printf 'a\n' >"$PROJCOMBO/docs/a.txt"
printf 'b\n' >"$PROJCOMBO/docs/b.txt"
add_record ngcombo legcombo "$PROJCOMBO" "" "$(sd ngcombo)/specs/old.md" "docs/a.txt"
run "$DELEGATE" spawn nexoutside --cwd "$PROJCOMBO" --paths docs/b.txt "write outside the declared path"
if [ "$RC" -ne 0 ] && has 'worker legcombo' && has 'docs/b.txt'; then pass 'an active explicit non-Git claim also holds a changed path outside its declaration'; else fail 'a changed path outside an explicit non-Git declaration was missed' "$OUT"; fi
run "$DELEGATE" spawn nexinside --cwd "$PROJCOMBO" --paths docs/a.txt "write the declared path"
if [ "$RC" -ne 0 ] && has 'worker legcombo' && has 'docs/a.txt'; then pass 'the declared path is held together with derived paths'; else fail 'the declared path was overwritten by derived paths' "$OUT"; fi

new_case 'F3: an explicit non-Git record with a missing spec fails closed with its cause'
PROJEXMISS="$WORK/projexplicitmiss"
mkdir -p "$PROJEXMISS"
space_make ngexmiss "$PROJEXMISS"
add_record ngexmiss explicitmiss "$PROJEXMISS" "" "$(sd ngexmiss)/specs/missing.md" "docs/a.txt"
printf 'c\n' >"$PROJEXMISS/docs-c.txt"
before_tabs=$(tabs)
run "$DELEGATE" spawn nexexmiss --cwd "$PROJEXMISS" --paths docs-c.txt "write a disjoint file"
if [ "$RC" -ne 0 ] && has 'spec' && has 'is missing' && has 'explicitmiss'; then pass 'an explicit record with a missing spec still fails closed with the specific cause'; else fail 'an explicit record skipped the missing-spec derivation' "$OUT"; fi
if [ "$(tabs)" = "$before_tabs" ]; then pass 'no tab was opened for the explicit missing-spec refusal'; else fail 'a tab was opened despite the explicit missing spec'; fi

new_case 'N1: a starting reservation keeps its declared path without deriving changes'
PROJSTARTC="$WORK/projstartclaim"
mkdir -p "$PROJSTARTC"
space_make ngstartclaim "$PROJSTARTC"
add_starting_record ngstartclaim startleg "$PROJSTARTC" "$(sd ngstartclaim)/specs/missing.md" "docs/start.txt"
run "$DELEGATE" spawn nexstartoverlap --cwd "$PROJSTARTC" --paths docs/start.txt "overlap the starting reservation"
if [ "$RC" -ne 0 ] && has 'worker startleg' && has 'docs/start.txt'; then pass 'a starting reservation keeps and holds its declared path'; else fail 'a starting reservation lost its declared claim or failed on the missing spec' "$OUT"; fi

new_case 'F3/N1: explicit claims in a non-Git space are held and derived, not overwritten'
PROJNG="$WORK/projng"
mkdir -p "$PROJNG"
"$SPACE" new --name ngown --project "$PROJNG" >/dev/null 2>&1
run "$DELEGATE" spawn nga --cwd "$PROJNG" --paths docs/one.txt "write one file"
if [ "$RC" -eq 0 ]; then pass 'the first non-Git worker spawns with its claim'; else fail 'the first non-Git spawn was refused' "$OUT"; fi
run "$DELEGATE" spawn ngb --cwd "$PROJNG" --paths docs/one.txt "write the same file"
if [ "$RC" -ne 0 ]; then pass 'the second spawn on the declared path is refused'; else fail 'a declared claim was not held in a non-Git space' "$OUT"; fi
if has 'worker nga' && has 'docs/one.txt'; then pass 'the refusal names worker nga and the path'; else fail 'the refusal lacks the holder or path' "$OUT"; fi
run "$DELEGATE" spawn ngc --cwd "$PROJNG" --paths docs/two.txt "write another file"
if [ "$RC" -eq 0 ]; then pass 'a disjoint declaration still spawns'; else fail 'a disjoint declaration was refused' "$OUT"; fi

new_case 'F6: explicit declarations keep significant whitespace and refuse a pipe'
PROJWS="$WORK/projws"
mkdir -p "$PROJWS"
"$SPACE" new --name ngws --project "$PROJWS" >/dev/null 2>&1
run "$DELEGATE" spawn wsa --cwd "$PROJWS" --paths " docs/space.txt " "claim a name with surrounding spaces"
if [ "$RC" -eq 0 ]; then pass 'the spaced declaration spawns'; else fail 'the spaced declaration was refused as blank' "$OUT"; fi
if grep -qF '"paths": " docs/space.txt "' "$(sd ngws)/delegations.json"; then pass 'the record preserves leading and trailing spaces'; else fail 'the record trimmed the declared path' "$(cat "$(sd ngws)/delegations.json")"; fi
run "$DELEGATE" spawn wsb --cwd "$PROJWS" --paths " docs/space.txt " "claim the exact same spaced path"
if [ "$RC" -ne 0 ] && has 'worker wsa'; then pass 'the exact spaced claim is held'; else fail 'the spaced claim was not held exactly' "$OUT"; fi
run "$DELEGATE" spawn wsc --cwd "$PROJWS" --paths "docs/space.txt" "claim the trimmed sibling"
if [ "$RC" -eq 0 ]; then pass 'the trimmed sibling is a different path and spawns'; else fail 'the trimmed path was compared as the spaced one' "$OUT"; fi
run "$DELEGATE" spawn wsd --cwd "$PROJWS" --paths 'docs/a|b.txt' "claim a pipe path"
if [ "$RC" -ne 0 ] && has 'contains a pipe'; then pass 'a pipe in a declaration is refused losslessly'; else fail 'a pipe declaration was accepted lossy' "$OUT"; fi

new_case 'F6: declared paths keep one or more trailing newlines through record and overlap gate'
for count in 1 2; do
	PROJNL="$WORK/projnl$count"
	mkdir -p "$PROJNL"
	space_make "nl$count" "$PROJNL"
	if [ "$count" = 1 ]; then path=$'docs/trail\n'; trimmed='docs/trail'; else path=$'docs/trail2\n\n'; trimmed='docs/trail2'; fi
	first="nlfirst$count"
	snapdir="$WORK/snap-nl$count"
	run env RES_SNAPSHOT_RECORD="$(sd "nl$count")/delegations.json" RES_SNAPSHOT_DIR="$snapdir" \
		"$DELEGATE" spawn "$first" --cwd "$PROJNL" --paths "$path" "claim a name with $count trailing newline(s)"
	if [ "$RC" -eq 0 ]; then pass "$count trailing newline(s): the first spawn succeeds"; else fail "$count trailing newline(s): the first spawn was refused" "$OUT"; fi
	if EXPECT="$path" node -e '
		const fs = require("fs");
		const e = JSON.parse(fs.readFileSync(process.argv[1], "utf8"))[process.argv[2]];
		if (!e || e.state !== "starting" || e.paths !== process.env.EXPECT) process.exit(1);' "$snapdir/$first.json" "$first"; then
		pass "$count trailing newline(s): the starting reservation stores the exact path"
	else
		fail "$count trailing newline(s): the starting reservation trimmed the path" "$(cat "$snapdir/$first.json" 2>/dev/null)"
	fi
	if EXPECT="$path" node -e '
		const fs = require("fs");
		const j = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
		if (j[process.argv[2]].paths !== process.env.EXPECT) process.exit(1);' "$(sd "nl$count")/delegations.json" "$first"; then
		pass "$count trailing newline(s): the record stores the exact path"
	else
		fail "$count trailing newline(s): the record trimmed the path" "$(cat "$(sd "nl$count")/delegations.json")"
	fi
	run "$DELEGATE" spawn "nlsecond$count" --cwd "$PROJNL" --paths "$path" "claim the exact trailing-newline path again"
	if [ "$RC" -ne 0 ] && has "worker $first" && has 'already held'; then
		pass "$count trailing newline(s): a second spawn on the exact path is refused"
	else
		fail "$count trailing newline(s): the trailing-newline claim was not held exactly" "$OUT"
	fi
	run "$DELEGATE" spawn "nlthird$count" --cwd "$PROJNL" --paths "$trimmed" "claim the trimmed sibling"
	if [ "$RC" -eq 0 ]; then pass "$count trailing newline(s): the trimmed path is a different claim and spawns"; else fail "$count trailing newline(s): the trimmed path overlapped the newline path" "$OUT"; fi
done

# ============================================================ F6: lossless derived worker paths

new_case 'F6: a legacy Git worker diff keeps Unicode, leading/trailing spaces and newlines'
PROJG="$WORK/projg"
git_project "$PROJG"
git -C "$PROJG" branch -q feat/weird
git -C "$PROJG" worktree add -q "$PROJG/.worktrees/wx" feat/weird
mkdir -p "$PROJG/.worktrees/wx/docs"
printf 'a\n' >"$PROJG/.worktrees/wx/docs/é.txt"
printf 'b\n' >"$PROJG/.worktrees/wx/docs/ lead.txt"
printf 'c\n' >"$PROJG/.worktrees/wx/docs/trail.txt "
printf 'd\n' >"$PROJG/.worktrees/wx/docs/nl"$'\n'"name.txt"
git -C "$PROJG/.worktrees/wx" -c core.hooksPath=/dev/null -c user.email=t@e -c user.name=t add -A
git -C "$PROJG/.worktrees/wx" -c core.hooksPath=/dev/null -c user.email=t@e -c user.name=t commit -q -m weird
space_make gpath "$PROJG"
add_record gpath legweird "$PROJG" feat/weird "$(sd gpath)/specs/fixture.md"

run "$DELEGATE" spawn wu --cwd "$PROJG" --paths "docs/é.txt" "touch another file"
if [ "$RC" -ne 0 ] && has 'worker legweird'; then pass 'a UTF-8 path from a git diff is held exactly'; else fail 'the Unicode branch path was not held' "$OUT"; fi
run "$DELEGATE" spawn wl --cwd "$PROJG" --paths "docs/ lead.txt" "touch another file"
if [ "$RC" -ne 0 ] && has 'worker legweird'; then pass 'a leading-space path is not trimmed away'; else fail 'the leading-space path was trimmed or missed' "$OUT"; fi
run "$DELEGATE" spawn wt --cwd "$PROJG" --paths "docs/trail.txt " "touch another file"
if [ "$RC" -ne 0 ] && has 'worker legweird'; then pass 'a trailing-space path is not trimmed away'; else fail 'the trailing-space path was trimmed or missed' "$OUT"; fi
run "$DELEGATE" spawn wn --cwd "$PROJG" --paths "docs/nl"$'\n'"name.txt" "touch another file"
if [ "$RC" -ne 0 ] && has 'worker legweird'; then pass 'an embedded newline path is held as one path'; else fail 'the embedded-newline path was lost' "$OUT"; fi
run "$DELEGATE" spawn wok --cwd "$PROJG" --paths "docs/lead.txt" "write a different trimmed path"
if [ "$RC" -eq 0 ]; then pass 'the trimmed sibling docs/lead.txt is disjoint and spawns'; else fail 'a trimmed path was treated as equal to the space-prefixed file' "$OUT"; fi

new_case 'F6: a legacy worktree dirty status keeps UTF-8 and spaces (NUL status)'
PROJW="$WORK/projw"
git_project "$PROJW"
git -C "$PROJW" branch -q feat/dirty
git -C "$PROJW" worktree add -q "$PROJW/.worktrees/legwd" feat/dirty
mkdir -p "$PROJW/.worktrees/legwd/docs"
printf 'dirty\n' >"$PROJW/.worktrees/legwd/docs/é dirty.txt"
space_make wdirty "$PROJW"
add_record wdirty legwd "$PROJW" feat/dirty "$(sd wdirty)/specs/fixture.md"
run "$DELEGATE" spawn wd --cwd "$PROJW" --paths "docs/é dirty.txt" "touch another file"
if [ "$RC" -ne 0 ] && has 'worker legwd'; then pass 'a worktree status path with UTF-8 and a space is held'; else fail 'the dirty worktree path was missed or re-quoted' "$OUT"; fi

new_case 'F6: comma and pipe in derived Git paths refuse losslessly instead of being split'
for sep in comma pipe; do
	PROJS="$WORK/proj-$sep"
	git_project "$PROJS"
	git -C "$PROJS" branch -q feat/sep
	git -C "$PROJS" worktree add -q "$PROJS/.worktrees/wp" feat/sep
	mkdir -p "$PROJS/.worktrees/wp/docs"
	if [ "$sep" = comma ]; then
		printf 's\n' >"$PROJS/.worktrees/wp/docs/a,b.txt"
	else
		printf 's\n' >"$PROJS/.worktrees/wp/docs/a|b.txt"
	fi
	git -C "$PROJS/.worktrees/wp" -c core.hooksPath=/dev/null -c user.email=t@e -c user.name=t add -A
	git -C "$PROJS/.worktrees/wp" -c core.hooksPath=/dev/null -c user.email=t@e -c user.name=t commit -q -m sep
	space_make "sep$sep" "$PROJS"
	add_record "sep$sep" "leg$sep" "$PROJS" feat/sep "$(sd "sep$sep")/specs/fixture.md"
	run "$DELEGATE" spawn "spawn$sep" --cwd "$PROJS" --paths ok.txt "touch a disjoint file"
	if [ "$RC" -ne 0 ] && has "contains a $sep" && has 'cannot be represented losslessly'; then
		pass "a $sep in a derived path is explicitly refused"
	else
		fail "a $sep in a derived path was split or ignored" "$OUT"
	fi
done

new_case 'F6: a Git path starting with U+FEFF keeps its BOM in branch and worktree extraction'
PROJBOM="$WORK/projbom"
git_project "$PROJBOM"
git -C "$PROJBOM" branch -q feat/bom
git -C "$PROJBOM" worktree add -q "$PROJBOM/.worktrees/legbom" feat/bom
BOM=$'\ufeff'
printf 'bom\n' >"$PROJBOM/.worktrees/legbom/${BOM}bom.txt"
git -C "$PROJBOM/.worktrees/legbom" -c core.hooksPath=/dev/null -c user.email=t@e -c user.name=t add -A
git -C "$PROJBOM/.worktrees/legbom" -c core.hooksPath=/dev/null -c user.email=t@e -c user.name=t commit -q -m bom
space_make bombspace "$PROJBOM"
add_record bombspace legbom "$PROJBOM" feat/bom "$(sd bombspace)/specs/fixture.md"
before_tabs=$(tabs)
run "$DELEGATE" spawn bombexact --cwd "$PROJBOM" --paths "${BOM}bom.txt" "touch the exact BOM path"
if [ "$RC" -ne 0 ] && has 'worker legbom'; then
	case $OUT in
	*"${BOM}bom.txt"*) pass 'the BOM-prefixed Git path is kept and holds the exact claim' ;;
	*) fail 'the BOM-prefixed Git path was decoded without its BOM' "$OUT" ;;
	esac
else
	fail 'the BOM-prefixed Git path was not derived with its BOM' "$OUT"
fi
if [ "$(tabs)" = "$before_tabs" ]; then pass 'no tab was opened for the exact BOM overlap'; else fail 'a tab was opened despite the BOM overlap'; fi
run "$DELEGATE" spawn bombplain --cwd "$PROJBOM" --paths bom.txt "touch the non-BOM sibling"
if [ "$RC" -eq 0 ]; then pass 'the non-BOM sibling is a separate path and spawns'; else fail 'the non-BOM sibling was confused with the BOM path' "$OUT"; fi

# ============================================================ F6: lossless PR file lists

new_case 'F6: structured PR file lists keep Unicode, spaces and newlines'
PROJPR="$WORK/projpr"
git_project "$PROJPR"
space_make prpath "$PROJPR"
PR_TS=$(date -u +%Y-%m-%dT%H:%M:%SZ)
printf '[{"number":8,"headRefName":"feat/pr","updatedAt":"%s","url":"https://example.invalid/pull/8"}]\n' "$PR_TS" >"$GH_PRS"
node -e '
	const fs=require("fs");
	fs.writeFileSync(process.argv[1], JSON.stringify({files:[
		{path:"docs/é.txt"},{path:" docs/ lead.txt"},{path:"docs/trail.txt "},{path:"docs/nl\nname.txt"}
	]}));' "$GH_FILES_DIR/8"
run "$DELEGATE" spawn pru --cwd "$PROJPR" --paths "docs/é.txt" "touch another file"
if [ "$RC" -ne 0 ] && has 'PR #8'; then pass 'a Unicode file from the structured PR list is held exactly'; else fail 'structured Unicode PR path was missed' "$OUT"; fi
run "$DELEGATE" spawn prl --cwd "$PROJPR" --paths " docs/ lead.txt" "touch another file"
if [ "$RC" -ne 0 ] && has 'PR #8'; then pass 'a leading-space PR path is not trimmed'; else fail 'leading-space PR path was trimmed or missed' "$OUT"; fi
run "$DELEGATE" spawn prt --cwd "$PROJPR" --paths "docs/trail.txt " "touch another file"
if [ "$RC" -ne 0 ] && has 'PR #8'; then pass 'a trailing-space PR path is not trimmed'; else fail 'trailing-space PR path was trimmed or missed' "$OUT"; fi
run "$DELEGATE" spawn prn --cwd "$PROJPR" --paths "docs/nl"$'\n'"name.txt" "touch another file"
if [ "$RC" -ne 0 ] && has 'PR #8'; then pass 'an embedded-newline PR path stays one path'; else fail 'embedded-newline PR path was lost' "$OUT"; fi
run "$DELEGATE" spawn prok --cwd "$PROJPR" --paths "docs/lead.txt" "write the trimmed sibling"
if [ "$RC" -eq 0 ]; then pass 'a disjoint trimmed sibling still spawns'; else fail 'a trimmed path collided with the space-prefixed PR path' "$OUT"; fi

new_case 'F6: PR paths that cannot be represented losslessly refuse explicitly'
for kind in comma pipe capped; do
	PROJPR2="$WORK/projpr-$kind"
	git_project "$PROJPR2"
	space_make "pr$kind" "$PROJPR2"
	printf '[{"number":9,"headRefName":"feat/pr9","updatedAt":"%s","url":"https://example.invalid/pull/9"}]\n' "$PR_TS" >"$GH_PRS"
	rm -f "$GH_FILES_DIR/9" "$GH_DIFF_DIR/9"
	if [ "$kind" = comma ]; then
		node -e 'require("fs").writeFileSync(process.argv[1],JSON.stringify({files:[{path:"docs/a,b.txt"}]}))' "$GH_FILES_DIR/9"
	elif [ "$kind" = pipe ]; then
		node -e 'require("fs").writeFileSync(process.argv[1],JSON.stringify({files:[{path:"docs/a|b.txt"}]}))' "$GH_FILES_DIR/9"
	else
		node -e 'const fs=require("fs");const files=[];for(let i=0;i<100;i++)files.push({path:"docs/f"+String(i).padStart(3,"0")+".txt"});fs.writeFileSync(process.argv[1],JSON.stringify({files}))' "$GH_FILES_DIR/9"
	fi
	run "$DELEGATE" spawn "prspawn$kind" --cwd "$PROJPR2" --paths ok.txt "touch a disjoint file"
	if [ "$RC" -ne 0 ]; then pass "$kind PR path list refuses"; else fail "$kind PR path list silently allowed a spawn" "$OUT"; fi
	case $kind in
	comma) has 'contains a comma' && has 'cannot be represented losslessly' && pass 'the refusal names the comma and losslessness' || fail 'comma refusal is not explicit' "$OUT" ;;
	pipe) has 'contains a pipe' && has 'cannot be represented losslessly' && pass 'the refusal names the pipe and losslessness' || fail 'pipe refusal is not explicit' "$OUT" ;;
	capped) has '100-file cap' && has 'completeness cannot be proven' && pass 'the 100-file cap refuses fail-closed' || fail 'the cap refusal is not explicit' "$OUT" ;;
	esac
done

new_case 'F6: a quoted gh pr diff fallback refuses losslessly; plain fallback paths retain spaces'
PROJPR3="$WORK/projpr-fallback"
git_project "$PROJPR3"
space_make prfall "$PROJPR3"
printf '[{"number":11,"headRefName":"feat/pr11","updatedAt":"%s","url":"https://example.invalid/pull/11"}]\n' "$PR_TS" >"$GH_PRS"
rm -f "$GH_FILES_DIR/11" "$GH_DIFF_DIR/11"
printf '"docs/\\303\\251.txt"\n' >"$GH_DIFF_DIR/11"
run "$DELEGATE" spawn prq --cwd "$PROJPR3" --paths ok.txt "touch a disjoint file"
if [ "$RC" -ne 0 ] && has 'Git-quoted' && has 'cannot be represented losslessly'; then pass 'a Git-quoted fallback line is refused explicitly'; else fail 'a Git-quoted fallback line was accepted lossy' "$OUT"; fi
printf ' docs/ lead.txt\n' >"$GH_DIFF_DIR/11"
run "$DELEGATE" spawn prs --cwd "$PROJPR3" --paths " docs/ lead.txt" "touch another file"
if [ "$RC" -ne 0 ] && has 'PR #11'; then pass 'a plain fallback line keeps its leading space as the claimed path'; else fail 'plain fallback trimmed a leading-space path' "$OUT"; fi
printf 'docs/a\nb.txt\n' >"$GH_DIFF_DIR/11"
before_tabs=$(tabs)
run "$DELEGATE" spawn pramb --cwd "$PROJPR3" --paths completely-disjoint.txt "touch a disjoint file"
if [ "$RC" -ne 0 ] && has 'ambiguous' && has 'structured gh pr view --json files'; then pass 'an ambiguous multi-line fallback output refuses instead of becoming two claims'; else fail 'ambiguous line-based PR output was accepted' "$OUT"; fi
if [ "$(tabs)" = "$before_tabs" ]; then pass 'no tab was opened for the ambiguous fallback refusal'; else fail 'a tab was opened despite ambiguous PR output'; fi
printf '{not json\n' >"$GH_FILES_DIR/11"
run "$DELEGATE" spawn prbadview --cwd "$PROJPR3" --paths another-disjoint.txt "touch a disjoint file"
rm -f "$GH_FILES_DIR/11"
if [ "$RC" -ne 0 ] && has 'structured file list is malformed'; then pass 'a malformed structured PR answer refuses without falling back to lines'; else fail 'a malformed structured PR answer fell back to a lossy source' "$OUT"; fi
printf '' >"$GH_DIFF_DIR/11"
rm -f "$GH_FILES_DIR/11"
before_tabs=$(tabs)
run "$DELEGATE" spawn prempty --cwd "$PROJPR3" --paths empty-fallback-disjoint.txt "touch a disjoint file"
if [ "$RC" -ne 0 ] && has 'PR #11' && has 'line-based changed-path output is empty' && has 'structured gh pr view --json files'; then pass 'an empty line-based PR fallback refuses fail-closed with the structured source named'; else fail 'an empty line-based PR fallback was treated as no claims' "$OUT"; fi
if [ "$(tabs)" = "$before_tabs" ]; then pass 'no tab was opened for the empty fallback refusal'; else fail 'a tab was opened despite empty PR fallback'; fi

# ============================================================ N1: `-` is an ordinary claim, not a sentinel

new_case 'N1: - and ./- are ordinary claims, recorded and held'
PROJD="$WORK/projdash"
mkdir -p "$PROJD"
space_make dashone "$PROJD"
SNAP1="$WORK/snap-dashone"
PROBE1="$WORK/probe-dashone.log"
: >"$PROBE1"
before_tabs=$(tabs)
run env RES_SNAPSHOT_RECORD="$(sd dashone)/delegations.json" RES_SNAPSHOT_DIR="$SNAP1" \
	RES_PROBE_CMD="$DELEGATE" RES_PROBE_CWD="$PROJD" RES_PROBE_SLUG="dashprobe" \
	RES_PROBE_PATHS="./-" RES_PROBE_LOG="$PROBE1" \
	"$DELEGATE" spawn dasha --cwd "$PROJD" --paths - "claim the dash file"
if [ "$RC" -eq 0 ]; then pass 'spawn with --paths - succeeds'; else fail 'the old reserved sentinel refused an ordinary path' "$OUT"; fi
if node -e 'const fs=require("fs"); const e=JSON.parse(fs.readFileSync(process.argv[1],"utf8"))[process.argv[2]]; if(!e || e.state!=="starting" || !e.startingToken) process.exit(1);' "$SNAP1/dasha.json" dasha; then pass 'at tab.new the reservation copy still has state starting'; else fail 'the tab.new reservation snapshot lost state starting' "$(cat "$SNAP1/dasha.json" 2>/dev/null)"; fi
if node -e 'const fs=require("fs"); const e=JSON.parse(fs.readFileSync(process.argv[1],"utf8"))[process.argv[2]]; if(!e || e.paths!=="-") process.exit(1);' "$SNAP1/dasha.json" dasha; then pass 'at tab.new the reservation copy holds paths -'; else fail 'the tab.new reservation snapshot lost its - claim' "$(cat "$SNAP1/dasha.json" 2>/dev/null)"; fi
probe_out=$(cat "$PROBE1" 2>/dev/null || true)
if grep -qF 'worker dasha' <<<"$probe_out" && grep -qF 'already held' <<<"$probe_out"; then pass 'an overlapping spawn during the starting reservation is refused by dasha'; else fail 'an overlapping spawn during the starting reservation was not refused' "$probe_out"; fi
if [ "$(tabs)" = "$((before_tabs + 1))" ]; then pass 'only the outer spawn opened a tab during the reservation probe'; else fail 'the nested overlap probe opened a tab' "$(cat "$HERDR_LOG")"; fi
if grep -q '"paths": "-"' "$(sd dashone)/delegations.json"; then pass 'the record stores - as the declared path claim'; else fail 'the record lost the - claim' "$(cat "$(sd dashone)/delegations.json")"; fi
run "$DELEGATE" spawn dashb --cwd "$PROJD" --paths ./- "claim the same file normalized"
if [ "$RC" -ne 0 ]; then pass 'a second spawn on normalized ./- is refused'; else fail 'the normalized ./- claim was not held' "$OUT"; fi
if has 'worker dasha' && has 'already held'; then pass 'the refusal names worker dasha'; else fail 'the refusal does not name the - holder' "$OUT"; fi

new_case 'N1: ./- normalizes to - and a later - claim is refused'
PROJD2="$WORK/projdash2"
mkdir -p "$PROJD2"
space_make dashtwo "$PROJD2"
SNAP2="$WORK/snap-dashtwo"
PROBE2="$WORK/probe-dashtwo.log"
: >"$PROBE2"
before_tabs=$(tabs)
run env RES_SNAPSHOT_RECORD="$(sd dashtwo)/delegations.json" RES_SNAPSHOT_DIR="$SNAP2" \
	RES_PROBE_CMD="$DELEGATE" RES_PROBE_CWD="$PROJD2" RES_PROBE_SLUG="dashprobe2" \
	RES_PROBE_PATHS="-" RES_PROBE_LOG="$PROBE2" \
	"$DELEGATE" spawn dashc --cwd "$PROJD2" --paths ./- "claim the normalized dash file"
if [ "$RC" -eq 0 ]; then pass 'spawn with --paths ./- succeeds'; else fail 'the first normalized dash spawn was refused' "$OUT"; fi
if node -e 'const fs=require("fs"); const e=JSON.parse(fs.readFileSync(process.argv[1],"utf8"))[process.argv[2]]; if(!e || e.state!=="starting") process.exit(1);' "$SNAP2/dashc.json" dashc; then pass 'at tab.new the normalized reservation copy has state starting'; else fail 'the normalized reservation snapshot lost state starting' "$(cat "$SNAP2/dashc.json" 2>/dev/null)"; fi
if node -e 'const fs=require("fs"); const e=JSON.parse(fs.readFileSync(process.argv[1],"utf8"))[process.argv[2]]; if(!e || e.paths!=="-") process.exit(1);' "$SNAP2/dashc.json" dashc; then pass 'at tab.new the normalized reservation copy holds paths -'; else fail 'the normalized reservation snapshot lost its - claim' "$(cat "$SNAP2/dashc.json" 2>/dev/null)"; fi
probe_out=$(cat "$PROBE2" 2>/dev/null || true)
if grep -qF 'worker dashc' <<<"$probe_out" && grep -qF 'already held' <<<"$probe_out"; then pass 'an overlapping - spawn during the normalized reservation is refused by dashc'; else fail 'the normalized reservation did not refuse overlapping - spawn' "$probe_out"; fi
if [ "$(tabs)" = "$((before_tabs + 1))" ]; then pass 'only the normalized outer spawn opened a tab during the probe'; else fail 'the nested - overlap probe opened a tab' "$(cat "$HERDR_LOG")"; fi
if grep -q '"paths": "-"' "$(sd dashtwo)/delegations.json"; then pass './- is recorded as the normalized claim -'; else fail 'the record did not normalize ./- to -' "$(cat "$(sd dashtwo)/delegations.json")"; fi
run "$DELEGATE" spawn dashd --cwd "$PROJD2" --paths - "claim the same dash file"
if [ "$RC" -ne 0 ]; then pass 'a second spawn on - is refused'; else fail 'the normalized - claim was not held' "$OUT"; fi
if has 'worker dashc'; then pass 'the refusal names worker dashc'; else fail 'the refusal does not name worker dashc' "$OUT"; fi

new_case 'N1: a starting reservation with no declared claim refuses fail-closed'
PROJDM="$WORK/projdashmissing"
mkdir -p "$PROJDM"
space_make dashmiss "$PROJDM"
add_starting_record dashmiss startmiss "$PROJDM" "$(sd dashmiss)/specs/fixture.md"
before_tabs=$(tabs)
run "$DELEGATE" spawn nexmissdash --cwd "$PROJDM" --paths ok.txt "write a disjoint file"
if [ "$RC" -ne 0 ] && has 'starting reservation has no declared paths' && has 'startmiss'; then pass 'a starting reservation missing its path claim refuses with the specific cause'; else fail 'a starting reservation without a claim was treated as empty' "$OUT"; fi
if [ "$(tabs)" = "$before_tabs" ]; then pass 'no tab was opened for the missing-claim reservation'; else fail 'a tab was opened despite the missing-claim reservation'; fi

printf '\n%d passed, %d failed\n' "$PASS_N" "$FAIL_N"
[ "$FAIL_N" -eq 0 ]
