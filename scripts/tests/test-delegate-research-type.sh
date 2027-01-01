#!/usr/bin/env bash
# Tests part 1 of the research-enforcement design: every new `delegate spawn` is typed research or
# development, an explicit `--type research|development` is recorded in the delegation record, and
# a research spawn gets one stable researchId and one atomic entry in the space's research ledger
# (state/spaces/<space>/state/research-tasks.json) under the existing records lock.
#
# Why these exist: the design's later parts (the durable wait state after step 3, the block without
# Mark's consent, the one-time task-bound agreement) can only key on a type and a stable research
# id that are already on disk. Without them a follow-up task under a new slug, a restart or an
# attempt 2 cannot be tied to the same research, and a research spawn that wrote no ledger entry
# would be invisible to every later part. The typing is fail closed: a task that could be either
# kind, a flag that contradicts the spec or the closed record, and a ledger nobody can read are
# all refused before a tab exists — no block, no consent and no gate change is tested here because
# part 1 contains none.
#
# No network, no desktop app, no pi: herdr, hc, gh, jev, ss and the runner are stubs, and everything
# is written under $WORK. Set PI_RESEARCH_DELEGATE to another `bin/delegate` to run the same cases
# against it.
set -uo pipefail
# Not a worker's suite: `delegate spawn` is refused for a worker by its own `AGENT_SLUG`, and the
# environment is this suite's to own, so the slug is cleared here beside $HOME and $PI_SPACE_ROOT.
unset AGENT_SLUG

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
DELEGATE=${PI_RESEARCH_DELEGATE:-$ROOT/bin/delegate}
SPACE=${PI_RESEARCH_SPACE:-$ROOT/bin/space}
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
mkdir -p "$HOME" "$PI_SPACE_ROOT/bin" "$WORK/stub" "$WORK/legacy/state" "$WORK/terms"
export DELEGATE_POLL_SECONDS=0
export PATH="$WORK/stub:$PI_SPACE_ROOT/bin:$PATH"
export HERDR_LOG="$WORK/herdr.log"
export HC_TERMS="$WORK/terms/live"
: >"$HC_TERMS"
: >"$HERDR_LOG"

# `sleep` is not under test: the start watch after tab.new would cost the suite a minute per spawn.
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
# Every port free: the probe reads `ss` before it hands a worker a block, and this suite runs on a
# host where the real 3400 block may be busy for reasons that have nothing to do with the cases.
cat >"$WORK/stub/ss" <<'STUB'
#!/usr/bin/env bash
case "$1" in
-ltn) printf 'State  Recv-Q Send-Q Local Address:Port Peer Address:Port Process\n' ;;
esac
exit 0
STUB
cat >"$WORK/stub/gh" <<'STUB'
#!/usr/bin/env bash
printf '[]\n'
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
tabs() { grep -cF 'do tab.new' "$HERDR_LOG" 2>/dev/null || true; }
record_field() { # <slug> <field> -> field value, "" for an absent field, "absent-record" when the record itself is missing
	node -e '
		const fs = require("fs");
		let j = {};
		try { j = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); } catch {}
		const e = j[process.argv[2]];
		if (!e) { process.stdout.write("absent-record"); process.exit(0); }
		const v = e[process.argv[3]];
		process.stdout.write(v === undefined || v === null ? "" : String(v));' "$SD/delegations.json" "$1" "$2" 2>/dev/null
}
ledger_field() { # <researchId> <field> -> field of the entry, or "absent"
	node -e '
		const fs = require("fs");
		let j = null;
		try { j = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); } catch {}
		if (!j || !Array.isArray(j.entries)) { process.stdout.write("no-ledger"); process.exit(0); }
		if (process.argv[3] === "count") { process.stdout.write(String(j.entries.length)); process.exit(0); }
		const e = j.entries.find((x) => x && x.researchId === process.argv[2]);
		if (!e) { process.stdout.write("absent"); process.exit(0); }
		const v = process.argv[3] === "history" ? (Array.isArray(e.history) ? e.history.length : e.history) : e[process.argv[3]];
		process.stdout.write(v === undefined || v === null ? "" : String(v));' "$LEDGER" "$1" "$2" 2>/dev/null
}

