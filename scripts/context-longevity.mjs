#!/usr/bin/env node
/**
 * context-longevity — offline, deterministic synthetic long-session simulation.
 *
 * Radar Vol. 35 blip 29 (harness quality evaluation, Assess): requirement 27 of
 * specs/areas/context-budget.md asks for a 1/6/12/60-month session simulation that reports
 * budget drift, recall of old decisions and futile-loop frequency without touching real data.
 * This tool runs that simulation on fixed synthetic fixtures and says which numbers are
 * simulated estimates and which are measured on fixture files.
 *
 * What is SIMULATED (estimates, not measurements):
 *   - budget drift against the 32k Boss budget (6k instructions + 4k durable memory + 4k
 *     observations + 6k recent + 12k headroom): a deterministic component model whose durable
 *     memory, observations and recent tokens grow toward their caps as the months pass;
 *   - futile-loop frequency: the compaction guard from bin/context-audit loop-replay
 *     (createStore / decideCompaction / observeProgress) is driven with one repeated-summary
 *     37s burst per simulated month plus ordinary distinct-summary compactions;
 *   - a 120k-threshold workload replay from bin/context-audit loop-replay (the 120k default is
 *     preserved, not changed). Every number carries `simulated: true`.
 *
 * What is MEASURED (on synthetic fixture files, no live data):
 *   - recall of old decisions: fixed synthetic decision notes are written to a throwaway temp
 *     `.memory/<session>/<slug>.md` tree, indexed with `bin/memory-search index`, and each old
 *     decision is queried with `bin/memory-search query --json`. A recall hit must come back with
 *     the expected fixture path and a line citation. Every recall carries `measured: true`.
 *     No model call, no live memory, no live session, no project file.
 *
 * A deliberately failing scenario (`failing-recall`, no fixture notes written) is included on
 * purpose: it shows the simulation reports failure instead of always passing. `--check` exits 0
 * only when the four horizons pass AND the deliberately failing scenario fails as expected.
 *
 * Usage:
 *   node scripts/context-longevity.mjs [--json] [--check] [--horizons 1,6,12,60]
 *
 * Exit: 0 on a completed report (or a green --check), 1 on a red --check, 2 on bad usage or a
 * failed fixture measurement.
 */

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

import {
	INCIDENT_SUMMARY_HASH,
	THRESHOLD_POLICIES,
	createStore,
	decideCompaction,
	observeProgress,
	simulateWorkload,
	syntheticSummaryHash,
} from "../bin/context/loop-replay.mjs";

export const NOTICE =
	"Simulated estimates on synthetic fixtures only: budget drift, loop frequency and the 120k workload replay are policy simulations, and recall is measured by running bin/memory-search on synthetic fixture notes. Not real Pi sessions, real memory, model quality, token spend or cost.";

export const MEASURED_NOTICE =
	"Recall counts are measured on throwaway synthetic fixture files with bin/memory-search; no live session, memory, project file, credential or model call.";

export const HORIZON_MONTHS = Object.freeze([1, 6, 12, 60]);

export const MONTH_DAYS = 30;

/** Boss target budget from specs/areas/context-budget.md: 6k + 4k + 4k + 6k + 12k = 32k. */
export const BOSS_BUDGET = Object.freeze({
	instructions: 6000,
	durableMemory: 4000,
	observations: 4000,
	recent: 6000,
	headroom: 12000,
	total: 32000,
});

export const RECALL_THRESHOLD = 0.8;

export const MEMORY_SESSION = "sess-lts-sim";

export const LOOP_TOKEN_COUNTS = Object.freeze([43895, 42763, 40391, 40268]);

export const LOOP_BURST_OFFSETS = Object.freeze([0, 12, 25, 37]);

/**
 * Fixed synthetic old decisions: `learnedMonth` is the simulated month the decision was written
 * to memory; `keyword` is the unique search key used to ask memory-search for it later.
 */
