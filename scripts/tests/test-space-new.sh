#!/usr/bin/env bash
# Tests for bin/space new — the one command that makes a durable space, and the rules file it renders
# into the space's own state folder.
#
# Why these exist: a space is the thing that makes "up to max_open_prs workers, on disjoint
# --paths" true, and its rules file (state/spaces/<slug>/space-rules.md) is how a later boss learns
# that. Both are one command's output, so both are checked here against a throwaway state root and a
# stub herdr-app: no network, no real herdr, nothing written outside $WORK.
#
# The rule that made this file necessary is a negative one: `space new` writes NOTHING into the
# project. It used to append a `<!-- pi-space:begin -->` block to `<project>/AGENTS.md`, which mixed
# harness rules into somebody's repository; the block is gone, and these cases pin that it stays gone.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SPACE="$ROOT/bin/space"
[ -x "$SPACE" ] || {
	printf 'FATAL: %s is not executable\n' "$SPACE" >&2
	exit 1
}

WORK="$(mktemp -d)"
trap 'rm -rf -- "$WORK"' EXIT
export HOME="$WORK/home"
export PI_SPACE_ROOT="$WORK/root"
export PI_SPACE_RULES_TEMPLATE="$ROOT/agent/space-rules.md"
mkdir -p "$HOME" "$PI_SPACE_ROOT" "$WORK/stub"
PATH="$WORK/stub:$PI_SPACE_ROOT/bin:$PATH"
export PATH
# The state root is the space root: bin/space reads $PI_SPACE_ROOT/state, delegate reads the same
# when PI_BOSS_ROOT points there, so a fixture is one directory and not two.
export PI_BOSS_ROOT="$PI_SPACE_ROOT"
export HERDR_LOG="$WORK/herdr.log"
export HERDR_COUNT="$WORK/herdr.count"

# A herdr-app that answers the two shapes space needs and nothing else, logging every call.
cat >"$WORK/stub/herdr-app" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$HERDR_LOG"
case "$1" in
do)
	case "$2" in
	space.new)
		n=$(($(cat "$HERDR_COUNT" 2>/dev/null || echo 0) + 1))
		printf '%s' "$n" >"$HERDR_COUNT"
		printf '{"space":"sp%s","tab":"tb%s","pane":"p%s","terminal":"t%s"}\n' "$n" "$n" "$n" "$n"
		;;
	*) printf '{}\n' ;;
	esac
	;;
ls)
	if [ -f "${HERDR_SPACES:-/nonexistent}" ]; then cat "$HERDR_SPACES"; else printf '{"spaces":[]}\n'; fi
	;;
*) printf '{}\n' ;;
esac
STUB
chmod +x "$WORK/stub/herdr-app"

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

project() { mkdir -p "$1"; printf 'x\n' >"$1/a.txt"; }
gitproject() {
	project "$1"
	git -C "$1" init -q
	git -C "$1" -c core.hooksPath=/dev/null -c user.email=t@e -c user.name=t \
		commit -q --allow-empty -m init
}
record() { printf '%s' "$PI_SPACE_ROOT/state/spaces/$1/space.json"; }
rulesfile() { printf '%s' "$PI_SPACE_ROOT/state/spaces/$1/space-rules.md"; }

# --------------------------------------------------- a plain folder, no git --
P="$WORK/proj"
project "$P"
run "$SPACE" new --name demo --project "$P"
if [ "$RC" -eq 0 ]; then pass 'a folder makes a space'; else fail 'space new failed' "$OUT"; fi
if [ -f "$(record demo)" ]; then pass 'the record is at state/spaces/demo/space.json'; else fail 'no record written'; fi
if grep -q '"git": false' "$(record demo)"; then pass 'git is false without a .git'; else fail 'git was not recorded false'; fi
if grep -q '"project": "'"$P"'"' "$(record demo)"; then pass 'the project path is recorded'; else fail 'project path missing'; fi
# The herdr space id is recorded because `tab.new` needs it: a worker is a tab inside this space.
if grep -q '"id": "sp1"' "$(record demo)"; then pass "herdr's space id is recorded"; else fail 'the record has no herdr id' "$(cat "$(record demo)")"; fi
if [ -e "$P/AGENTS.md" ]; then fail 'space new wrote an AGENTS.md into the project'; else pass 'the project gets no AGENTS.md'; fi
if [ -f "$(rulesfile demo)" ]; then pass 'the rules are at state/spaces/demo/space-rules.md'; else fail 'no rules file in the state'; fi
if grep -q 'This space is demo' "$(rulesfile demo)"; then pass 'the rules name the space'; else fail 'the rules do not name the space'; fi
if grep -qF "$P" "$(rulesfile demo)"; then pass 'the rules name the project'; else fail 'the rules do not name the project'; fi
if grep -q 'pi-space:begin' "$(rulesfile demo)"; then fail 'the rules file still carries a replace-in-place marker'; else pass 'the rules file has no pi-space marker'; fi
if [ "$(wc -l <"$(rulesfile demo)")" -lt 40 ]; then pass 'the rules stay under 40 lines'; else fail 'the rules are 40 lines or more'; fi
case $OUT in
*"bin/delegate spawn"*) pass 'the next line names delegate spawn' ;;
*) fail 'the next line does not name delegate spawn' "$OUT" ;;
esac
run "$SPACE" list
case $OUT in
*demo*no-git*) pass 'list shows the space as no-git' ;;
*) fail 'list does not show no-git' "$OUT" ;;
esac