PROJ="$WORK/proj"
mkdir -p "$PROJ"
printf 'x\n' >"$PROJ/a.txt"
git -C "$PROJ" init -q
git -C "$PROJ" -c core.hooksPath=/dev/null -c core.user.email=t@e add -A 2>/dev/null
git -C "$PROJ" -c core.hooksPath=/dev/null -c core.user.email=t@e -c core.user.name=t commit -q -m init
git -C "$PROJ" remote add origin git@github.com:me/proj.git
run "$SPACE" new --name research --project "$PROJ"
if [ "$RC" -eq 0 ]; then pass 'the fixture space is made'; else fail 'space new failed' "$OUT"; fi
# No worker limit in this fixture: the suite spawns more workers than one space runs at once, and
# a refusal on the worker limit would hide the work-type answer each case is here to pin.
run "$SPACE" policy research --max-open-prs unbounded
if [ "$RC" -eq 0 ]; then pass 'the fixture space runs without a worker limit'; else fail 'space policy failed' "$OUT"; fi

SD=$(sd research)
SPECDIR="$SD/specs"
REPORTDIR="$SD/reports"
LEDGER="$SD/state/research-tasks.json"
LEDGER_REL="state/spaces/research/reports"
mkdir -p "$SD/state" "$SPECDIR" "$REPORTDIR"

# ------------------------------------------------- no retroactive entries for old records --
new_case 'a legacy record without workType keeps working and gains no ledger entry'
printf '{"old1":{"slug":"old1","kind":"tab","space":"s1","spaceName":"research","tab":"tb1","pane":"p1","terminal":"t1","cwd":"%s","mode":"bare","thinking":"low","spec":"%s/old1.md","report":"%s/old1.md","branch":"main"}}\n' \
	"$PROJ" "$SPECDIR" "$REPORTDIR" >"$SD/delegations.json"
old1_before=$(node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(JSON.stringify(j.old1))' "$SD/delegations.json")

new_case 'a development task without --type still works'
run "$DELEGATE" spawn devplain --cwd "$PROJ" --paths p1.txt "write one line in b.txt"
if [ "$RC" -eq 0 ]; then pass 'the spawn exits 0'; else fail 'a plain development spawn was refused' "$OUT"; fi
if [ "$(record_field devplain workType)" = development ]; then pass 'the record says workType development'; else fail "the record's workType is '$(record_field devplain workType)'" "$(cat "$SD/delegations.json")"; fi
if [ -z "$(record_field devplain researchId)" ]; then pass 'a development record has no researchId'; else fail "a development record carries researchId '$(record_field devplain researchId)'"; fi
if [ ! -e "$LEDGER" ]; then pass 'no research ledger was created for a development task'; else fail 'a development spawn created a research ledger' "$(cat "$LEDGER")"; fi
if [ "$(record_field old1 slug)" = old1 ] && [ "$(record_field old1 workType)" = "" ]; then pass 'the legacy record still exists and has no workType field'; else fail "the legacy record is '$(record_field old1 slug)' workType '$(record_field old1 workType)'" "$(cat "$SD/delegations.json")"; fi
old1_after=$(node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(JSON.stringify(j.old1))' "$SD/delegations.json")
if [ "$old1_after" = "$old1_before" ]; then pass 'the legacy record old1 is preserved unchanged, field for field'; else fail 'the legacy record old1 changed' "before $old1_before" "after  $old1_after"; fi

new_case '--type development is recorded and writes no ledger entry'
run "$DELEGATE" spawn devtyped --cwd "$PROJ" --paths p2.txt --type development "write one line in b.txt"
if [ "$RC" -eq 0 ]; then pass 'the spawn exits 0'; else fail 'an explicit development spawn was refused' "$OUT"; fi
if [ "$(record_field devtyped workType)" = development ]; then pass 'the record says workType development'; else fail "the record's workType is '$(record_field devtyped workType)'"; fi
if [ ! -e "$LEDGER" ]; then pass 'no research ledger exists for development'; else fail 'an explicit development spawn touched the research ledger' "$(cat "$LEDGER")"; fi

# ------------------------------------------------------ explicit research, id and ledger --
new_case '--type research records the type, a stable researchId and one ledger entry'
: >"$HERDR_LOG"
run "$DELEGATE" spawn resone --cwd "$PROJ" --paths "$LEDGER_REL/resone.md" --type research "write the research report"
if [ "$RC" -eq 0 ]; then pass 'the spawn exits 0'; else fail 'an explicit research spawn was refused' "$OUT"; fi
if [ "$(record_field resone workType)" = research ]; then pass 'the record says workType research'; else fail "the record's workType is '$(record_field resone workType)'" "$(cat "$SD/delegations.json")"; fi
RID=$(record_field resone researchId)
case $RID in
r-????????????????) pass "the record carries a researchId ($RID)" ;;
*) fail "the record's researchId is '$RID'" ;;
esac
if [ "$(ledger_field "$RID" workType)" = research ]; then pass 'the ledger entry says workType research'; else fail 'no research ledger entry for the record researchId' "$(cat "$LEDGER" 2>&1)"; fi
if [ "$(ledger_field "$RID" status)" = actief ]; then pass 'the ledger entry starts actief'; else fail "the entry status is '$(ledger_field "$RID" status)'"; fi
if [ "$(ledger_field "$RID" slug)" = resone ]; then pass 'the ledger entry names the slug as a label'; else fail "the entry slug is '$(ledger_field "$RID" slug)'"; fi
if [ "$(ledger_field "$RID" count)" = 1 ]; then pass 'the ledger holds exactly one entry'; else fail "the ledger holds $(ledger_field "$RID" count) entries"; fi
if [ "$(ledger_field old1 count)" = 1 ]; then pass 'the legacy record got no ledger entry'; else fail 'a ledger entry exists beyond the research spawn' "$(cat "$LEDGER")"; fi
if [ "$(ledger_field "$RID" science)" != "x" ] && [ "$(ledger_field "$RID" researchId)" = "$RID" ]; then pass 'the entry is keyed by its researchId'; else fail 'the entry is not keyed by its researchId'; fi