export const DECISIONS = Object.freeze(
	[
		[0, "quartz", "Keep 120k worker default until same-task measurement shows no regression"],
		[0, "lantern", "Keep existing Boss chat ids forever and archive beside the originals"],
		[1, "meadow", "Pin one memory provider explicitly and fail on a silent switch"],
		[2, "harbor", "Cap injected summaries and keep the originals in the archive"],
		[4, "cobalt", "Run the compaction guard with backoff and a manual bypass"],
		[6, "ember", "Use local SQLite FTS5 with path and line citations"],
		[9, "willow", "Keep decisions out of compaction and never overwrite them"],
		[12, "granite", "Mark contradictory old rules with both sources and never auto-pick"],
		[18, "pebble", "Fail CI above the agreed context budget and name the measurement"],
		[24, "saffron", "Report component tokens and logged USD apart from subscription quota"],
		[36, "thistle", "Fall back to 40k automatically and report it without data loss"],
		[59, "voyage", "Keep long-horizon recall tests as fixtures and not a production gate"],
	].map(([learnedMonth, keyword, title], index) => {
		const number = String(index + 1).padStart(2, "0");
		const slug = `decision-${number}-${keyword}-lts`;
		return Object.freeze({
			index: index + 1,
			slug,
			learnedMonth,
			keyword,
			title,
			summary: `Synthetic long-session decision fixture ${keyword}`,
			body: `Decision ${number} was recorded in simulated month ${learnedMonth}: ${title.toLowerCase()}.`,
			path: `${MEMORY_SESSION}/${slug}.md`,
			query: `${keyword} decision`,
		});
	}),
);

export function fixtureMarkdown(decision) {
	return [
		"---",
		`id: ${decision.slug}`,
		`title: ${decision.title}`,
		`summary: ${decision.summary}`,
		"---",
		"",
		`# Decision ${String(decision.index).padStart(2, "0")}: ${decision.title}`,
		"",
		decision.body,
		"",
		`Search key: ${decision.keyword} decision.`,
		"",
	].join("\n");
}

function assertPositiveMonths(months) {
	if (!Number.isInteger(months) || months <= 0) {
		throw new TypeError("months must be a positive integer");
	}
}

function pythonCommand() {
	if (process.env.PI_PYTHON) return process.env.PI_PYTHON;
	return process.platform === "win32" ? "python" : "python3";
}

function memorySearchBin() {
	const here = dirname(fileURLToPath(import.meta.url));
	return resolve(here, "..", "bin", "memory-search");
}

function runMemorySearch(args, options) {
	const bin = options.memorySearchBin ?? memorySearchBin();
	const python = options.python ?? pythonCommand();
	const run = spawnSync(python, [bin, ...args], { encoding: "utf8" });
	if (run.error) {
		throw new Error(`cannot run ${python} ${bin}: ${run.error.message}`);
	}
	if (run.status !== 0) {
		const detail = (run.stderr || run.stdout || "").trim().split("\n").slice(-3).join(" | ");
		throw new Error(`memory-search ${args[0]} exited ${run.status}${detail ? `: ${detail}` : ""}`);
	}
	try {
		return JSON.parse(run.stdout);
	} catch {
		throw new Error(`memory-search ${args[0]} printed invalid JSON`);
	}
}

/**
 * Measure recall of old decisions on synthetic fixture notes: decisions learned before the
 * horizon are written as `.memory/<session>/<slug>.md` topics, indexed by bin/memory-search, and
 * each queried by its unique search key. `available: false` writes no notes (the deliberately
 * failing shape). Returns measured hit counts with citations, no raw note bodies.
 */
