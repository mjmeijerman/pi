#!/usr/bin/env node
// Offline synthetic acceptance probe for memory/verifier (workstream B).
//
// No network, no provider call, no writable files: it reads the existing synthetic fixtures
// (retention-content.json, the 20-scenario mission fixture in retention-mission-regression.mjs)
// and runs the real retention/verification code from agent/extensions/lib/context-limits.ts.
//
// It also runs mutation cases: deliberately faulty verifier copies must be rejected by the
// acceptance oracle below. A surviving mutant is a hole in the acceptance design and exits 1.
// The probe itself fails closed today: retention on loses all 20 mission/scope/check markers
// (known gap, same as retention-mission-regression.mjs); it turns green with no test change
// once the retention repair lands.
//
// Run from the repo root:
//   node scripts/diagnostics/kalibratie-b-verifier-probe.mjs
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const limits = await import(`${root}/agent/extensions/lib/context-limits.ts`);
const memory = await import(`${root}/agent/extensions/context-memory-window.ts`);

const {
	RETENTION_CATEGORIES,
	RETENTION_ENV,
	RETENTION_LADDERS,
	afterCompactionBudget,
	extractPaths,
	findRetentionState,
	messageText,
	readRetentionOptions,
	retainTail,
	retentionLevelFor,
	verifyRetention,
} = limits;
const { modelFacingMessages } = memory;

const results = [];
function check(name, ok, detail = "") {
	results.push({ name, ok: Boolean(ok), detail });
}
const fixturePath = `${root}/scripts/tests/fixtures/context-space-bridge/retention-content.json`;
const bridge = JSON.parse(readFileSync(fixturePath, "utf8"));

// --- 1. Positive and negative controls on the real verifier --------------------------------
const complete = [
	"Mission: export module M17 without changing schema S17.",
	"Agreement: keep the same session after compaction.",
	"Hard rule: never merge without explicit yes.",
	"- [ ] open task: verify acceptance scenario T17.",
	"Do: run `bin/test-changed --base main`.",
	"Path: agent/extensions/lib/context-limits.ts",
].join("\n");

const positive = verifyRetention(complete, complete);
check("positive: complete narrative survives verification", positive.ok && positive.missing.length === 0);

const categoriesInFixture = new Set([
	...findRetentionState(complete).agreements.map(() => "agreements"),
	...findRetentionState(complete).constraints.map(() => "constraints"),
	...findRetentionState(complete)["open-work"].map(() => "open-work"),
	...findRetentionState(complete)["follow-up"].map(() => "follow-up"),
	...findRetentionState(complete).paths.map(() => "paths"),
	...findRetentionState(complete).commands.map(() => "commands"),
	"intent",
]);
check(
	"positive: fixture covers every retention category",
	RETENTION_CATEGORIES.every((category) => categoriesInFixture.has(category)),
	[...categoriesInFixture].join(","),
);

const negativeCases = [
	{ name: "missing intent", after: complete.replace("Mission: export module M17 without changing schema S17.\n", ""), category: "intent" },
	{ name: "missing agreement", after: complete.replace("Agreement: keep the same session after compaction.\n", ""), category: "agreements" },
	{ name: "missing constraint", after: complete.replace("Hard rule: never merge without explicit yes.\n", ""), category: "constraints" },
	{ name: "missing open work", after: complete.replace("- [ ] open task: verify acceptance scenario T17.\n", ""), category: "open-work" },
	{ name: "missing follow-up", after: complete.replace("Do: run `bin/test-changed --base main`.\n", ""), category: "follow-up" },
	{ name: "missing path", after: complete.replace("Path: agent/extensions/lib/context-limits.ts", "Path: removed"), category: "paths" },
	{ name: "missing command", after: complete.replace("`bin/test-changed --base main`", "removed"), category: "commands" },
	{ name: "empty after", after: "", category: "intent" },
];
for (const testCase of negativeCases) {
	const verdict = verifyRetention(complete, testCase.after);
	check(
		`negative: ${testCase.name} is rejected with category ${testCase.category}`,
		verdict.ok === false && verdict.missing.some((m) => m.category === testCase.category),
		JSON.stringify(verdict.missing.slice(0, 3)),
	);
}
const twice = verifyRetention("Do: run `make test`\nDo: run `make test`", "nothing");
check(
	"negative: duplicate lost line is reported once (deterministic dedupe)",
	twice.missing.filter((m) => m.category === "follow-up" && m.value === "Do: run `make test`").length === 1,
);

