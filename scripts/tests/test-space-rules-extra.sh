#!/usr/bin/env bash
# Tests for a space's own extra rules file — `state/spaces/<slug>/space-rules-extra.md`.
#
# Why these exist: `space_rules_render` used to print agent/space-rules.md whole, so anything a
# space wrote into its own space-rules.md (a link to its organisation board) was erased by the
# next `bin/space rules --render` or `bin/space move`. The extra file is the interface: when it
# exists and is non-empty the render appends it after one blank line, with {{SPACE}} and
# {{PROJECT}} substituted; when it is absent or empty the output is byte-for-byte what it was.
#
# No network, no desktop app, nothing written outside $WORK.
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
TEMPLATE="$WORK/space-rules-template.md"
cat >"$TEMPLATE" <<'TPL'
# Rules for {{SPACE}}

Project: {{PROJECT}}
Do not block.
TPL
export PI_SPACE_RULES_TEMPLATE="$TEMPLATE"
mkdir -p "$HOME" "$PI_SPACE_ROOT" "$WORK/stub"
PATH="$WORK/stub:$PATH"
export PATH
export HERDR_LOG="$WORK/herdr.log"
export HERDR_SPACES="$WORK/spaces.json"

cat >"$WORK/stub/herdr-app" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$HERDR_LOG"
case "$1" in
do) case "$2" in
	space.new) printf '{"space":"sp1","tab":"tb1","terminal":"t1"}\n' ;;
	*) printf '{}\n' ;;
	esac ;;
ls) if [ -f "${HERDR_SPACES:-/nonexistent}" ]; then cat "$HERDR_SPACES"; else printf '{"spaces":[]}\n'; fi ;;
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
run() {
	OUT=$("$@" 2>&1)
	RC=$?
}
rules_file() { printf '%s/state/spaces/%s/space-rules.md' "$PI_SPACE_ROOT" "$1"; }
extra_file() { printf '%s/state/spaces/%s/space-rules-extra.md' "$PI_SPACE_ROOT" "$1"; }
render_expected() { # <slug> <project>
	sed -e "s|{{SPACE}}|$1|g" -e "s|{{PROJECT}}|$2|g" "$TEMPLATE"
}

P_A="$WORK/project-a"
P_B="$WORK/project-b"
mkdir -p "$P_A" "$P_B"
run "$SPACE" new --name one --project "$P_A"
[ "$RC" -eq 0 ] || {
	printf 'FATAL: could not make fixture space one\n%s\n' "$OUT" >&2
	exit 1
}
run "$SPACE" new --name two --project "$P_B"
[ "$RC" -eq 0 ] || {
	printf 'FATAL: could not make fixture space two\n%s\n' "$OUT" >&2
	exit 1
}
PA_REAL=$(cd -- "$P_A" && pwd -P)

# ------------------------------------------------------------ 1. no extra --
new_case 'no extra file: render is byte-identical to the template'
render_expected one "$PA_REAL" >"$WORK/expected-one.md"
run "$SPACE" rules --render one
if [ "$RC" -eq 0 ]; then pass 'the render succeeds'; else fail 'the render failed' "$OUT"; fi
if cmp -s "$(rules_file one)" "$WORK/expected-one.md"; then
	pass 'the rendered file is byte-identical to the substituted template'
else
	fail 'the rendered file differs from the template' "$(diff "$WORK/expected-one.md" "$(rules_file one)")"
fi
run cat "$(rules_file one)"
if [ "$OUT" = "$(cat "$WORK/expected-one.md")" ]; then
	pass 'bin/space rules shows the same text'
else
	fail 'bin/space rules differs from the template' "$OUT"
fi

# --------------------------------------------------------- 2. extra block --
new_case 'extra file with {{PROJECT}} and {{SPACE}}: one blank line then the substituted block'
printf 'Board: https://example.test/{{SPACE}}\nProject: {{PROJECT}}\n' >"$(extra_file one)"
run "$SPACE" rules --render one
if [ "$RC" -eq 0 ]; then pass 'the render succeeds'; else fail 'the render failed' "$OUT"; fi
{
	render_expected one "$PA_REAL"
	printf '\n'
	printf 'Board: https://example.test/one\nProject: %s\n' "$PA_REAL"
} >"$WORK/expected-extra.md"
if cmp -s "$(rules_file one)" "$WORK/expected-extra.md"; then
	pass 'template, one blank line, then the substituted extra block'
else
	fail 'the extra block is not appended as specified' "$(diff "$WORK/expected-extra.md" "$(rules_file one)")"
