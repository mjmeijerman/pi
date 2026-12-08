#!/usr/bin/env bash
# Tests for bin/preview-check — the tool that clicks a page before a UI change is landed.
#
# Why these exist: the whole point of the tool is that "the tests pass" was the only proof a
# frontend change had, and a green suite can sit on a page that does not render. A tool whose
# failing case is untested is the same claim one level up: `expect` that never fails, a click
# that did not happen, a guard that lets chromium loose on example.com, or a missing playwright
# reported as a green run — each of those would make a worker paste a "pass" that proves nothing.
# So every exit code has a case here, against a real http.server and a real chromium.
#
# The page is served by `python3 -m http.server` over a temp dir on the free port this file finds
# (never a port another suite owns). Nothing touches the checkout, and the browser is chromium
# from the machine's own playwright cache — no download, no network.
#
# Without playwright the suite skips by name and exits 0 (`SKIP preview-check: no playwright`):
# a skip is not a pass, and `scripts/ci-offline.sh` prints it as a skip.
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
TOOL="${PR_PREVIEW_CHECK:-$HERE/bin/preview-check}"
[ -f "$TOOL" ] || {
	printf 'FATAL: %s is missing\n' "$TOOL" >&2
	exit 1
}
NODE_BIN="$(command -v node)" || {
	printf 'FATAL: node is not on PATH\n' >&2
	exit 1
}

WORK="$(mktemp -d)"
SITE="$WORK/site"
mkdir -p "$SITE"

SERVER_PID=""
cleanup() {
	[ -n "$SERVER_PID" ] && kill "$SERVER_PID" 2>/dev/null
	rm -rf -- "$WORK"
}
trap cleanup EXIT

PASS_N=0
FAIL_N=0
CASE_N=0
CASE=""
OUT=""
RC=0

pass() { PASS_N=$((PASS_N + 1)); printf 'ok   %s: %s\n' "$CASE" "$1"; }
fail() {
	FAIL_N=$((FAIL_N + 1))
	printf 'FAIL %s: %s\n' "$CASE" "$1"
	shift
	while [ "$#" -gt 0 ]; do printf '       %s\n' "$1"; shift; done
}
case_start() { CASE_N=$((CASE_N + 1)); CASE="$1"; }

# run <the tool, then its args>: sets RC and OUT, never fails the suite by itself.
run() {
	OUT="$("$@" 2>&1)"
	RC=$?
}

expect_rc() { # <what> <code>
	if [ "$RC" -eq "$2" ]; then pass "$1"; else fail "$1" "exit $RC, expected $2" "$OUT"; fi
}
out_has() { # <text> <what>
	if printf '%s\n' "$OUT" | grep -Fq -- "$1"; then pass "$2"; else fail "$2" "missing: $1" "$OUT"; fi
}
one_stdout_line() { # <what>
	local n
	n=$(printf '%s\n' "$OUT" | grep -c .)
	if [ "$n" -eq 1 ]; then pass "$1"; else fail "$1" "$n non-empty lines of output, expected exactly one summary line" "$OUT"; fi
}

# ------------------------------------------------ the tool can see playwright at all ---------
# Two probes before anything is served: the module must resolve, and chromium must actually start.
# A machine with no playwright, or with playwright but no browser, gets a named skip rather than a
# screen of red cases that all mean "the tool could not run" — and a skip is printed as a skip.
PROBE_JS="$WORK/probe.js"
cat >"$PROBE_JS" <<'PROBE'
const path = require('node:path')
const home = process.env.HOME || ''
const candidates = ['playwright', home ? path.join(home, 'node_modules', 'playwright') : ''].filter(Boolean)
let pw = null
for (const c of candidates) {
	try { pw = require(c); break } catch {}
}
if (!pw) { console.log('no-playwright'); process.exit(0) }
pw.chromium.launch().then(async (b) => { await b.close(); console.log('ok') }).catch(() => console.log('no-browser'))
PROBE
PROBE_OUT="$("$NODE_BIN" "$PROBE_JS" 2>&1)"
case "$PROBE_OUT" in
ok) ;;
no-browser)
	printf 'SKIP preview-check: playwright is installed but chromium is not — npx playwright install chromium\n'
	exit 0
	;;