// Boundary controls on the retention ladder (values from the existing implementation).
check(
	"boundary: Overleg ladder endpoints 8000/12000/16000/16001",
	retentionLevelFor("overleg", 8000) === "normal" &&
		retentionLevelFor("overleg", 8001) === "replace-tools" &&
		retentionLevelFor("overleg", 12001) === "compact" &&
		retentionLevelFor("overleg", 16000) === "compact" &&
		retentionLevelFor("overleg", 16001) === "block",
);
check(
	"boundary: worker ladder endpoints 32000/48000/64000/80000",
	retentionLevelFor("worker", 32000) === "normal" &&
		retentionLevelFor("worker", 48000) === "replace-tools" &&
		retentionLevelFor("worker", 64000) === "pause" &&
		retentionLevelFor("worker", 80000) === "block",
);
check(
	"boundary: ladder constants are ordered normal < replaceTools < pause/block",
	Object.values(RETENTION_LADDERS).every(
		(l) => l.normalMaxTokens < l.replaceToolsMaxTokens && l.replaceToolsMaxTokens < l.blockMaxTokens,
	),
);

// --- 2. Existing synthetic bridge fixture across all three roles ---------------------------
for (const role of bridge.roles) {
	const oldState = [
		...bridge.oldState,
		`[pi context-retention] status: ${bridge.historicalStatus.replace("__ROLE__", role)}`,
	].join("\n");
	const padChars = bridge.beforeTokens * 4 - bridge.mission.length - bridge.ack.length;
	const messages = [
		{ role: "user", content: oldState },
		{ role: "assistant", content: "x".repeat(padChars) },
		{ role: "user", content: bridge.mission },
		{ role: "assistant", content: bridge.ack },
	];
	const r = retainTail(messages, readRetentionOptions({ [RETENTION_ENV]: "1", PI_SPACE_ROLE: role }));
	const budget = afterCompactionBudget(role).total;
	const out = r.messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");
	const forbiddenGone = bridge.forbiddenSubstrings.every((s) => !out.includes(s));
	const requiredKept = bridge.requiredSubstrings.every((s) => out.includes(s));
	const state = r.messages.find(
		(m) => typeof m.content === "string" && m.content.startsWith("[pi context-retention] retained state"),
	);
	check(
		`fixture bridge (${role}): tokensBefore=${bridge.beforeTokens}, verification ok, under ${budget}, clean content`,
		r.tokensBefore === bridge.beforeTokens &&
			r.verification.ok === true &&
			r.tokensAfter <= budget &&
			forbiddenGone &&
			requiredKept &&
			Boolean(state),
		`before=${r.tokensBefore} after=${r.tokensAfter} budget=${budget} ok=${r.verification.ok} reason=${r.reason ?? "-"}`,
	);
	check(
		`fixture bridge (${role}): exact real path kept, pseudopaths rejected`,
		state !== undefined &&
			JSON.stringify(limits.parseStateMessage(state.content).paths) === JSON.stringify([bridge.realPath]) &&
			JSON.stringify(extractPaths("head/rg offset/limit user/assistant")) === "[]",
	);
}

