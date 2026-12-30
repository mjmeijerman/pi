#!/usr/bin/env bash
# Tests for the complete worker/PR inventory and durable blocking on uncertain close.
#
# Why these exist (Radar blip 29): the inventory a spawn counts and the tab cleanup a close trusts
# were both readable as "empty" when they were unreadable. A gh pr list capped at 50, invalid JSON
# or a malformed row dropped the pull request instead of refusing; an existing zero-byte or corrupt
# delegations.json counted as "no workers"; a herdr-app ls that failed or printed nothing was taken
# as proof a tab was gone. So this suite pins:
#
#   F1  complete PR inventory: more than 50 PRs are all counted (path claim on #51 is found), a
#       truncated result at the row cap refuses, malformed JSON / a failing gh / an invalid row
#       (number, headRefName) refuses, and a missing/empty/unparseable updatedAt refuses on a row
#       whose recency matters instead of making it disappear;
#   worker inventory fail-closed: an absent records file is allowed, an existing zero-byte /
#       whitespace / corrupt / non-object file and malformed records refuse in every project type,
#       and list/status/close refuse instead of counting the record as no workers;
#   safety refusals preserved: the global reported-worker refusal, the live-worker limit and the
#       per-space PR limit still refuse;
#   F5  uncertain close: a failed or unusable herdr-app ls (failing, empty, invalid JSON, wrong
#       shape) and a failing tab.close never count as proven closed; the refusal names the concrete
#       tab and terminal; a spawn whose starting reservation was replaced or removed and whose tab
#       cannot be proven closed keeps a self-contained durable blocking recovery record without
#       overwriting the replacement reservation, and repair clears it only once the tab is proven
#       gone.
#
# No network, no herdr, no GitHub: herdr-app, hc, gh, jev and the runner are stubs, and no case
# opens a real tab or space.
set -uo pipefail
unset AGENT_SLUG

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
DELEGATE="$ROOT/bin/delegate"
SPACE="$ROOT/bin/space"
for tool in "$DELEGATE" "$SPACE"; do
	[ -x "$tool" ] || {
		printf 'FATAL: %s is not executable\n' "$tool" >&2
		exit 1
	}
done
command -v node >/dev/null 2>&1 || {
	printf 'FATAL: node is not on PATH\n' >&2
	exit 1
}
command -v git >/dev/null 2>&1 || {
	printf 'FATAL: git is not on PATH\n' >&2
	exit 1
}

WORK="$(mktemp -d)"
trap 'rm -rf -- "$WORK"' EXIT
export HOME="$WORK/home"
export PI_SPACE_ROOT="$WORK/root"
export PI_BOSS_ROOT="$WORK/root"
export PI_LEGACY_BOSS_ROOT="$WORK/legacy"
export PI_SPACE_RULES_TEMPLATE="$ROOT/agent/space-rules.md"
export DELEGATE_NO_REAP=1
export DELEGATE_POLL_SECONDS=0
export PI_PORT_PROBE=0
mkdir -p "$HOME" "$PI_SPACE_ROOT/bin" "$WORK/stub" "$WORK/proj" "$WORK/gitproj" "$WORK/diffs" "$WORK/legacy/state"
export PATH="$WORK/stub:$PI_SPACE_ROOT/bin:$PATH"
export HERDR_LOG="$WORK/herdr.log"
export GH_LOG="$WORK/gh.log"
export GH_DIFF_DIR="$WORK/diffs"
export GH_LIST_FILE="$WORK/ghlist.json"
export HERDR_STATE_FILE="$WORK/herdr-state.json"
printf '[]\n' >"$GH_LIST_FILE"
printf '[]\n' >"$HERDR_STATE_FILE"
: >"$HERDR_LOG"
: >"$GH_LOG"

cat >"$WORK/stub/gh" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$GH_LOG"
if [ "$1 $2" = "pr diff" ]; then
	if [ "${GH_DIFF_FAIL:-0}" = 1 ]; then printf 'gh: diff failed\n' >&2; exit 1; fi
	[ -n "${GH_DIFF_DIR:-}" ] && [ -f "$GH_DIFF_DIR/$3" ] && cat "$GH_DIFF_DIR/$3"
	exit 0
fi
if [ "$1 $2" = "pr list" ] && [ -n "${GH_LIST_FAIL_FROM:-}" ]; then
	n=$(grep -c '^pr list' "$GH_LOG" 2>/dev/null || true)
	if [ "$n" -ge "$GH_LIST_FAIL_FROM" ]; then printf 'gh: list call %s failed\n' "$n" >&2; exit 1; fi
fi
if [ "$1 $2" = "pr view" ]; then
	[ "${GH_DIFF_FAIL:-0}" = 1 ] && exit 1
	NUMBER=$3 node -e '
		const fs = require("fs");
		let files = [];
		try {
			const raw = fs.readFileSync(process.env.GH_DIFF_DIR + "/" + process.env.NUMBER, "utf8");
			const lines = raw.split("\n"); if (lines.length && lines[lines.length - 1] === "") lines.pop();
			files = lines.map((path) => ({ path }));
		} catch {}
		process.stdout.write(JSON.stringify({ number: Number(process.env.NUMBER), files }));'
	exit 0
fi
if [ "${GH_FAIL:-0}" = 1 ]; then
	printf 'gh: could not read pull requests\n' >&2
	exit 1
fi
if [ -n "${GH_LIST_FILE:-}" ] && [ -f "$GH_LIST_FILE" ]; then cat "$GH_LIST_FILE"; else printf '[]\n'; fi
STUB
cat >"$WORK/stub/herdr-app" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"${HERDR_LOG:-/dev/null}"
case "$1 $2" in
"do space.new") printf '{"space":"sp-inv","tab":"tb-boss","pane":"p-boss","terminal":"t-boss"}\n' ;;
"do space.close") printf '{}\n' ;;
"do tab.new")
	if [ -n "${HERDR_TABNEW_READY:-}" ]; then : >"$HERDR_TABNEW_READY"; fi
	if [ -n "${HERDR_TAB_FIFO:-}" ]; then read -r _ <"$HERDR_TAB_FIFO" || true; fi
	STATE="${HERDR_STATE_FILE:-}" node -e '
		const fs=require("fs");
		const file=process.env.STATE||"";
		let j={spaces:[{id:"sp-inv",tabs:[{id:"tb-boss",name:"Boss"}]}]};
		try{j=JSON.parse(fs.readFileSync(file,"utf8"))}catch{}
		if(!Array.isArray(j.spaces)) j.spaces=[];
		if(!j.spaces.length) j.spaces=[{id:"sp-inv",tabs:[]}];
		if(!Array.isArray(j.spaces[0].tabs)) j.spaces[0].tabs=[];
		j.spaces[0].tabs.push({id:"tb-inv",name:"inventory worker"});
		if(file) fs.writeFileSync(file,JSON.stringify(j)+"\n");'
	printf '{"space":"sp-inv","tab":"tb-inv","pane":"p-inv","terminal":"t-inv"}\n' ;;
"do tab.close")
	if [ "${HERDR_TAB_CLOSE_FAIL:-0}" = 1 ]; then
		if [ "${HERDR_TAB_CLOSE_FAIL_REMOVE:-0}" = 1 ]; then
			ID=$(printf '%s\n' "$*" | sed -nE 's/.*--id ([^ ]+).*/\1/p')
			STATE="${HERDR_STATE_FILE:-}" ID="$ID" node -e '
				const fs=require("fs");
				const file=process.env.STATE||"";
				let j={spaces:[]};
				try{j=JSON.parse(fs.readFileSync(file,"utf8"))}catch{}
				for(const s of (Array.isArray(j.spaces)?j.spaces:[])){
					if(s&&Array.isArray(s.tabs)) s.tabs=s.tabs.filter(t=>String(t&&(t.id??t.tab))!==process.env.ID);
				}
				if(file) fs.writeFileSync(file,JSON.stringify(j)+"\n");'
		fi
		printf 'tab.close said no\n' >&2; exit 1
	fi
	if [ "${HERDR_TAB_CLOSE_NOOP:-0}" != 1 ]; then
		ID=$(printf '%s\n' "$*" | sed -nE 's/.*--id ([^ ]+).*/\1/p')
		STATE="${HERDR_STATE_FILE:-}" ID="$ID" node -e '
			const fs=require("fs");
			const file=process.env.STATE||"";
			let j={spaces:[]};
			try{j=JSON.parse(fs.readFileSync(file,"utf8"))}catch{}
			for(const s of (Array.isArray(j.spaces)?j.spaces:[])){
				if(s&&Array.isArray(s.tabs)) s.tabs=s.tabs.filter(t=>String(t&&(t.id??t.tab))!==process.env.ID);
			}
			if(file) fs.writeFileSync(file,JSON.stringify(j)+"\n");'
	fi
	printf '{}\n' ;;
"ls "*)
	case "${HERDR_LS_MODE:-ok}" in
	fail) exit 1 ;;
	empty) exit 0 ;;
	bad) printf 'not json\n' ;;
	shape) printf '{}\n' ;;
	*) if [ -f "${HERDR_STATE_FILE:-/nonexistent}" ]; then cat "$HERDR_STATE_FILE"; else printf '{"spaces":[]}\n'; fi ;;
	esac
	;;
