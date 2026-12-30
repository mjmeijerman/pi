#!/usr/bin/env bash
# Tests for bin/review-package — the offline review-package builder and checker.
#
# Why these exist: P0's re-review package could reach a paid model call while too large,
# incomplete, unbound to a commit pair, or without real evidence (the previous attempt shipped
# 191423 B for a 60000 B budget). Every rule `prepare` and `check` promise is a case here, run
# against that tool with throwaway local git repositories: positive, exact boundary (60000 B
# delta allowed, 60001 refused; 120000 B total allowed, 120001 refused) and negative cases.
# Nothing calls a model, the network, gh, hc or herdr: a tripwire PATH fails if anything does.
#
# Run it directly, or through `bin/test-changed --base main`.
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
TOOL="${RP_TOOL:-$HERE/bin/review-package}"
[ -f "$TOOL" ] || {
	printf 'FATAL: %s is missing\n' "$TOOL" >&2
	exit 1
}
NODE_BIN="$(command -v node)" || {
	printf 'FATAL: node is not on PATH\n' >&2
	exit 1
}
command -v git >/dev/null 2>&1 || {
	printf 'FATAL: git is not on PATH\n' >&2
	exit 1
}

WORK="$(mktemp -d)" || exit 1
trap 'rm -rf -- "$WORK"' EXIT

# A throwaway repo must see nothing from the machine: no hooks, no global config, no identity
# from the developer's environment, and fixed dates so the same commits are always the same SHAs.
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null
export GIT_AUTHOR_NAME=test GIT_AUTHOR_EMAIL=test@example.com
export GIT_COMMITTER_NAME=test GIT_COMMITTER_EMAIL=test@example.com
export GIT_AUTHOR_DATE='2026-01-01T00:00:00 +0000' GIT_COMMITTER_DATE='2026-01-01T00:00:00 +0000'

PASS_N=0
FAIL_N=0
CASE_N=0
CASE=""
RC=0

start() { CASE_N=$((CASE_N + 1)); CASE=$1; }
ok() { PASS_N=$((PASS_N + 1)); printf 'ok   %s: %s\n' "$CASE" "$1"; }
bad() {
	FAIL_N=$((FAIL_N + 1))
	printf 'FAIL %s: %s\n' "$CASE" "$1"
	[ -n "${2:-}" ] && printf '     %s\n' "$2"
}

# run <cmd...> — sets RC, OUT (stdout), ERR (stderr)
run() {
	OUT=$("$@" 2>"$WORK/.stderr")
	RC=$?
	ERR=$(cat "$WORK/.stderr")
}

# expect_ok <desc> <cmd...>
expect_ok() {
	local desc=$1
	shift
	run "$@"
	if [ "$RC" -eq 0 ]; then ok "$desc"; else bad "$desc" "rc=$RC err=$ERR out=$OUT"; fi
}

# expect_refuse <desc> <stderr-needle> <cmd...>
expect_refuse() {
	local desc=$1 needle=$2
	shift 2
	run "$@"
	if [ "$RC" -eq 1 ] && grep -qF -- "$needle" <<<"$ERR"; then
		ok "$desc"
	else
		bad "$desc" "rc=$RC err=$ERR out=$OUT (wanted '$needle')"
	fi
}

# expect_usage <desc> <cmd...> — exit 2 for a bad invocation
expect_usage() {
	local desc=$1
	shift
	run "$@"
	if [ "$RC" -eq 2 ]; then ok "$desc"; else bad "$desc" "rc=$RC err=$ERR"; fi
}

# no_leftovers <desc> <parent-dir> — no temp package dir may survive a refusal
no_leftovers() {
	local desc=$1 parent=$2 left
	left=$(find "$parent" -maxdepth 1 -name '.review-package-*' -print -quit 2>/dev/null)
	if [ -z "$left" ]; then ok "$desc"; else bad "$desc" "left behind: $left"; fi
}

# total_bytes <dir> — sum of every file's bytes under dir
total_bytes() {
	find "$1" -type f -printf '%s\n' | awk '{s += $1} END {print s + 0}'
}

# snapshot <dir> — listing, sizes, mtimes and content checksums of every file under dir
snapshot() {
	(
		cd "$1" || exit 1
		find . -type f -printf '%p %s %T@\n' | LC_ALL=C sort
		find . -type f -exec sha256sum {} + | LC_ALL=C sort
	)
}

# write_report <file> [pad-bytes] — a valid report with a real Evidence block
write_report() {
	local f=$1 pad=${2:-0}
	{
		printf '# Report\n\n## Evidence\n\nCommand: bin/x --check\n\nOutput (last 20 lines):\n\n```\n'
		printf 'ok 1 - one case\n'
		printf '%*s\n' "$pad" '' | tr ' ' 'x'
		printf 'summary: 1 passed\n```\n'
	} >"$f"
}

# write_spec <file> — a non-empty spec
write_spec() { printf 'spec body\n' >"$1"; }

#
# Fixtures
#
REPO=$WORK/main
git init -q -b main "$REPO" || {
	printf 'FATAL: git init failed\n' >&2
	exit 1
}
printf 'one\n' >"$REPO/a.txt"
mkdir -p "$REPO/dir"
printf 'x\n' >"$REPO/dir/b.txt"
git -C "$REPO" add -A && git -C "$REPO" commit -qm 'base commit' || exit 1
BASE=$(git -C "$REPO" rev-parse HEAD)

printf 'one\ntwo\n' >"$REPO/a.txt"
printf 'y\n' >"$REPO/dir/b.txt"
printf 'newline in name\n' >"$REPO/"$'weird\nname.txt'
printf 'unicode name\n' >"$REPO/café-ünïcode.txt"
printf 'bom name\n' >"$REPO/"$'\xef\xbb\xbfbom.txt'
printf '\x00\x01\x02binary\n' >"$REPO/binary.bin"
git -C "$REPO" add -A && git -C "$REPO" commit -qm 'target commit message' || exit 1
TARGET=$(git -C "$REPO" rev-parse HEAD)

# A sibling branch off BASE, so BASE as a base is not an ancestor of SIDE and TARGET is not an
# ancestor of SIDE either.
git -C "$REPO" checkout -q -b side "$BASE" || exit 1
printf 'side\n' >"$REPO/side.txt"
git -C "$REPO" add -A && git -C "$REPO" commit -qm 'side commit' || exit 1
SIDE=$(git -C "$REPO" rev-parse HEAD)
git -C "$REPO" checkout -q main || exit 1

# An empty-inventory target: same tree as BASE, new commit.
EMPTY_TARGET=$(git -C "$REPO" commit-tree "$(git -C "$REPO" rev-parse "$BASE^{tree}")" -p "$BASE" -m 'empty change')

# An ambiguous name: both a branch and a tag called `ambig`.
git -C "$REPO" tag ambig "$BASE" && git -C "$REPO" branch ambig "$BASE" || exit 1

SPEC=$WORK/spec.md
write_spec "$SPEC"
REPORT=$WORK/report.md
write_report "$REPORT"
PREV=$WORK/previous-review.md
printf 'previous review body\n' >"$PREV"
OPEN=$WORK/open-findings.md
printf 'open finding one\n' >"$OPEN"

