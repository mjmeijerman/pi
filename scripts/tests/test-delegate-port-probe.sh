#!/usr/bin/env bash
# Tests that a worker's port block is asked of the host, not counted per space.
#
# Why these exist. `worker_port_slot` handed out the lowest slot this space's running workers did
# not use, and said so in its own comment: "Nothing in the harness binds these; the number is what
# the boss hands over." On 2026-12-12 the `vakproef` space was handed 3400-3409 on a host where
# `ss -ltn` held 3400-3403, 3410 and 3460-3463 (meat stacks and a compose project), so that worker's
# CI failed to bind and the failure read as a flaky test rather than as a collision. A block is now
# handed over only when every port in it is free on this host and no live worker on this host holds
# it — across spaces, because the host is one.
#
# No network, no herdr, no pi: the stubs are the shape delegate-spawn-reported.test.sh builds, plus
# an `ss` whose listening table this test writes.
set -uo pipefail
# Not a worker's suite: `delegate spawn` is refused for a worker by its own `AGENT_SLUG`, and this
# suite is the boss's side of it. The environment is this suite's to own (see the Makefile's
# scripts-test note), so the slug is cleared here, beside $HOME and $PI_SPACE_ROOT.
unset AGENT_SLUG

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
DELEGATE=${PI_PORTPROBE_DELEGATE:-$ROOT/bin/delegate}
SPACE=${PI_PORTPROBE_SPACE:-$ROOT/bin/space}
for tool in "$DELEGATE" "$SPACE"; do
	[ -x "$tool" ] || {
		printf 'FATAL: %s is not executable\n' "$tool" >&2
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
mkdir -p "$HOME" "$PI_SPACE_ROOT/bin" "$WORK/stub" "$PI_LEGACY_BOSS_ROOT/state"
export DELEGATE_POLL_SECONDS=0
# The two tables this test controls: the host's listening ports, and the terminals herdr still runs.
export SS_BUSY_FILE="$WORK/ss-busy"
export HC_FILE="$WORK/hc-terminals"
: >"$SS_BUSY_FILE"
printf 't-boss\nt2\n' >"$HC_FILE"
export PATH="$WORK/stub:$PI_SPACE_ROOT/bin:/usr/local/bin:/usr/bin:/bin"

cat >"$WORK/stub/herdr-app" <<'STUB'
#!/usr/bin/env bash
case "$1 $2" in
"do space.new") printf '{"space":"sp1","tab":"tb1","pane":"p1","terminal":"t1"}\n' ;;
"do tab.new") printf '{"space":"sp1","tab":"tb2","pane":"p2","terminal":"t2"}\n' ;;
"do tab.close") printf '{}\n' ;;
"ls "*) printf '{"spaces":[]}\n' ;;
*) printf '{}\n' ;;
esac
STUB
cat >"$WORK/stub/hc" <<'STUB'
#!/usr/bin/env bash
case "$1" in
ls)
	printf '{"terminals":['
	first=1
	while read -r a; do
		[ -n "$a" ] || continue
		[ "$first" = 1 ] || printf ','
		first=0
		printf '{"address":"%s","state":"running"}' "$a"
	done <"$HC_FILE"
	printf ']}\n'
	;;
read) printf 'escape interrupt\n' ;;
send) exit 0 ;;
get) printf '{"state":"running"}\n' ;;
*) printf '{}\n' ;;
esac
STUB
cat >"$WORK/stub/gh" <<'STUB'
#!/usr/bin/env bash
printf '[]\n'
STUB
# The listening table this test controls: one port per line in $SS_BUSY_FILE, printed as `ss -ltn`
# prints it. `-lun` prints nothing, so a host with only TCP taken is the shape being tested.
cat >"$WORK/stub/ss" <<'STUB'
#!/usr/bin/env bash
if [ "$1" = "-lun" ]; then exit 0; fi
printf 'State  Recv-Q Send-Q Local Address:Port Peer Address:Port Process\n'
while read -r p; do
	[ -n "$p" ] || continue
	printf 'LISTEN 0      4096         0.0.0.0:%s      0.0.0.0:*\n' "$p"