*)
	printf 'SKIP preview-check: no playwright\n'
	exit 0
	;;
esac

# ------------------------------------------------ the fixture page ---------------------------
cat >"$SITE/index.html" <<'HTML'
<!doctype html>
<html><body>
<h1>Fixture page</h1>
<button id="save" onclick="document.getElementById('out').textContent='Saved 42'">save</button>
<div id="out">nothing yet</div>
</body></html>
HTML
cat >"$SITE/err.html" <<'HTML'
<!doctype html>
<html><body><p>error page</p><script>console.error('the page is broken')</script></body></html>
HTML

PORT="$("$NODE_BIN" -e '
const net=require("net")
const s=net.createServer()
s.listen(0,"127.0.0.1",()=>{const p=s.address().port;s.close(()=>console.log(p))})
')"
[ -n "$PORT" ] || {
	printf 'FATAL: could not find a free port\n' >&2
	exit 1
}
(cd "$SITE" && exec python3 -m http.server "$PORT" --bind 127.0.0.1 >/dev/null 2>&1) &
SERVER_PID=$!
BASE="http://127.0.0.1:$PORT"
for _ in $(seq 1 50); do
	if "$NODE_BIN" -e "fetch('$BASE/index.html').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"; then break; fi
	sleep 0.1
done

steps() { # <file> <json>
	printf '%s' "$2" >"$WORK/$1"
}

# ------------------------------------------------ 1. shot only, 200 ---------------------------
case_start '1 shot only'
SHOT="$WORK/one.png"
run "$TOOL" "$BASE/index.html" --shot "$SHOT"
expect_rc 'a 200 page passes' 0
if [ -s "$SHOT" ] && [ "$(stat -c%s "$SHOT")" -gt 1024 ]; then
	pass "the screenshot is written and is larger than 1 kB ($(stat -c%s "$SHOT") bytes)"
else
	fail 'the screenshot is missing or tiny' "path=$SHOT"
fi
one_stdout_line 'exactly one summary line on stdout'

# ------------------------------------------------ 1b. a 404 fails -----------------------------
case_start '1b non-2xx main document'
run "$TOOL" "$BASE/this-page-does-not-exist.html" --shot "$WORK/404.png"
expect_rc 'a 404 main document is exit 1, not a pass' 1

# ------------------------------------------------ 2. expect present / absent -------------------
case_start '2 expect'
steps ok.json '[{"goto":"/index.html"},{"expect":"Fixture page"}]'
run "$TOOL" "$BASE" --steps "$WORK/ok.json"
expect_rc 'a visible text passes' 0

steps absent.json '[{"goto":"/index.html"},{"expect":"Batch report ready"}]'
run "$TOOL" "$BASE" --steps "$WORK/absent.json" --timeout 3
expect_rc 'an absent text fails' 1
out_has 'step 2 expect' 'the failing line names the step'
out_has 'Batch report ready' 'the failing line names the text it looked for'

# ------------------------------------------------ 3. a real click ------------------------------
case_start '3 click'
steps click.json '[{"goto":"/index.html"},{"click":"#save"},{"expect":"Saved 42"},{"expectGone":"nothing yet"}]'
run "$TOOL" "$BASE" --steps "$WORK/click.json"
expect_rc 'click then expect the DOM the click wrote passes' 0
case_start '3b click rewrote the DOM'
steps nojs.json '[{"goto":"/index.html"},{"expect":"Saved 42"}]'
run "$TOOL" "$BASE" --steps "$WORK/nojs.json" --timeout 2
expect_rc "the text only exists after the click, so the click really happened" 1