new_case 'a second space under the same name'
BEFORE=$(grep '"created"' "$(record demo)")
run "$SPACE" new --name demo --project "$P"
if [ "$RC" -ne 0 ]; then pass 'it is refused'; else fail 'the duplicate was allowed'; fi
case $OUT in
*"already exists for $P"*) pass 'the refusal names the project already using the name' ;;
*) fail 'the refusal does not name the existing project' "$OUT" ;;
esac
if [ "$(grep '"created"' "$(record demo)")" = "$BEFORE" ]; then pass 'the existing record is untouched'; else fail 'the existing record was rewritten'; fi

new_case 'no --project and no --clone'
run "$SPACE" new --name lonely
if [ "$RC" -ne 0 ]; then pass 'it is refused'; else fail 'it was allowed'; fi
case $OUT in
*--project*--clone*) pass 'the refusal names both ways to give a project' ;;
*) fail 'the refusal does not name --project and --clone' "$OUT" ;;
esac

new_case 'a project that does not exist'
run "$SPACE" new --name ghost --project "$WORK/nope"
if [ "$RC" -ne 0 ]; then pass 'it is refused'; else fail 'a missing project was accepted'; fi
if [ -e "$(record ghost)" ]; then fail 'a record was written anyway'; else pass 'no record was written'; fi

new_case 'a project that is not writable'
if [ "$(id -u)" = 0 ]; then
	pass 'skipped (running as root: every folder is writable)'
else
	RO="$WORK/readonly"
	project "$RO"
	chmod 0555 "$RO"
	run "$SPACE" new --name locked --project "$RO"
	chmod 0755 "$RO"
	if [ "$RC" -ne 0 ]; then pass 'it is refused'; else fail 'an unwritable project was accepted'; fi
	case $OUT in
	*"not writable"*) pass 'the refusal says it is not writable' ;;
	*) fail 'the refusal does not say why' "$OUT" ;;
	esac
fi

# ------------------------------------------------------------------- git --
new_case 'a git project'
G="$WORK/gitproj"
gitproject "$G"
git -C "$G" remote add origin git@github.com:me/gitproj.git
run "$SPACE" new --name gitdemo --project "$G"
if [ "$RC" -eq 0 ]; then pass 'the space is made'; else fail 'space new failed' "$OUT"; fi
if grep -q '"git": true' "$(record gitdemo)"; then pass 'git is recorded true'; else fail 'git was not recorded true'; fi
if grep -q 'git@github.com:me/gitproj.git' "$(record gitdemo)"; then pass 'the remote is recorded'; else fail 'the remote is missing'; fi
run "$SPACE" list
case $OUT in
*gitdemo*git*) pass 'list shows it as git' ;;
*) fail 'list does not show it as git' "$OUT" ;;
esac
# The rule the template used to carry, twice over, was one worker at a time until the previous PR
# merged. Both are false since a space runs max_open_prs workers (#296), and a re-render must not
# bring them back, so both the rendered file and the template itself are read here: a space whose
# file is missing still gets its rules from the template, and that is the copy a new space keeps.
if grep -qi 'one worker at a time' "$(rulesfile gitdemo)"; then fail 'the rendered rules say one worker at a time' "$(cat "$(rulesfile gitdemo)")"; else pass 'the rendered rules do not say one worker at a time'; fi
if grep -qi 'a second worker' "$(rulesfile gitdemo)"; then fail 'the rendered rules refuse a second worker' "$(cat "$(rulesfile gitdemo)")"; else pass 'the rendered rules do not refuse a second worker'; fi
if grep -qF 'max_open_prs' "$(rulesfile gitdemo)"; then pass 'the rendered rules carry the max_open_prs count'; else fail 'the rendered rules name no limit' "$(cat "$(rulesfile gitdemo)")"; fi
if grep -qF -- '--paths' "$(rulesfile gitdemo)"; then pass 'the rendered rules carry the --paths gate'; else fail 'the rendered rules do not say --paths' "$(cat "$(rulesfile gitdemo)")"; fi
if grep -qi 'one worker at a time' "$ROOT/agent/space-rules.md"; then fail 'the template still says one worker at a time' "$(cat "$ROOT/agent/space-rules.md")"; else pass 'the template does not say one worker at a time'; fi
if grep -qi 'a second worker' "$ROOT/agent/space-rules.md"; then fail 'the template still refuses a second worker' "$(cat "$ROOT/agent/space-rules.md")"; else pass 'the template does not refuse a second worker'; fi
if grep -qF 'max_open_prs' "$ROOT/agent/space-rules.md" && grep -qF -- '--paths' "$ROOT/agent/space-rules.md"; then pass 'the template itself carries max_open_prs and --paths'; else fail 'the template carries neither the count nor the gate' "$(cat "$ROOT/agent/space-rules.md")"; fi
if grep -qF -- "--cwd $G" "$(rulesfile gitdemo)"; then pass 'the rules name the spawn command for this project'; else fail 'the rules do not name the spawn command' "$(cat "$(rulesfile gitdemo)" 2>/dev/null)"; fi