# ------------------------------------------------- report-only paths with no flag: research --
new_case 'a report-only path without --type is research'
run "$DELEGATE" spawn resauto --cwd "$PROJ" --paths "$LEDGER_REL/resauto.md" "write the design note for the review"
if [ "$RC" -eq 0 ]; then pass 'the spawn exits 0'; else fail 'a report-only spawn without --type was refused' "$OUT"; fi
if [ "$(record_field resauto workType)" = research ]; then pass 'it is classified as research'; else fail "the record's workType is '$(record_field resauto workType)'"; fi
RID2=$(record_field resauto researchId)
case $RID2 in
r-????????????????) pass 'it got a researchId of its own' ;;
*) fail "its researchId is '$RID2'" ;;
esac
if [ "$(ledger_field "$RID2" count)" = 2 ]; then pass 'the ledger holds two entries now'; else fail "the ledger holds $(ledger_field "$RID2" count) entries" "$(cat "$LEDGER" 2>&1)"; fi

# --------------------------------------------- ambiguity and contradictions are refused --
new_case 'research-like text with code paths and no --type is refused with the --type hint'
: >"$HERDR_LOG"
run "$DELEGATE" spawn mixtext --cwd "$PROJ" --paths p3.txt "do the research for the design and write it up"
if [ "$RC" -ne 0 ]; then pass "the spawn exits $RC, not 0"; else fail 'a research-like task with code paths was spawned without --type'; fi
case $OUT in
*"--type research"*) pass 'the refusal shows the --type research command' ;;
*) fail 'the refusal carries no --type research hint' "$OUT" ;;
esac
case $OUT in
*"--type development"*) pass 'the refusal shows the --type development command' ;;
*) fail 'the refusal carries no --type development hint' "$OUT" ;;
esac
if [ "$(record_field mixtext slug)" = absent-record ]; then pass 'no record was written for the refused spawn'; else fail 'a refused spawn wrote a record'; fi
if [ "$(tabs)" -eq 0 ]; then pass 'no tab was opened'; else fail 'a tab was opened for a refused spawn'; fi

new_case 'mixed report and code paths without --type are refused'
run "$DELEGATE" spawn mixpaths --cwd "$PROJ" --paths "$LEDGER_REL/mixpaths.md,p4.txt" "do the thing"
if [ "$RC" -ne 0 ]; then pass "the spawn exits $RC, not 0"; else fail 'a mixed report and code path spawn was allowed without --type'; fi
case $OUT in
*"--type research"*) pass 'the refusal names the --type hint' ;;
*) fail 'the refusal does not name the --type hint' "$OUT" ;;
esac

