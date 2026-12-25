// Tests for scripts/context-longevity.mjs — offline deterministic 1/6/12/60-month synthetic
// session simulation.
//
// Radar Vol. 35 blip 29 (harness quality evaluation, Assess): requirement 27 of
// specs/areas/context-budget.md asks for a long-horizon simulation that reports budget drift,
// recall of old decisions and loop frequency, and that does not touch real data. These cases pin
// the measured/simulated split: recall is actually measured through bin/memory-search on
// throwaway synthetic fixture notes (with path and line citations), while budget drift, loop
// frequency and the 120k workload replay are simulated through bin/context-audit loop-replay.
// A deliberately failing scenario (no fixture notes) must report failure, and --check is green
// only while the four horizons pass and that scenario fails as expected.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
	BOSS_BUDGET,
	DECISIONS,
	HORIZON_MONTHS,
	MEMORY_SESSION,
	NOTICE,
	RECALL_THRESHOLD,
	budgetDrift,
	fixtureMarkdown,
	measureLoopFrequency,
	measureRecall,
	runSimulation,
	simulateHorizon,
} from "./context-longevity.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const BIN = join(ROOT, "scripts/context-longevity.mjs");

const RESULT = runSimulation();

test("horizons are exactly 1, 6, 12 and 60 months inside the 32k Boss budget", () => {
	assert.deepEqual([...HORIZON_MONTHS], [1, 6, 12, 60]);
	assert.equal(
		BOSS_BUDGET.instructions +
			BOSS_BUDGET.durableMemory +
			BOSS_BUDGET.observations +
			BOSS_BUDGET.recent +
			BOSS_BUDGET.headroom,
		BOSS_BUDGET.total,
	);
	assert.equal(BOSS_BUDGET.total, 32000);
	assert.equal(DECISIONS.length, 12);
	assert.equal(new Set(DECISIONS.map((d) => d.slug)).size, 12);
	assert.equal(new Set(DECISIONS.map((d) => d.keyword)).size, 12);
	assert.ok(DECISIONS.every((d) => Number.isInteger(d.learnedMonth) && d.learnedMonth >= 0));
	assert.equal(Math.max(...DECISIONS.map((d) => d.learnedMonth)) < 60, true);
	const markdown = fixtureMarkdown(DECISIONS[0]);
	assert.ok(markdown.startsWith("---\nid: "));
	assert.ok(markdown.includes(`Search key: ${DECISIONS[0].keyword} decision.`));
	assert.match(NOTICE, /Simulated estimates/);
	assert.match(NOTICE, /measured/);
});

test("budget drift is a deterministic simulated estimate and stays inside 32k", () => {
	const one = budgetDrift(1);
	const sixty = budgetDrift(60);
	assert.deepEqual(budgetDrift(60), sixty, "same input gives the same estimate");
	assert.equal(sixty.simulated, true);
	assert.equal(sixty.estimate, true);
	assert.equal(sixty.months, 60);
	assert.equal(sixty.monthly.length, 61);
	for (const months of HORIZON_MONTHS) {
		const drift = budgetDrift(months);
		assert.equal(drift.simulated, true);
		assert.equal(drift.budgetTokens, 32000);
		assert.equal(drift.overBudget, false);
		assert.equal(drift.endDriftTokens, drift.endResidentTokens - 32000);
		assert.equal(drift.endHeadroomTokens, 32000 - drift.endResidentTokens);
		assert.ok(drift.endHeadroomTokens >= 0);
		assert.ok(drift.growthTokens >= 0);
		assert.equal(drift.monthly[0].residentTokens, 10500);
		assert.equal(drift.monthly[drift.monthly.length - 1].residentTokens, drift.endResidentTokens);
	}
	assert.equal(one.endResidentTokens, 10815);
	assert.equal(one.growthTokens, 315);
	assert.equal(sixty.endResidentTokens, 20000);
	assert.equal(sixty.endDriftTokens, -12000);
	assert.equal(sixty.endHeadroomTokens, 12000);
	assert.equal(sixty.growthTokens, 9500);
	assert.ok(sixty.growthTokens > one.growthTokens, "growth over 60 months exceeds 1 month");
	assert.equal(sixty.peakResidentTokens, 20000);
});