new_case '--no-git on a git project'
run "$SPACE" new --name nogit --project "$G" --no-git
if [ "$RC" -eq 0 ]; then pass 'the space is made'; else fail 'space new failed' "$OUT"; fi
if grep -q '"git": false' "$(record nogit)"; then pass 'git is false anyway'; else fail '--no-git did not win'; fi
# A second space on the same project: a rules file of its own, and still nothing in the folder.
if [ -f "$(rulesfile nogit)" ] && grep -q 'This space is nogit' "$(rulesfile nogit)"; then pass 'the second space renders its own rules'; else fail 'the second space has no rules file' "$(cat "$(rulesfile nogit)" 2>/dev/null)"; fi
if [ -e "$G/AGENTS.md" ]; then fail 'the second space new wrote into the project'; else pass 'the project still has no AGENTS.md'; fi

# -------------------------------------------- the project is never written into --
new_case "a project that already has its own AGENTS.md"
E="$WORK/existing"
project "$E"
printf '# House rules\n\nkeep me\n' >"$E/AGENTS.md"
E_BEFORE=$(cksum <"$E/AGENTS.md")
run "$SPACE" new --name existing --project "$E"
if [ "$RC" -eq 0 ]; then pass 'the space is made'; else fail 'space new failed' "$OUT"; fi
if [ "$(cksum <"$E/AGENTS.md")" = "$E_BEFORE" ]; then pass 'the project AGENTS.md is byte-identical, before and after'; else fail 'space new changed the project AGENTS.md' "$(cat "$E/AGENTS.md")"; fi
if grep -q 'pi-space:begin' "$E/AGENTS.md"; then fail 'a rules block was appended to the project'; else pass 'no block in the project file'; fi
if grep -q 'This space is existing' "$(rulesfile existing)"; then pass 'the rules went to the space folder instead'; else fail 'the rules went nowhere'; fi

new_case 'rendering twice replaces, never duplicates or blanks'
(
	# shellcheck source=/dev/null
	. "$ROOT/bin/space-lib.sh"
	space_rules_write second-name "$WORK/existing"
)
SECOND=$(cksum <"$(rulesfile second-name)")
(
	# shellcheck source=/dev/null
	. "$ROOT/bin/space-lib.sh"
	space_rules_write second-name "$WORK/existing"
)
if [ "$(cksum <"$(rulesfile second-name)")" = "$SECOND" ]; then pass 'the second render is byte-identical'; else fail 'the second render changed the file'; fi
if [ -s "$(rulesfile second-name)" ] && grep -q 'This space is second-name' "$(rulesfile second-name)"; then pass 'the file is not blanked and names the slug'; else fail 'the file is blank or misnamed' "$(cat "$(rulesfile second-name)")"; fi
if [ "$(grep -c 'This space is' "$(rulesfile second-name)")" = 1 ]; then pass 'exactly one copy of the rules'; else fail 'the rules were appended' "$(cat "$(rulesfile second-name)")"; fi
(
	# shellcheck source=/dev/null
	. "$ROOT/bin/space-lib.sh"
	space_rules_write second-name "$WORK/elsewhere"
)
if grep -qF "$WORK/elsewhere" "$(rulesfile second-name)" && ! grep -qF "$WORK/existing" "$(rulesfile second-name)"; then pass 'a re-render carries the project path it was given'; else fail 'the old project path survived the re-render'; fi

