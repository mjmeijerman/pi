#!/usr/bin/env node
// Offline synthetic acceptance probe for memory/verifier (workstream B).
//
// No network, no provider call, no writable files: it reads the existing synthetic fixtures
// (retention-content.json, the 20-scenario mission fixture in retention-mission-regression.mjs)
// and runs the real retention/verification code from agent/extensions/lib/context-limits.ts.
//
// It also runs mutation cases: deliberately faulty verifier copies must be rejected by the
// acceptance oracle below. A surviving mutant is a hole in the acceptance design and exits 1.
// The probe fails closed today: retention on loses all 20 mission/scope/check markers (known
// gap, same as retention-mission-regression.mjs). Whether the retention repair makes every
// criterion green is unproven until that repair lands and this probe is rerun.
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

// An isolated single-category fixture: each removal leaves exactly one category missing, so a
// faulty verifier that ignores that category can genuinely false-approve it.
const categoryBefore = [
	"Mission: export module M17 without changing schema S17.",
	"Agreement: keep the same session after compaction.",
	"Hard rule: never merge without explicit yes.",
	"- [ ] open task: verify acceptance scenario T17.",
	"Do: finish the report.",
	"Reference: run `make test` on agent/extensions/lib/context-limits.ts.",
].join("\n");
const categoryRemovals = [
	{ name: "missing intent", category: "intent", after: categoryBefore.replace("Mission: export module M17 without changing schema S17.\n", "") },
	{ name: "missing agreement", category: "agreements", after: categoryBefore.replace("Agreement: keep the same session after compaction.\n", "") },
	{ name: "missing constraint", category: "constraints", after: categoryBefore.replace("Hard rule: never merge without explicit yes.\n", "") },
	{ name: "missing open work", category: "open-work", after: categoryBefore.replace("- [ ] open task: verify acceptance scenario T17.\n", "") },
	{ name: "missing follow-up", category: "follow-up", after: categoryBefore.replace("Do: finish the report.\n", "") },
	{ name: "missing path", category: "paths", after: categoryBefore.replace("agent/extensions/lib/context-limits.ts", "removed") },
	{ name: "missing command", category: "commands", after: categoryBefore.replace("`make test`", "no-command") },
];
const categoryVerdicts = categoryRemovals.map((c) => ({
	...c,
	missingCategories: [...new Set(verifyRetention(categoryBefore, c.after).missing.map((m) => m.category))],
}));
check(
	"positive: fixture covers every retention category in an isolated negative case",
	categoryVerdicts.every((c) => c.missingCategories.length === 1 && c.missingCategories[0] === c.category) &&
		RETENTION_CATEGORIES.every((category) => categoryVerdicts.some((c) => c.category === category)),
	categoryVerdicts.map((c) => `${c.category}:${c.missingCategories.join("+")}`).join(","),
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
		retentionLevelFor("overleg", 12000) === "replace-tools" &&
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
// two modes (retention on/off). Acceptance proves retention is actually active when enabled
// (metadata, trimming, status marker) and rejects a simulated implementation that skips it.
const env = { AGENT_SLUG: "fixture", PI_CONTEXT_MEMORY_WINDOW: "1" };
function evaluateScenario(sw, input, result, markers) {
	const counts = { mission: 0, scope: 0, check: 0, falseOK: 0 };
	const s = result.messages.map(messageText).join("\n");
	let allMarkers = true;
	for (const [k, v] of Object.entries(markers)) {
		if (s.includes(v)) counts[k]++;
		else allMarkers = false;
	}
	if (!allMarkers && result.retained?.verification?.ok) counts.falseOK++;
	const markersOk =
		counts.mission === 1 && counts.scope === 1 && counts.check === 1 && counts.falseOK === 0;
	const retentionModeOk =
		sw === "1"
			? result.retained !== null &&
				result.retained.changed === true &&
				result.changed === true &&
				result.retained.tokensAfter < result.retained.tokensBefore &&
				result.messages !== input &&
				result.messages.length < input.length &&
				s.includes("[pi context-retention] status:")
			: result.retained === null && result.changed === false && result.messages === input;
	return { counts, markersOk, retentionModeOk, passes: markersOk && retentionModeOk };
}
for (const sw of ["1", "0"]) {
	const counts = { mission: 0, scope: 0, check: 0, falseOK: 0 };
	let allPass = true;
	let allModeOk = true;
	let skipRejected = true;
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
		const markers = {
			mission: "export M" + i + ".",
			scope: "module S" + i + ".",
			check: "scenario T" + i + " slaagt.",
		};
		const r = modelFacingMessages(a, { ...env, PI_CONTEXT_RETENTION: sw });
		const ev = evaluateScenario(sw, a, r, markers);
		counts.mission += ev.counts.mission;
		counts.scope += ev.counts.scope;
		counts.check += ev.counts.check;
		counts.falseOK += ev.counts.falseOK;
		if (!ev.passes) allPass = false;
		if (!ev.retentionModeOk) allModeOk = false;
		if (sw === "1") {
			// A faulty implementation that skips retention entirely would keep every marker and
			// report no false-ok, yet must be rejected because retention never intervened.
			const skipped = { ...r, messages: a, changed: false, retained: null };
			const sev = evaluateScenario("1", a, skipped, markers);
			if (!(sev.markersOk && sev.counts.falseOK === 0 && sev.retentionModeOk === false && sev.passes === false)) {
				skipRejected = false;
			}
		}
	}
	check(
		`20-scenario fixture (retention=${sw}): mission/scope/check 20/20, falseOK=0, retention=${sw === "1" ? "active" : "inactive"}`,
		allPass && allModeOk && skipRejected,
		JSON.stringify({ ...counts, retentionModeOk: allModeOk, skipRejected }),
	);
}