new_case 'a Work-Type contradiction between flag and spec is refused'
printf '# Worker cspec\n\nWork-Type: development\n\nFiles: p5.txt\n\nWrite one line.\n' >"$SPECDIR/cspec.md"
run "$DELEGATE" spawn cspec --cwd "$PROJ" --type research "write one line"
if [ "$RC" -ne 0 ]; then pass "the spawn exits $RC, not 0"; else fail 'a flag that contradicts the spec Work-Type was accepted'; fi
case $OUT in
*"contradicts itself"*) pass 'the refusal says the work type contradicts itself' ;;
*) fail 'the refusal does not name the contradiction' "$OUT" ;;
esac

new_case 'contradicting Work-Type lines in one spec are refused'
printf '# Worker wtspec\n\nWork-Type: research\n\nWork-Type: development\n\nFiles: p6.txt\n\nWrite one line.\n' >"$SPECDIR/wtspec.md"
run "$DELEGATE" spawn wtspec --cwd "$PROJ" --paths p6.txt "write one line"
if [ "$RC" -ne 0 ]; then pass "the spawn exits $RC, not 0"; else fail 'a spec with two contradicting Work-Type lines was accepted'; fi
case $OUT in
*"contradicts itself"*research*development*) pass 'the refusal names both contradicting spec lines' ;;
*) fail 'the refusal does not name the contradicting Work-Type lines' "$OUT" ;;
esac
if [ "$(record_field wtspec slug)" = absent-record ]; then pass 'no record was written for the contradicting spec'; else fail 'a record was written for the contradicting spec'; fi

new_case 'a Work-Type line in the spec alone sets the type'
printf '# Worker spres\n\nWork-Type: research\n\nFiles: %s/spres.md\n\nWrite the report.\n' "$LEDGER_REL" >"$SPECDIR/spres.md"
run "$DELEGATE" spawn spres --cwd "$PROJ" "write the report"
if [ "$RC" -eq 0 ]; then pass 'the spawn exits 0'; else fail 'a spec with Work-Type research was refused' "$OUT"; fi
if [ "$(record_field spres workType)" = research ]; then pass 'the record says workType research'; else fail "the record's workType is '$(record_field spres workType)'"; fi
RID3=$(record_field spres researchId)
if [ "$(ledger_field "$RID3" workType)" = research ]; then pass 'the ledger holds the entry the spec line named'; else fail 'no ledger entry for the spec-typed research spawn' "$(cat "$LEDGER" 2>&1)"; fi

new_case 'a closed record contradicts a new --type and is inherited without one'
mkdir -p "$SD/state"
printf '{"resclosed":{"slug":"resclosed","kind":"tab","spaceName":"research","tab":"tb-x","cwd":"%s","branch":null,"workType":"research","attempt":1,"closedAt":"2026-01-01T00:00:00Z"}}\n' \
	"$PROJ" >"$SD/state/delegations.closed.json"
run "$DELEGATE" spawn resclosed --cwd "$PROJ" --paths p6.txt --type development "write one line in b.txt"
if [ "$RC" -ne 0 ]; then pass "a contradicting --type exits $RC, not 0"; else fail 'a --type that contradicts the closed record was accepted'; fi
case $OUT in
*"contradicts itself"*) pass 'the refusal names the closed record as the other signal' ;;
*) fail 'the refusal does not name the contradiction' "$OUT" ;;
esac
run "$DELEGATE" spawn resclosed --cwd "$PROJ" --paths p6.txt "write one line in b.txt"
if [ "$RC" -eq 0 ]; then pass 'the same slug without --type exits 0'; else fail 'a reused research slug without --type was refused' "$OUT"; fi
if [ "$(record_field resclosed workType)" = research ] && [ "$(record_field resclosed attempt)" = 2 ]; then pass 'attempt 2 inherits workType research from the closed record'; else fail "attempt 2 has workType '$(record_field resclosed workType)' attempt '$(record_field resclosed attempt)'"; fi