new_case 'bin/space rules prints the file, by slug and by folder'
run "$SPACE" rules demo
if [ "$RC" -eq 0 ] && [ "$OUT" = "$(cat "$(rulesfile demo)")" ]; then pass 'the slug prints the file'; else fail 'space rules <slug> is not the file' "$OUT"; fi
cd "$P" || exit 1
run "$SPACE" rules
cd "$WORK" || exit 1
if [ "$RC" -eq 0 ] && [ "$OUT" = "$(cat "$(rulesfile demo)")" ]; then pass 'with no slug it answers for the folder it runs in'; else fail 'space rules did not resolve the folder' "$OUT"; fi
run "$SPACE" rules no-such-space
if [ "$RC" -ne 0 ]; then pass 'an unknown slug is refused'; else fail 'space rules invented a space'; fi
cd "$WORK" || exit 1
run "$SPACE" rules
if [ "$RC" -ne 0 ]; then pass 'a folder in no space is refused, not answered with the rules of some other project'; else fail 'space rules answered outside every space' "$OUT"; fi

new_case 'space move re-renders the rules for the new folder'
MV1="$WORK/move-from"
MV2="$WORK/move-to"
project "$MV1"
project "$MV2"
run "$SPACE" new --name movedemo --project "$MV1"
if grep -qF "$MV1" "$(rulesfile movedemo)"; then pass 'a new space names the folder it was made on'; else fail 'the rules do not name the first folder' "$(cat "$(rulesfile movedemo)" 2>/dev/null)"; fi
run "$SPACE" move movedemo --project "$MV2"
if [ "$RC" -eq 0 ]; then pass 'the move succeeds'; else fail 'the move failed' "$OUT"; fi
if grep -qF "$MV2" "$(rulesfile movedemo)"; then pass 'the rules name the new project'; else fail 'the rules still name the old project' "$(cat "$(rulesfile movedemo)")"; fi
if grep -qF "$MV1" "$(rulesfile movedemo)"; then fail 'the old project path is still in the rules'; else pass 'the old path is gone'; fi

# ------------------------------------------------------------------ clone --
new_case '--clone from a local repository'
SRC="$WORK/origin"
gitproject "$SRC"
git clone -q --bare "$SRC" "$WORK/origin.git"
run "$SPACE" new --name cloned --clone "$WORK/origin.git"
if [ "$RC" -eq 0 ]; then pass 'the clone becomes the project'; else fail 'space new --clone failed' "$OUT"; fi
if [ -d "$HOME/projects/cloned/.git" ]; then pass 'it is cloned into ~/projects/<slug>'; else fail 'no clone at ~/projects/cloned'; fi
if grep -q '"git": true' "$(record cloned)"; then pass 'it is recorded as git'; else fail 'the clone is not recorded as git'; fi

new_case '--clone into a folder that already has something in it'
mkdir -p "$HOME/projects/taken"
printf 'mine\n' >"$HOME/projects/taken/keep.txt"
run "$SPACE" new --name taken --clone "$WORK/origin.git"
if [ "$RC" -ne 0 ]; then pass 'it is refused'; else fail 'an occupied clone target was accepted'; fi
case $OUT in
*"exists and is not empty"*) pass 'the refusal names the folder' ;;
*) fail 'the refusal does not name the folder' "$OUT" ;;
esac
if [ -f "$HOME/projects/taken/keep.txt" ]; then pass 'nothing in it was touched'; else fail 'the existing folder was deleted'; fi