done <"$SS_BUSY_FILE"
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
OUT=""
ERR=""
RC=0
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
# Both streams: the block is said on stderr (the spawn's stdout is the JSON document a caller reads),
# and the test asserts where the words are, not only that they exist.
has() { case $1 in *"$2"*) return 0 ;; esac; return 1; }
said() { has "$OUT" "$1" || has "$ERR" "$1"; }
run() { OUT=$("$@" 2>"$WORK/err"); RC=$?; ERR=$(cat "$WORK/err"); }
ss_busy() { : >"$SS_BUSY_FILE"; local p; for p in "$@"; do printf '%s\n' "$p" >>"$SS_BUSY_FILE"; done; }
# record_field <space> <slug> <field> — read one field back from the record the spawn wrote.
record_field() {
	node -e '
		const fs = require("fs");
		let j = {};
		try { j = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); } catch {}
		const r = j[process.argv[2]];
		const v = r ? r[process.argv[3]] : undefined;
		if (v !== undefined && v !== null) process.stdout.write(String(v));' \
		"$PI_SPACE_ROOT/state/spaces/$1/delegations.json" "$2" "$3"
}
# A space owns one project, so each case gets its own folder.
project() { mkdir -p "$WORK/$1"; printf 'x\n' >"$WORK/$1/$2"; printf '%s' "$WORK/$1"; }
for s in free taken off python cross other; do
	prj=$(project "$s" a.txt)
	"$SPACE" new --name "$s" --project "$prj" >/dev/null 2>&1
done
spawn_in() { # <space> <slug> <path> <task>
	run "$DELEGATE" spawn "$2" --space "$1" --paths "$3" --cwd "$WORK/$1" "$4"
}

# ---------------------------------------------- 1. everything free: slot 0 --
new_case 'a host with nothing listening gives the first block'
ss_busy
spawn_in free f1 a.txt "write one line in a.txt"
if [ "$RC" -eq 0 ]; then pass 'the spawn exits 0'; else fail "the spawn exited $RC" "$OUT" "$ERR"; fi
if has "$ERR" 'ports 3400-3409 for f1 on this host (probed: 0 blocks skipped)'; then
	pass 'the block is 3400-3409, and it says nothing was skipped'
else
	fail 'the assigned-block line is missing or wrong' "$ERR"
fi
if said "f1's ports are 3400-3409"; then
	pass 'the spawn summary names the block'
else
	fail 'the spawn summary does not name the block' "$OUT" "$ERR"
fi
if has "$ERR" 'slot 3400-3409 is in use'; then fail 'a skip line was printed for a free host' "$ERR"; else pass 'no skip line'; fi
if [ "$(record_field free f1 portFirst)" = 3400 ] && [ "$(record_field free f1 portLast)" = 3409 ] && [ "$(record_field free f1 portSlot)" = 0 ]; then
	pass 'the record carries portSlot 0 and portFirst/portLast 3400/3409'
else
	fail 'the record does not carry the block' "$(record_field free f1 portFirst) $(record_field free f1 portLast) $(record_field free f1 portSlot)" "$(cat "$PI_SPACE_ROOT/state/spaces/free/delegations.json")"
fi

# ------------------------------------- 2. ss sees 3400-3405 taken: 3410 -----
new_case 'a host listening on 3400-3405 skips that block'
ss_busy 3400 3401 3402 3403 3404 3405
spawn_in taken t1 b.txt "write one line in b.txt"
if [ "$RC" -eq 0 ]; then pass 'the spawn exits 0'; else fail "the spawn exited $RC" "$OUT" "$ERR"; fi
if has "$ERR" 'delegate: slot 3400-3409 is in use on this host (ss), trying the next block'; then
	pass 'the skip line names the block and the method that saw it taken'
else
	fail 'the skip line is missing or does not name ss' "$ERR"
fi
if has "$ERR" 'delegate: ports 3410-3419 for t1 on this host (probed: 1 block skipped)'; then
	pass 'the last ports line names the block handed over and one skipped block'
else
	fail 'the assignment line is missing or wrong' "$ERR"
fi
if said "t1's ports are 3410-3419"; then pass 'the spawn summary names 3410-3419'; else fail 'the summary does not name the block' "$OUT" "$ERR"; fi
if [ "$(record_field taken t1 portFirst)" = 3410 ] && [ "$(record_field taken t1 portLast)" = 3419 ]; then
	pass 'the record carries portFirst 3410 and portLast 3419'