# Expected canonical bytes, straight from git in the fixture repo.
EXP_HEAD=$WORK/exp-head.txt
git -C "$REPO" log -1 --format=%B "$TARGET" >"$EXP_HEAD"
EXP_DIFFSTAT=$WORK/exp-diffstat.txt
git -C "$REPO" diff --stat "$BASE" "$TARGET" >"$EXP_DIFFSTAT"
EXP_DELTA=$WORK/exp-delta.patch
git -C "$REPO" diff --no-color --no-ext-diff --no-textconv --no-renames --full-index --binary \
	--unified=3 "$BASE" "$TARGET" >"$EXP_DELTA"

prep() { # prep <out> <base> <target> [extra args...]
	local out=$1 base=$2 target=$3
	shift 3
	"$NODE_BIN" "$TOOL" prepare --repo "$REPO" --base "$base" --target "$target" \
		--report "$REPORT" --spec "$SPEC" --out "$out" "$@"
}
chk() { # chk <base> <target> <package> [extra args...]
	local base=$1 target=$2 pkg=$3
	shift 3
	"$NODE_BIN" "$TOOL" check --repo "$REPO" --base "$base" --target "$target" --package "$pkg" "$@"
}

#
# 1. Positive: prepare and check on a real repo
#
start "prepare writes a complete canonical package"
PKG=$WORK/pkg
run "$NODE_BIN" "$TOOL" prepare --repo "$REPO" --base "$BASE" --target "$TARGET" \
	--report "$REPORT" --spec "$SPEC" --out "$PKG"
if [ "$RC" -eq 0 ]; then ok "prepare exits 0"; else bad "prepare exits 0" "rc=$RC err=$ERR"; fi
if [ -d "$PKG" ]; then ok "package dir exists"; else bad "package dir exists" "ERR=$ERR"; fi
missing=""
for f in delta.patch changed-files.json diffstat.txt base.txt target.txt head.txt report.md spec.md; do
	[ -f "$PKG/$f" ] || missing="$missing $f"
done
if [ -z "$missing" ]; then ok "all 8 required files are present"; else bad "all 8 required files are present" "missing:$missing"; fi
if [ "$(cat "$PKG/base.txt")" = "$BASE" ] && [ "$(wc -c <"$PKG/base.txt" | tr -d ' ')" = 41 ]; then
	ok "base.txt is the resolved 40-hex SHA"
else
	bad "base.txt is the resolved 40-hex SHA" "$(cat "$PKG/base.txt" 2>/dev/null)"
fi
if [ "$(cat "$PKG/target.txt")" = "$TARGET" ]; then ok "target.txt is the resolved 40-hex SHA"; else bad "target.txt is the resolved 40-hex SHA"; fi
if cmp -s "$PKG/head.txt" "$EXP_HEAD"; then ok "head.txt is git log -1 --format=%B target"; else bad "head.txt is git log -1 --format=%B target"; fi
if cmp -s "$PKG/diffstat.txt" "$EXP_DIFFSTAT"; then ok "diffstat.txt is git diff --stat base target"; else bad "diffstat.txt is git diff --stat base target"; fi
if cmp -s "$PKG/delta.patch" "$EXP_DELTA"; then ok "delta.patch is the byte-exact canonical git diff"; else bad "delta.patch is the byte-exact canonical git diff"; fi
if cmp -s "$PKG/report.md" "$REPORT" && cmp -s "$PKG/spec.md" "$SPEC"; then
	ok "report.md and spec.md are copied verbatim"
else
	bad "report.md and spec.md are copied verbatim"
fi
if grep -Eqi '(^|[^a-z])(pass|verdict|receipt)([^a-z]|$)' <<<"$OUT"; then
	bad "prepare prints a neutral line, not a verdict" "$OUT"
else
	ok "prepare prints a neutral line, not a verdict"
fi

start "changed-files.json is lossless for newline, Unicode and BOM names"
if "$NODE_BIN" -e '
const fs = require("node:fs");
const files = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
const want = ["a.txt", "binary.bin", "café-ünïcode.txt", "dir/b.txt", "weird\nname.txt", "\ufeffbom.txt"];
const got = files.slice().sort();
const w = want.slice().sort();
if (JSON.stringify(got) !== JSON.stringify(w)) {
	console.error("got " + JSON.stringify(got));
	process.exit(1);
}
' "$PKG/changed-files.json" 2>"$WORK/.nodeerr"; then
	ok "changed-files.json keeps newline, Unicode and leading BOM exactly"
else
	bad "changed-files.json keeps newline, Unicode and leading BOM exactly" "$(cat "$WORK/.nodeerr")"
fi

start "check verifies a prepared package and mutates nothing"
before=$(snapshot "$PKG")
run "$NODE_BIN" "$TOOL" check --repo "$REPO" --base "$BASE" --target "$TARGET" --package "$PKG"
if [ "$RC" -eq 0 ]; then ok "check exits 0 on a good package"; else bad "check exits 0 on a good package" "rc=$RC err=$ERR"; fi
if grep -Eqi '(^|[^a-z])(pass|verdict|receipt)([^a-z]|$)' <<<"$OUT"; then
	bad "check prints a neutral line, not a verdict" "$OUT"
else
	ok "check prints a neutral line, not a verdict"
fi
after=$(snapshot "$PKG")
if [ "$before" = "$after" ]; then ok "check leaves the package listing, sizes, mtimes and checksums identical"; else bad "check leaves the package listing, sizes, mtimes and checksums identical"; fi
if [ "$(cat "$PKG/base.txt")" = "$BASE" ] && [ "$(cat "$PKG/target.txt")" = "$TARGET" ]; then
	ok "base.txt and target.txt are the full 40-hex SHAs"
else
	bad "base.txt and target.txt are the full 40-hex SHAs"
fi

start "prepare resolves abbreviated unique SHAs to full 40-hex in base.txt/target.txt"
SHORT_BASE=$(printf '%s' "$BASE" | cut -c1-10)
SHORT_TARGET=$(printf '%s' "$TARGET" | cut -c1-10)
run "$NODE_BIN" "$TOOL" prepare --repo "$REPO" --base "$SHORT_BASE" --target "$SHORT_TARGET" \
	--report "$REPORT" --spec "$SPEC" --out "$WORK/pkg-short"
if [ "$RC" -eq 0 ] && [ "$(cat "$WORK/pkg-short/base.txt")" = "$BASE" ] && [ "$(cat "$WORK/pkg-short/target.txt")" = "$TARGET" ]; then
	ok "short unique SHAs resolve to the full SHA in the package"
else
	bad "short unique SHAs resolve to the full SHA in the package" "rc=$RC err=$ERR"
fi

start "prepare refuses a non-empty --out and leaves it untouched"
mkdir -p "$WORK/pkg-occupied"
printf 'keep me\n' >"$WORK/pkg-occupied/keep.txt"
expect_refuse "existing non-empty out is refused" "not empty" \
	"$NODE_BIN" "$TOOL" prepare --repo "$REPO" --base "$BASE" --target "$TARGET" \
	--report "$REPORT" --spec "$SPEC" --out "$WORK/pkg-occupied"
if [ -f "$WORK/pkg-occupied/keep.txt" ] && [ "$(cat "$WORK/pkg-occupied/keep.txt")" = "keep me" ]; then
	ok "the existing out dir is untouched"
else
	bad "the existing out dir is untouched"
fi
no_leftovers "no temp package left after the occupied-out refusal" "$WORK"

start "prepare accepts an existing empty --out"
mkdir -p "$WORK/pkg-empty-out"
expect_ok "empty out dir is replaced by the package" \
	"$NODE_BIN" "$TOOL" prepare --repo "$REPO" --base "$BASE" --target "$TARGET" \
	--report "$REPORT" --spec "$SPEC" --out "$WORK/pkg-empty-out"