# -------------------------------------------- the questions a bare `space new` asks --
# Feed stdin with a pipe: `where` takes a folder or a URL, and the git question is only asked for a
# folder with no `.git`. The reading taken is said on stderr, in one line, so a misread URL is seen.
new_case 'a bare space new asks, and n records git: false'
H="$WORK/gitless"
project "$H"
: >"$HERDR_LOG"
OUT=$(printf 'asked\n%s\nn\n' "$H" | "$SPACE" new 2>&1)
RC=$?
if [ "$RC" -eq 0 ]; then pass 'the space is made'; else fail 'a bare space new failed' "$OUT"; fi
if [ -f "$(record asked)" ]; then pass 'the record is written'; else fail 'no record was written' "$OUT"; fi
if grep -q '"git": false' "$(record asked)" 2>/dev/null; then pass "the fourth answer 'n' records git: false"; else fail "the 'n' did not reach the git question" "$(cat "$(record asked)" 2>/dev/null)"; fi
if grep -q '"project": "'"$H"'"' "$(record asked)" 2>/dev/null; then pass 'the folder was taken as given'; else fail 'the folder is not the one answered' "$(cat "$(record asked)" 2>/dev/null)"; fi
case $OUT in
*"space: folder $H"*) pass 'the reading taken (a folder) is said in one line' ;;
*) fail 'it does not say it read a folder' "$OUT" ;;
esac
if script --version 2>/dev/null | grep -q util-linux; then
	# Only a terminal shows the prompts; the behaviour above is the same either way.
	printf 'gibprompt\n%s\nn\n' "$H" | script -qec "$SPACE new" /dev/null >"$WORK/gib.out" 2>&1
	case $(cat "$WORK/gib.out") in
	*"is it a git project?"*) pass 'the git question is asked, on a terminal' ;;
	*) fail 'the git question is not asked' "$(cat "$WORK/gib.out")" ;;
	esac
	if grep -q '"git": false' "$(record gibprompt)" 2>/dev/null; then pass 'and its answer is recorded'; else fail 'the terminal answer was not recorded' "$(cat "$WORK/gib.out")"; fi
else
	pass 'skipped the prompt text (no util-linux script(1) here)'
fi

new_case 'a bare space new answering y on a folder that is not a repository'
H2="$WORK/gitless2"
project "$H2"
OUT=$(printf 'asked-y\n%s\ny\n' "$H2" | "$SPACE" new 2>&1)
RC=$?
if [ "$RC" -eq 0 ]; then pass 'the run succeeds'; else fail 'the run failed' "$OUT"; fi
# `y` says "it is a git project", and the folder is none: there is no remote to record either way,
# so the honest record is the same one `n` gives, and the report says so rather than pretending.
if grep -q '"git": false' "$(record asked-y)" 2>/dev/null; then pass 'git is false anyway: nothing to pull from'; else fail 'y recorded something else' "$(cat "$(record asked-y)" 2>/dev/null)"; fi

new_case 'a bare space new whose folder answer is a URL'
SRC2="$WORK/origin2"
gitproject "$SRC2"
git clone -q --bare "$SRC2" "$WORK/origin2.git"
OUT=$(printf 'urlspace\nfile://%s\nn\n' "$WORK/origin2.git" | "$SPACE" new 2>&1)
RC=$?
if [ "$RC" -eq 0 ]; then pass 'the space is made'; else fail 'the URL answer was not cloned' "$OUT"; fi
if [ -d "$HOME/projects/urlspace/.git" ]; then pass 'it is cloned into ~/projects/<name>'; else fail 'no clone at ~/projects/urlspace' "$OUT"; fi
case $OUT in
*"space: cloning file://$WORK/origin2.git"*) pass 'the reading taken (a clone) is said in one line' ;;
*) fail 'it does not say it read a URL' "$OUT" ;;
esac
if grep -q '"git": true' "$(record urlspace)" 2>/dev/null; then pass 'no git question is asked: the trailing n is not taken as an answer' ; else fail 'the clone was recorded as no-git' "$(cat "$(record urlspace)" 2>/dev/null)"; fi

new_case 'a bare space new whose answer is a URL beside --no-git'
: >"$HERDR_LOG"
OUT=$(printf 'nope-clone\nfile://%s\n' "$WORK/origin2.git" | "$SPACE" new --no-git 2>&1)
RC=$?
if [ "$RC" -ne 0 ]; then pass 'it is refused'; else fail '--no-git with a clone was accepted' "$OUT"; fi
case $OUT in
*"--clone and --no-git answer the same question"*) pass 'the refusal names both answers' ;;
*) fail 'the refusal does not name the conflict' "$OUT" ;;
esac
if [ -e "$(record nope-clone)" ]; then fail 'a record was written'; else pass 'no record was written'; fi
if [ -e "$HOME/projects/nope-clone" ]; then fail 'a clone was made'; else pass 'nothing was cloned'; fi
if [ -z "$(cat "$HERDR_LOG")" ]; then pass 'the app was never called'; else fail 'a tab was opened' "$(cat "$HERDR_LOG")"; fi