# ------------------------------------------------------------------ stable researchId --
new_case '--research-id keeps one ledger entry across two slugs'
run "$DELEGATE" spawn resid1 --cwd "$PROJ" --paths "$LEDGER_REL/resid1.md" --type research --research-id rid-alpha "do the first part of the study"
if [ "$RC" -eq 0 ]; then pass 'the first spawn exits 0'; else fail 'a research spawn with --research-id was refused' "$OUT"; fi
if [ "$(record_field resid1 researchId)" = rid-alpha ]; then pass 'the record carries the given researchId'; else fail "the record's researchId is '$(record_field resid1 researchId)'"; fi
run "$DELEGATE" spawn resid2 --cwd "$PROJ" --paths "$LEDGER_REL/resid2.md" --type research --research-id rid-alpha "do the second part of the study"
if [ "$RC" -eq 0 ]; then pass 'the second spawn exits 0'; else fail 'a second research spawn under one researchId was refused' "$OUT"; fi
if [ "$(ledger_field rid-alpha history)" = 2 ] && [ "$(ledger_field rid-alpha slug)" = resid2 ]; then pass 'the ledger continued one entry with two history lines'; else fail "entry history '$(ledger_field rid-alpha history)' slug '$(ledger_field rid-alpha slug)'" "$(cat "$LEDGER")"; fi
if [ "$(ledger_field rid-alpha count)" = 5 ]; then pass 'the ledger holds one entry per research task'; else fail "the ledger holds $(ledger_field rid-alpha count) entries"; fi
if [ "$(ledger_field rid-alpha report)" = "$LEDGER_REL/resid2.md" ] && [ "$(ledger_field rid-alpha spec)" = "state/spaces/research/specs/resid2.spawn.md" ]; then pass 'the continued entry names the new slug its own report and spec paths'; else fail "continued entry report '$(ledger_field rid-alpha report)' spec '$(ledger_field rid-alpha spec)'" "$(cat "$LEDGER")"; fi

new_case '--research-id cannot be silently dropped for a development task'
run "$DELEGATE" spawn ridflag --cwd "$PROJ" --paths p4.txt --type development --research-id rid-flag "write one line in b.txt"
if [ "$RC" -ne 0 ]; then pass "--type development with --research-id exits $RC, not 0"; else fail '--research-id with --type development was accepted'; fi
case $OUT in
*"--research-id"*"research task"*) pass 'the refusal says --research-id names a research task' ;;
*) fail 'the refusal does not explain the --research-id refusal' "$OUT" ;;
esac
if [ "$(record_field ridflag slug)" = absent-record ]; then pass 'no record was written for the refused --type development spawn'; else fail 'a record was written for the refused --type development spawn'; fi
run "$DELEGATE" spawn ridauto --cwd "$PROJ" --paths p4.txt --research-id rid-auto "write one line in b.txt"
if [ "$RC" -ne 0 ]; then pass "derived development with --research-id exits $RC, not 0"; else fail '--research-id on a derived development task was accepted and its id dropped'; fi
case $OUT in
*"--research-id"*"research task"*) pass 'the derived-development refusal names --research-id' ;;
*) fail 'the derived-development refusal does not explain --research-id' "$OUT" ;;
esac
if [ "$(record_field ridauto slug)" = absent-record ]; then pass 'no record was written for the refused derived-development spawn'; else fail 'a record was written for the refused derived-development spawn'; fi
printf '# Worker ridspec\n\nWork-Type: development\n\nFiles: p4.txt\n\nWrite one line.\n' >"$SPECDIR/ridspec.md"
run "$DELEGATE" spawn ridspec --cwd "$PROJ" --paths p4.txt --research-id rid-spec "write one line in b.txt"
if [ "$RC" -ne 0 ]; then pass "spec-typed development with --research-id exits $RC, not 0"; else fail '--research-id on a spec-typed development task was accepted'; fi
if [ "$(record_field ridspec slug)" = absent-record ]; then pass 'no record was written for the refused spec-typed spawn'; else fail 'a record was written for the refused spec-typed spawn'; fi