*) printf '{}\n' ;;
esac
STUB
cat >"$WORK/stub/hc" <<'STUB'
#!/usr/bin/env bash
case "$1" in
ls) printf '{"terminals":[{"id":"t-inv","state":"working"},{"id":"t-boss","state":"idle"}]}\n' ;;
read) printf 'escape interrupt\n' ;;
send) exit 0 ;;
*) printf '{}\n' ;;
esac
STUB
cat >"$PI_SPACE_ROOT/bin/jev" <<'STUB'
#!/usr/bin/env bash
case "$1" in
plan) printf '{"mode":"bare","route":"remote","thinking":"medium","reason":"stub jev","answered":{"mode":"bare","route":"remote","thinking":"medium"}}\n' ;;
*) printf '{}\n' ;;
esac
STUB
printf '#!/usr/bin/env bash\nexit 0\n' >"$PI_SPACE_ROOT/bin/pi-bare"
printf '#!/bin/sh\nexit 0\n' >"$WORK/stub/sleep"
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
tabs() { grep -cF 'do tab.new' "$HERDR_LOG" 2>/dev/null || true; }
gh_calls() { grep -cF "$1" "$GH_LOG" 2>/dev/null || true; }
set_list() { printf '%s' "$1" >"$GH_LIST_FILE"; }
reset_tabs() { printf '{"spaces":[{"id":"sp-inv","tabs":[{"id":"tb-boss","name":"Boss"}]}]}\n' >"$HERDR_STATE_FILE"; }
add_tab() { # <id> <name>
	ID="$1" NAME="$2" node -e '
		const fs=require("fs");
		const file=process.env.HERDR_STATE_FILE;
		let j={spaces:[{id:"sp-inv",tabs:[{id:"tb-boss",name:"Boss"}]}]};
		try{j=JSON.parse(fs.readFileSync(file,"utf8"))}catch{}
		if(!Array.isArray(j.spaces)) j.spaces=[];
		if(!j.spaces.length) j.spaces=[{id:"sp-inv",tabs:[]}];
		j.spaces[0].tabs.push({id:process.env.ID,name:process.env.NAME});
		fs.writeFileSync(file,JSON.stringify(j)+"\n");'
}
valid_rows() { # <count> [start]
	node -e 'const n=Number(process.argv[1]),start=Number(process.argv[2]||1);const rows=[];for(let i=0;i<n;i++){const num=start+i;rows.push({number:num,headRefName:"feat/pr"+num,updatedAt:new Date().toISOString(),url:"https://example.invalid/pull/"+num,isCrossRepository:false});}process.stdout.write(JSON.stringify(rows))' "$1" "${2:-1}"
}
pr_json() { # <number> <branch> [extra-json]
	node -e 'const [number,branch,extra]=process.argv.slice(1);const r={number:Number(number),headRefName:branch,updatedAt:new Date().toISOString(),url:"https://example.invalid/pull/"+number,isCrossRepository:false};if(extra) Object.assign(r,JSON.parse(extra));process.stdout.write(JSON.stringify([r]))' "$1" "$2" "${3:-}"
}
write_tabs_json() { printf '%s\n' "$1" >"$HERDR_STATE_FILE"; }
space_new() { # <name> <project>
	"$SPACE" new --name "$1" --project "$2" >/dev/null 2>&1 || {
		printf 'FAIL fixture: space new %s failed\n' "$1" >&2
		FAIL_N=$((FAIL_N + 1))
		return 1
	}
	mkdir -p "$(sd "$1")/reports" "$(sd "$1")/specs" "$(sd "$1")/state"
}
has() { case $OUT in *"$1"*) return 0 ;; esac; return 1; }
write_list() { printf '%s' "$1" >"$GH_LIST_FILE"; }

# Every space gets its own project folder: a slug's space is resolved from --cwd, so two spaces on
# one folder would make --cwd and --space disagree.
space_make() { # <name> <git|nogit>
	local name=$1 kind=$2
	local proj="$WORK/proj-$name"
	mkdir -p "$proj"
	printf 'x\n' >"$proj/a.txt"
	if [ "$kind" = git ]; then
		git -C "$proj" init -q
		git -C "$proj" -c core.hooksPath=/dev/null -c user.email=t@e add -A 2>/dev/null
		git -C "$proj" -c core.hooksPath=/dev/null -c user.name=t -c user.email=t@e -c commit.gpgsign=false commit -q -m init
		git -C "$proj" remote add origin "git@github.com:me/$name.git"
	fi
	printf '%s\n' "$proj" >"$WORK/projpath-$name"
	space_new "$name" "$proj"
}
projof() { cat "$WORK/projpath-$1"; }