new_case 'space new <name> asks nothing at all'
S="$WORK/silent"
project "$S"
cd "$S" || exit 1
OUT=$("$SPACE" new silent </dev/null 2>&1)
RC=$?
cd "$WORK" || exit 1
if [ "$RC" -eq 0 ]; then pass 'it is created from the name alone'; else fail 'the positional path asked a question' "$OUT"; fi
if grep -q '"project": "'"$S"'"' "$(record silent)" 2>/dev/null; then pass 'the project is the folder it ran in'; else fail 'the project is not $PWD' "$(cat "$(record silent)" 2>/dev/null)"; fi

new_case 'a folder answer that does not exist, answered n'
: >"$HERDR_LOG"
OUT=$(printf 'gone\n%s\nn\n' "$WORK/nothere" | "$SPACE" new 2>&1)
RC=$?
if [ "$RC" -ne 0 ]; then pass 'it exits 1'; else fail 'a refused folder was created' "$OUT"; fi
if [ -e "$(record gone)" ]; then fail 'the record was written'; else pass 'no record was written'; fi
if [ -e "$WORK/nothere" ]; then fail 'the folder was created anyway'; else pass 'the folder was not created'; fi
if [ -z "$(cat "$HERDR_LOG")" ]; then pass 'the app was never called'; else fail 'a tab was opened' "$(cat "$HERDR_LOG")"; fi

# ------------------------------------------------------------- show, forget --
new_case 'show and forget'
run "$SPACE" show demo
case $OUT in
*"project: $P"*"git: false"*) pass 'show prints the record' ;;
*) fail 'show does not print project and git' "$OUT" ;;
esac
# `forget` asks on a terminal and takes `--yes` from a script; nothing here can answer a question.
run "$SPACE" forget demo --yes
if [ "$RC" -eq 0 ]; then pass 'forget succeeds'; else fail 'forget failed' "$OUT"; fi
if [ -e "$(record demo)" ]; then fail 'the record survived forget'; else pass 'the record is gone'; fi
run "$SPACE" list
if printf '%s\n' "$OUT" | grep -q '^demo '; then
	fail 'forget left the space in the list' "$OUT"
else
	pass 'forget drops it from the list'
fi
if grep -q 'space.close' "$HERDR_LOG"; then fail 'forget closed the herdr space'; else pass 'forget leaves the herdr space open'; fi
# The rules are the record's rider: forget drops both, and the project folder is untouched either way.
if [ -e "$(rulesfile demo)" ]; then fail 'forget left the rules file behind'; else pass 'forget drops the rules file with the record'; fi
if [ -d "$P" ] && [ ! -e "$P/AGENTS.md" ]; then pass 'the folder is untouched and holds no rules'; else fail 'forget touched the project'; fi

new_case 'forget a space that is not there'
run "$SPACE" forget never-was --yes
if [ "$RC" -ne 0 ]; then pass 'it is refused'; else fail 'forget invented a success'; fi

new_case 'forget asks for the name, and a wrong answer keeps the record'
K="$WORK/kept"
project "$K"
run "$SPACE" new --name kept --project "$K"
if script --version 2>/dev/null | grep -q util-linux; then
	# script(1) is the terminal this case needs: the question only exists when a person can answer it.
	printf 'y\n' | script -qec "$SPACE forget kept" /dev/null >"$WORK/tty.out" 2>&1
	TTY_RC=$?
	if [ -f "$(record kept)" ]; then pass "a 'y' no longer drops it"; else fail "a 'y' dropped the record" "$(cat "$WORK/tty.out")"; fi
	if [ "$TTY_RC" -eq 1 ]; then pass 'it exits 1'; else fail "a 'y' exited $TTY_RC, and 0 means dropped" "$(cat "$WORK/tty.out")"; fi
	case $(cat "$WORK/tty.out") in
	*"kept — nothing was dropped"*) pass 'it says the space was kept' ;;
	*) fail 'it does not say the space was kept' "$(cat "$WORK/tty.out")" ;;
	esac
	case $(cat "$WORK/tty.out") in
	*"dropped: its record"*"kept:    reports/"*) pass 'the question says what goes and what stays' ;;
	*) fail 'the question does not say what goes and what stays' "$(cat "$WORK/tty.out")" ;;
	esac
else
	pass 'skipped the prompt itself (no util-linux script(1) here)'
fi