else
	fail 'the record does not carry the block' "$(record_field taken t1 portFirst) $(record_field taken t1 portLast)"
fi
# The boss reads the block back out of the record, not out of the spawn it remembers.
run "$DELEGATE" list --space taken
if [ "$RC" -eq 0 ]; then pass 'list exits 0'; else fail "list exited $RC" "$OUT" "$ERR"; fi
if has "$OUT" 'ports=3410-3419'; then pass 'delegate list prints the block on the row'; else fail 'the list row carries no block' "$OUT"; fi
run "$DELEGATE" list --space taken
if has "$OUT" 'ports=3410-3419'; then pass 'a second read of the record prints the same block'; else fail 'the second read printed another block' "$OUT"; fi

# ------------------------------- 3. PI_PORT_PROBE=0: counting, and it says --
new_case 'PI_PORT_PROBE=0 counts slots and says the host was not asked'
ss_busy 3400 3401 3402 3403 3404 3405
run env PI_PORT_PROBE=0 "$DELEGATE" spawn o1 --space off --paths a.txt --cwd "$WORK/off" "write one line in a.txt"
if [ "$RC" -eq 0 ]; then pass 'the spawn exits 0'; else fail "the spawn exited $RC" "$OUT" "$ERR"; fi
if has "$ERR" 'PI_PORT_PROBE=0, so the host is not asked and slots are counted per space as before (3400-3409)'; then
	pass 'it says the probe was skipped'
else
	fail 'nothing says the probe was skipped' "$ERR"
fi
if said "o1's ports are 3400-3409"; then pass 'the counted block is 3400-3409, taken ports and all'; else fail 'the counted block was moved by the probe' "$OUT" "$ERR"; fi
if has "$ERR" 'is in use on this host'; then fail 'a skip line was printed with the probe off' "$ERR"; else pass 'no probe line, no skip'; fi

# ------------------------------------- 4. no ss on PATH: the bind fallback --
new_case 'without ss the ports are probed by binding them'
# A PATH without ss: the real /usr/bin and /usr/local/bin, one symlink each, minus ss. Nothing else
# is faked, so this case runs the same `delegate` a person runs.
NOSS="$WORK/nossbin"
mkdir -p "$NOSS" "$WORK/noss-stub"
for f in "$WORK/stub"/*; do
	[ "${f##*/}" = ss ] && continue
	ln -sf "$f" "$WORK/noss-stub/${f##*/}"
done
for d in /usr/bin /usr/local/bin; do
	for f in "$d"/*; do
		n=${f##*/}
		[ "$n" = ss ] && continue
		[ -e "$NOSS/$n" ] || ln -s "$f" "$NOSS/$n" 2>/dev/null
	done
done
# The test holds 3400 itself: a listener this process binds, so the python3 probe has a real port to
# find and the answer is not a stub's word for it.
ss_busy
python3 -c '
import socket, sys, time
s = socket.socket()
s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 0)
s.bind(("0.0.0.0", 3400))
s.listen(1)
sys.stdout.write("bound\n")
sys.stdout.flush()
time.sleep(60)
' >"$WORK/listener" 2>&1 &
LISTENER=$!
i=0
while [ "$i" -lt 100 ] && ! grep -q bound "$WORK/listener" 2>/dev/null; do
	sleep 0.1
	i=$((i + 1))
done
run env PATH="$WORK/noss-stub:$NOSS:$PI_SPACE_ROOT/bin" "$DELEGATE" spawn p1 --space python --paths a.txt --cwd "$WORK/python" "write one line in a.txt"
kill "$LISTENER" 2>/dev/null
wait "$LISTENER" 2>/dev/null
if [ "$RC" -eq 0 ]; then pass 'the spawn exits 0'; else fail "the spawn exited $RC" "$OUT" "$ERR" "$(cat "$WORK/listener")"; fi
if has "$ERR" 'ss is not on this host, so ports are probed by binding them (python3)'; then
	pass 'the line names the fallback method'
else
	fail 'the fallback is not named' "$ERR"
fi
if has "$ERR" 'delegate: slot 3400-3409 is in use on this host (python3), trying the next block'; then
	pass 'the bound port 3400 was found by the bind test, not by ss'
else
	fail 'the python3 probe did not see the test listener on 3400' "$ERR"