write_report_file() { # <file> <slug>
	mkdir -p "$(dirname "$1")"
	cat >"$1" <<REPORT
# Worker $2

Mission: fixture report for $2

Review tier: Medium

## Evidence

Command: true

Output (last 20 lines):

\`\`\`
ok
\`\`\`
REPORT
}
write_wipe() { # <space> <slug>
	local line
	line=$(printf '{"timestamp":"2026-12-08T00:00:00.000Z","command":"wipe","decision":"skipped","reason":"fixture","slug":"%s"}' "$2")
	printf '%s\n' "$line" >>"$PI_SPACE_ROOT/state/decisions.jsonl"
	mkdir -p "$(sd "$1")/state"
	printf '%s\n' "$line" >>"$(sd "$1")/state/decisions.jsonl"
}
write_close_record() { # <space> <slug>
	local sd proj
	sd=$(sd "$1")
	proj=$(projof "$1")
	cat >"$sd/delegations.json" <<JSON
{"$2":{"slug":"$2","kind":"tab","space":"sp-inv","spaceName":"$1","tab":"tb-inv","pane":"p-inv","terminal":"t-inv","cwd":"$proj","mode":"bare","thinking":"low","spec":"$sd/specs/$2.md","report":"$sd/reports/$2.md","branch":null}}
JSON
	write_report_file "$sd/reports/$2.md" "$2"
	write_wipe "$1" "$2"
}

# =========================================================================== F1: complete PR inventory

space_make inv git
"$SPACE" policy inv --max-open-prs 1 >/dev/null 2>&1 || true

new_case 'malformed JSON from gh pr list refuses the spawn instead of counting zero PRs'
write_list 'this is not json'
before_tabs=$(tabs)
run "$DELEGATE" spawn malformed --space inv --cwd "$(projof inv)" --paths a.txt "do one thing and stop"
if [ "$RC" -ne 0 ]; then pass 'the spawn is refused'; else fail 'a spawn went ahead on malformed PR JSON' "$OUT"; fi
if has 'invalid JSON'; then pass 'the refusal names the invalid JSON'; else fail 'the refusal does not name invalid JSON' "$OUT"; fi
if [ "$(tabs)" = "$before_tabs" ]; then pass 'no tab was opened'; else fail 'a tab was opened'; fi

new_case 'a failing gh pr list refuses the spawn'
write_list '[]'
GH_FAIL=1 run "$DELEGATE" spawn ghfail --space inv --cwd "$(projof inv)" --paths a.txt "do one thing and stop"
if [ "$RC" -ne 0 ] && has 'gh pr list failed'; then pass 'the failed gh refuses and is named'; else fail 'a failing gh was not refused' "$OUT"; fi

new_case 'a truncated inventory at the row cap refuses'
write_list "$(valid_rows 200)"
run "$DELEGATE" spawn truncated --space inv --cwd "$(projof inv)" --paths a.txt "do one thing and stop"
if [ "$RC" -ne 0 ]; then pass 'the spawn is refused'; else fail 'a truncated PR inventory allowed a spawn' "$OUT"; fi
if has 'row cap' && has 'completeness cannot be proven'; then pass 'the refusal says the list may be truncated'; else fail 'the refusal does not say the list is truncated' "$OUT"; fi

new_case 'more than 50 open pull requests are all counted: PR #51 holds bin/delegate'
write_list "$(valid_rows 51)"
printf 'bin/delegate\n' >"$GH_DIFF_DIR/51"
"$SPACE" policy inv --max-open-prs 200 >/dev/null 2>&1 || true
: >"$GH_LOG"
run "$DELEGATE" spawn manypr --space inv --cwd "$(projof inv)" --paths bin/delegate "do one thing and stop"
if [ "$RC" -ne 0 ]; then pass 'the spawn is refused by the path claim of PR #51'; else fail 'PR #51 was hidden by the old 50-row cap' "$OUT"; fi
if has 'PR #51'; then pass 'the refusal names PR #51'; else fail 'the refusal does not name PR #51' "$OUT"; fi
if has 'bin/delegate'; then pass 'the refusal names the held path'; else fail 'the refusal does not name the path' "$OUT"; fi
if grep -q -- '--limit 200' "$GH_LOG"; then pass 'gh was asked past the old 50-row limit'; else fail 'gh was still asked with the old limit' "$(cat "$GH_LOG")"; fi
rm -f "$GH_DIFF_DIR/51"
"$SPACE" policy inv --max-open-prs 1 >/dev/null 2>&1 || true

new_case 'invalid rows refuse: number, headRefName and row shape'
NOW=$(date -u +%Y-%m-%dT%H:%M:%SZ)
check_bad_row() { # <row json> <expected phrase>
	write_list "[$1]"
	run "$DELEGATE" spawn "badrow$RANDOM" --space inv --cwd "$(projof inv)" --paths a.txt "do one thing and stop"
	if [ "$RC" -ne 0 ] && has 'malformed row' && has "$2"; then
		pass "the malformed row refuses ($2)"
	else
		fail "the malformed row was not refused naming $2" "$OUT"
	fi
}
check_bad_row '{"number":0,"headRefName":"feat/a","updatedAt":"'"$NOW"'"}' 'number is not a positive integer'
check_bad_row '{"number":"7","headRefName":"feat/a","updatedAt":"'"$NOW"'"}' 'number is not a positive integer'
check_bad_row '{"number":7,"headRefName":"   ","updatedAt":"'"$NOW"'"}' 'no headRefName'
check_bad_row '{"number":7,"updatedAt":"'"$NOW"'"}' 'no headRefName'
check_bad_row '"not an object"' 'not an object'

new_case 'a missing, empty or unparseable updatedAt refuses instead of making the PR disappear'
check_bad_time() { # <row json>
	write_list "[$1]"
	run "$DELEGATE" spawn "badtime$RANDOM" --space inv --cwd "$(projof inv)" --paths a.txt "do one thing and stop"
	if [ "$RC" -ne 0 ] && has 'PR #9' && has 'updatedAt'; then
		pass 'the row with an unusable updatedAt refuses and is named'
	else
		fail 'a row with an unusable updatedAt was not refused' "$OUT"
	fi
}
check_bad_time '{"number":9,"headRefName":"feat/other","updatedAt":"not-a-date","url":"https://example.invalid/pull/9"}'
check_bad_time '{"number":9,"headRefName":"feat/other","updatedAt":"","url":"https://example.invalid/pull/9"}'
check_bad_time '{"number":9,"headRefName":"feat/other","url":"https://example.invalid/pull/9"}'

new_case 'a space-claimed PR with an unparseable updatedAt is still counted, recency not needed'
space_make claimed git
"$SPACE" policy claimed --max-open-prs 1 >/dev/null 2>&1 || true
P="$(projof claimed)"
git -C "$P" branch feat/claimed 2>/dev/null || true
git -C "$P" worktree add -q "$P/.worktrees/claimed" feat/claimed 2>/dev/null || true
write_list '[{"number":12,"headRefName":"feat/claimed","updatedAt":"garbage","url":"https://example.invalid/pull/12"}]'
run "$DELEGATE" spawn claimed --space claimed --cwd "$P" --paths a.txt "do one thing and stop"
if [ "$RC" -ne 0 ] && has 'open pull requests (#12)'; then
	pass 'the claimed PR is counted despite its unparseable updatedAt'
else
	fail 'the claimed PR disappeared or was not counted' "$OUT"
fi
git -C "$P" worktree remove --force "$P/.worktrees/claimed" 2>/dev/null || true

new_case 'fork and bot rows with an unparseable updatedAt are dropped, never a refusal'
space_make forkbot git
"$SPACE" policy forkbot --max-open-prs 1 >/dev/null 2>&1 || true
write_list '[{"number":3,"headRefName":"feat/fork","updatedAt":"bad","isCrossRepository":true},{"number":4,"headRefName":"dependabot/x","updatedAt":"bad","author":{"login":"dependabot[bot]"}}]'
reset_tabs
run "$DELEGATE" spawn fbok --space forkbot --cwd "$(projof forkbot)" --paths a.txt "do one thing and stop"
if [ "$RC" -eq 0 ]; then pass 'the spawn goes ahead: neither row is this space pull request'; else fail 'a fork or bot row was counted or refused' "$OUT"; fi
new_case 'a valid PR list followed by a failing gh list still refuses by the validated path claim'
space_make b1space git
"$SPACE" policy b1space --max-open-prs 200 >/dev/null 2>&1 || true
write_list "$(pr_json 7 feat/conflict)"
printf 'bin/delegate\n' >"$GH_DIFF_DIR/7"
: >"$GH_LOG"
GH_LIST_FAIL_FROM=3 run "$DELEGATE" spawn vargh --space b1space --cwd "$(projof b1space)" --paths bin/delegate "do one thing and stop"
if [ "$RC" -ne 0 ] && has 'PR #7' && has 'bin/delegate'; then
	pass 'the validated inventory refused by PR #7 path claim even though a second gh list would fail'
else
	fail 'a second failing gh list hid the PR path claim' "$OUT"
fi
if [ "$(gh_calls 'pr list' | tr -d ' ')" = 2 ]; then
	pass 'gh pr list was not fetched a third time by the path check'
else
	fail 'gh pr list was fetched an unexpected number of times' "$(cat "$GH_LOG")"
fi

new_case 'a failing gh pr diff refuses instead of counting as an empty claim'
printf 'bin/delegate\n' >"$GH_DIFF_DIR/7"
write_list "$(pr_json 8 feat/diff)"
before_tabs=$(tabs)
GH_DIFF_FAIL=1 run "$DELEGATE" spawn diffpr --space b1space --cwd "$(projof b1space)" --paths a.txt "do one thing and stop"
if [ "$RC" -ne 0 ] && has 'PR #8' && has 'could not be read' && has 'path claims cannot be checked'; then
	pass 'the failing PR diff refuses and names PR #8 and the unchecked path claims'
else
	fail 'a failing gh pr diff was read as an empty path claim' "$OUT"
fi
if [ "$(tabs)" = "$before_tabs" ]; then pass 'no tab was opened on failing PR diff'; else fail 'a tab was opened despite failing PR diff'; fi
write_list '[]'

new_case 'invalid updatedAt values refuse instead of becoming stale rows'
space_make b7space git
for badtime in '0' '2026-02-31T10:00:00Z' 'January 1 2026' '2026-13-01T00:00:00Z'; do
	write_list "$(printf '[{"number":9,"headRefName":"feat/badtime","updatedAt":"%s","url":"https://example.invalid/pull/9"}]' "$badtime")"
	before_tabs=$(tabs)
	run "$DELEGATE" spawn badtime --space b7space --cwd "$(projof b7space)" --paths a.txt "do one thing and stop"
	if [ "$RC" -ne 0 ] && has 'PR #9' && has 'parseable updatedAt'; then
		pass "invalid updatedAt '$badtime' refuses and names PR #9"
	else
		fail "invalid updatedAt '$badtime' was accepted (PR disappeared or refused wrongly)" "$OUT"
	fi
	if [ "$(tabs)" = "$before_tabs" ]; then pass "invalid updatedAt '$badtime': no tab opened"; else fail "invalid updatedAt '$badtime': a tab was opened"; fi
done

new_case 'malformed PR classification fields refuse instead of classifying as fork or bot'
for extra in '{"headRepositoryOwner":{"login":{"bad":1}}}' '{"headRepositoryOwner":"bad"}' '{"author":{"login":7}}' '{"author":[]}' '{"isCrossRepository":"false"}'; do
	write_list "$(pr_json 11 feat/badclass "$extra")"
	run "$DELEGATE" spawn badclass --space b7space --cwd "$(projof b7space)" --paths a.txt "do one thing and stop"
	if [ "$RC" -ne 0 ] && has 'PR #11' && has 'malformed'; then
		pass "malformed classification $extra refuses and names PR #11"
	else
		fail "malformed classification $extra was silently classified" "$OUT"
	fi
done
new_case 'invalid string logins and contradictory fork claims refuse instead of classifying'
for extra in '{"headRepositoryOwner":{"login":"not a valid owner"}}' '{"author":{"login":"bad author[bot]"}}' '{"author":{"login":" app/dependabot[bot]"}}'; do
	write_list "$(pr_json 12 feat/badstring "$extra")"
	before_tabs=$(tabs)
	run "$DELEGATE" spawn badstring --space b7space --cwd "$(projof b7space)" --paths a.txt "do one thing and stop"
	if [ "$RC" -ne 0 ] && has 'PR #12' && has 'malformed'; then
		pass "invalid string classification $extra refuses and names PR #12"
	else
		fail "invalid string classification $extra was used as fork/bot proof" "$OUT"
	fi
	if [ "$(tabs)" = "$before_tabs" ]; then pass "invalid string classification $extra: no tab opened"; else fail "invalid string classification $extra: a tab was opened"; fi
done
write_list "$(pr_json 12 feat/contradiction '{"isCrossRepository":false,"headRepositoryOwner":{"login":"other-owner"}}')"
before_tabs=$(tabs)
run "$DELEGATE" spawn badcontra --space b7space --cwd "$(projof b7space)" --paths a.txt "do one thing and stop"
if [ "$RC" -ne 0 ] && has 'PR #12' && has 'contradictory'; then
	pass 'contradictory isCrossRepository false and another headRepositoryOwner refuses'
else
	fail 'a contradictory fork claim was silently classified' "$OUT"
fi
if [ "$(tabs)" = "$before_tabs" ]; then pass 'contradictory fork claim: no tab opened'; else fail 'contradictory fork claim: a tab was opened'; fi
write_list '[]'

new_case 'invalid GitHub logins with bad hyphen structure refuse instead of classifying as fork or bot'
i=0
for extra in '{"isCrossRepository":true,"headRepositoryOwner":{"login":"other-"}}' '{"isCrossRepository":true,"headRepositoryOwner":{"login":"other--owner"}}' '{"isCrossRepository":true,"headRepositoryOwner":{"login":"-other"}}' '{"isCrossRepository":true,"headRepositoryOwner":{"login":"other_owner"}}' '{"author":{"login":"other-[bot]"}}' '{"author":{"login":"other--owner[bot]"}}' '{"author":{"login":"app/other--app"}}'; do
	i=$((i + 1))
	write_list "$(pr_json 13 feat/badlogin "$extra")"
	before_tabs=$(tabs)
	run "$DELEGATE" spawn "badlogin$i" --space b7space --cwd "$(projof b7space)" --paths a.txt "do one thing and stop"
	if [ "$RC" -ne 0 ] && has 'PR #13' && has 'malformed'; then
		pass "invalid login $extra refuses and names PR #13"
	else
		fail "invalid login $extra was accepted as fork/bot proof" "$OUT"
	fi
	if [ "$(tabs)" = "$before_tabs" ]; then pass "invalid login $extra: no tab opened"; else fail "invalid login $extra: a tab was opened"; fi
done
write_list '[]'

new_case 'valid GitHub logins still classify forks, bots and relevant pull requests'
space_make loginbot git
"$SPACE" policy loginbot --max-open-prs 1 >/dev/null 2>&1 || true
write_list "$(printf '[{"number":31,"headRefName":"feat/fork","updatedAt":"%s","isCrossRepository":true,"headRepositoryOwner":{"login":"other-owner"}},{"number":32,"headRefName":"feat/bot","updatedAt":"%s","author":{"login":"github-actions[bot]"}},{"number":33,"headRefName":"feat/app","updatedAt":"%s","author":{"login":"app/dependabot"}}]' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$(date -u +%Y-%m-%dT%H:%M:%SZ)")"
reset_tabs
run "$DELEGATE" spawn loginbotok --space loginbot --cwd "$(projof loginbot)" --paths a.txt "do one thing and stop"
if [ "$RC" -eq 0 ]; then pass 'valid hyphenated owner and bot authors are still classified and dropped'; else fail 'valid fork or bot logins were refused or counted' "$OUT"; fi
space_make loginpr git
"$SPACE" policy loginpr --max-open-prs 1 >/dev/null 2>&1 || true
write_list "$(printf '[{"number":34,"headRefName":"feat/relevant","updatedAt":"%s","isCrossRepository":false,"headRepositoryOwner":{"login":"me"},"author":{"login":"other-owner"}}]' "$(date -u +%Y-%m-%dT%H:%M:%SZ)")"
run "$DELEGATE" spawn loginprok --space loginpr --cwd "$(projof loginpr)" --paths a.txt "do one thing and stop"
if [ "$RC" -ne 0 ] && has 'open pull requests (#34)'; then
	pass 'a relevant PR with valid hyphenated login is still counted against the limit'
else
	fail 'a relevant PR with a valid hyphenated login disappeared' "$OUT"
fi
write_list '[]'

# =========================================================================== worker inventory fail-closed

new_case 'an existing empty, zero-byte, corrupt or malformed worker record refuses for non-git and git'
space_make recbad nogit
space_make recbadgit git
check_bad_record_on() { # <space> <label> <content> <expected phrase>
	local space=$1 label=$2 content=$3 phrase=$4 slug proj before_tabs
	slug="bad$RANDOM"
	proj=$(projof "$space")
	if [ "$space" = recbad ]; then printf '{}\n' >"$(sd recbadgit)/delegations.json"; else printf '{}\n' >"$(sd recbad)/delegations.json"; fi
	content=${content//@PROJ@/$proj}
	content=${content//@SPACE@/$space}
	printf '%s' "$content" >"$(sd "$space")/delegations.json"
	before_tabs=$(tabs)
	run "$DELEGATE" spawn "$slug" --space "$space" --cwd "$proj" --paths a.txt "do one thing and stop"
	if [ "$RC" -ne 0 ] && has "$(sd "$space")/delegations.json" && has "$phrase"; then
		pass "$label refuses naming the record and the reason"
	else
		fail "$label was not refused naming the record and '$phrase'" "$OUT"
	fi
	if [ "$(tabs)" = "$before_tabs" ]; then pass "$label: no tab was opened"; else fail "$label: a tab was opened"; fi
}
check_bad_record_both() { # <label> <content> <expected phrase>
	local s
	for s in recbad recbadgit; do check_bad_record_on "$s" "$1 (${s#recbad})" "$2" "$3"; done
}
check_bad_record_both 'a zero-byte record' '' 'zero bytes'
check_bad_record_both 'a whitespace-only record' $'\n  \n' 'empty whitespace'
check_bad_record_both 'a corrupt record' '{"w1":' 'corrupt JSON'
check_bad_record_both 'a non-object record' '[]' 'not a JSON object'
check_bad_record_both 'a record entry that is not an object' '{"w1":"oops"}' 'is not an object'
check_bad_record_both 'a malformed paths claim' '{"w1":{"slug":"w1","paths":123}}' 'malformed paths claim'
check_bad_record_both 'a malformed portSlot claim' '{"w1":{"slug":"w1","portSlot":"3400"}}' 'malformed portSlot claim'
check_bad_record_both 'an unknown kind' '{"w1":{"slug":"w1","kind":"weird"}}' 'unknown kind'
check_bad_record_both 'a starting reservation without a token' '{"w1":{"slug":"w1","state":"starting"}}' 'starting reservation with no token'
check_bad_record_both 'an empty record object' '{"w1":{}}' 'no usable cwd claim'
check_bad_record_both 'a record without slug' '{"w1":{"kind":"tab","tab":"tb1","terminal":"t1","cwd":"@PROJ@"}}' 'no usable slug claim'
check_bad_record_both 'a slug that disagrees with its key' '{"w1":{"slug":"ander","kind":"tab","space":"sp-inv","spaceName":"recbad","tab":"tb1","terminal":"t1","cwd":"@PROJ@"}}' 'does not match its key'
check_bad_record_both 'a tab record with an empty tab' '{"w1":{"slug":"w1","kind":"tab","space":"sp-inv","spaceName":"@SPACE@","tab":"","terminal":"t1","cwd":"@PROJ@"}}' 'no usable tab claim'
check_bad_record_both 'a tab record with an empty terminal' '{"w1":{"slug":"w1","kind":"tab","space":"sp-inv","spaceName":"@SPACE@","tab":"tb1","terminal":"  ","cwd":"@PROJ@"}}' 'no usable terminal claim'
check_bad_record_both 'a tab record with an empty spaceName' '{"w1":{"slug":"w1","kind":"tab","space":"sp-inv","spaceName":"","tab":"tb1","terminal":"t1","cwd":"@PROJ@"}}' 'no usable spaceName claim'
check_bad_record_both 'a record with no cwd' '{"w1":{"slug":"w1","kind":"tab","space":"sp-inv","spaceName":"@SPACE@","tab":"tb1","terminal":"t1"}}' 'no usable cwd claim'
check_bad_record_both 'a portFirst above portLast' '{"w1":{"slug":"w1","kind":"tab","space":"sp-inv","spaceName":"@SPACE@","tab":"tb1","terminal":"t1","cwd":"@PROJ@","portFirst":3450,"portLast":3440}}' 'portFirst greater than portLast'
check_bad_record_both 'a port above portLast' '{"w1":{"slug":"w1","kind":"tab","space":"sp-inv","spaceName":"@SPACE@","tab":"tb1","terminal":"t1","cwd":"@PROJ@","port":3460,"portFirst":3440,"portLast":3450}}' 'port above portLast'
check_bad_record_both 'a non-positive port' '{"w1":{"slug":"w1","kind":"tab","space":"sp-inv","spaceName":"@SPACE@","tab":"tb1","terminal":"t1","cwd":"@PROJ@","port":0}}' 'malformed port claim'
check_bad_record_both 'a port above 65535' '{"w1":{"slug":"w1","kind":"tab","space":"sp-inv","spaceName":"@SPACE@","tab":"tb1","terminal":"t1","cwd":"@PROJ@","port":70000}}' 'malformed port claim'
check_bad_record_both 'a portFirst above 65535' '{"w1":{"slug":"w1","kind":"tab","space":"sp-inv","spaceName":"@SPACE@","tab":"tb1","terminal":"t1","cwd":"@PROJ@","portFirst":70000,"portLast":70009}}' 'malformed portFirst claim'
check_bad_record_both 'a portFirst without portLast' '{"w1":{"slug":"w1","kind":"tab","space":"sp-inv","spaceName":"@SPACE@","tab":"tb1","terminal":"t1","cwd":"@PROJ@","portFirst":3440}}' 'incomplete port interval claim'
check_bad_record_both 'a portLast without portFirst' '{"w1":{"slug":"w1","kind":"tab","space":"sp-inv","spaceName":"@SPACE@","tab":"tb1","terminal":"t1","cwd":"@PROJ@","portLast":3449}}' 'incomplete port interval claim'
check_bad_record_both 'an explicit space record with only cwd' '{"w1":{"kind":"space","cwd":"@PROJ@"}}' 'no usable space claim'
check_bad_record_both 'a legacy space record without terminal' '{"w1":{"kind":"space","space":"sp-inv","cwd":"@PROJ@"}}' 'no usable terminal claim'
check_bad_record_both 'an explicit space record with slug but only cwd' '{"w1":{"slug":"w1","kind":"space","cwd":"@PROJ@"}}' 'no usable space claim'
check_bad_record_both 'a legacy no-kind record with slug but only cwd' '{"w1":{"slug":"w1","cwd":"@PROJ@"}}' 'no usable space claim'
check_bad_record_both 'a starting reservation that is space-shaped' '{"w1":{"slug":"w1","kind":"space","state":"starting","startingToken":"tok","space":"sp-inv","cwd":"@PROJ@"}}' 'not tab-shaped'
# Clean both fixtures again: a corrupt record anywhere refuses every later spawn (fail closed), so
# the cases below need valid records.
printf '{}\n' >"$(sd recbad)/delegations.json"
printf '{}\n' >"$(sd recbadgit)/delegations.json"

new_case 'supported legacy space-kind records are accepted in git and non-git spaces'
for legacy_space in recbad recbadgit; do
	proj=$(projof "$legacy_space")
	if [ "$legacy_space" = recbad ]; then
		cat >"$(sd "$legacy_space")/delegations.json" <<JSON
{"wlegacy":{"slug":"wlegacy","space":"s-old","tab":"tbold","terminal":"t-old","cwd":"$proj","mode":"bare","thinking":"medium","spec":"$(sd "$legacy_space")/specs/wlegacy.md","report":"$(sd "$legacy_space")/reports/wlegacy.md"}}
JSON
	else
		cat >"$(sd "$legacy_space")/delegations.json" <<JSON
{"wlegacy":{"slug":"wlegacy","kind":"space","space":"s-old","tab":"tbold","terminal":"t-old","cwd":"$proj","mode":"bare","thinking":"medium","spec":"$(sd "$legacy_space")/specs/wlegacy.md","report":"$(sd "$legacy_space")/reports/wlegacy.md"}}
JSON
	fi
	run "$DELEGATE" list --space "$legacy_space"
	if [ "$RC" -eq 0 ] && ! has 'cannot be trusted'; then
		pass "a legacy $( [ "$legacy_space" = recbad ] && printf 'no-kind' || printf 'kind-space' ) record is accepted"
	else
		fail "the legacy record was refused in $legacy_space" "$OUT"
	fi
done
printf '{}\n' >"$(sd recbad)/delegations.json"
printf '{}\n' >"$(sd recbadgit)/delegations.json"

new_case 'an absent records file is allowed and an explicit empty object too'
space_make recabsent nogit
rm -f "$(sd recabsent)/delegations.json"
reset_tabs
run "$DELEGATE" spawn nofile --space recabsent --cwd "$(projof recabsent)" --paths a.txt "do one thing and stop"
if [ "$RC" -eq 0 ] && [ -f "$(sd recabsent)/delegations.json" ]; then
	pass 'an absent records file does not refuse the first spawn'
else
	fail 'an absent records file was refused' "$OUT"
fi
space_make recempty nogit
printf '{}\n' >"$(sd recempty)/delegations.json"
reset_tabs
run "$DELEGATE" spawn emptyok --space recempty --cwd "$(projof recempty)" --paths a.txt "do one thing and stop"
if [ "$RC" -eq 0 ]; then pass 'an explicit empty object allows the spawn'; else fail 'an explicit {} was refused' "$OUT"; fi

new_case 'list, status and close refuse a corrupt worker record instead of counting no workers'
space_make reclist nogit
printf '{"w1":' >"$(sd reclist)/delegations.json"
run "$DELEGATE" list --space reclist
if [ "$RC" -ne 0 ] && has 'corrupt JSON' && has "$(sd reclist)/delegations.json"; then
	pass 'list refuses naming the corrupt record'
else
	fail 'list did not refuse the corrupt record' "$OUT"
fi
run "$DELEGATE" status w1
if [ "$RC" -ne 0 ] && has 'worker record' && has 'corrupt JSON'; then
	pass 'status refuses naming the corrupt record'
else
	fail 'status did not refuse the corrupt record' "$OUT"
fi
run "$DELEGATE" close w1
if [ "$RC" -ne 0 ] && has 'worker record'; then
	pass 'close refuses naming the corrupt record'
else
	fail 'close did not refuse the corrupt record' "$OUT"
fi
space_make recother nogit
reset_tabs
run "$DELEGATE" spawn otherspace --space recother --cwd "$(projof recother)" --paths a.txt "do one thing and stop"
if [ "$RC" -ne 0 ] && has 'corrupt JSON'; then
	pass 'a corrupt record in another space also refuses the complete inventory'
else
	fail 'a corrupt record in another space was silently ignored' "$OUT"
fi
printf '{}\n' >"$(sd reclist)/delegations.json"
printf '{}\n' >"$(sd recabsent)/delegations.json"
printf '{}\n' >"$(sd recother)/delegations.json"
printf '[]\n' >"$GH_LIST_FILE"

new_case 'the reservation writer accepts only ENOENT and validates the record inside its lock'
space_make recrace nogit
real_node=$(command -v node)
node_wrap="$WORK/nodewrap"
mkdir -p "$node_wrap"
cat >"$node_wrap/node" <<WRAP
#!/usr/bin/env bash
if [ "\${2:-}" ] && case "\$2" in *"state:'starting',startingToken:token"*) true;; *) false;; esac; then
	if [ "\${RACE_MODE:-}" = corrupt ]; then printf '{"w1":' >"\$3"
	elif [ "\${RACE_MODE:-}" = dir ]; then rm -f "\$3"; mkdir -p "\$3"
	elif [ "\${RACE_MODE:-}" = malformed ]; then printf '{"w1":{}}\n' >"\$3"
	fi
fi
exec "$real_node" "\$@"
WRAP
chmod +x "$node_wrap/node"
for race_mode in corrupt dir malformed; do
	rm -rf "$(sd recrace)/delegations.json"
	printf '{}\n' >"$(sd recrace)/delegations.json"
	before_tabs=$(tabs)
	run env PATH="$node_wrap:$PATH" RACE_MODE="$race_mode" "$DELEGATE" spawn "race-$race_mode" --space recrace --cwd "$(projof recrace)" --paths a.txt "do one thing and stop"
	if [ "$race_mode" = corrupt ]; then
		if [ "$RC" -ne 0 ] && has 'corrupt JSON' && has "$(sd recrace)/delegations.json" && [ "$(cat "$(sd recrace)/delegations.json")" = '{"w1":' ]; then
			pass 'a record that becomes corrupt inside the lock refuses and is not overwritten'
		else
			fail 'a record that becomes corrupt inside the lock was treated as absent or overwritten' "$OUT"
		fi
	elif [ "$race_mode" = malformed ]; then
		if [ "$RC" -ne 0 ] && has 'no usable cwd claim' && has "$(sd recrace)/delegations.json" && [ "$(cat "$(sd recrace)/delegations.json")" = '{"w1":{}}' ]; then
			pass 'a syntactically valid malformed record inside the lock refuses and stays unchanged'
		else
			fail 'a syntactically valid malformed record inside the lock was overwritten or treated as absent' "$OUT" "$(cat "$(sd recrace)/delegations.json" 2>/dev/null)"
		fi
	else
		if [ "$RC" -ne 0 ] && has 'cannot be read' && has "$(sd recrace)/delegations.json"; then
			pass 'a non-ENOENT read error inside the lock refuses instead of counting the file absent'
		else
			fail 'a non-ENOENT read error inside the lock was treated as absent' "$OUT"
		fi
	fi
	if [ "$(tabs)" = "$before_tabs" ]; then pass "race($race_mode): no tab was opened"; else fail "race($race_mode): a tab was opened"; fi
	rm -rf "$(sd recrace)/delegations.json"
done
printf '{}\n' >"$(sd recrace)/delegations.json"

# =========================================================================== safety refusals preserved

new_case 'the global space-wide reported-worker refusal is still in force'
space_make reported nogit
"$SPACE" policy reported --max-open-prs 5 >/dev/null 2>&1 || true
write_close_record reported wrep
reset_tabs
run "$DELEGATE" spawn wnew --space reported --cwd "$(projof reported)" --paths a.txt "do one thing and stop"
if [ "$RC" -ne 0 ] && has 'reported, report at' && has 'delegate finish wrep'; then
	pass 'a reported worker still refuses the next spawn with its finish command'
else
	fail 'the reported-worker refusal disappeared' "$OUT"
fi

new_case 'the live-worker limit and the per-space PR limit still refuse'
space_make limits nogit
"$SPACE" policy limits --max-open-prs 1 >/dev/null 2>&1 || true
cat >"$(sd limits)/delegations.json" <<JSON
{"wlive":{"slug":"wlive","kind":"tab","space":"sp-inv","spaceName":"limits","tab":"tb-inv","pane":"p-inv","terminal":"t-inv","cwd":"$(projof limits)","mode":"bare","thinking":"low","spec":"$(sd limits)/specs/wlive.md","report":"$(sd limits)/reports/wlive.md"}}
JSON
reset_tabs
run "$DELEGATE" spawn wnext --space limits --cwd "$(projof limits)" --paths a.txt "do one thing and stop"
if [ "$RC" -ne 0 ] && has 'live worker(s)' && has 'limit is 1'; then
	pass 'the live-worker limit still refuses'
else
	fail 'the live-worker limit refusal disappeared' "$OUT"
fi
space_make prlimit git
"$SPACE" policy prlimit --max-open-prs 1 >/dev/null 2>&1 || true
write_list "[$(printf '{"number":21,"headRefName":"feat/big","updatedAt":"%s","url":"https://example.invalid/pull/21"}' "$(date -u +%Y-%m-%dT%H:%M:%SZ)")]"
run "$DELEGATE" spawn overpr --space prlimit --cwd "$(projof prlimit)" --paths a.txt "do one thing and stop"
if [ "$RC" -ne 0 ] && has 'open pull requests (#21)' && has 'max_open_prs is 1'; then
	pass 'the per-space PR limit still refuses'
else
	fail 'the per-space PR limit refusal disappeared' "$OUT"
fi
write_list '[]'

# =========================================================================== F5: uncertain close

new_case 'close refuses a tab that cannot be proven gone: failed ls, empty ls, invalid JSON, wrong shape'
space_make closeinv nogit
write_close_record closeinv wclose
close_check() { # <ls mode> <expected phrase>
	reset_tabs
	add_tab tb-inv wclose
	HERDR_LS_MODE=$1 run "$DELEGATE" close wclose
	if [ "$RC" -ne 0 ] && has 'could not be proven closed' && has 'tb-inv' && has 'terminal t-inv' && has "$2"; then
		pass "close refuses with $1 ls and names tab and terminal"
	else
		fail "close did not refuse with $1 ls naming tab, terminal and '$2'" "$OUT"
	fi
	if grep -q '"wclose"' "$(sd closeinv)/delegations.json" 2>/dev/null; then pass "close($1): the record is kept"; else fail "close($1): the record was dropped"; fi
}
close_check fail 'ls failed'
close_check empty 'ls printed nothing'
close_check bad 'invalid JSON'
close_check shape 'no spaces array'

new_case 'close refuses when tab.close fails and the tab inventory is unusable'
reset_tabs
add_tab tb-inv wclose
HERDR_LS_MODE=fail HERDR_TAB_CLOSE_FAIL=1 run "$DELEGATE" close wclose
if [ "$RC" -ne 0 ] && has 'tab.close exited 1' && has 'tb-inv' && has 'terminal t-inv'; then
	pass 'the refusal names the failed tab.close and the concrete tab and terminal'
else
	fail 'the failed tab.close refusal did not name tab.close, tab and terminal' "$OUT"
fi

new_case 'close refuses when tab.close exits non-zero even if the inventory would show no tab'
reset_tabs
add_tab tb-inv wclose
HERDR_TAB_CLOSE_FAIL=1 HERDR_TAB_CLOSE_FAIL_REMOVE=1 HERDR_LS_MODE=ok run "$DELEGATE" close wclose
if [ "$RC" -ne 0 ] && has 'tab.close exited 1' && has 'could not be proven closed' && has 'uncertain' && has 'tb-inv' && has 'terminal t-inv'; then
	pass 'a failed tab.close stays uncertain even with a valid empty inventory'
else
	fail 'a failed tab.close was reported as a successful close' "$OUT"
fi
if grep -q '"wclose"' "$(sd closeinv)/delegations.json" 2>/dev/null; then pass 'the record is kept after a failed close plus empty inventory'; else fail 'the record was dropped after a failed close'; fi

new_case 'close refuses malformed tab rows instead of reading them as absence'
for tabs_json in \
	'{"spaces":[{"id":"sp-inv","tabs":[null]}]}' \
	'{"spaces":[{"id":"sp-inv","tabs":[{}]}]}' \
	'{"spaces":[{"id":"sp-inv","tabs":[{"id":123}]}]}' \
	'{"spaces":[{"id":"sp-inv","tabs":[{"id":"tb-other"},null]}]}' \
	'{"spaces":[{"id":"sp-inv","tabs":[{"id":"tb-other","terminals":[null]}]}]}' \
	'{"spaces":[{"id":"sp-inv","tabs":[{"id":"tb-other","terminals":null}]}]}' \
	'{"spaces":[{"id":"sp-inv","tabs":[{"id":"tb-other","terminals":{}}]}]}' \
	'{"spaces":[{"id":"sp-inv","tabs":[{"id":"tb-other","terminals":[{"id":"t-other","terminal":{"bad":true}}]}]}]}' \
	'{"spaces":[{"id":"sp-inv","tabs":[{"id":"tb-other","terminals":[{"terminal":"t-other","id":{"bad":true}}]}]}]}' \
	'{"spaces":[{"id":"sp-inv","tabs":[{"id":"tb-other","terminals":[{}]}]}]}' \
	'{"spaces":[{"id":"sp-inv","tabs":[{"id":"tb-other","terminals":[""]}]}]}' \
	'{"spaces":[{"tabs":[]}]}'; do
	write_tabs_json "$tabs_json"
	HERDR_TAB_CLOSE_NOOP=1 HERDR_LS_MODE=ok run "$DELEGATE" close wclose
	if [ "$RC" -ne 0 ] && has 'could not be proven closed' && has 'malformed' && has 'tb-inv' && has 'terminal t-inv'; then
		pass "malformed inventory $tabs_json refuses naming tab, terminal and malformed row"
	else
		fail "malformed inventory $tabs_json was read as absence" "$OUT"
	fi
	if grep -q '"wclose"' "$(sd closeinv)/delegations.json" 2>/dev/null; then pass 'malformed inventory: the record is kept'; else fail 'malformed inventory: the record was dropped'; fi
done

new_case 'close refuses a tab that herdr still lists after tab.close answered'
reset_tabs
add_tab tb-inv wclose
HERDR_TAB_CLOSE_NOOP=1 HERDR_LS_MODE=ok run "$DELEGATE" close wclose
if [ "$RC" -ne 0 ] && has 'still listed' && has 'tb-inv' && has 'terminal t-inv'; then
	pass 'the refusal names the tab and terminal when herdr still lists it'
else
	fail 'a still-listed tab was not refused naming tab and terminal' "$OUT"
fi

new_case 'close succeeds only when a valid inventory proves the tab gone'
reset_tabs
add_tab tb-inv wclose
HERDR_LS_MODE=ok run "$DELEGATE" close wclose
if [ "$RC" -eq 0 ]; then pass 'close succeeds once the tab is proven gone'; else fail 'a proven-gone tab was refused' "$OUT"; fi
if ! grep -q '"wclose"' "$(sd closeinv)/delegations.json" 2>/dev/null; then pass 'the record is gone'; else fail 'the record survived a proven close'; fi

# ---- a spawn whose final registration is uncertain: token replacement and record removal --

blocked_spawn() { # <space> <slug> <mutation replace|remove|malformed-sibling> <lsmode> <closefail> <closenoop> [<blockcorrupt>]
	local space=$1 slug=$2 mutation=$3 lsmode=$4 closefail=$5 closenoop=${6:-0} blockcorrupt=${7:-0}
	local sd rec fifo ready pid i=0 tok="" cf=$closefail cfr=0
	if [ "$closefail" = remove ]; then cf=1; cfr=1; fi
	sd=$(sd "$space")
	rec="$sd/delegations.json"
	fifo="$WORK/tab.fifo"
	ready="$WORK/tab.ready"
	rm -f "$fifo" "$ready" "$WORK/b.out" "$WORK/b.rc"
	mkfifo "$fifo"
	reset_tabs
	(
		HERDR_TAB_FIFO="$fifo" HERDR_TABNEW_READY="$ready" HERDR_STATE_FILE="$HERDR_STATE_FILE" \
			HERDR_LS_MODE="$lsmode" HERDR_TAB_CLOSE_FAIL="$cf" HERDR_TAB_CLOSE_FAIL_REMOVE="$cfr" HERDR_TAB_CLOSE_NOOP="$closenoop" \
			"$DELEGATE" spawn "$slug" --space "$space" --cwd "$(projof "$space")" --paths a.txt "do one thing and stop" \
			>"$WORK/b.out" 2>&1
		printf '%s\n' "$?" >"$WORK/b.rc"
	) &
	pid=$!
	while [ "$i" -lt 400 ]; do
		if [ -f "$ready" ] && [ -f "$rec" ]; then
			tok=$(node -e 'const fs=require("fs");let j={};try{j=JSON.parse(fs.readFileSync(process.argv[1],"utf8"))}catch{};const e=j[process.argv[2]]||{};process.stdout.write(String(e.startingToken||""))' "$rec" "$slug" 2>/dev/null || true)
			[ -n "$tok" ] && break
		fi
		/bin/sleep 0.05 2>/dev/null || /usr/bin/sleep 0.05 2>/dev/null || sleep 0.05 || true
		i=$((i + 1))
	done
	if [ -z "$tok" ]; then
		fail "the fixture did not see the starting reservation for $slug"
		timeout 10 bash -c 'printf "go\n" >"$1"' _ "$fifo" 2>/dev/null || true
		wait "$pid" 2>/dev/null || true
		B_OUT=$(cat "$WORK/b.out" 2>/dev/null || true)
		B_RC=$(cat "$WORK/b.rc" 2>/dev/null || echo 99)
		return
	fi
	if [ "$mutation" = replace ]; then
		REC="$rec" SLUG="$slug" node -e '
			const fs=require("fs"),f=process.env.REC;
			const j=JSON.parse(fs.readFileSync(f,"utf8"));
			j[process.env.SLUG].startingToken="replacement-token";
			fs.writeFileSync(f,JSON.stringify(j,null,2)+"\n");'
	elif [ "$mutation" = malformed-sibling ]; then
		REC="$rec" SLUG="$slug" node -e '
			const fs=require("fs"),f=process.env.REC;
			const j=JSON.parse(fs.readFileSync(f,"utf8"));
			j.badSibling={};
			fs.writeFileSync(f,JSON.stringify(j,null,2)+"\n");'
	else
		REC="$rec" SLUG="$slug" node -e '
			const fs=require("fs"),f=process.env.REC;
			const j=JSON.parse(fs.readFileSync(f,"utf8"));
			delete j[process.env.SLUG];
			fs.writeFileSync(f,JSON.stringify(j,null,2)+"\n");'
	fi
	if [ "$blockcorrupt" = 1 ]; then printf 'not json\n' >"$sd/blocking-recovery.json"; fi
	timeout 15 bash -c 'printf "go\n" >"$1"' _ "$fifo" 2>/dev/null || true
	wait "$pid" 2>/dev/null || true
	B_RC=$(cat "$WORK/b.rc" 2>/dev/null || echo 99)
	B_OUT=$(cat "$WORK/b.out" 2>/dev/null || true)
	B_TOKEN=$tok
}

blocking_entry() { # <space> <slug> -> prints matching record or nothing
	local file
	file="$(sd "$1")/blocking-recovery.json"
	[ -f "$file" ] || return 0
	FILE=$file SLUG="$2" node -e '
		const fs=require("fs");
		let j={};
		try{j=JSON.parse(fs.readFileSync(process.env.FILE,"utf8"))}catch{process.exit(0)}
		let found=null;
		for(const e of Object.values(j)){if(e&&e.slug===process.env.SLUG){found=e;break}}
		if(found) process.stdout.write(JSON.stringify(found));'
}

uncertain_case() { # <space> <mutation> <lsmode> <closefail> <closenoop> <label>
	local space=$1 mutation=$2 lsmode=$3 closefail=$4 closenoop=$5 label=$6 slug="wunc$RANDOM"
	space_make "$space" nogit
	blocked_spawn "$space" "$slug" "$mutation" "$lsmode" "$closefail" "$closenoop"
	if [ "$B_RC" -ne 0 ]; then pass "$label: the spawn fails"; else fail "$label: the spawn succeeded" "$B_OUT"; fi
	case $B_OUT in
	*"starting reservation"*"lost or replaced"*) pass "$label: the refusal says the reservation was lost or replaced" ;;
	*) fail "$label: the refusal does not say the reservation was lost or replaced" "$B_OUT" ;;
	esac
	case $B_OUT in
	*"tb-inv"*"terminal t-inv"*) pass "$label: the refusal names the concrete tab and terminal" ;;
	*) fail "$label: the refusal does not name tab and terminal" "$B_OUT" ;;
	esac
	local rec="$(sd "$space")/delegations.json" entry
	entry=$(blocking_entry "$space" "$slug")
	if [ -n "$entry" ]; then pass "$label: a self-contained blocking recovery record is written"; else
		fail "$label: no blocking recovery record was written" "$(cat "$(sd "$space")/blocking-recovery.json" 2>/dev/null)" "$B_OUT"
	fi
	ENTRY="$entry" node -e '
		const e=JSON.parse(process.env.ENTRY||"{}");
		if(e.slug&&e.tab==="tb-inv"&&e.terminal==="t-inv"&&e.token&&e.cwd&&e.spaceName) process.exit(0);
		process.exit(1);' &&
		pass "$label: the blocking record carries tab, terminal, slug, token, cwd and space" ||
		fail "$label: the blocking record is not self-contained" "$entry"
	if [ "$mutation" = replace ]; then
		TOK=$(node -e 'const fs=require("fs");let j={};try{j=JSON.parse(fs.readFileSync(process.argv[1],"utf8"))}catch{};process.stdout.write(String(((j[process.argv[2]]||{}).startingToken)||""))' "$rec" "$slug" 2>/dev/null || true)
		if [ "$TOK" = replacement-token ]; then pass "$label: the replacement reservation is untouched"; else fail "$label: the replacement reservation was overwritten or removed" "$(cat "$rec" 2>/dev/null)"; fi
	else
		has_slug=$(node -e 'const fs=require("fs");let j={};try{j=JSON.parse(fs.readFileSync(process.argv[1],"utf8"))}catch{};process.stdout.write(j[process.argv[2]]?"yes":"no")' "$rec" "$slug" 2>/dev/null || true)
		if [ "$has_slug" = no ]; then pass "$label: the removed reservation stayed removed"; else fail "$label: a worker record was recreated over the removed reservation"; fi
	fi
	printf '%s' "$slug" >"$WORK/last-uncertain-slug"
}

new_case 'token replacement with a failing tab.close keeps a durable blocking record and the replacement'
uncertain_case unc-replace-fail replace ok 1 0 'replacement + failing tab.close'

new_case 'token replacement with an unusable tab inventory keeps a durable blocking record'
uncertain_case unc-replace-lsfail replace fail 1 0 'replacement + failing ls'

new_case 'record removal with a failing tab.close keeps the self-contained blocking record'
uncertain_case unc-remove-fail remove ok 1 0 'removal + failing tab.close'

new_case 'record removal with an unusable tab inventory keeps the self-contained blocking record'
uncertain_case unc-remove-lsfail remove empty 1 0 'removal + failing ls'

new_case 'token replacement with a successful tab.close and an unusable inventory still blocks'
uncertain_case unc-replace-closeok replace bad 0 0 'replacement + unusable ls after tab.close'

new_case 'token replacement with a failing tab.close that leaves an empty inventory still blocks'
uncertain_case unc-replace-failremove replace ok remove 0 'replacement + failing tab.close with empty inventory'

new_case 'a failed durable blocking write keeps the valid own starting reservation'
space_make unc-blockfail nogit
blocked_spawn unc-blockfail wkeep malformed-sibling fail 1 0 1
case $B_OUT in
*'blocking recovery record'*'could not be written either'*'starting reservation was kept'*)
	if [ "$B_RC" -ne 0 ]; then pass 'the failed blocking write refuses and says the verified starting reservation was kept'; else fail 'the failed blocking write did not fail the spawn' "$B_OUT"; fi ;;
*)	fail 'the failed blocking write did not keep the valid starting reservation' "$B_OUT" ;;
esac
kept_state_tok=$(node -e 'const fs=require("fs");let j={};try{j=JSON.parse(fs.readFileSync(process.argv[1],"utf8"))}catch{};const e=j[process.argv[2]]||{};process.stdout.write(String(e.state||"")+"|"+String(e.startingToken||""))' "$(sd unc-blockfail)/delegations.json" wkeep 2>/dev/null || true)
kept_state=${kept_state_tok%%|*}
kept_tok=${kept_state_tok#*|}
if [ -n "$B_TOKEN" ] && [ "$kept_state" = starting ] && [ "$kept_tok" = "$B_TOKEN" ]; then
	pass 'state===starting and the original startingToken are kept after the blocking write failed'
else
	fail 'the own starting reservation was removed before the durable block was written (state='"$kept_state"' kept='"$kept_tok"' token='"$B_TOKEN"')' "$(cat "$(sd unc-blockfail)/delegations.json" 2>/dev/null)"
fi
if [ "$(cat "$(sd unc-blockfail)/blocking-recovery.json" 2>/dev/null)" = 'not json' ]; then
	pass 'the corrupt blocking record was not overwritten'
else
	fail 'the corrupt blocking record was overwritten'
fi
# Clean the deliberately malformed sibling fixture so later complete-inventory checks stay valid.
printf '{}\n' >"$(sd unc-blockfail)/delegations.json"
rm -f "$(sd unc-blockfail)/blocking-recovery.json"

new_case 'a failed durable blocking write after removal or replacement does not claim the own reservation was kept'
b10_case() { # <space> <slug> <mutation>
	local space=$1 slug=$2 mutation=$3 label="$3 + failed blocking write" rec kept_state kept_tok
	space_make "$space" nogit
	blocked_spawn "$space" "$slug" "$mutation" fail 1 0 1
	if [ "$B_RC" -ne 0 ]; then pass "$label: the spawn fails"; else fail "$label: the spawn succeeded" "$B_OUT"; fi
	case $B_OUT in
	*"no durable blocking record of its own could be confirmed"*) pass "$label: says no own durable blocking record was confirmed" ;;
	*) fail "$label: did not report the unconfirmed own durable block" "$B_OUT" ;;
	esac
	case $B_OUT in
	*"starting reservation was kept"*|*"starting reservation was verified still present"*)
		fail "$label: falsely claimed the own reservation was kept" "$B_OUT" ;;
	*) pass "$label: does not claim the own reservation was kept" ;;
	esac
	case $B_OUT in
	*"$slug"*"tb-inv"*"terminal t-inv"*"delegate repair $slug"*) pass "$label: names slug, tab, terminal and repair recovery identity" ;;
	*) fail "$label: missing concrete recovery identity" "$B_OUT" ;;
	esac
	rec="$(sd "$space")/delegations.json"
	if [ "$mutation" = replace ]; then
		kept_state_tok=$(node -e 'const fs=require("fs");let j={};try{j=JSON.parse(fs.readFileSync(process.argv[1],"utf8"))}catch{};const e=j[process.argv[2]]||{};process.stdout.write(String(e.state||"")+"|"+String(e.startingToken||""))' "$rec" "$slug" 2>/dev/null || true)
		kept_state=${kept_state_tok%%|*}
		kept_tok=${kept_state_tok#*|}
		if [ "$kept_state" = starting ] && [ "$kept_tok" = replacement-token ]; then pass "$label: the replacement reservation is preserved"; else fail "$label: the replacement reservation was changed" "$(cat "$rec" 2>/dev/null)"; fi
	else
		if [ "$(node -e 'const fs=require("fs");let j={};try{j=JSON.parse(fs.readFileSync(process.argv[1],"utf8"))}catch{};process.stdout.write(String(!!j[process.argv[2]]))' "$rec" "$slug" 2>/dev/null || true)" = false ]; then
			pass "$label: the removed reservation stayed removed"
		else
			fail "$label: a reservation was recreated over the removed one" "$(cat "$rec" 2>/dev/null)"
		fi
	fi
	if [ "$(cat "$(sd "$space")/blocking-recovery.json" 2>/dev/null)" = 'not json' ]; then
		pass "$label: the corrupt blocking record was not overwritten"
	else
		fail "$label: the corrupt blocking record was overwritten"
	fi
	rm -f "$(sd "$space")/blocking-recovery.json"
}
b10_case unc-block-remove wgone remove
b10_case unc-block-replace wrepl replace

new_case 'a proven tab cleanup leaves no blocking record and keeps the replacement reservation'
space_make unc-clean-replace nogit
blocked_spawn unc-clean-replace wcleanr replace ok 0 0
case $B_OUT in *'was proven closed'*) proven=1 ;; *) proven=0 ;; esac
if [ "$B_RC" -ne 0 ] && [ "$proven" = 1 ]; then pass 'the spawn fails but says the tab was proven closed'; else fail 'cleanup success was not reported' "$B_OUT"; fi
if [ -n "$(blocking_entry unc-clean-replace wcleanr)" ]; then fail 'a blocking record survived a proven cleanup' "$(cat "$(sd unc-clean-replace)/blocking-recovery.json")"; else pass 'no blocking record is left after a proven cleanup'; fi
TOK=$(node -e 'const fs=require("fs");let j={};try{j=JSON.parse(fs.readFileSync(process.argv[1],"utf8"))}catch{};process.stdout.write(String(((j[process.argv[2]]||{}).startingToken)||""))' "$(sd unc-clean-replace)/delegations.json" wcleanr 2>/dev/null || true)
if [ "$TOK" = replacement-token ]; then pass 'the replacement reservation is still untouched'; else fail 'the replacement reservation was touched by a clean failure'; fi

new_case 'a proven tab cleanup after record removal leaves no blocking record'
space_make unc-clean-remove nogit
blocked_spawn unc-clean-remove wcleanm remove ok 0 0
case $B_OUT in *'was proven closed'*) proven=1 ;; *) proven=0 ;; esac
if [ "$B_RC" -ne 0 ] && [ "$proven" = 1 ]; then pass 'the spawn fails and says the tab was proven closed'; else fail 'cleanup success was not reported' "$B_OUT"; fi
if [ -n "$(blocking_entry unc-clean-remove wcleanm)" ]; then fail 'a blocking record survived a proven cleanup' "$(cat "$(sd unc-clean-remove)/blocking-recovery.json")"; else pass 'no blocking record is left after a proven cleanup'; fi
has_slug=$(node -e 'const fs=require("fs");let j={};try{j=JSON.parse(fs.readFileSync(process.argv[1],"utf8"))}catch{};process.stdout.write(j[process.argv[2]]?"yes":"no")' "$(sd unc-clean-remove)/delegations.json" wcleanm 2>/dev/null || true)
if [ "$has_slug" = no ]; then pass 'no worker record was written over the removed reservation'; else fail 'a worker record was recreated'; fi

# =========================================================================== durable block enforcement and repair

new_case 'an open blocking recovery record refuses the next spawn; repair clears it only when the tab is proven gone'
space_make unc-repair nogit
blocked_spawn unc-repair wblock remove ok 1 0
if [ "$B_RC" -ne 0 ] && [ -n "$(blocking_entry unc-repair wblock)" ]; then pass 'the uncertain spawn left a blocking record'; else fail 'the fixture did not leave a blocking record' "$B_OUT"; fi
# The space still lists tb-inv (tab.close failed): a new spawn in that space refuses.
HERDR_LS_MODE=ok run "$DELEGATE" spawn wblock --space unc-repair --cwd "$(projof unc-repair)" --paths a.txt "do one thing and stop"
if [ "$RC" -ne 0 ] && has 'durable blocking recovery record' && has 'tb-inv' && has 'terminal t-inv' && has 'delegate repair'; then
	pass 'the next spawn refuses naming the blocking record, tab, terminal and repair'
else
	fail 'the blocking record did not refuse the next spawn' "$OUT"
fi
# Repair with unusable inventory refuses and keeps the record.
HERDR_LS_MODE=fail run "$DELEGATE" repair wblock
if [ "$RC" -ne 0 ] && has 'could not be proven closed' && has 'tb-inv' && has 'terminal t-inv'; then
	pass 'repair refuses with an unusable inventory and names tab and terminal'
else
	fail 'repair did not refuse with an unusable inventory' "$OUT"
fi
if [ -n "$(blocking_entry unc-repair wblock)" ]; then pass 'the blocking record is kept while the tab is unproven'; else fail 'the blocking record was cleared while unproven'; fi
# Repair while herdr still lists tb-inv refuses.
HERDR_LS_MODE=ok run "$DELEGATE" repair wblock
if [ "$RC" -ne 0 ] && has 'listed' && has 'tb-inv'; then pass 'repair refuses while herdr lists the tab'; else fail 'repair cleared a still-listed tab' "$OUT"; fi
# Simulate the person closing the tab by hand, then repair clears the block.
HERDR_STATE_FILE="$HERDR_STATE_FILE" node -e '
	const fs=require("fs");
	const file=process.env.HERDR_STATE_FILE;
	const j=JSON.parse(fs.readFileSync(file,"utf8"));
	for(const s of j.spaces||[]) s.tabs=(s.tabs||[]).filter(t=>t.id!=="tb-inv");
	fs.writeFileSync(file,JSON.stringify(j)+"\n");'
HERDR_LS_MODE=ok run "$DELEGATE" repair wblock
if [ "$RC" -eq 0 ] && has 'cleared blocking recovery record'; then pass 'repair clears the block once the tab is proven gone'; else fail 'repair did not clear a proven-gone block' "$OUT"; fi
if [ -z "$(blocking_entry unc-repair wblock)" ]; then pass 'the blocking entry is gone'; else fail 'the blocking entry survived repair' "$(cat "$(sd unc-repair)/blocking-recovery.json" 2>/dev/null)"; fi
reset_tabs
run "$DELEGATE" spawn wblock --space unc-repair --cwd "$(projof unc-repair)" --paths a.txt "do one thing and stop"
if [ "$RC" -eq 0 ]; then pass 'the slug spawns again after the block is cleared'; else fail 'the cleared block still refused the spawn' "$OUT"; fi

new_case 'repair refuses malformed tab rows and keeps the durable block'
space_make malformedrepair nogit
mproj=$(projof malformedrepair)
cat >"$(sd malformedrepair)/blocking-recovery.json" <<JSON
{"wrepairmal#tok":{"slug":"wrepairmal","token":"tok","state":"blocked-uncertain-close","spaceName":"malformedrepair","space":"sp-inv","tab":"tb-inv","terminal":"t-inv","cwd":"$mproj","spec":"$(sd malformedrepair)/specs/wrepairmal.md","report":"$(sd malformedrepair)/reports/wrepairmal.md","reason":"fixture","recovery":[]}}
JSON
for tabs_json in \
	'{"spaces":[{"id":"sp-inv","tabs":[null]}]}' \
	'{"spaces":[{"id":"sp-inv","tabs":[{}]}]}' \
	'{"spaces":[{"id":"sp-inv","tabs":[{"id":"tb-other","terminals":[{}]}]}]}' \
	'{"spaces":[{"id":"sp-inv","tabs":[{"id":"tb-other","terminals":null}]}]}' \
	'{"spaces":[{"id":"sp-inv","tabs":[{"id":"tb-other","terminals":[{"id":"t-other","terminal":{"bad":true}}]}]}]}' \
	'{"spaces":[{"id":"sp-inv","tabs":[{"id":"tb-other","terminals":[{"terminal":"t-other","id":{"bad":true}}]}]}]}' \
	'{"spaces":[{"id":"sp-inv","tabs":[{"id":"tb-other","terminals":[""]}]}]}'; do
	write_tabs_json "$tabs_json"
	HERDR_LS_MODE=ok run "$DELEGATE" repair wrepairmal
	if [ "$RC" -ne 0 ] && has 'could not be proven closed' && has 'malformed' && has 'tb-inv' && has 'terminal t-inv'; then
		pass "repair refuses malformed inventory $tabs_json naming tab, terminal and malformed row"
	else
		fail "repair accepted malformed inventory $tabs_json as proof of absence" "$OUT"
	fi
	if [ -n "$(blocking_entry malformedrepair wrepairmal)" ]; then pass 'repair keeps the blocking entry on malformed inventory'; else fail 'repair cleared the blocking entry on malformed inventory'; fi
done

new_case 'a corrupt blocking recovery record refuses fail-closed'
space_make invblockbad nogit
printf 'not json\n' >"$(sd invblockbad)/blocking-recovery.json"
before_tabs=$(tabs)
reset_tabs
run "$DELEGATE" spawn blockedbad --space invblockbad --cwd "$(projof invblockbad)" --paths a.txt "do one thing and stop"
if [ "$RC" -ne 0 ] && has 'blocking recovery record' && has 'corrupt JSON'; then
	pass 'a corrupt blocking record refuses the spawn'
else
	fail 'a corrupt blocking record was ignored' "$OUT"
fi
if [ "$(tabs)" = "$before_tabs" ]; then pass 'no tab was opened'; else fail 'a tab was opened over a corrupt blocking record'; fi

new_case 'final registration never executes backticked JavaScript comment words as shell commands'
space_make jscomment nogit
marker_dir="$WORK/jscomment-stubs"
executed="$WORK/jscomment-executed"
mkdir -p "$marker_dir"
: >"$executed"
for cmd in list notify-boss port pending; do
	cat >"$marker_dir/$cmd" <<STUB
#!/usr/bin/env bash
printf '%s\n' "$cmd" >>"$executed"
exit 0
STUB
	chmod +x "$marker_dir/$cmd"
done
reset_tabs
run env PATH="$marker_dir:$PATH" "$DELEGATE" spawn jscomment --space jscomment --cwd "$(projof jscomment)" --paths a.txt "do one thing and stop"
if [ "$RC" -eq 0 ]; then pass 'the spawn with stub comment commands succeeds'; else fail 'the spawn failed under stub comment commands' "$OUT"; fi
if [ ! -s "$executed" ]; then
	pass 'no backticked JavaScript comment word was executed as a command'
else
	fail 'JavaScript comment words were executed as shell commands' "$(cat "$executed")"
fi
if node -e 'const fs=require("fs");const j=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));if(!j.jscomment||j.jscomment.slug!=="jscomment")process.exit(1)' "$(sd jscomment)/delegations.json" 2>/dev/null; then
	pass 'the final worker record was still written'
else
	fail 'the final worker record was not written' "$OUT"
fi

printf '\n%d passed, %d failed\n' "$PASS_N" "$FAIL_N"
[ "$FAIL_N" -eq 0 ]