new_case 'forget drops it when the name is typed back'
if script --version 2>/dev/null | grep -q util-linux; then
	printf 'kept\n' | script -qec "$SPACE forget kept" /dev/null >"$WORK/tty2.out" 2>&1
	TTY_RC=$?
	if [ "$TTY_RC" -eq 0 ]; then pass 'it exits 0'; else fail "the typed name exited $TTY_RC" "$(cat "$WORK/tty2.out")"; fi
	if [ -e "$(record kept)" ]; then fail 'the typed name did not drop the record'; else pass 'the typed name drops the record'; fi
	case $(cat "$WORK/tty2.out") in
	*"forgot kept"*) pass 'it says what it dropped' ;;
	*) fail 'it does not say what it dropped' "$(cat "$WORK/tty2.out")" ;;
	esac
else
	pass 'skipped the prompt itself (no util-linux script(1) here)'
fi

new_case 'forget --yes answers up front and is never silent'
D="$WORK/dropped"
project "$D"
run "$SPACE" new --name dropped --project "$D"
SYSERR=$("$SPACE" forget dropped --yes 2>&1 >/dev/null)
RC=$?
STDOUT=$("$SPACE" list 2>/dev/null)
if [ "$RC" -eq 0 ] && [ ! -e "$(record dropped)" ]; then pass 'the record is dropped'; else fail 'forget --yes did not drop it' "$SYSERR"; fi
case $SYSERR in
*"dropped: its record"*"kept:    reports/"*) pass 'the explanation goes to stderr, so the destructive path is never silent' ;;
*) fail 'the explanation is missing from stderr' "$SYSERR" ;;
esac
if [ -f "$D/a.txt" ]; then pass 'the folder and its work stay'; else fail 'the folder was touched'; fi

# ------------------------------------------------------------ tab forget --
# `tabs[]` is the whole mechanism: `bin/guard` rebuilds a space that is gone from every entry in it,
# so the verb that makes a closed tab stay closed is the one that removes the entry. The record is
tab_names() {
	node -e 'const j=require(process.argv[1]);process.stdout.write((Array.isArray(j.tabs)?j.tabs:[]).map(t=>t.name).join(","))' "$(record "$1")"
}
set_tabs() { # <slug> <tabs-json>
	TABS="$2" node -e '
		const fs = require("fs");
		const file = process.argv[1];
		const j = JSON.parse(fs.readFileSync(file, "utf8"));
		j.tabs = JSON.parse(process.env.TABS);
		fs.writeFileSync(file, JSON.stringify(j, null, 2) + "\n");
	' "$(record "$1")"
}
TT="$WORK/tabspace"
project "$TT"
run "$SPACE" new --name tabspace --project "$TT"
set_tabs tabspace "[{\"name\":\"Boss\",\"folder\":\"$TT\",\"argv\":[]},{\"name\":\"Extra\",\"folder\":\"$TT\",\"argv\":[\"sh\",\"-lc\",\"date\"]}]"

new_case 'tab list names the recorded tabs'
run "$SPACE" tab list tabspace
if [ "$RC" -eq 0 ]; then pass 'it succeeds'; else fail 'tab list failed' "$OUT"; fi
if [ "$OUT" = "Boss
Extra" ]; then pass 'both entries are named, in record order'; else fail 'the list is not the two tabs' "$OUT"; fi
run "$SPACE" tab list tabspace --json
if [ "$OUT" = '{"space":"tabspace","tabs":["Boss","Extra"]}' ]; then pass '--json is the same answer for a script'; else fail '--json prints something else' "$OUT"; fi

new_case 'tab forget removes the one entry and keeps the Boss'
: >"$HERDR_LOG"
run "$SPACE" tab forget tabspace Extra
if [ "$RC" -eq 0 ]; then pass 'it succeeds'; else fail 'tab forget failed' "$OUT"; fi
if [ "$(tab_names tabspace)" = "Boss" ]; then pass 'only Extra is gone'; else fail 'the tab list is not just Boss' "$(cat "$(record tabspace)")"; fi
if grep -q '"project": "'"$TT"'"' "$(record tabspace)"; then pass 'the rest of the record is untouched'; else fail 'the record lost its fields' "$(cat "$(record tabspace)")"; fi
case $OUT in
*"tab Extra forgotten"*) pass 'it names the entry it removed' ;;
*) fail 'it does not name the entry' "$OUT" ;;
esac
case $OUT in
*"guard will no longer re-create it"*"still recorded: Boss"*) pass 'it says the guard stops rebuilding it, and what is left' ;;
*) fail 'it does not say what will not come back' "$OUT" ;;
esac
if [ -s "$HERDR_LOG" ]; then fail 'the verb talked to herdr-app' "$(cat "$HERDR_LOG")"; else pass 'it edits the record and never talks to herdr'; fi