test("loop frequency reuses the context-loop-replay guard and detects one futile burst per month", () => {
	const one = measureLoopFrequency(1);
	const sixty = measureLoopFrequency(60);
	assert.deepEqual(measureLoopFrequency(60), sixty, "same input gives the same frequency");
	assert.equal(sixty.simulated, true);
	assert.equal(sixty.source, "bin/context-audit loop-replay guard policy");
	assert.equal(sixty.thresholdTokens, 120000, "keep 120k as the default threshold");
	for (const months of HORIZON_MONTHS) {
		const loop = measureLoopFrequency(months);
		assert.equal(loop.simulated, true);
		assert.equal(loop.thresholdTokens, 120000);
		assert.equal(loop.loopIncidents, months);
		assert.equal(loop.loopBlocked, 3 * months);
		assert.equal(loop.incidentsPerMonth, 1);
		assert.equal(loop.normalRequests, 60 * months);
		assert.equal(loop.normalBlocked, 0, "distinct summaries are never blocked");
		assert.equal(loop.requests, loop.allowed + loop.blocked);
		assert.equal(loop.loopFrequency, loop.blocked / loop.requests);
		assert.equal(loop.sessionsBounded, true);
	}
	assert.equal(one.requests, 64);
	assert.equal(one.blocked, 3);
	assert.equal(sixty.requests, 3840);
	assert.equal(sixty.blocked, 180);
	assert.equal(sixty.allowed, 3660);
	assert.equal(sixty.loopFrequency, 0.046875);
});

test("recall of old decisions is measured via bin/memory-search with path and line citations", () => {
	assert.equal(RESULT.simulation, true);
	assert.equal(RESULT.ok, true);
	assert.equal(RESULT.expectedScenariosPass, true);
	assert.deepEqual(
		RESULT.scenarios.map((scenario) => scenario.horizonMonths),
		[1, 6, 12, 60],
	);
	const expectedOld = [2, 5, 7, 12];
	for (const [index, scenario] of RESULT.scenarios.entries()) {
		assert.equal(scenario.status, "pass");
		assert.deepEqual(scenario.checks, { recall: true, budget: true, loop: true });
		const recall = scenario.measured.recall;
		assert.equal(recall.measured, true);
		assert.equal(recall.tool, "bin/memory-search");
		assert.equal(recall.engine, "fts5");
		assert.equal(recall.oldDecisions, expectedOld[index]);
		assert.equal(recall.availableDecisions, expectedOld[index]);
		assert.equal(recall.indexed, expectedOld[index]);
		assert.equal(recall.skipped, 0);
		assert.equal(recall.recalled, expectedOld[index]);
		assert.equal(recall.recallRate, 1);
		assert.ok(recall.recallRate >= RECALL_THRESHOLD);
		assert.equal(recall.queries.length, expectedOld[index]);
		for (const query of recall.queries) {
			assert.equal(query.hit, true, `decision ${query.decision} is recalled`);
			assert.equal(query.expectedPath.startsWith(`${MEMORY_SESSION}/`), true);
			assert.match(
				query.citation,
				/^memory:sess-lts-sim\/decision-\d{2}-[a-z]+-lts\.md:\d+(?:-\d+)?$/,
			);
			assert.ok(query.lineStart >= 1);
			assert.ok(query.lineEnd >= query.lineStart);
		}
		const simulated = scenario.simulated;
		assert.equal(simulated.budgetDrift.simulated, true);
		assert.equal(simulated.loop.simulated, true);
		assert.equal(simulated.workload.simulated, true);
		assert.equal(simulated.workload.thresholdTokens, 120000);
		assert.ok(simulated.workload.compactions > 0);
	}
	const mid = measureRecall({ months: 6 });
	assert.equal(mid.measured, true);
	assert.equal(mid.oldDecisions, 5);
	assert.equal(mid.recalled, 5);
	assert.equal(mid.recallRate, 1);
	assert.equal(mid.queries.every((query) => query.citation !== null), true);
});