if [ -f "$WORK/pkg-empty-out/delta.patch" ]; then ok "package landed in the empty out dir"; else bad "package landed in the empty out dir"; fi

#
# 2. Commit-pair negatives: unknown, ambiguous, equal, not-ancestor
#
start "unknown, ambiguous, equal and non-ancestor commit pairs are refused"
expect_refuse "unknown base SHA is refused" "does not resolve" prep "$WORK/pkg-bad1" deadbeefdeadbeefdeadbeefdeadbeefdeadbeef "$TARGET"
expect_refuse "unknown target ref is refused" "does not resolve" prep "$WORK/pkg-bad2" "$BASE" no-such-ref
expect_refuse "unknown target SHA is refused" "does not resolve" prep "$WORK/pkg-bad3" "$BASE" 1111111111111111111111111111111111111111
expect_refuse "ambiguous base name (tag and branch) is refused" "resolve" prep "$WORK/pkg-bad4" ambig "$TARGET"
expect_refuse "ambiguous target name (tag and branch) is refused" "resolve" prep "$WORK/pkg-bad5" "$BASE" ambig
expect_refuse "equal base and target is refused" "same commit" prep "$WORK/pkg-bad6" "$BASE" "$BASE"
expect_refuse "target that is not a descendant of base is refused" "ancestor" prep "$WORK/pkg-bad7" "$TARGET" "$SIDE"
expect_refuse "base that is a sibling of target is refused" "ancestor" prep "$WORK/pkg-bad8" "$SIDE" "$TARGET"
expect_refuse "a tree SHA is not a commit" "does not resolve" prep "$WORK/pkg-bad9" "$(git -C "$REPO" rev-parse "$BASE^{tree}")" "$TARGET"
for d in pkg-bad1 pkg-bad2 pkg-bad3 pkg-bad4 pkg-bad5 pkg-bad6 pkg-bad7 pkg-bad8 pkg-bad9; do
	[ -e "$WORK/$d" ] && bad "$d must not exist after refusal"
done
ok "no package dir exists after any commit-pair refusal"
no_leftovers "no temp package left after commit-pair refusals" "$WORK"

#
# 3. Empty inventory
#
start "empty changed-files inventory is refused"
expect_refuse "base..target with no changed paths is refused" "empty inventory" \
	prep "$WORK/pkg-emptyinv" "$BASE" "$EMPTY_TARGET"
if [ ! -e "$WORK/pkg-emptyinv" ]; then ok "no package after the empty-inventory refusal"; else bad "no package after the empty-inventory refusal"; fi
no_leftovers "no temp package left after the empty-inventory refusal" "$WORK"

#
# 4. Size boundaries: delta exactly 60000 allowed, 60001 refused; total 120000 / 120001
#
start "delta.patch boundary: exactly 60000 B allowed, 60001 B refused"
SIZE_REPO=$WORK/size-repo
git init -q -b main "$SIZE_REPO" || exit 1
printf 'start\n' >"$SIZE_REPO/pad.txt"
git -C "$SIZE_REPO" add -A && git -C "$SIZE_REPO" commit -qm 'size base' || exit 1
SIZE_BASE=$(git -C "$SIZE_REPO" rev-parse HEAD)
make_delta_commit() { # make_delta_commit <x-count> -> sha
	local n=$1
	{
		printf 'start\n'
		printf '%*s' "$n" '' | tr ' ' 'x'
		printf '\n'
	} >"$SIZE_REPO/pad.txt"
	git -C "$SIZE_REPO" add pad.txt
	git -C "$SIZE_REPO" commit -qm "size $n" || return 1
	git -C "$SIZE_REPO" rev-parse HEAD
}
delta_bytes() { # delta_bytes <target>
	git -C "$SIZE_REPO" diff --no-color --no-ext-diff --no-textconv --no-renames --full-index \
		--binary --unified=3 "$SIZE_BASE" "$1" | wc -c | tr -d ' '
}
N=1000
DELTA_TARGET=""
for _ in 1 2 3 4 5 6; do
	DELTA_TARGET=$(make_delta_commit "$N") || exit 1
	got=$(delta_bytes "$DELTA_TARGET")
	if [ "$got" -eq 60000 ]; then break; fi
	N=$((N + 60000 - got))
done
if [ "$(delta_bytes "$DELTA_TARGET")" -eq 60000 ]; then
	ok "fixture delta is exactly 60000 B"
else
	bad "fixture delta is exactly 60000 B" "got $(delta_bytes "$DELTA_TARGET")"
fi
size_prep() { # size_prep <out> <target>
	local out=$1 target=$2
	"$NODE_BIN" "$TOOL" prepare --repo "$SIZE_REPO" --base "$SIZE_BASE" --target "$target" \
		--report "$REPORT" --spec "$SPEC" --out "$out"
}
run size_prep "$WORK/pkg-delta-exact" "$DELTA_TARGET"
if [ "$RC" -eq 0 ] && [ "$(wc -c <"$WORK/pkg-delta-exact/delta.patch" | tr -d ' ')" = 60000 ]; then
	ok "delta.patch of exactly 60000 B is allowed"
else
	bad "delta.patch of exactly 60000 B is allowed" "rc=$RC err=$ERR"
fi
expect_ok "check accepts the exact-limit delta package" \
	"$NODE_BIN" "$TOOL" check --repo "$SIZE_REPO" --base "$SIZE_BASE" --target "$DELTA_TARGET" \
	--package "$WORK/pkg-delta-exact"

OVER_TARGET=$(make_delta_commit "$((N + 1))") || exit 1
if [ "$(delta_bytes "$OVER_TARGET")" -eq 60001 ]; then
	ok "fixture delta is exactly 60001 B"
else
	bad "fixture delta is exactly 60001 B" "got $(delta_bytes "$OVER_TARGET")"
fi
run size_prep "$WORK/pkg-delta-over" "$OVER_TARGET"
if [ "$RC" -eq 1 ] && grep -qF '60001' <<<"$ERR" && grep -qF '60000' <<<"$ERR"; then
	ok "delta.patch of 60001 B is refused with actual bytes and limit"
else
	bad "delta.patch of 60001 B is refused with actual bytes and limit" "rc=$RC err=$ERR"
fi
if [ ! -e "$WORK/pkg-delta-over" ]; then ok "no package dir after the delta-limit refusal"; else bad "no package dir after the delta-limit refusal"; fi
no_leftovers "no temp package left after the delta-limit refusal" "$WORK"

start "package total boundary: exactly 120000 B allowed, 120001 B refused"
TOTAL_REPO=$WORK/total-repo
git init -q -b main "$TOTAL_REPO" || exit 1
printf 'a\n' >"$TOTAL_REPO/t.txt"
git -C "$TOTAL_REPO" add -A && git -C "$TOTAL_REPO" commit -qm 'total base' || exit 1
TOTAL_BASE=$(git -C "$TOTAL_REPO" rev-parse HEAD)
printf 'b\n' >"$TOTAL_REPO/t.txt"
git -C "$TOTAL_REPO" add -A && git -C "$TOTAL_REPO" commit -qm 'total target' || exit 1
TOTAL_TARGET=$(git -C "$TOTAL_REPO" rev-parse HEAD)

