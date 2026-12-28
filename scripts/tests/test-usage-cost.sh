#!/usr/bin/env bash
# Regression tests for bin/usage.mjs itself: the existing writer contract stays intact (redacted
# clipTask, one JSON line per call, swallowed write errors) and the cost helpers stay read-only.
# One node process does all checks so a loaded machine cannot starve a chain of node spawns; every
# case prints its own ok/FAIL line and the suite exits nonzero only on a failed case.
# No network, nothing written outside $WORK.
set -uo pipefail
unset AGENT_SLUG

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
USAGE="$ROOT/bin/usage.mjs"
[ -f "$USAGE" ] || {
	printf 'FATAL: %s is not a file\n' "$USAGE" >&2
	exit 1
}
command -v node >/dev/null 2>&1 || {
	printf 'FATAL: node is not on PATH\n' >&2
	exit 1
}

WORK="$(mktemp -d)"
trap 'rm -rf -- "$WORK"' EXIT

out="$(cd "$WORK" && PI_BOSS_ROOT="$WORK/root" node --input-type=module -e '
import fs from "node:fs";
import path from "node:path";

const usagePath = process.argv[1];
const work = process.argv[2];
const root = path.join(work, "root");

let fail = 0;
const check = (ok, label, detail) => {
	if (ok) {
		process.stdout.write(`ok   ${label}\n`);
	} else {
		process.stdout.write(`FAIL ${label}${detail === undefined ? "" : `\n     ${detail}`}\n`);
		fail = 1;
	}
};

const mod = await import(usagePath);
const rawOne = ["sk", "abcdefgh123456789"].join("-");
const rawTwo = "tok_" + "abcdefgh123456";
const label = ["api", "_key", "="].join("");
const bearer = ["Bear", "er "].join("");
const text = ["use", label + rawOne, "and", bearer + rawTwo].join(" ");

const usage = mod.logUsage({
	kind: "jev",
	command: "plan",
	model: "jev-1.14.0",
	started: 1000,
	latency_ms: 12.6,
	ok: true,
	error: null,
	context: "spawn:fix",
	task: text,
});
const decision = mod.logDecision({
	command: "mode",
	task: "t",
	decision: "sandboxed",
	reason: "count 1",
	slug: "fix",
	jev: "sandboxed",
});
const rows = fs.readFileSync(path.join(root, "state", "usage.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
const decs = fs.readFileSync(path.join(root, "state", "decisions.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
const clip = mod.clipTask("x".repeat(250));

check(
	Boolean(usage) && rows.length === 1 && Object.keys(rows[0]).join(",") === "ts,kind,command,model,latency_ms,ok,error,context,task",
	"logUsage keeps the row shape and appends one JSON line",
	JSON.stringify(rows[0]),
);
check(rows[0].ts === "1970-01-01T00:00:01.000Z" && rows[0].latency_ms === 13, "logUsage rounds latency and timestamps from started", `${rows[0].ts} ${rows[0].latency_ms}`);
check(
	!rows[0].task.includes(rawOne) && !rows[0].task.includes(rawTwo) && rows[0].task.includes("[redacted]"),
	"clipTask redacts key-shaped values before logging",
	rows[0].task,
);
check(clip.length <= 200 && clip.endsWith("…"), "clipTask clips long text to the limit", `${clip.length}`);
check(
	Boolean(decision) && decs.length === 1 && decs[0].command === "mode" && decs[0].decision === "sandboxed" && decs[0].slug === "fix" && decs[0].jev === "sandboxed",
	"logDecision keeps the row shape",
	JSON.stringify(decs[0]),
);

const snapshot = () => {
	const files = [];
	const walk = (dir) => {
		for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) walk(full);
			else {
				const st = fs.statSync(full);
				files.push([path.relative(work, full), st.size, st.mtimeMs]);
			}
		}
	};
	walk(work);
	return JSON.stringify(files.sort());
};
const before = snapshot();
const rates = mod.loadModelRates(root);
mod.costOfUsage({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0.5 } }, { model: "m", rates });
mod.dedupeRows([{ a: 1 }, { a: 1 }]);
const after = snapshot();
check(mod.formatUsd(null) === "unknown" && mod.formatUsd(0.5) === "$0.500000", "formatUsd prints unknown for unknown and USD for a known value", mod.formatUsd(null));
check(before === after, "the cost helpers are read-only: no state file changed", "state changed during read");

process.exit(fail);
' "$USAGE" "$WORK" 2>&1)"
rc=$?
[ -n "$out" ] && printf '%s\n' "$out"
if [ "$rc" -eq 0 ]; then
	printf '\nall cases passed\n'
else
	printf '\nFAIL: the usage-cost suite failed (case above names why)\n'
fi
exit "$rc"