export function measureRecall(options = {}) {
	const months = options.months ?? 12;
	assertPositiveMonths(months);
	const schedule = options.decisions ?? DECISIONS;
	const old = schedule.filter((decision) => decision.learnedMonth < months);
	const available = options.available === false ? [] : old;
	const scope = options.scope ?? `lts-${months}m`;
	const root = mkdtempSync(join(tmpdir(), "context-longevity-"));
	const memoryRoot = join(root, "memory");
	const cacheRoot = join(root, "cache");
	mkdirSync(join(memoryRoot, MEMORY_SESSION), { recursive: true });
	mkdirSync(cacheRoot, { recursive: true });
	try {
		for (const decision of available) {
			writeFileSync(join(memoryRoot, MEMORY_SESSION, `${decision.slug}.md`), fixtureMarkdown(decision));
		}
		const indexReport = runMemorySearch(
			[
				"index",
				"--scope",
				scope,
				"--cache-root",
				cacheRoot,
				"--memory",
				memoryRoot,
				"--json",
			],
			options,
		);
		const queries = [];
		let engine = null;
		for (const decision of old) {
			const response = runMemorySearch(
				[
					"query",
					"--scope",
					scope,
					"--cache-root",
					cacheRoot,
					"--query",
					decision.query,
					"--limit",
					"3",
					"--json",
				],
				options,
			);
			if (engine === null) engine = response.engine;
			const hits = Array.isArray(response.hits) ? response.hits : [];
			const match = hits.find((hit) => hit.path === decision.path);
			queries.push({
				decision: decision.index,
				learnedMonth: decision.learnedMonth,
				keyword: decision.keyword,
				query: decision.query,
				expectedPath: decision.path,
				hit: match !== undefined,
				citation: match ? match.citation : null,
				lineStart: match ? match.line_start : null,
				lineEnd: match ? match.line_end : null,
			});
		}
		const recalled = queries.filter((query) => query.hit).length;
		return {
			measured: true,
			notice: MEASURED_NOTICE,
			tool: "bin/memory-search",
			engine: engine ?? "unknown",
			months,
			oldDecisions: old.length,
			availableDecisions: available.length,
			indexed: indexReport.counts.indexed,
			skipped: indexReport.counts.skipped,
			recalled,
			recallRate: old.length === 0 ? 0 : recalled / old.length,
			threshold: RECALL_THRESHOLD,
			queries,
		};
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

/**
 * Simulated budget drift against the 32k Boss target. Deterministic component model: instructions
 * stay at 6k, durable memory and observations grow to their 4k caps, recent grows to its 6k cap.
 * These are estimates, not measurements of a real session.
 */
export function budgetDrift(months) {
	assertPositiveMonths(months);
	const monthly = [];
	for (let month = 0; month <= months; month++) {
		const instructions = BOSS_BUDGET.instructions;
		const durableMemory = Math.min(BOSS_BUDGET.durableMemory, 1000 + 150 * month);
		const observations = Math.min(BOSS_BUDGET.observations, 1500 + 90 * month);
		const recent = Math.min(BOSS_BUDGET.recent, 2000 + 75 * month);
		const residentTokens = instructions + durableMemory + observations + recent;
		monthly.push({
			month,
			instructions,
			durableMemory,
			observations,
			recent,
			residentTokens,
			driftTokens: residentTokens - BOSS_BUDGET.total,
			headroomTokens: BOSS_BUDGET.total - residentTokens,
		});
	}
	const first = monthly[0];
	const last = monthly[monthly.length - 1];
	let peak = first;
	for (const row of monthly) {
		if (row.residentTokens > peak.residentTokens) peak = row;
	}
	return {
		simulated: true,
		estimate: true,
		months,
		budgetTokens: BOSS_BUDGET.total,
		model:
			"synthetic component model: instructions 6k fixed; durable memory +150/month to 4k cap; observations +90/month to 4k cap; recent +75/month to 6k cap",
		startResidentTokens: first.residentTokens,
		endResidentTokens: last.residentTokens,
		growthTokens: last.residentTokens - first.residentTokens,
		peakResidentTokens: peak.residentTokens,
		endDriftTokens: last.driftTokens,
		growthDriftTokens: last.driftTokens - first.driftTokens,
		endHeadroomTokens: last.headroomTokens,
		overBudget: peak.residentTokens > BOSS_BUDGET.total,
		monthly,
	};
}

/**
 * Simulated futile-loop frequency over N months: one repeated-summary 37s burst (the recorded
 * incident shape) per month plus ordinary distinct-summary compactions, driven through the
 * existing context-audit loop-replay guard. The 120k policy is the default and stays untouched.
 */
export function measureLoopFrequency(months, policyInput = THRESHOLD_POLICIES["120k"]) {
	assertPositiveMonths(months);
	const store = createStore(policyInput);
	const sessionId = "sim-long-session";
	let requests = 0;
	let allowed = 0;
	let blocked = 0;
	let loopIncidents = 0;
	let loopBlocked = 0;
	let normalRequests = 0;
	let normalBlocked = 0;

	for (let month = 1; month <= months; month++) {
		const monthStart = (month - 1) * MONTH_DAYS * 86400;
		observeProgress(store, sessionId, monthStart);
		let incidentBlocked = 0;
		for (const [burstIndex, offset] of LOOP_BURST_OFFSETS.entries()) {
			const tokens = LOOP_TOKEN_COUNTS[burstIndex];
			const result = decideCompaction(store, {
				sessionId,
				atSeconds: monthStart + offset,
				tokens,
				summaryHash: INCIDENT_SUMMARY_HASH,
			});
			requests++;
			if (result.decision === "block") {
				blocked++;
				incidentBlocked++;
			} else {
				allowed++;
			}
		}
		loopBlocked += incidentBlocked;
		if (incidentBlocked > 0) loopIncidents++;
		for (
			let at = monthStart + 3600;
			at < monthStart + MONTH_DAYS * 86400;
			at += 12 * 3600
		) {
			const result = decideCompaction(store, {
				sessionId,
				atSeconds: at,
				tokens: 45000 + (at % 500),
				summaryHash: syntheticSummaryHash(`normal-${at}`),
			});
			requests++;
			normalRequests++;
			if (result.decision === "block") {
				blocked++;
				normalBlocked++;
			} else {
				allowed++;
			}
		}
	}

	return {
		simulated: true,
		estimate: true,
		months,
		thresholdTokens: store.policy.thresholdTokens,
		source: "bin/context-audit loop-replay guard policy",
		requests,
		allowed,
		blocked,
		loopIncidents,
		loopBlocked,
		incidentsPerMonth: loopIncidents / months,
		normalRequests,
		normalBlocked,
		loopFrequency: requests === 0 ? 0 : blocked / requests,
		sessions: store.sessions.size,
		sessionsBounded: store.sessions.size <= store.policy.maxSessions,
	};
}

function horizonWorkload(months, policyInput = THRESHOLD_POLICIES["120k"]) {
	const days = months * MONTH_DAYS;
	const workload = simulateWorkload(policyInput, {
		days,
		tickSeconds: 600,
		progressEverySeconds: 43200,
	});
	return {
		simulated: true,
		estimate: true,
		days,
		thresholdName: workload.thresholdName,
		thresholdTokens: workload.thresholdTokens,
		compactions: workload.compactions,
		blocked: workload.blocked,
		emergency: workload.emergency,
		peakContextTokens: workload.peakContextTokens,
		finalContextTokens: workload.finalContextTokens,
		overflowTicks: workload.overflowTicks,
		stateBytes: workload.stateBytes,
	};
}

/** One horizon: measured recall plus simulated budget drift, loop frequency and workload. */
export function simulateHorizon(months, options = {}) {
	assertPositiveMonths(months);
	const policy = options.policy ?? THRESHOLD_POLICIES["120k"];
	const recall = measureRecall({ ...options, months });
	const drift = budgetDrift(months);
	const loop = measureLoopFrequency(months, policy);
	const workload = horizonWorkload(months, policy);
	const checks = {
		recall: recall.recallRate >= RECALL_THRESHOLD,
		budget: drift.overBudget === false,
		loop: loop.loopIncidents >= 1 && loop.loopFrequency > 0 && loop.normalBlocked === 0,
	};
	return {
		scenario: `${months}m`,
		horizonMonths: months,
		simulated: { budgetDrift: drift, loop, workload },
		measured: { recall },
		checks,
		status: Object.values(checks).every(Boolean) ? "pass" : "fail",
	};
}

/** Run every horizon plus the deliberately failing recall scenario. */
export function runSimulation(options = {}) {
	const horizons = options.horizons ?? HORIZON_MONTHS;
	if (!Array.isArray(horizons) || horizons.length === 0) {
		throw new TypeError("horizons must be a non-empty array of positive months");
	}
	for (const months of horizons) assertPositiveMonths(months);
	const failingMonths = options.failingMonths ?? 12;
	assertPositiveMonths(failingMonths);
	const scenarios = horizons.map((months) => simulateHorizon(months, options));
	const failing = {
		...simulateHorizon(failingMonths, { ...options, available: false }),
		scenario: `${failingMonths}m-failing-recall`,
		deliberatelyFailing: true,
	};
	const expectedScenariosPass = scenarios.every((scenario) => scenario.status === "pass");
	const failingScenarioFailedAsExpected =
		failing.status === "fail" && failing.checks.recall === false;
	return {
		simulation: true,
		notice: NOTICE,
		measuredNotice: MEASURED_NOTICE,
		horizons: [...horizons],
		scenarios,
		failing,
		expectedScenariosPass,
		failingScenarioFailedAsExpected,
		ok: expectedScenariosPass && failingScenarioFailedAsExpected,
	};
}

function parseArgs(argv) {
	const opts = { json: false, check: false, help: false, horizons: [...HORIZON_MONTHS] };
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--json") opts.json = true;
		else if (arg === "--check") opts.check = true;
		else if (arg === "--help" || arg === "-h") opts.help = true;
		else if (arg === "--horizons") {
			const raw = String(argv[++i] ?? "");
			if (!raw) throw new Error("--horizons needs a comma-separated list of months");
			opts.horizons = raw.split(",").map((part) => Number(part.trim()));
			for (const months of opts.horizons) {
				if (!Number.isInteger(months) || months <= 0) {
					throw new Error(`--horizons got invalid month: ${raw}`);
				}
			}
		} else throw new Error(`unknown argument: ${arg}`);
	}
	return opts;
}

function renderText(result) {
	const lines = [
		`NOTICE: ${result.notice}`,
		"measured: recall is measured via bin/memory-search on synthetic fixtures; simulated: budget drift, loop frequency and workload replay",
		"",
	];
	const renderScenario = (scenario) => {
		const { recall } = scenario.measured;
		const { budgetDrift: drift, loop, workload } = scenario.simulated;
		const label = scenario.deliberatelyFailing ? "deliberately failing" : "horizon";
		lines.push(
			`${label} ${scenario.scenario}: ${scenario.status}${scenario.deliberatelyFailing ? " (expected)" : ""}`,
		);
		lines.push(
			`  measured recall: ${recall.recalled}/${recall.oldDecisions} old decisions ` +
				`(${Math.round(recall.recallRate * 100)}%) via ${recall.tool} (${recall.engine})`,
		);
		lines.push(
			`  simulated budget drift: resident ${drift.endResidentTokens}/${drift.budgetTokens} tokens, ` +
				`end drift ${drift.endDriftTokens}, growth ${drift.growthTokens}, overBudget=${drift.overBudget}`,
		);
		lines.push(
			`  simulated loop frequency: ${loop.blocked}/${loop.requests} requests blocked ` +
				`(${loop.loopFrequency.toFixed(4)}), ${loop.incidentsPerMonth} incidents/month ` +
				`(threshold ${loop.thresholdTokens})`,
		);
		lines.push(
			`  simulated workload replay: ${workload.compactions} compactions, ${workload.blocked} blocked, ` +
				`peak ${workload.peakContextTokens} tokens, overflowTicks=${workload.overflowTicks}`,
		);
	};
	for (const scenario of result.scenarios) renderScenario(scenario);
	renderScenario(result.failing);
	lines.push(
		`check: expectedScenariosPass=${result.expectedScenariosPass} ` +
			`failingScenarioFailedAsExpected=${result.failingScenarioFailedAsExpected} ok=${result.ok}`,
	);
	return `${lines.join("\n")}\n`;
}

export function run(argv = []) {
	const opts = parseArgs(argv);
	if (opts.help) return { opts, result: null };
	const result = runSimulation({ horizons: opts.horizons });
	return { opts, result };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
	try {
		const { opts, result } = run(process.argv.slice(2));
		if (result === null) {
			process.stdout.write(
				"usage: node scripts/context-longevity.mjs [--json] [--check] [--horizons 1,6,12,60]\n",
			);
		} else if (opts.json) {
			process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
		} else {
			process.stdout.write(renderText(result));
		}
		if (result !== null && opts.check && !result.ok) process.exitCode = 1;
	} catch (error) {
		process.stderr.write(
			`context-longevity: ${error instanceof Error ? error.message : String(error)}\n`,
		);
		process.exitCode = 2;
	}
}