new_case 'two conflicting ledger matches are refused in either order'
cp "$LEDGER" "$WORK/ledger.multi"
add_multi() { # <order>: a matches researchId rid-multi-a, b matches report of slug multi2
	node -e '
		const fs = require("fs");
		const j = { version: 1, entries: [] };
		const a = { researchId: "rid-multi-a", workType: "research", slug: "multi1", spec: "state/spaces/research/specs/multi1.spawn.md", report: "state/spaces/research/reports/multi1.md", reportSha256: null, status: "actief", step3: null, waitReason: null, createdAt: "2026-01-01T00:00:00.000Z", history: ["2026-01-01T00:00:00.000Z actief: spawn multi1 (attempt 1)"] };
		const b = { researchId: "rid-multi-b", workType: "research", slug: "multi2", spec: "state/spaces/research/specs/multi2.spawn.md", report: "state/spaces/research/reports/multi2.md", reportSha256: null, status: "actief", step3: null, waitReason: null, createdAt: "2026-01-01T00:00:00.000Z", history: ["2026-01-01T00:00:00.000Z actief: spawn multi2 (attempt 1)"] };
		if (process.argv[2] === "ab") j.entries.push(a, b); else j.entries.push(b, a);
		process.stdout.write(JSON.stringify(j, null, 2) + "\n");' "$LEDGER" "$1" >"$LEDGER"
}
for order in ab ba; do
	add_multi "$order"
	run "$DELEGATE" spawn multi2 --cwd "$PROJ" --paths "$LEDGER_REL/multi2.md" --type research --research-id rid-multi-a "do the study"
	if [ "$RC" -ne 0 ]; then pass "order $order: conflicting matches exit $RC, not 0"; else fail "order $order: conflicting ledger matches were accepted"; fi
	case $OUT in
	*"conflicting entries"*rid-multi-a*rid-multi-b*|*"conflicting entries"*rid-multi-b*rid-multi-a*) pass "order $order: the refusal names both conflicting entries" ;;
	*) fail "order $order: the refusal does not name both entries" "$OUT" ;;
	esac
	if [ "$(record_field multi2 slug)" = absent-record ]; then pass "order $order: no record was written for the ambiguous task"; else fail "order $order: a record was written for the ambiguous task"; fi
done
cp "$WORK/ledger.multi" "$LEDGER"

new_case 'a non-array ledger history is refused and not overwritten'
cp "$LEDGER" "$WORK/ledger.hist"
node -e '
	const fs = require("fs");
	const file = process.argv[1];
	const j = JSON.parse(fs.readFileSync(file, "utf8"));
	j.entries.push({ researchId: "rid-badhist", workType: "research", slug: "badhist", spec: "state/spaces/research/specs/badhist.spawn.md", report: "state/spaces/research/reports/badhist.md", reportSha256: null, status: "actief", step3: null, waitReason: null, createdAt: "2026-01-01T00:00:00.000Z", history: "bestaande historie" });
	process.stdout.write(JSON.stringify(j, null, 2) + "\n");' "$LEDGER" >"$LEDGER.tmp" && mv -f "$LEDGER.tmp" "$LEDGER"
run "$DELEGATE" spawn badhist --cwd "$PROJ" --paths "$LEDGER_REL/badhist.md" --type research --research-id rid-badhist "write the report"
if [ "$RC" -ne 0 ]; then pass "a string history exits $RC, not 0"; else fail 'a ledger entry with a non-array history was accepted'; fi
case $OUT in
*"history"*"array"*) pass 'the refusal says history must be an array' ;;
*) fail 'the refusal does not name the non-array history' "$OUT" ;;
esac
if [ "$(ledger_field rid-badhist history)" = "bestaande historie" ]; then pass 'the corrupt history value was left exactly as it was'; else fail "the corrupt history value changed to '$(ledger_field rid-badhist history)'"; fi
cp "$WORK/ledger.hist" "$LEDGER"

new_case '--type development contradicts a ledger entry that names the task'
node -e '
	const fs = require("fs");
	const file = process.argv[1];
	let j = { version: 1, entries: [] };
	try { j = JSON.parse(fs.readFileSync(file, "utf8")); } catch {}
	j.entries.push({ researchId: "rid-leddev", workType: "research", slug: "leddev", spec: "state/spaces/research/specs/leddev.spawn.md", report: "state/spaces/research/reports/leddev.md", reportSha256: null, status: "actief", step3: null, waitReason: null, createdAt: "2026-01-01T00:00:00.000Z", history: ["2026-01-01T00:00:00.000Z actief: spawn leddev (attempt 1)"] });
	process.stdout.write(JSON.stringify(j, null, 2) + "\n");' "$LEDGER" >"$LEDGER.tmp" && mv -f "$LEDGER.tmp" "$LEDGER"