total_prep() { # total_prep <out> <report>
	local out=$1 report=$2
	"$NODE_BIN" "$TOOL" prepare --repo "$TOTAL_REPO" --base "$TOTAL_BASE" --target "$TOTAL_TARGET" \
		--report "$report" --spec "$SPEC" --out "$out"
}
SCRATCH=$WORK/pkg-total-scratch
write_report "$WORK/report-total.md" 0
run total_prep "$SCRATCH" "$WORK/report-total.md"
if [ "$RC" -ne 0 ]; then
	bad "calibration prepare succeeds" "rc=$RC err=$ERR"
else
	others=$(find "$SCRATCH" -maxdepth 1 -type f ! -name report.md ! -name spec.md -printf '%s\n' | awk '{s += $1} END {print s + 0}')
	spec_size=$(wc -c <"$SPEC" | tr -d ' ')
	r0=$(wc -c <"$WORK/report-total.md" | tr -d ' ')
	report_needed=$((120000 - others - spec_size))
	pad=$((report_needed - r0))
	if [ "$pad" -le 0 ]; then
		bad "calibration leaves room to tune the report" "pad=$pad"
	else
		ok "calibration leaves room to tune the report"
		write_report "$WORK/report-total.md" "$pad"
		run total_prep "$WORK/pkg-total-exact" "$WORK/report-total.md"
		sum=$(total_bytes "$WORK/pkg-total-exact" 2>/dev/null || printf 0)
		if [ "$RC" -eq 0 ] && [ "$sum" -eq 120000 ]; then
			ok "package total of exactly 120000 B is allowed"
		else
			bad "package total of exactly 120000 B is allowed" "rc=$RC sum=$sum err=$ERR"
		fi
		expect_ok "check accepts the exact-limit total package" \
			"$NODE_BIN" "$TOOL" check --repo "$TOTAL_REPO" --base "$TOTAL_BASE" \
			--target "$TOTAL_TARGET" --package "$WORK/pkg-total-exact"
		write_report "$WORK/report-total.md" "$((pad + 1))"
		run total_prep "$WORK/pkg-total-over" "$WORK/report-total.md"
		if [ "$RC" -eq 1 ] && grep -qF '120001' <<<"$ERR" && grep -qF '120000' <<<"$ERR"; then
			ok "package total of 120001 B is refused with actual bytes and limit"
		else
			bad "package total of 120001 B is refused with actual bytes and limit" "rc=$RC err=$ERR"
		fi
		if [ ! -e "$WORK/pkg-total-over" ]; then
			ok "no package dir after the total-limit refusal"
		else
			bad "no package dir after the total-limit refusal"
		fi
		no_leftovers "no temp package left after the total-limit refusal" "$WORK"
	fi
fi

start "unknown extra files count toward the total"
cp -R "$PKG" "$WORK/pkg-extra-ok"
printf 'small extra\n' >"$WORK/pkg-extra-ok/extra.txt"
expect_ok "small unknown extra file still passes check" chk "$BASE" "$TARGET" "$WORK/pkg-extra-ok"
cp -R "$PKG" "$WORK/pkg-extra-big"
cur=$(total_bytes "$WORK/pkg-extra-big")
need=$((120000 - cur))
{
	printf '%*s' "$need" '' | tr ' ' 'z'
	printf '\n'
} >"$WORK/pkg-extra-big/unknown.bin"
expect_refuse "unknown extra file pushing total to 120001 B is refused" "package total is 120001" \
	chk "$BASE" "$TARGET" "$WORK/pkg-extra-big"

#
# 5. check: canonical files must match git byte for byte
#
start "check refuses a missing, truncated or modified canonical file"
cp -R "$PKG" "$WORK/pkg-nodelta"
rm "$WORK/pkg-nodelta/delta.patch"
expect_refuse "missing delta.patch is refused" "missing required file delta.patch" chk "$BASE" "$TARGET" "$WORK/pkg-nodelta"

cp -R "$PKG" "$WORK/pkg-trunc-delta"
sz=$(wc -c <"$WORK/pkg-trunc-delta/delta.patch" | tr -d ' ')
head -c $((sz - 1)) "$PKG/delta.patch" >"$WORK/pkg-trunc-delta/delta.patch"
expect_refuse "truncated delta.patch is refused" "delta.patch" chk "$BASE" "$TARGET" "$WORK/pkg-trunc-delta"

cp -R "$PKG" "$WORK/pkg-mod-delta"
printf 'x' >>"$WORK/pkg-mod-delta/delta.patch"
expect_refuse "delta.patch with one extra byte is refused" "delta.patch" chk "$BASE" "$TARGET" "$WORK/pkg-mod-delta"

# Same length, different bytes: a size-only comparison would let this through.
cp -R "$PKG" "$WORK/pkg-flip-delta"
sed 's/a\.txt/b.txt/' "$PKG/delta.patch" >"$WORK/pkg-flip-delta/delta.patch"
expect_refuse "delta.patch with one flipped byte (same length) is refused" "delta.patch" chk "$BASE" "$TARGET" "$WORK/pkg-flip-delta"

cp -R "$PKG" "$WORK/pkg-bad-report"
printf '# Report\n\n## Evidence\n\nCommand: <fill in>\n\n```\nok 1\n```\n' >"$WORK/pkg-bad-report/report.md"
expect_refuse "placeholder report.md inside the package is refused" "report.md" chk "$BASE" "$TARGET" "$WORK/pkg-bad-report"

cp -R "$PKG" "$WORK/pkg-mod-files"
printf '["a.txt"]\n' >"$WORK/pkg-mod-files/changed-files.json"
expect_refuse "incomplete changed-files.json is refused" "changed-files.json" chk "$BASE" "$TARGET" "$WORK/pkg-mod-files"

cp -R "$PKG" "$WORK/pkg-mod-stat"
printf ' tampered\n' >>"$WORK/pkg-mod-stat/diffstat.txt"
expect_refuse "modified diffstat.txt is refused" "diffstat.txt" chk "$BASE" "$TARGET" "$WORK/pkg-mod-stat"

cp -R "$PKG" "$WORK/pkg-mod-head"
printf 'tampered\n' >>"$WORK/pkg-mod-head/head.txt"
expect_refuse "modified head.txt is refused" "head.txt" chk "$BASE" "$TARGET" "$WORK/pkg-mod-head"

cp -R "$PKG" "$WORK/pkg-mod-base"
git -C "$REPO" rev-parse "$BASE~0" >/dev/null
printf '%s\n' "$TARGET" >"$WORK/pkg-mod-base/base.txt"
expect_refuse "base.txt naming another commit is refused" "base.txt" chk "$BASE" "$TARGET" "$WORK/pkg-mod-base"

cp -R "$PKG" "$WORK/pkg-mod-spec"
printf '   \n\n' >"$WORK/pkg-mod-spec/spec.md"
expect_refuse "whitespace-only spec.md inside the package is refused" "spec.md is empty" chk "$BASE" "$TARGET" "$WORK/pkg-mod-spec"

cp -R "$PKG" "$WORK/pkg-no-report"
rm "$WORK/pkg-no-report/report.md"
expect_refuse "missing report.md is refused" "missing required file report.md" chk "$BASE" "$TARGET" "$WORK/pkg-no-report"

expect_refuse "check with a base that is not the package's base is refused" "ancestor" \
	chk "$TARGET" "$SIDE" "$PKG"