fi
# The second opinion: the same range read by `ss` (on the test's PATH, not the delegate's) minus the
# port this test holds, so the two methods must agree about which block is free on this host.
expected_first=$(node -e '
	const { execFileSync } = require("child_process");
	// The real ss, not the stub this test put on PATH: the point is the host, and the delegate under
	// test is the one that had ss taken away.
	const ss = require("fs").existsSync("/usr/bin/ss") ? "/usr/bin/ss" : "ss";
	let out = "";
	for (const flag of ["-ltn", "-lun"]) {
		try { out += execFileSync(ss, [flag], { encoding: "utf8" }); } catch {}
	}
	const busy = new Set();
	for (const line of out.split("\n")) {
		for (const f of line.trim().split(/\s+/)) {
			const m = /:(\d+)$/.exec(f);
			if (m) { busy.add(Number(m[1])); break; }
		}
	}
	busy.add(3400);
	for (let slot = 0; slot < 12; slot++) {
		const first = 3400 + 10 * slot;
		let free = true;
		for (let p = first; p < first + 10; p++) if (busy.has(p)) { free = false; break; }
		if (free) { process.stdout.write(String(first)); process.exit(0); }
	}
	process.stdout.write("");')
ASSIGNED=$(record_field python p1 portFirst)
if [ -n "$expected_first" ] && [ "$ASSIGNED" = "$expected_first" ]; then
	pass "the bind test agrees with ss: $ASSIGNED-$((ASSIGNED + 9))"
else
	fail "the bind test said $ASSIGNED where ss says $expected_first" "$OUT" "$ERR"
fi
if said "p1's ports are $ASSIGNED-$((ASSIGNED + 9))"; then pass 'the fallback reaches the block the record holds'; else fail 'the fallback assigned another block' "$OUT" "$ERR"; fi

# ------------------------- 5. the host is one: another space's block is not free --
new_case 'a block another space already holds is not handed out again'
ss_busy
# The earlier cases left live workers in their spaces, and those hold their blocks. This case is
# about one sibling, so the others are cleared rather than guessed around.
for s in free taken off python; do rm -f "$PI_SPACE_ROOT/state/spaces/$s/delegations.json"; done
# A live worker in the neighbouring space: no report yet, so it still owns its block, and its
# terminal is one herdr still lists. Both spaces count this as slot 0; only one may get 3400.
printf 't9\n' >>"$HC_FILE"
mkdir -p "$PI_SPACE_ROOT/state/spaces/other/reports" "$PI_SPACE_ROOT/state/spaces/other/specs"
printf '{"cw":{"slug":"cw","kind":"tab","space":"sp1","spaceName":"other","tab":"tb9","pane":"p9","terminal":"t9","cwd":"%s/other","mode":"bare","thinking":"low","spec":"%s/state/spaces/other/specs/cw.md","report":"%s/state/spaces/other/reports/cw.md","portSlot":0,"port":3400,"portFirst":3400,"portLast":3409}}\n' \
	"$WORK" "$PI_SPACE_ROOT" "$PI_SPACE_ROOT" >"$PI_SPACE_ROOT/state/spaces/other/delegations.json"
run "$DELEGATE" spawn x1 --space cross --paths a.txt --cwd "$WORK/cross" "write one line in a.txt"
if [ "$RC" -eq 0 ]; then pass 'the spawn exits 0'; else fail "the spawn exited $RC" "$OUT" "$ERR"; fi
if has "$ERR" 'delegate: slot 3400-3409 is held by cw on this host, trying the next block'; then
	pass 'the skip line names the sibling space that holds the block'
else
	fail 'the sibling worker is not named' "$ERR"
fi
if said "x1's ports are 3410-3419"; then
	pass 'the second space gets 3410-3419, not the 3400 the first space holds'
else
	fail 'two spaces were handed the same block' "$OUT" "$ERR"
fi
if [ "$(record_field other cw portFirst)" = 3400 ] && [ "$(record_field cross x1 portFirst)" = 3410 ]; then
	pass 'the records hold both blocks, 3400 and 3410, side by side'
else
	fail 'the records do not hold both blocks' "$(cat "$PI_SPACE_ROOT/state/spaces/cross/delegations.json")"
fi

printf '\n%s passed, %s failed\n' "$PASS_N" "$FAIL_N"
[ "$FAIL_N" -eq 0 ]