// --- 3. Existing 20-scenario mission/scope/acceptance fixture ------------------------------
// Same synthetic scenario generator as scripts/diagnostics/retention-mission-regression.mjs,
// two modes (retention on/off), checking markers and false-ok verdicts.
const env = { AGENT_SLUG: "fixture", PI_CONTEXT_MEMORY_WINDOW: "1" };
for (const sw of ["1", "0"]) {
	const counts = { mission: 0, scope: 0, check: 0, falseOK: 0 };
	for (let i = 0; i < 20; i++) {
		const a = [{ role: "user", content: "Lees de opdracht en voer die uit." }];
		function add(j, txt) {
			const id = "call" + j;
			a.push(
				{ role: "assistant", content: [{ type: "toolCall", id, name: "read", arguments: { path: "note" + j + ".md" } }] },
				{ role: "toolResult", toolCallId: id, toolName: "read", isError: false, content: [{ type: "text", text: txt }] },
			);
		}
		for (let j = 0; j < 25 + i; j++) {
			add(
				j,
				j === i % 5
					? "# Worker\n" +
							"algemene uitleg ".repeat(100) +
							"Herstel de export M" + i + ". Bewerk alleen module S" + i + ". Bewijs: scenario T" + i + " slaagt." +
							" rest".repeat(800)
					: ("uitvoer " + j + " ").repeat(900),
			);
		}
		const r = modelFacingMessages(a, { ...env, PI_CONTEXT_RETENTION: sw });
		const s = r.messages.map(messageText).join("\n");
		let ok = true;
		for (const [k, v] of Object.entries({
			mission: "export M" + i + ".",
			scope: "module S" + i + ".",
			check: "scenario T" + i + " slaagt.",
		})) {
			if (s.includes(v)) counts[k]++;
			else ok = false;
		}
		if (!ok && r.retained?.verification.ok) counts.falseOK++;
	}
	check(
		`20-scenario fixture (retention=${sw}): mission/scope/check 20/20, falseOK=0`,
		counts.mission === 20 && counts.scope === 20 && counts.check === 20 && counts.falseOK === 0,
		JSON.stringify(counts),
	);
}

// --- 4. Mutation cases: faulty verifiers must be rejected --------------------------------
const expectation = (after, category) => ({ after, expectOk: false, expectCategory: category });
const mutationCases = [
	{ name: "positive", after: complete, expectOk: true },
	...negativeCases.map((c) => expectation(c.after, c.category)),
];

const mutants = [
	{ name: "always-ok verifier", fn: () => ({ ok: true, missing: [] }) },
	{
		name: "ignores constraints",
		fn: (before, after) => {
			const v = verifyRetention(before, after);
			return { ok: v.ok, missing: v.missing.filter((m) => m.category !== "constraints") };
		},
	},
	{
		name: "ignores open-work",
		fn: (before, after) => {
			const v = verifyRetention(before, after);
			return { ok: v.ok, missing: v.missing.filter((m) => m.category !== "open-work") };
		},
	},
	{
		name: "ignores follow-up",
		fn: (before, after) => {
			const v = verifyRetention(before, after);
			return { ok: v.ok, missing: v.missing.filter((m) => m.category !== "follow-up") };
		},
	},
	{
		name: "ignores agreements",
		fn: (before, after) => {
			const v = verifyRetention(before, after);
			return { ok: v.ok, missing: v.missing.filter((m) => m.category !== "agreements") };
		},
	},
	{
		name: "ignores paths and commands",
		fn: (before, after) => {
			const v = verifyRetention(before, after);
			return {
				ok: v.ok,
				missing: v.missing.filter((m) => m.category !== "paths" && m.category !== "commands"),
			};
		},
	},
	{
		name: "ignores intent",
		fn: (before, after) => {
			const v = verifyRetention(before, after);
			return { ok: v.ok, missing: v.missing.filter((m) => m.category !== "intent") };
		},
	},
];

function accepts(verifier, before, after, expectOk, expectCategory) {
	const v = verifier(before, after);
	const matchesOk = v.ok === expectOk;
	const matchesCategory = expectCategory === undefined || v.missing.some((m) => m.category === expectCategory);
	const consistent = v.ok === (v.missing.length === 0);
	return matchesOk && matchesCategory && consistent;
}
for (const mutant of mutants) {
	const rejectedBy = mutationCases.find(
		(c) => !accepts(mutant.fn, complete, c.after, c.expectOk, c.expectCategory),
	);
	check(
		`mutation killed: ${mutant.name}`,
		rejectedBy !== undefined,
		rejectedBy ? `rejected at case "${rejectedBy.name ?? rejectedBy.after}"` : "SURVIVED all acceptance cases",
	);
}

// --- report --------------------------------------------------------------------------------
const failed = results.filter((r) => !r.ok);
for (const r of results) {
	console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.name}${r.detail ? `  [${r.detail}]` : ""}`);
}
console.log(
	`kalibratie-b verifier probe: ${results.length - failed.length}/${results.length} passed, ${mutants.length} mutants tested, ${failed.length} failed`,
);
if (failed.length > 0) process.exitCode = 1;