#
# 6. Evidence and spec validation (fail closed)
#
start "report evidence is validated fail closed"
EV_N=0
ev_refuse() { # ev_refuse <desc> <report-body-file>
	local desc=$1 body=$2 out
	EV_N=$((EV_N + 1))
	out=$WORK/pkg-ev-$EV_N
	expect_refuse "$desc" "report.md" \
		"$NODE_BIN" "$TOOL" prepare --repo "$REPO" --base "$BASE" --target "$TARGET" \
		--report "$body" --spec "$SPEC" --out "$out"
	if [ -e "$out" ]; then bad "no package dir after: $desc"; fi
}
ev_refuse_not() { # ev_refuse_not <desc> <report-body-file>
	local desc=$1 body=$2 out
	EV_N=$((EV_N + 1))
	out=$WORK/pkg-ev-$EV_N
	run "$NODE_BIN" "$TOOL" prepare --repo "$REPO" --base "$BASE" --target "$TARGET" \
		--report "$body" --spec "$SPEC" --out "$out"
	if [ "$RC" -eq 0 ]; then ok "$desc"; else bad "$desc" "rc=$RC err=$ERR"; fi
}
printf '# Report\n\nno evidence here\n' >"$WORK/r-noheading.md"
ev_refuse "missing '## Evidence' heading is refused" "$WORK/r-noheading.md"

printf '# Report\n\n## Evidence\n\n```\nok 1\n```\n' >"$WORK/r-nocmd.md"
ev_refuse "missing 'Command:' line is refused" "$WORK/r-nocmd.md"

printf '# Report\n\n## Evidence\n\nCommand:\n\n```\nok 1\n```\n' >"$WORK/r-emptycmd.md"
ev_refuse "empty 'Command:' value is refused" "$WORK/r-emptycmd.md"

printf '# Report\n\n## Evidence\n\nCommand: <exact command you ran>\n\n```\nok 1\n```\n' >"$WORK/r-phcmd.md"
ev_refuse "placeholder Command: is refused" "$WORK/r-phcmd.md"

printf '# Report\n\n## Evidence\n\nCommand: bin/x --y\n\n```\n\n   \n```\n' >"$WORK/r-emptyout.md"
ev_refuse "empty output block is refused" "$WORK/r-emptyout.md"

printf '# Report\n\n## Evidence\n\nCommand: bin/x --y\n\n```\n<paste the last 20 lines>\n```\n' >"$WORK/r-phout.md"
ev_refuse "placeholder output is refused" "$WORK/r-phout.md"

printf '# Report\n\n## Evidence\n\nCommand: bin/x --y\n\n```\nok 1\n' >"$WORK/r-unclosed.md"
ev_refuse "unclosed fence in Evidence is refused" "$WORK/r-unclosed.md"

printf '# Report\n\n## Evidence\n\nCommand: <fill in>\n\n```\nok 1\n```\n' >"$WORK/r-fillin.md"
ev_refuse "placeholder '<fill in' is refused" "$WORK/r-fillin.md"

printf '# Report\n\n## Evidence\n\nCommand: bin/x --y\n\n```\n<output>\n```\n' >"$WORK/r-outputph.md"
ev_refuse "placeholder '<output' is refused" "$WORK/r-outputph.md"

printf '# Report\n\n## Evidence\n\n```\nok 1\n```\n\nCommand: bin/x --y\n' >"$WORK/r-cmdafter.md"
ev_refuse "output block before Command: is refused" "$WORK/r-cmdafter.md"

: >"$WORK/r-empty.md"
ev_refuse "empty report.md is refused" "$WORK/r-empty.md"
expect_refuse "missing report.md at prepare is refused" "--report" \
	"$NODE_BIN" "$TOOL" prepare --repo "$REPO" --base "$BASE" --target "$TARGET" \
	--report "$WORK/no-such-report.md" --spec "$SPEC" --out "$WORK/pkg-ev-missing"
mkdir -p "$WORK/report-dir"
expect_refuse "directory as report.md is refused" "not a regular file" \
	"$NODE_BIN" "$TOOL" prepare --repo "$REPO" --base "$BASE" --target "$TARGET" \
	--report "$WORK/report-dir" --spec "$SPEC" --out "$WORK/pkg-ev-dir"
no_leftovers "no temp package left after evidence refusals" "$WORK"

start "valid evidence variants are accepted"
printf '# Report\n\n## Evidence:\n\nCommand: bin/x --y\n\n```\nok 1\n```\n\n## Still open\n\nnone\n' >"$WORK/r-colon.md"
expect_ok "'## Evidence:' with a following section is accepted" \
	"$NODE_BIN" "$TOOL" prepare --repo "$REPO" --base "$BASE" --target "$TARGET" \
	--report "$WORK/r-colon.md" --spec "$SPEC" --out "$WORK/pkg-ev-colon"
printf '# Report\n\n## Evidence\n\nCommand: bin/x --y\n\nOutput:\n\n~~~\nok 1\n~~~\n' >"$WORK/r-tilde.md"
expect_ok "tilde fences are accepted" \
	"$NODE_BIN" "$TOOL" prepare --repo "$REPO" --base "$BASE" --target "$TARGET" \
	--report "$WORK/r-tilde.md" --spec "$SPEC" --out "$WORK/pkg-ev-tilde"

start "spec.md must be a non-empty regular file"
: >"$WORK/spec-empty.md"
expect_refuse "empty spec.md is refused" "spec.md is empty" \
	"$NODE_BIN" "$TOOL" prepare --repo "$REPO" --base "$BASE" --target "$TARGET" \
	--report "$REPORT" --spec "$WORK/spec-empty.md" --out "$WORK/pkg-spec-tmp"
printf ' \t\n\n' >"$WORK/spec-ws.md"
expect_refuse "whitespace-only spec.md is refused" "spec.md is empty" \
	"$NODE_BIN" "$TOOL" prepare --repo "$REPO" --base "$BASE" --target "$TARGET" \
	--report "$REPORT" --spec "$WORK/spec-ws.md" --out "$WORK/pkg-spec-tmp"
expect_refuse "missing spec.md is refused" "--spec" \
	"$NODE_BIN" "$TOOL" prepare --repo "$REPO" --base "$BASE" --target "$TARGET" \
	--report "$REPORT" --spec "$WORK/no-such-spec.md" --out "$WORK/pkg-spec-tmp"
if [ ! -e "$WORK/pkg-spec-tmp" ]; then ok "no package after spec refusals"; else bad "no package after spec refusals"; fi
no_leftovers "no temp package left after spec refusals" "$WORK"

#
# 7. Re-review: previous-review + open-findings pair
#
start "re-review requires open findings and copies both files verbatim"
expect_refuse "--previous-review without --open-findings is refused" "together" \
	"$NODE_BIN" "$TOOL" prepare --repo "$REPO" --base "$BASE" --target "$TARGET" \
	--report "$REPORT" --spec "$SPEC" --previous-review "$PREV" --out "$WORK/pkg-rr1"
expect_refuse "--open-findings without --previous-review is refused" "together" \
	"$NODE_BIN" "$TOOL" prepare --repo "$REPO" --base "$BASE" --target "$TARGET" \
	--report "$REPORT" --spec "$SPEC" --open-findings "$OPEN" --out "$WORK/pkg-rr2"
printf '  \n\t\n' >"$WORK/open-empty.md"
expect_refuse "whitespace-only open-findings is refused" "open-findings.md is empty" \
	"$NODE_BIN" "$TOOL" prepare --repo "$REPO" --base "$BASE" --target "$TARGET" \
	--report "$REPORT" --spec "$SPEC" --previous-review "$PREV" --open-findings "$WORK/open-empty.md" \
	--out "$WORK/pkg-rr3"