test("the simulation is deterministic across runs", () => {
	const second = runSimulation();
	assert.deepEqual(second, RESULT);
});

test("the deliberately failing scenario reports failure instead of passing", () => {
	const failing = RESULT.failing;
	assert.equal(failing.deliberatelyFailing, true);
	assert.equal(failing.scenario, "12m-failing-recall");
	assert.equal(failing.status, "fail");
	assert.equal(failing.checks.recall, false);
	assert.equal(failing.checks.budget, true);
	assert.equal(failing.checks.loop, true);
	const recall = failing.measured.recall;
	assert.equal(recall.measured, true);
	assert.equal(recall.oldDecisions, 7);
	assert.equal(recall.availableDecisions, 0);
	assert.equal(recall.indexed, 0);
	assert.equal(recall.recalled, 0);
	assert.equal(recall.recallRate, 0);
	assert.equal(recall.queries.every((query) => query.hit === false && query.citation === null), true);
	assert.equal(RESULT.failingScenarioFailedAsExpected, true);
	assert.equal(RESULT.ok, true, "expected horizons pass and the failing scenario fails as expected");
});

test("a normal scenario without fixture notes fails, and --check would be red", () => {
	const broken = simulateHorizon(12, { available: false });
	assert.equal(broken.status, "fail");
	assert.equal(broken.checks.recall, false);
	assert.equal(broken.deliberatelyFailing, undefined);
	const red = runSimulation({ horizons: [12], available: false });
	assert.equal(red.expectedScenariosPass, false);
	assert.equal(red.ok, false);
});

test("CLI keeps measured and simulated sections apart, labels the failing scenario and refuses bad usage", () => {
	const json = spawnSync(process.execPath, [BIN, "--json", "--check"], { encoding: "utf8" });
	assert.equal(json.status, 0, json.stderr);
	const parsed = JSON.parse(json.stdout);
	assert.equal(parsed.simulation, true);
	assert.match(parsed.notice, /Simulated estimates/);
	assert.match(parsed.measuredNotice, /measured/);
	assert.equal(parsed.scenarios.length, 4);
	assert.equal(parsed.scenarios[0].measured.recall.measured, true);
	assert.equal(parsed.scenarios[0].simulated.budgetDrift.simulated, true);
	assert.equal(parsed.failing.deliberatelyFailing, true);
	assert.equal(parsed.failing.status, "fail");
	assert.equal(parsed.ok, true);
	assert.equal(json.stdout.includes("/tmp/context-longevity-"), false);
	assert.equal(json.stdout.includes("agent/sessions"), false);

	const text = spawnSync(process.execPath, [BIN, "--horizons", "1,12"], { encoding: "utf8" });
	assert.equal(text.status, 0, text.stderr);
	assert.ok(text.stdout.includes("NOTICE: Simulated estimates"));
	assert.ok(text.stdout.includes("measured recall:"));
	assert.ok(text.stdout.includes("simulated budget drift:"));
	assert.ok(text.stdout.includes("simulated loop frequency:"));
	assert.ok(text.stdout.includes("deliberately failing 12m-failing-recall: fail (expected)"));

	const check = spawnSync(process.execPath, [BIN, "--check", "--horizons", "1,6,12,60"], {
		encoding: "utf8",
	});
	assert.equal(check.status, 0, check.stderr);

	const help = spawnSync(process.execPath, [BIN, "--help"], { encoding: "utf8" });
	assert.equal(help.status, 0);
	assert.ok(help.stdout.includes("usage: node scripts/context-longevity.mjs"));

	for (const badArgs of [["--horizons", "nope"], ["--horizons", ""], ["--bogus"]]) {
		const bad = spawnSync(process.execPath, [BIN, ...badArgs], { encoding: "utf8" });
		assert.equal(bad.status, 2, `expected exit 2 for ${badArgs.join(" ")}`);
		assert.match(bad.stderr, /context-longevity:/);
	}
});