run "$DELEGATE" spawn leddev --cwd "$PROJ" --paths p7.txt --type development "write one line in b.txt"
if [ "$RC" -ne 0 ]; then pass "the spawn exits $RC, not 0"; else fail 'a development spawn whose task the ledger already holds was accepted'; fi
case $OUT in
*"rid-leddev"*) pass 'the refusal names the ledger entry' ;;
*) fail 'the refusal does not name the ledger entry' "$OUT" ;;
esac

# ------------------------------------------------------------- corrupt ledger fails closed --
new_case 'a corrupt research ledger refuses every spawn'
cp "$LEDGER" "$WORK/ledger.valid"
printf 'not json at all\n' >"$LEDGER"
: >"$HERDR_LOG"
run "$DELEGATE" spawn afterbl --cwd "$PROJ" --paths p8.txt "write one line in b.txt"
if [ "$RC" -ne 0 ]; then pass "the spawn exits $RC, not 0"; else fail 'a spawn went ahead beside a corrupt research ledger'; fi
case $OUT in
*"research ledger"*"corrupt JSON"*) pass 'the refusal says the ledger is corrupt' ;;
*) fail 'the refusal does not name the corrupt ledger' "$OUT" ;;
esac
if [ "$(record_field afterbl slug)" = absent-record ]; then pass 'no record was written'; else fail 'a record was written beside a corrupt ledger'; fi
if [ "$(tabs)" -eq 0 ]; then pass 'no tab was opened'; else fail 'a tab was opened beside a corrupt ledger'; fi
cp "$WORK/ledger.valid" "$LEDGER"
run "$DELEGATE" spawn afterbl --cwd "$PROJ" --paths p8.txt "write one line in b.txt"
if [ "$RC" -eq 0 ]; then pass 'the same spawn goes ahead once the ledger is repaired'; else fail 'a repaired ledger still refused the spawn' "$OUT"; fi
if [ "$(record_field afterbl workType)" = development ]; then pass 'the repaired-ledger spawn is development'; else fail "its workType is '$(record_field afterbl workType)'"; fi

new_case 'an empty or wrong-shaped ledger is refused too'
printf '{}\n' >"$LEDGER"
run "$DELEGATE" spawn hasha --cwd "$PROJ" --paths p9.txt "write one line in b.txt"
if [ "$RC" -ne 0 ]; then pass 'a ledger with no entries array is refused'; else fail 'a ledger of the wrong shape was read as empty'; fi
case $OUT in
*"has no entries array"*) pass 'the refusal names the missing entries array' ;;
*) fail 'the refusal does not name the shape problem' "$OUT" ;;
esac

new_case 'a failed ledger write leaves no starting reservation behind'
cp "$WORK/ledger.valid" "$LEDGER"
rm -f "$LEDGER.lock"
mkdir -p "$LEDGER.lock"
: >"$HERDR_LOG"
run "$DELEGATE" spawn ledgerfail --cwd "$PROJ" --paths "$LEDGER_REL/ledgerfail.md" --type research "write the research report"
rmdir "$LEDGER.lock"
if [ "$RC" -ne 0 ]; then pass "the ledger write failure exits $RC, not 0"; else fail 'a spawn went ahead although its ledger could not be written'; fi
case $OUT in
*"research ledger"*"could not be written"*) pass 'the refusal names the unwritable ledger' ;;
*) fail 'the refusal does not name the unwritable ledger' "$OUT" ;;
esac
if [ "$(record_field ledgerfail slug)" = absent-record ]; then pass 'the exit trap cleared the starting reservation, so no record leaked'; else fail "a record or reservation leaked: slug '$(record_field ledgerfail slug)' state '$(record_field ledgerfail state)'"; fi
if [ "$(tabs)" -eq 0 ]; then pass 'no tab was opened when the ledger write failed'; else fail 'a tab was opened although the ledger write failed'; fi

printf '\n%s passed, %s failed\n' "$PASS_N" "$FAIL_N"
[ "$FAIL_N" -eq 0 ]