: >"$WORK/prev-empty.md"
expect_refuse "empty previous-review is refused" "previous-review.md is empty" \
	"$NODE_BIN" "$TOOL" prepare --repo "$REPO" --base "$BASE" --target "$TARGET" \
	--report "$REPORT" --spec "$SPEC" --previous-review "$WORK/prev-empty.md" --open-findings "$OPEN" \
	--out "$WORK/pkg-rr4"
run "$NODE_BIN" "$TOOL" prepare --repo "$REPO" --base "$BASE" --target "$TARGET" \
	--report "$REPORT" --spec "$SPEC" --previous-review "$PREV" --open-findings "$OPEN" \
	--out "$WORK/pkg-rr"
if [ "$RC" -eq 0 ] && cmp -s "$WORK/pkg-rr/previous-review.md" "$PREV" && cmp -s "$WORK/pkg-rr/open-findings.md" "$OPEN"; then
	ok "re-review prepare copies both files byte-for-byte"
else
	bad "re-review prepare copies both files byte-for-byte" "rc=$RC err=$ERR"
fi
expect_ok "check accepts a complete re-review package" chk "$BASE" "$TARGET" "$WORK/pkg-rr"

start "check refuses a broken re-review package"
cp -R "$WORK/pkg-rr" "$WORK/pkg-rr-empty"
printf '   \n' >"$WORK/pkg-rr-empty/open-findings.md"
expect_refuse "emptied open-findings.md inside the package is refused" "open-findings.md is empty" \
	chk "$BASE" "$TARGET" "$WORK/pkg-rr-empty"
cp -R "$WORK/pkg-rr" "$WORK/pkg-rr-half"
rm "$WORK/pkg-rr-half/open-findings.md"
expect_refuse "previous-review without open-findings in the package is refused" "pair" \
	chk "$BASE" "$TARGET" "$WORK/pkg-rr-half"

#
# 8. Regressions from correction round 1 (B1-B5, N3)
#
start "check reads required files from the package root, never a nested copy (B1)"
cp -R "$PKG" "$WORK/pkg-nested-delta"
mkdir -p "$WORK/pkg-nested-delta/z"
cp "$PKG/delta.patch" "$WORK/pkg-nested-delta/z/delta.patch"
printf 'x' >>"$WORK/pkg-nested-delta/delta.patch"
expect_refuse "modified root delta.patch is refused even with a correct nested copy" "delta.patch" \
	chk "$BASE" "$TARGET" "$WORK/pkg-nested-delta"

cp -R "$PKG" "$WORK/pkg-nested-report"
mkdir -p "$WORK/pkg-nested-report/z"
cp "$PKG/report.md" "$WORK/pkg-nested-report/z/report.md"
printf '# Report\n\nno evidence here\n' >"$WORK/pkg-nested-report/report.md"
expect_refuse "invalid root report.md is refused even with a valid nested copy" "report.md" \
	chk "$BASE" "$TARGET" "$WORK/pkg-nested-report"

cp -R "$PKG" "$WORK/pkg-nested-only"
mkdir -p "$WORK/pkg-nested-only/z"
cp "$PKG/delta.patch" "$WORK/pkg-nested-only/z/delta.patch"
expect_ok "an untouched nested copy is only an unknown extra file" chk "$BASE" "$TARGET" "$WORK/pkg-nested-only"

start "fence closing must match the opening marker and length (B2)"
printf '# Report\n\n## Evidence\n\nCommand: bin/x --y\n\n````\nok 1\n```\n' >"$WORK/r-4open3close.md"
ev_refuse "4-backtick opening closed by 3 backticks is refused" "$WORK/r-4open3close.md"
printf '# Report\n\n## Evidence\n\nCommand: bin/x --y\n\n````\nok 1\n````\n' >"$WORK/r-4open4close.md"
ev_refuse_not "4-backtick opening closed by 4 backticks is accepted" "$WORK/r-4open4close.md"
printf '# Report\n\n## Evidence\n\nCommand: bin/x --y\n\n```\nok 1\n````\n' >"$WORK/r-3open4close.md"
ev_refuse_not "3-backtick opening closed by 4 backticks is accepted" "$WORK/r-3open4close.md"
printf '# Report\n\n## Evidence\n\nCommand: bin/x --y\n\n```\nok 1\n~~~\n' >"$WORK/r-mixed-fence.md"
ev_refuse "a different fence character does not close the block" "$WORK/r-mixed-fence.md"
printf '# Report\n\n## Evidence\n\nCommand: bin/x --y\n\n~~~~\nok 1\n~~~\n' >"$WORK/r-4tilde3.md"
ev_refuse "4-tilde opening closed by 3 tildes is refused" "$WORK/r-4tilde3.md"

start "Evidence recognises headings and Command: only outside fences (B3)"
printf '# Report\n\n## Evidence\n\n```\nCommand: bin/x --y\n```\n\nOutput:\n\n```\nok 1\n```\n' >"$WORK/r-cmdinfence.md"
ev_refuse "a Command: line inside a code block is not evidence" "$WORK/r-cmdinfence.md"
printf '# Report\n\n## Evidence\n\nCommand: bin/x --y\n\n```\n# summary\nok 1\n```\n\n## Still open\n\nnone\n' >"$WORK/r-hashout.md"
ev_refuse_not "a # summary line inside output does not end the Evidence section" "$WORK/r-hashout.md"
printf '# Report\n\n## Evidence\n\nCommand: bin/x --y\n\n```\n## not a heading\nok 1\n```\n' >"$WORK/r-hashhashout.md"
ev_refuse_not "a ## line inside output does not end the Evidence section" "$WORK/r-hashhashout.md"

start "Evidence pairs Command: and output inside one section only (R1)"
printf '# Report\n\n## Evidence\n\nCommand: test\n\n## Notes\n\n## Evidence\n\n```\nok\n```\n' >"$WORK/r-split-sections.md"
ev_refuse "Command in the first Evidence section and output in the second is refused" "$WORK/r-split-sections.md"
printf '# Report\n\n## Evidence\n\nCommand: test\n\n## Evidence\n\nCommand: bin/x --y\n\n```\nok\n```\n' >"$WORK/r-valid-second.md"
ev_refuse_not "a later Evidence section that is complete on its own is accepted" "$WORK/r-valid-second.md"
printf '# Report\n\n## Evidence\n\nCommand: bin/x --y\n\n```\nok\n```\n\n## Evidence\n\nincomplete\n' >"$WORK/r-valid-first.md"
ev_refuse_not "a complete first section stays valid when a later section is incomplete" "$WORK/r-valid-first.md"
printf '# Report\n\n## Evidence\n\nCommand: test\n\n## Evidence\n\n```\nok\n```\n\n## Evidence\n\nCommand: bin/x --y\n\n```\nok\n```\n' >"$WORK/r-third-complete.md"
ev_refuse_not "section one Command only, section two output only, third section complete is accepted" "$WORK/r-third-complete.md"

start "an unclosed fence outside Evidence is named as such (R2)"
printf '# Report\n\n```\nunclosed before the heading\n\n## Evidence\n\nCommand: bin/x --y\n\n```\nok\n```\n' >"$WORK/r-outside-unclosed.md"
ev_refuse "an unclosed fence outside Evidence is refused and named" "$WORK/r-outside-unclosed.md"
run "$NODE_BIN" "$TOOL" prepare --repo "$REPO" --base "$BASE" --target "$TARGET" \
	--report "$WORK/r-outside-unclosed.md" --spec "$SPEC" --out "$WORK/pkg-ev-r2"