# ------------------------------------------------ 4. a missing selector ------------------------
case_start '4 missing selector'
steps bad.json '[{"goto":"/index.html"},{"expect":"Fixture"},{"click":"#nope"}]'
run "$TOOL" "$BASE" --steps "$WORK/bad.json" --timeout 3 --json
expect_rc 'clicking an element that is not there fails' 1
out_has '"failed":3' '--json reports the failing step number'
out_has 'screenshot' 'the failure names a screenshot path'
SHOT_PATH="$(printf '%s\n' "$OUT" | sed -n 's/.*"screenshots":\["\([^"]*\)".*/\1/p')"
if [ -n "$SHOT_PATH" ] && [ -s "$SHOT_PATH" ]; then
	pass "the failure screenshot exists ($SHOT_PATH)"
else
	fail 'the failure screenshot named in --json does not exist' "path=$SHOT_PATH" "$OUT"
fi
rm -f "$SHOT_PATH"

# ------------------------------------------------ 5. an unknown step --------------------------
case_start '5 unknown step'
steps unknown.json '[{"goto":"/index.html"},{"click":"#save"},{"hover":"#x"}]'
run "$TOOL" "$BASE" --steps "$WORK/unknown.json"
expect_rc 'an unknown step is a usage error, never ignored' 2
out_has 'step 3: unknown step "hover"' 'the refusal names the step number and the key'

# ------------------------------------------------ 6. the host guard ---------------------------
case_start '6 host guard'
# A browser that cannot start would make any launched run exit 3, so exit 2 here is the proof
# that no browser was launched: the guard runs before chromium, and nothing was fetched.
BROKEN_BROWSERS="$WORK/no-browsers"
mkdir -p "$BROKEN_BROWSERS"
OUT="$(PLAYWRIGHT_BROWSERS_PATH="$BROKEN_BROWSERS" "$TOOL" http://example.com 2>&1)"
RC=$?
expect_rc 'a third-party host is refused before anything is launched' 2
out_has 'refusing host "example.com"' 'the refusal names the host'
out_has 'nothing was fetched' 'the refusal says nothing was fetched'
out_has '--allow-host example.com' 'the refusal names the flag that would allow it'

# ------------------------------------------------ 7. no playwright ----------------------------
case_start '7 no playwright'
# The honest seam: the tool is copied to a temp dir with no node_modules above it, HOME points at
# an empty directory, and `env -i` drops NODE_PATH — a machine that never installed playwright.
# No flag exists to fake this, so this case cannot pass on a machine that has the module.
NODEPS="$WORK/nodeps"
mkdir -p "$NODEPS" "$WORK/empty-home"
cp "$TOOL" "$NODEPS/preview-check"
chmod +x "$NODEPS/preview-check"
OUT="$(env -i PATH=/usr/bin:/bin:/usr/local/bin HOME="$WORK/empty-home" "$NODE_BIN" "$NODEPS/preview-check" "$BASE/index.html" 2>&1)"
RC=$?
expect_rc 'a missing playwright is exit 3, never a green run' 3
out_has 'install: npm i -g playwright && npx playwright install chromium' 'the install line is printed'

# ------------------------------------------------ 8. console errors ---------------------------
case_start '8 console errors'
run "$TOOL" "$BASE/err.html" --shot "$WORK/err.png"
expect_rc 'a console.error fails the run' 1
out_has 'the page is broken' 'the error text is printed'
run "$TOOL" "$BASE/err.html" --shot "$WORK/err2.png" --allow-console-errors
expect_rc '--allow-console-errors makes the same page pass' 0

# ------------------------------------------------ 0. usage ------------------------------------
case_start '0 usage'
run "$TOOL" --help
expect_rc '--help exits 0' 0
out_has 'Exit codes: 0 pass, 1 a step failed, 2 usage or guard, 3 the tool could not run.' '--help documents the four exit codes'
out_has 'bin/preview-check http://127.0.0.1:3000 --steps /tmp/save.json' '--help carries a worked example'
run "$TOOL"
expect_rc 'no url is a usage error' 2
run "$TOOL" "$BASE" --steps "$WORK/missing.json"
expect_rc 'a missing --steps file is a usage error' 2

printf '\n%d passed, %d failed\n' "$PASS_N" "$FAIL_N"
[ "$FAIL_N" -eq 0 ]