// --- 4. Mutation cases: faulty verifiers must be rejected --------------------------------
const mutationCases = [
	{ name: "positive", after: categoryBefore, expectOk: true },
	...categoryRemovals.map((c) => ({ name: c.name, after: c.after, expectOk: false, expectCategory: c.category })),
];
function ignoring(...categories) {
	return (before, after) => {
		const v = verifyRetention(before, after);
		const missing = v.missing.filter((m) => !categories.includes(m.category));
		return { ok: missing.length === 0, missing };
	};
}
const mutants = [
	{
		name: "always-ok verifier",
		fn: () => ({ ok: true, missing: [] }),
		falseApproves: categoryRemovals.map((c) => c.name),
	},
	{ name: "ignores constraints", fn: ignoring("constraints"), falseApproves: ["missing constraint"] },
	{ name: "ignores open-work", fn: ignoring("open-work"), falseApproves: ["missing open work"] },
	{ name: "ignores follow-up", fn: ignoring("follow-up"), falseApproves: ["missing follow-up"] },
	{ name: "ignores agreements", fn: ignoring("agreements"), falseApproves: ["missing agreement"] },
	{
		name: "ignores paths and commands",
		fn: ignoring("paths", "commands"),
		falseApproves: ["missing path", "missing command"],
	},
	{ name: "ignores intent", fn: ignoring("intent"), falseApproves: ["missing intent"] },
];

function accepts(verifier, before, after, expectOk, expectCategory) {
	const v = verifier(before, after);
	const matchesOk = v.ok === expectOk;
	const matchesCategory = expectOk || expectCategory === undefined || v.missing.some((m) => m.category === expectCategory);
	const consistent = v.ok === (v.missing.length === 0);
	return matchesOk && matchesCategory && consistent;
}
for (const mutant of mutants) {
	const falseApprovedAll = mutant.falseApproves.every((name) => {
		const c = mutationCases.find((x) => x.name === name);
		return c !== undefined && mutant.fn(categoryBefore, c.after).ok === true;
	});
	const rejectedBy = mutationCases.find(
		(c) => !accepts(mutant.fn, categoryBefore, c.after, c.expectOk, c.expectCategory),
	);
	check(
		`mutation killed: ${mutant.name}`,
		falseApprovedAll && rejectedBy !== undefined,
		`${falseApprovedAll ? "false-approved its ignored case(s)" : "did not false-approve its target"}; ${
			rejectedBy ? `rejected at case "${rejectedBy.name}"` : "SURVIVED all acceptance cases"
		}`,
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