if [ "$RC" -eq 1 ] && grep -qF 'outside the Evidence section' <<<"$ERR"; then
	ok "the refusal names the fence as outside Evidence"
else
	bad "the refusal names the fence as outside Evidence" "rc=$RC err=$ERR"
fi

start "ambient GIT_DIR cannot redirect --repo and replacement refs are ignored (B4)"
mkdir -p "$WORK/not-a-repo"
expect_refuse "--repo non-repository fails even with GIT_DIR pointing at a valid repo" "not a git repository" \
	env GIT_DIR="$REPO/.git" GIT_WORK_TREE="$REPO" GIT_INDEX_FILE="$REPO/.git/index" \
	"$NODE_BIN" "$TOOL" prepare --repo "$WORK/not-a-repo" --base "$BASE" --target "$TARGET" \
	--report "$REPORT" --spec "$SPEC" --out "$WORK/pkg-gitdir"
if [ ! -e "$WORK/pkg-gitdir" ]; then ok "no package after the redirected --repo refusal"; else bad "no package after the redirected --repo refusal"; fi
no_leftovers "no temp package left after the redirected --repo refusal" "$WORK"

REPL=$WORK/repl-repo
git init -q -b main "$REPL" || exit 1
printf 'one\n' >"$REPL/a.txt"
git -C "$REPL" add -A && git -C "$REPL" commit -qm 'base' || exit 1
REPL_BASE=$(git -C "$REPL" rev-parse HEAD)
printf 'two\n' >"$REPL/a.txt"
git -C "$REPL" add -A && git -C "$REPL" commit -qm 'real target message' || exit 1
REPL_TARGET=$(git -C "$REPL" rev-parse HEAD)
git -C "$REPL" checkout -q -b decoy "$REPL_BASE" || exit 1
printf 'decoy\n' >"$REPL/a.txt"
git -C "$REPL" add -A && git -C "$REPL" commit -qm 'decoy message' || exit 1
REPL_DECOY=$(git -C "$REPL" rev-parse HEAD)
git -C "$REPL" checkout -q main || exit 1
git -C "$REPL" replace "$REPL_TARGET" "$REPL_DECOY" || exit 1
if git -C "$REPL" log -1 --format=%B "$REPL_TARGET" | grep -qF 'decoy message'; then
	ok "fixture: replacement ref swaps the target message without the guard"
else
	bad "fixture: replacement ref swaps the target message without the guard"
fi
run "$NODE_BIN" "$TOOL" prepare --repo "$REPL" --base "$REPL_BASE" --target "$REPL_TARGET" \
	--report "$REPORT" --spec "$SPEC" --out "$WORK/pkg-repl"
if [ "$RC" -eq 0 ]; then ok "prepare succeeds with a replacement ref present"; else bad "prepare succeeds with a replacement ref present" "rc=$RC err=$ERR"; fi
git -C "$REPL" --no-replace-objects log -1 --format=%B "$REPL_TARGET" >"$WORK/exp-repl-head.txt"
git -C "$REPL" --no-replace-objects diff --no-color --no-ext-diff --no-textconv --no-renames \
	--full-index --binary --unified=3 "$REPL_BASE" "$REPL_TARGET" >"$WORK/exp-repl-delta.patch"
if cmp -s "$WORK/pkg-repl/head.txt" "$WORK/exp-repl-head.txt"; then
	ok "head.txt is the real target message, not the replacement's"
else
	bad "head.txt is the real target message, not the replacement's" "$(cat "$WORK/pkg-repl/head.txt" 2>/dev/null)"
fi
if cmp -s "$WORK/pkg-repl/delta.patch" "$WORK/exp-repl-delta.patch"; then
	ok "delta.patch is the real diff, not the replacement's"
else
	bad "delta.patch is the real diff, not the replacement's"
fi
run "$NODE_BIN" "$TOOL" check --repo "$REPL" --base "$REPL_BASE" --target "$REPL_TARGET" --package "$WORK/pkg-repl"
if [ "$RC" -eq 0 ]; then ok "check accepts the replacement-free package"; else bad "check accepts the replacement-free package" "rc=$RC err=$ERR"; fi

start "a promisor remote cannot trigger a transport fetch (B5)"
PSRC=$WORK/partial-src
git init -q -b main "$PSRC" || exit 1
printf 'one\n' >"$PSRC/a.txt"
printf 'keep\n' >"$PSRC/b.txt"
git -C "$PSRC" add -A && git -C "$PSRC" commit -qm 'partial base' || exit 1
PARTIAL_BASE=$(git -C "$PSRC" rev-parse HEAD)
printf 'two\n' >"$PSRC/a.txt"
git -C "$PSRC" add -A && git -C "$PSRC" commit -qm 'partial target' || exit 1
PARTIAL_TARGET=$(git -C "$PSRC" rev-parse HEAD)
git -C "$PSRC" config uploadpack.allowFilter true
MARK_UP=$WORK/uploadpack.log
UP=$WORK/upload-pack-tripwire
{
	printf '#!/bin/sh\n'
	printf 'printf "transport\\n" >> "%s"\n' "$MARK_UP"
	printf 'exit 1\n'
} >"$UP"
chmod +x "$UP"
PARTIAL=$WORK/partial
git clone -q --filter=blob:none --no-local "file://$PSRC" "$PARTIAL" >/dev/null 2>&1
if [ "$(git -C "$PARTIAL" config remote.origin.promisor 2>/dev/null)" = true ]; then
	ok "fixture is a partial clone with a promisor remote"
else
	bad "fixture is a partial clone with a promisor remote"
fi
git -C "$PARTIAL" config remote.origin.uploadpack "$UP"
rm -f "$MARK_UP"
git -C "$PARTIAL" diff --no-color "$PARTIAL_BASE" "$PARTIAL_TARGET" >/dev/null 2>&1
if [ -s "$MARK_UP" ]; then
	ok "control: a plain git diff in the partial clone reaches its transport helper"
else
	bad "control: a plain git diff in the partial clone reaches its transport helper"
fi
rm -f "$MARK_UP"
run "$NODE_BIN" "$TOOL" prepare --repo "$PARTIAL" --base "$PARTIAL_BASE" --target "$PARTIAL_TARGET" \
	--report "$REPORT" --spec "$SPEC" --out "$WORK/pkg-partial"
if [ "$RC" -eq 1 ] && grep -qF 'delta.patch' <<<"$ERR"; then
	ok "the tool refuses a partial clone instead of fetching"
else
	bad "the tool refuses a partial clone instead of fetching" "rc=$RC err=$ERR"
fi
if [ ! -e "$MARK_UP" ]; then
	ok "no transport helper was invoked by the tool"
else
	bad "no transport helper was invoked by the tool" "$(cat "$MARK_UP")"
fi
if [ ! -e "$WORK/pkg-partial" ]; then ok "no package after the partial-clone refusal"; else bad "no package after the partial-clone refusal"; fi
no_leftovers "no temp package left after the partial-clone refusal" "$WORK"
run env GIT_ALLOW_PROTOCOL=file GIT_NO_LAZY_FETCH=0 "$NODE_BIN" "$TOOL" prepare --repo "$PARTIAL" \
	--base "$PARTIAL_BASE" --target "$PARTIAL_TARGET" --report "$REPORT" --spec "$SPEC" \
	--out "$WORK/pkg-partial2"