fi
if grep -q '{{' "$(rules_file one)"; then fail 'placeholders left in the rendered file'; else pass 'both placeholders substituted'; fi
if [ "$(sed -n '4p' "$(rules_file one)")" = "Do not block." ] && [ -z "$(sed -n '5p' "$(rules_file one)")" ] && [ "$(sed -n '6p' "$(rules_file one)")" = "Board: https://example.test/one" ]; then
	pass 'exactly one blank line between template and extra'
else
	fail 'the extra block does not start one blank line after the template' "$(sed -n '1,6p' "$(rules_file one)")"
fi

# ------------------------------------------------------------ 3. empty extra --
new_case 'empty extra file: byte-identical to the template alone'
: >"$(extra_file one)"
run "$SPACE" rules --render one
if [ "$RC" -eq 0 ]; then pass 'the render succeeds'; else fail 'the render failed' "$OUT"; fi
if cmp -s "$(rules_file one)" "$WORK/expected-one.md"; then
	pass 'empty extra adds no blank line and nothing else'
else
	fail 'empty extra changed the output' "$(diff "$WORK/expected-one.md" "$(rules_file one)")"
fi

# ------------------------------------------------------------- 4. dry-run --
new_case '--render --dry-run: unchanged with extra, diff when it lacks it'
printf 'Board: {{SPACE}}\n' >"$(extra_file one)"
run "$SPACE" rules --render one
[ "$RC" -eq 0 ] || fail 'the fixture render failed' "$OUT"
run "$SPACE" rules --render one --dry-run
if [ "$RC" -eq 0 ]; then pass 'the dry run exits 0'; else fail 'the dry run failed' "$OUT"; fi
case $OUT in
*"unchanged one"*) pass 'a space with rendered + extra content says unchanged' ;;
*) fail 'the dry run did not say unchanged' "$OUT" ;;
esac
printf 'Board: {{SPACE}}\n' >"$(extra_file two)"
run "$SPACE" rules --render two --dry-run
case $OUT in
*"Board: two"*) pass 'a space lacking the extra block shows the diff' ;;
*) fail 'the dry run did not show the extra block in the diff' "$OUT" ;;
esac
if cmp -s "$(rules_file two)" "$WORK/expected-one.md" || ! grep -q 'Board: two' "$(rules_file two)"; then
	pass 'the dry run wrote nothing'
else
	fail 'the dry run wrote the extra block'
fi

# ----------------------------------------------------------- 5. render --all --
new_case 'rules --render --all keeps the extra block and leaves others unchanged'
cp "$(rules_file two)" "$WORK/two-before.md"
printf 'Own: {{SPACE}} at {{PROJECT}}\n' >"$(extra_file one)"
# space two has no extra file: its file must stay unchanged byte-for-byte
rm -f "$(extra_file two)"
run "$SPACE" rules --render --all
if [ "$RC" -eq 0 ]; then pass 'the render --all succeeds'; else fail 'the render --all failed' "$OUT"; fi
if grep -q '^Own: one at ' "$(rules_file one)"; then
	pass 'the extra block survives --all'
else
	fail 'the extra block was lost by --all' "$(cat "$(rules_file one)")"
fi
if cmp -s "$(rules_file two)" "$WORK/two-before.md"; then
	pass 'the other space is byte-identical'
else
	fail 'the other space changed' "$(diff "$WORK/two-before.md" "$(rules_file two)")"
fi

# ---------------------------------------------------------------- 6. move --
new_case 'space move keeps the extra block with the moved project substituted'
P_C="$WORK/project-c"
mkdir -p "$P_C"
PC_REAL=$(cd -- "$P_C" && pwd -P)
printf 'Own: {{SPACE}} at {{PROJECT}}\n' >"$(extra_file one)"
run "$SPACE" move one --project "$P_C"
if [ "$RC" -eq 0 ]; then pass 'the move succeeds'; else fail 'the move failed' "$OUT"; fi
{
	render_expected one "$PC_REAL"
	printf '\n'
	printf 'Own: one at %s\n' "$PC_REAL"
} >"$WORK/expected-moved.md"
if cmp -s "$(rules_file one)" "$WORK/expected-moved.md"; then
	pass 'the extra block follows the move, both placeholders substituted'
else
	fail 'the extra block was lost or stale after the move' "$(diff "$WORK/expected-moved.md" "$(rules_file one)")"
fi
if [ -s "$(extra_file one)" ]; then pass 'the extra file itself is untouched'; else fail 'the extra file was removed'; fi

printf '\n'
if [ "$FAIL_N" -eq 0 ]; then
	printf 'all %d checks passed\n' "$PASS_N"
	exit 0
fi
printf '%d of %d checks failed\n' "$FAIL_N" "$((PASS_N + FAIL_N))"
exit 1