new_case 'tab forget refuses the Boss tab and changes nothing'
BEFORE=$(cat "$(record tabspace)")
run "$SPACE" tab forget tabspace Boss
if [ "$RC" -ne 0 ]; then pass 'it is refused'; else fail 'the Boss entry was removed' "$OUT"; fi
case $OUT in
*"bin/space forget tabspace"*) pass 'the refusal names the way to drop the whole space' ;;
*) fail 'the refusal names no way out' "$OUT" ;;
esac
if [ "$(cat "$(record tabspace)")" = "$BEFORE" ]; then pass 'the record is unchanged'; else fail 'the refused verb rewrote the record'; fi

new_case 'tab forget refuses a name no entry matches, naming the entries there are'
run "$SPACE" tab forget tabspace Nope
if [ "$RC" -ne 0 ]; then pass 'it is refused'; else fail 'a missing name was a success' "$OUT"; fi
case $OUT in
*"no tab called 'Nope'"*Boss*) pass 'the refusal names the entries that do exist' ;;
*) fail 'the refusal does not name the entries' "$OUT" ;;
esac

new_case 'tab forget refuses a tab a tracked worker still uses'
set_tabs tabspace "[{\"name\":\"Boss\",\"folder\":\"$TT\",\"argv\":[]},{\"name\":\"logs\",\"folder\":\"$TT\",\"argv\":[],\"id\":\"tb-worker\"}]"
node -e '
	const fs=require("fs");
	fs.writeFileSync(process.argv[1], JSON.stringify({w7:{slug:"w7",kind:"tab",space:"s1",spaceName:"tabspace",tab:"tb-worker"}},null,2)+"\n")' "$PI_SPACE_ROOT/state/spaces/tabspace/delegations.json"
run "$SPACE" tab forget tabspace logs
if [ "$RC" -ne 0 ]; then pass 'it is refused'; else fail 'a working tab was unrecorded' "$OUT"; fi
case $OUT in
*"bin/delegate close w7"*) pass 'the refusal names the worker and the command that closes it' ;;
*) fail 'the refusal names no way to close the worker' "$OUT" ;;
esac
if [ "$(tab_names tabspace)" = "Boss,logs" ]; then pass 'the record is unchanged'; else fail 'the refused verb removed the entry' "$(cat "$(record tabspace)")"; fi

new_case 'the Boss argv is the .cmd in the bin directory when there is one'
# Windows starts a program, not a shebang: the install writes `<bin dir>/pi-bare.cmd`
# and Herdr cannot start the extensionless script the record used to carry. The
# file only exists there on Windows, so its presence is the whole test. The default
# argv now also carries the Boss's provider, model and thinking level (OpenAI gpt-6.3-astra,
# medium, pinned with --provider openai so the resolver cannot pick OpenRouter's paid copy)
# after the bare entry.
PC="$WORK/projcmd"
project "$PC"
run "$SPACE" new --name posixboss --project "$PC"
if node -e 'const j=require(process.argv[1]);process.exit(JSON.stringify(j.boss_argv)===JSON.stringify([process.argv[2],"--provider","openai","--model","gpt-6.3-astra","--thinking","medium"])?0:1)' "$(record posixboss)" "$ROOT/bin/pi-bare"; then pass 'without a .cmd the bare script plus the provider/model/thinking flags is recorded'; else fail 'the default Boss argv is not the script beside bin/ plus the new defaults' "$(cat "$(record posixboss)")"; fi
mkdir -p "$HOME/.local/bin"
printf '@echo off\r\n' >"$HOME/.local/bin/pi-bare.cmd"
run "$SPACE" new --name winboss --project "$PC"
if [ "$RC" -eq 0 ]; then pass 'the space is made with a .cmd present'; else fail 'space new failed with a .cmd present' "$OUT"; fi
if node -e 'const j=require(process.argv[1]);process.exit(JSON.stringify(j.boss_argv)===JSON.stringify([process.argv[2],"--provider","openai","--model","gpt-6.3-astra","--thinking","medium"])?0:1)' "$(record winboss)" "$HOME/.local/bin/pi-bare.cmd"; then pass 'the .cmd plus the provider/model/thinking flags is recorded as the Boss argv'; else fail 'the record does not name the .cmd with the new defaults' "$(cat "$(record winboss)")"; fi
rm -f "$HOME/.local/bin/pi-bare.cmd"

printf '\n%d passed, %d failed\n' "$PASS_N" "$FAIL_N"
[ "$FAIL_N" -eq 0 ]
