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
run "$DELEGATE" spawn nex --cwd "$PROJMISS" --paths fresh.txt "write something new"
if [ "$RC" -ne 0 ]; then pass 'the spawn is refused instead of treating the claim as empty'; else fail 'a missing spec derived as no held path' "$OUT"; fi
if has 'path claim cannot be read' || has 'path claims cannot be checked'; then pass 'the refusal names the unreadable claim'; else fail 'the refusal does not name the unreadable claim' "$OUT"; fi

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

# ============================================================ N1: `-` is an ordinary claim, not a sentinel

new_case 'N1: - and ./- are ordinary claims, recorded and held'
PROJD="$WORK/projdash"
mkdir -p "$PROJD"
space_make dashone "$PROJD"
run "$DELEGATE" spawn dasha --cwd "$PROJD" --paths - "claim the dash file"
if [ "$RC" -eq 0 ]; then pass 'spawn with --paths - succeeds'; else fail 'the old reserved sentinel refused an ordinary path' "$OUT"; fi
if grep -q '"paths": "-"' "$(sd dashone)/delegations.json"; then pass 'the record stores - as the declared path claim'; else fail 'the record lost the - claim' "$(cat "$(sd dashone)/delegations.json")"; fi
run "$DELEGATE" spawn dashb --cwd "$PROJD" --paths ./- "claim the same file normalized"
if [ "$RC" -ne 0 ]; then pass 'a second spawn on normalized ./- is refused'; else fail 'the normalized ./- claim was not held' "$OUT"; fi
if has 'worker dasha' && has 'already held'; then pass 'the refusal names worker dasha'; else fail 'the refusal does not name the - holder' "$OUT"; fi

new_case 'N1: ./- normalizes to - and a later - claim is refused'
PROJD2="$WORK/projdash2"
mkdir -p "$PROJD2"
space_make dashtwo "$PROJD2"
run "$DELEGATE" spawn dashc --cwd "$PROJD2" --paths ./- "claim the normalized dash file"
if [ "$RC" -eq 0 ]; then pass 'spawn with --paths ./- succeeds'; else fail 'the first normalized dash spawn was refused' "$OUT"; fi
if grep -q '"paths": "-"' "$(sd dashtwo)/delegations.json"; then pass './- is recorded as the normalized claim -'; else fail 'the record did not normalize ./- to -' "$(cat "$(sd dashtwo)/delegations.json")"; fi
run "$DELEGATE" spawn dashd --cwd "$PROJD2" --paths - "claim the same dash file"
if [ "$RC" -ne 0 ]; then pass 'a second spawn on - is refused'; else fail 'the normalized - claim was not held' "$OUT"; fi
if has 'worker dashc'; then pass 'the refusal names worker dashc'; else fail 'the refusal does not name worker dashc' "$OUT"; fi

printf '\n%d passed, %d failed\n' "$PASS_N" "$FAIL_N"
[ "$FAIL_N" -eq 0 ]