if [ "$RC" -eq 1 ] && [ ! -e "$MARK_UP" ]; then
	ok "ambient GIT_ALLOW_PROTOCOL/GIT_NO_LAZY_FETCH cannot re-enable a fetch"
else
	bad "ambient GIT_ALLOW_PROTOCOL/GIT_NO_LAZY_FETCH cannot re-enable a fetch" "rc=$RC err=$ERR"
fi
if grep -qF "GIT_NO_LAZY_FETCH: '1'" "$TOOL" && grep -qF "GIT_ALLOW_PROTOCOL: ''" "$TOOL" \
	&& grep -qF "GIT_NO_REPLACE_OBJECTS: '1'" "$TOOL"; then
	ok "the tool source sets the shared offline git guards"
else
	bad "the tool source sets the shared offline git guards"
fi

start "changed-files keeps a leading BOM and refuses an invalid UTF-8 name (N3)"
BOMREPO=$WORK/bom-repo
git init -q -b main "$BOMREPO" || exit 1
git -C "$BOMREPO" commit -q --allow-empty -m 'bom base' || exit 1
BOM_BASE=$(git -C "$BOMREPO" rev-parse HEAD)
printf 'x\n' >"$BOMREPO/"$'\xef\xbb\xbfonly.txt'
git -C "$BOMREPO" add -A && git -C "$BOMREPO" commit -qm 'bom target' || exit 1
BOM_TARGET=$(git -C "$BOMREPO" rev-parse HEAD)
first3=$(git -C "$BOMREPO" diff --name-only -z "$BOM_BASE" "$BOM_TARGET" | head -c 3 | od -An -tx1 | tr -d ' \n')
if [ "$first3" = 'efbbbf' ]; then
	ok "fixture: git's NUL-separated output starts with the BOM bytes"
else
	bad "fixture: git's NUL-separated output starts with the BOM bytes" "got $first3"
fi
run "$NODE_BIN" "$TOOL" prepare --repo "$BOMREPO" --base "$BOM_BASE" --target "$BOM_TARGET" \
	--report "$REPORT" --spec "$SPEC" --out "$WORK/pkg-bom"
if [ "$RC" -eq 0 ]; then ok "prepare accepts a changed path that starts with a BOM"; else bad "prepare accepts a changed path that starts with a BOM" "rc=$RC err=$ERR"; fi
if "$NODE_BIN" -e '
const fs = require("node:fs");
const got = fs.readFileSync(process.argv[1], "utf8");
const want = JSON.stringify(["\ufeffonly.txt"]) + "\n";
if (got !== want) {
	console.error("got " + JSON.stringify(got));
	process.exit(1);
}
' "$WORK/pkg-bom/changed-files.json" 2>"$WORK/.nodeerr"; then
	ok "changed-files.json keeps the leading BOM as U+FEFF"
else
	bad "changed-files.json keeps the leading BOM as U+FEFF" "$(cat "$WORK/.nodeerr")"
fi
run "$NODE_BIN" "$TOOL" check --repo "$BOMREPO" --base "$BOM_BASE" --target "$BOM_TARGET" --package "$WORK/pkg-bom"
if [ "$RC" -eq 0 ]; then ok "check accepts the BOM-start package"; else bad "check accepts the BOM-start package" "rc=$RC err=$ERR"; fi

BADREPO=$WORK/badname-repo
git init -q -b main "$BADREPO" || exit 1
git -C "$BADREPO" commit -q --allow-empty -m 'badname base' || exit 1
BAD_BASE=$(git -C "$BADREPO" rev-parse HEAD)
printf 'x\n' >"$BADREPO/"$'bad\x80name.txt'
git -C "$BADREPO" add -A && git -C "$BADREPO" commit -qm 'badname target' || exit 1
BAD_TARGET=$(git -C "$BADREPO" rev-parse HEAD)
expect_refuse "an invalid UTF-8 path is refused, not lossy-decoded" "not valid UTF-8" \
	"$NODE_BIN" "$TOOL" prepare --repo "$BADREPO" --base "$BAD_BASE" --target "$BAD_TARGET" \
	--report "$REPORT" --spec "$SPEC" --out "$WORK/pkg-badname"
if [ ! -e "$WORK/pkg-badname" ]; then ok "no package after the invalid-UTF-8 refusal"; else bad "no package after the invalid-UTF-8 refusal"; fi
no_leftovers "no temp package left after the invalid-UTF-8 refusal" "$WORK"

#
# 9. Usage errors exit 2
#
start "usage errors exit 2"
expect_usage "missing subcommand exits 2" "$NODE_BIN" "$TOOL"
expect_usage "unknown subcommand exits 2" "$NODE_BIN" "$TOOL" frobnicate
expect_usage "missing --out exits 2" "$NODE_BIN" "$TOOL" prepare --repo "$REPO" --base "$BASE" \
	--target "$TARGET" --report "$REPORT" --spec "$SPEC"
expect_usage "unknown option exits 2" "$NODE_BIN" "$TOOL" check --repo "$REPO" --base "$BASE" \
	--target "$TARGET" --package "$PKG" --bogus 1
expect_refuse "not a git repository is refused" "not a git repository" \
	"$NODE_BIN" "$TOOL" check --repo "$WORK" --base "$BASE" --target "$TARGET" --package "$PKG"

#
# 10. No model, network or external review tools
#
start "validators call no model, network or review tool"
TRIP=$WORK/tripwire
MARK=$WORK/tripwire.log
mkdir -p "$TRIP"
for name in gh hc herdr curl wget ssh scp nc ncat python3 local-run jev astra suggest; do
	{
		printf '#!/bin/sh\n'
		printf 'printf "%%s\\n" "%s" >> "%s"\n' "$name" "$MARK"
		printf 'exit 1\n'
	} >"$TRIP/$name"
	chmod +x "$TRIP/$name"
done
run env PATH="$TRIP:/usr/bin:/bin" "$NODE_BIN" "$TOOL" prepare --repo "$REPO" --base "$BASE" \
	--target "$TARGET" --report "$REPORT" --spec "$SPEC" --out "$WORK/pkg-tripwire"
if [ "$RC" -eq 0 ]; then ok "prepare runs with only git, node and coreutils on PATH"; else bad "prepare runs with only git, node and coreutils on PATH" "rc=$RC err=$ERR"; fi
run env PATH="$TRIP:/usr/bin:/bin" "$NODE_BIN" "$TOOL" check --repo "$REPO" --base "$BASE" \
	--target "$TARGET" --package "$PKG"
if [ "$RC" -eq 0 ]; then ok "check runs with only git, node and coreutils on PATH"; else bad "check runs with only git, node and coreutils on PATH" "rc=$RC err=$ERR"; fi
if [ ! -e "$MARK" ]; then
	ok "no tripwire tool was called"
else
	bad "no tripwire tool was called" "$(cat "$MARK")"
fi
if grep -Eq 'https?://|node:http|node:https|node:net|node:dns|node:dgram|fetch\(' "$TOOL"; then
	bad "the tool source names no network or model endpoint"
else
	ok "the tool source names no network or model endpoint"
fi

#
# Summary
#
printf '\n%d cases, %d passed, %d failed\n' "$CASE_N" "$PASS_N" "$FAIL_N"
if [ "$FAIL_N" -gt 0 ]; then
	printf 'FAIL review-package-offline: %d failure(s)\n' "$FAIL_N"
	exit 1
fi
printf 'PASS review-package-offline: %d checks in %d cases\n' "$PASS_N" "$CASE_N"
exit 0
