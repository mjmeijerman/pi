#!/usr/bin/env node
/**
 * context-compare — deterministic offline paired benchmark of quality and cost across the
 * 120k / 40k / 32k compaction thresholds (requirement 29 of specs/areas/context-budget.md).
 *
 * Radar Vol. 35 blip 29 (Harness quality evaluation, Assess): a threshold that is only argued
 * in prose is not evaluated. This tool takes one fixed task set measured on all three
 * thresholds and reports, paired per task, whether the lower thresholds show a regression in
 * quality, recall, logged cost, quota, drift or compaction, or are clean enough for the next
 * step (40k canary first, then 32k).
 *
 * It is OFFLINE and DETERMINISTIC: it reads one explicitly named JSON benchmark input, writes
 * nothing, uses no clock, no network, no model and no subprocess, and the same input prints the
 * same bytes. It reads each task's `baseline` object as the existing `bin/context-audit baseline
 * --json` report and validates that format before using it.
 *
 * It NEVER claims real savings: the report is a comparison of the numbers supplied in the input
 * and nothing more. A comparison over `simulated: true` input never produces a rollout
 * recommendation — only a real paired measurement can.
 *
 * Input schema (`context-compare.v1`):
 *   {
 *     "schema": "context-compare.v1",
 *     "taskSet": "fixed-taskset-v1",
 *     "simulated": false,
 *     "provider": "deepseek",              // optional here; each task/arm may declare it
 *     "model": "deepseek-v4-flash",
 *     "quota": { "limitUsd": 5.0 },        // subscription quota, reported separately
 *     "arms": {
 *       "120k": { "tasks": [ {
 *         "taskId": "t1",
 *         "quality": 1.0,                  // 0..1, from a fixed check list
 *         "recall": { "hits": 4, "total": 4 },
 *         "drift": { "alerts": 0 },        // drift alerts from the usage meter
 *         "baseline": { ... }              // bin/context-audit baseline --json report
 *       } ] },
 *       "40k": { "tasks": [ ... ] },
 *       "32k": { "tasks": [ ... ] }
 *     }
 *   }
 *
 * Exit:
 *   0  complete real comparison with no regression: recommendation canary-40k or rollout-32k
 *   1  complete comparison but no rollout: keep-120k (regression) or none (simulated input)
 *   2  invalid, corrupt, incomparable or insufficient input — no verdict, no partial report
 *
 * Usage:
 *   bin/context-audit compare [--json] [--help] [--max-quality-drop N]
 *                                [--max-recall-drop N] [--max-cost-increase-usd N] <input.json>
 */

import { readFileSync } from "node:fs";
import process from "node:process";

const TOOL = "context-compare";
const VERSION = 1;
const SCHEMA = "context-compare.v1";
const ARMS = ["120k", "40k", "32k"];
const BASELINE_ARM = "120k";
const BASELINE_TOOL = "context-baseline";
const BASELINE_VERSION = 1;

const NOTICE =
	"Paired comparison of the supplied benchmark inputs only; it never claims real savings, model quality or live Pi behavior.";
const SIMULATED_NOTICE =
	"Simulated inputs: fixture comparison only, not real measurements; no rollout recommendation is made.";

const HELP = `Usage: bin/context-audit compare [--json] [--help] [flags] <benchmark.json>

  Offline, deterministic paired comparison of one fixed task set across the 120k, 40k and 32k
  compaction thresholds (requirement 29 of specs/areas/context-budget.md). Reads only the named
  JSON input; writes nothing, uses no clock, network, model or subprocess.

Flags:
  --json                      one JSON document on stdout instead of the text report
  --max-quality-drop N        allowed drop in mean quality vs 120k (default 0)
  --max-recall-drop N         allowed drop in recall hit rate vs 120k (default 0)
  --max-cost-increase-usd N   allowed increase in logged USD vs 120k (default 0)
  --help                      this help

Input (schema "context-compare.v1"):
  taskSet (string), simulated (boolean, required), arms.120k/40k/32k, provider/model, quota
  quota.limitUsd and per-task quality (0..1), recall {hits,total}, drift {alerts} and baseline
  (a bin/context-audit baseline --json report). All three arms must hold the same task ids with
  the same provider/model, complete baseline reports and known logged cost; anything less fails
  closed with exit 2 and no report.

Checks per arm against 120k:
  quality, recall, cost (logged USD), quota (separate, never added to cost), drift, compaction
  (repeated identical summaries count as a futile compaction loop).

Exit: 0 canary-40k or rollout-32k recommended; 1 keep-120k or none (simulated); 2 invalid,
missing, corrupt or incomparable input. No rollout recommendation is ever made from simulated
inputs, and this tool never claims real savings.`;

function fail(message) {
	process.stderr.write(`${TOOL}: ${message}\n`);
	process.exit(2);
}

function parseNumberFlag(value, flag) {
	if (typeof value !== "string" || value.trim() === "") fail(`${flag} needs a finite non-negative number`);
	const n = Number(value);
	if (!Number.isFinite(n) || n < 0) fail(`${flag} needs a finite non-negative number, got '${value}'`);
	return n;
}

function parseArgs(argv) {
	const opts = {
		json: false,
		maxQualityDrop: 0,
		maxRecallDrop: 0,
		maxCostIncreaseUsd: 0,
		files: [],
	};
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--json") {
			opts.json = true;
		} else if (arg === "--help" || arg === "-h") {
			process.stdout.write(`${HELP}\n`);
			process.exit(0);
		} else if (arg === "--max-quality-drop") {
			opts.maxQualityDrop = parseNumberFlag(argv[++i], "--max-quality-drop");
		} else if (arg.startsWith("--max-quality-drop=")) {
			opts.maxQualityDrop = parseNumberFlag(arg.slice("--max-quality-drop=".length), "--max-quality-drop");
		} else if (arg === "--max-recall-drop") {
			opts.maxRecallDrop = parseNumberFlag(argv[++i], "--max-recall-drop");
		} else if (arg.startsWith("--max-recall-drop=")) {
			opts.maxRecallDrop = parseNumberFlag(arg.slice("--max-recall-drop=".length), "--max-recall-drop");
		} else if (arg === "--max-cost-increase-usd") {
			opts.maxCostIncreaseUsd = parseNumberFlag(argv[++i], "--max-cost-increase-usd");
		} else if (arg.startsWith("--max-cost-increase-usd=")) {
			opts.maxCostIncreaseUsd = parseNumberFlag(
				arg.slice("--max-cost-increase-usd=".length),
				"--max-cost-increase-usd",
			);
		} else if (arg === "--") {
			opts.files.push(...argv.slice(i + 1));
			break;
		} else if (arg.startsWith("-")) {
			fail(`unknown option: ${arg} (try --help)`);
		} else {
			opts.files.push(arg);
		}
	}
	if (opts.files.length !== 1) {
		fail(`needs exactly one benchmark input JSON path, got ${opts.files.length} (try --help)`);
	}
	return opts;
}

function isObject(value) {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isFiniteNonNegative(value) {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isNonNegativeInteger(value) {
	return Number.isInteger(value) && value >= 0;
}

function nonEmptyString(value) {
	return typeof value === "string" && value.trim() !== "" ? value : null;
}

/** round6 — deterministic six-decimal rounding; -0 becomes 0 so output stays byte-stable. */
function round6(value) {
	const rounded = Math.round(value * 1e6) / 1e6;
	return Object.is(rounded, -0) ? 0 : rounded;
}

/** validateBaseline — accept only the shape `bin/context-audit baseline --json` actually prints. */
function validateBaseline(report, where) {
	if (!isObject(report)) throw new Error(`${where}: missing or invalid context-baseline report`);
	if (report.tool !== BASELINE_TOOL) {
		throw new Error(
			`${where}: not a ${BASELINE_TOOL} report (tool=${JSON.stringify(report.tool ?? null)}, expected "${BASELINE_TOOL}")`,
		);
	}
	if (report.version !== BASELINE_VERSION) {
		throw new Error(
			`${where}: unsupported baseline version ${JSON.stringify(report.version ?? null)} (expected ${BASELINE_VERSION})`,
		);
	}
	if (!isObject(report.records) || !isNonNegativeInteger(report.records.malformedLines)) {
		throw new Error(`${where}: baseline records.malformedLines is missing or not a non-negative integer`);
	}
	if (report.records.malformedLines > 0) {
		throw new Error(
			`${where}: corrupt measurement — baseline counted ${report.records.malformedLines} malformed line(s)`,
		);
	}
	const tokens = isObject(report.tokens) && isObject(report.tokens.actual) ? report.tokens.actual : null;
	if (!tokens) throw new Error(`${where}: baseline tokens.actual is missing`);
	const components = ["input", "cacheRead", "cacheWrite", "output", "total"];
	for (const key of components) {
		if (!isFiniteNonNegative(tokens[key])) {
			throw new Error(`${where}: baseline tokens.actual.${key} must be a finite non-negative number`);
		}
	}
	if (!isObject(report.cost)) throw new Error(`${where}: baseline cost is missing`);
	if (!isFiniteNonNegative(report.cost.loggedUsd)) {
		throw new Error(`${where}: baseline cost.loggedUsd must be a finite non-negative number`);
	}
	if (!isNonNegativeInteger(report.cost.costUnknownEntries ?? report.cost.unknownEntries)) {
		throw new Error(`${where}: baseline cost unknown entry count is missing or invalid`);
	}
	const unknownCost = report.cost.costUnknownEntries ?? report.cost.unknownEntries;
	if (!isObject(report.compactions)) throw new Error(`${where}: baseline compactions is missing`);
	if (!isNonNegativeInteger(report.compactions.count)) {
		throw new Error(`${where}: baseline compactions.count must be a non-negative integer`);
	}
	if (!isFiniteNonNegative(report.compactions.summaryChars)) {
		throw new Error(`${where}: baseline compactions.summaryChars must be a finite non-negative number`);
	}
	if (!Array.isArray(report.compactions.repeated)) {
		throw new Error(`${where}: baseline compactions.repeated must be an array`);
	}
	for (const [i, group] of report.compactions.repeated.entries()) {
		if (!isObject(group) || !Number.isInteger(group.count) || group.count < 2) {
			throw new Error(`${where}: baseline compactions.repeated[${i}].count must be an integer >= 2`);
		}
		if (!isFiniteNonNegative(group.summaryChars)) {
			throw new Error(
				`${where}: baseline compactions.repeated[${i}].summaryChars must be a finite non-negative number`,
			);
		}
	}
	const rawCalls = isObject(report.tools) ? report.tools.calls : undefined;
	if (rawCalls !== undefined && !isFiniteNonNegative(rawCalls)) {
		throw new Error(`${where}: baseline tools.calls must be a finite non-negative number`);
	}
	const rawAfter = isObject(report.compactions.contextAfter) ? report.compactions.contextAfter : null;
	if (rawAfter !== null) {
		if (!isNonNegativeInteger(rawAfter.samples)) {
			throw new Error(`${where}: baseline compactions.contextAfter.samples must be a non-negative integer`);
		}
		if (!isFiniteNonNegative(rawAfter.totalTokens)) {
			throw new Error(`${where}: baseline compactions.contextAfter.totalTokens must be a finite non-negative number`);
		}
		for (const key of ["maxTokens", "lastTokens"]) {
			if (rawAfter[key] !== null && rawAfter[key] !== undefined && !isFiniteNonNegative(rawAfter[key])) {
				throw new Error(`${where}: baseline compactions.contextAfter.${key} must be null or a finite non-negative number`);
			}
		}
	}
	const rawRetrieval = isObject(report.retrieval) ? report.retrieval : null;
	if (rawRetrieval !== null) {
		for (const key of ["duplicateCalls", "reRetrievedAfterCompaction"]) {
			if (!isNonNegativeInteger(rawRetrieval[key])) {
				throw new Error(`${where}: baseline retrieval.${key} must be a non-negative integer`);
			}
		}
	}
	return {
		tokens: {
			input: tokens.input,
			cacheRead: tokens.cacheRead,
			cacheWrite: tokens.cacheWrite,
			output: tokens.output,
			total: tokens.total,
		},
		costUsd: report.cost.loggedUsd,
		costUnknownEntries: unknownCost,
		calls: rawCalls ?? 0,
		contextAfter: {
			samples: rawAfter ? rawAfter.samples : 0,
			totalTokens: rawAfter ? rawAfter.totalTokens : 0,
			maxTokens: rawAfter && rawAfter.maxTokens !== undefined ? rawAfter.maxTokens : null,
			lastTokens: rawAfter && rawAfter.lastTokens !== undefined ? rawAfter.lastTokens : null,
		},
		retrieval: {
			duplicateCalls: rawRetrieval ? rawRetrieval.duplicateCalls : 0,
			reRetrievedAfterCompaction: rawRetrieval ? rawRetrieval.reRetrievedAfterCompaction : 0,
		},
		compactions: {
			count: report.compactions.count,
			summaryChars: report.compactions.summaryChars,
			repeatedGroups: report.compactions.repeated.length,
			repeatedEvents: report.compactions.repeated.reduce((sum, group) => sum + group.count, 0),
		},
	};
}

function loadInput(file) {
	let raw;
	try {
		raw = readFileSync(file, "utf8");
	} catch (err) {
		throw new Error(`cannot read ${file}: ${err.code || err.message}`);
	}
	let doc;
	try {
		doc = JSON.parse(raw);
	} catch (err) {
		throw new Error(`corrupt input ${file}: ${err.message}`);
	}
	if (!isObject(doc)) throw new Error("corrupt input: expected one JSON object at the top level");
	return doc;
}

/** validateQuota — a separate field; it is never added to logged cost anywhere in this tool. */
function validateQuota(doc) {
	if (!isObject(doc.quota)) throw new Error("missing data: quota { limitUsd } is required (costs vs quota)");
	if (!isFiniteNonNegative(doc.quota.limitUsd)) {
		throw new Error("missing data: quota.limitUsd must be a finite non-negative number");
	}
	return { limitUsd: doc.quota.limitUsd };
}

function validateTasks(doc, armName) {
	const arm = doc.arms[armName];
	if (!isObject(arm)) throw new Error(`missing data: arm ${armName} is missing or not an object`);
	if (arm.taskSet !== undefined && arm.taskSet !== doc.taskSet) {
		throw new Error(
			`insufficient data: task set mismatch — arm ${armName} declares ${JSON.stringify(arm.taskSet)}, expected ${JSON.stringify(doc.taskSet)}`,
		);
	}
	if (!Array.isArray(arm.tasks)) throw new Error(`missing data: arm ${armName} has no tasks array`);
	if (arm.tasks.length === 0) throw new Error(`insufficient data: arm ${armName} has an empty task set`);

	const armProvider = arm.provider === undefined ? nonEmptyString(doc.provider) : nonEmptyString(arm.provider);
	const armModel = arm.model === undefined ? nonEmptyString(doc.model) : nonEmptyString(arm.model);
	if (arm.provider !== undefined && armProvider === null) {
		throw new Error(`missing data: arms.${armName}.provider must be a non-empty string`);
	}
	if (arm.model !== undefined && armModel === null) {
		throw new Error(`missing data: arms.${armName}.model must be a non-empty string`);
	}

	const seen = new Set();
	const tasks = [];
	for (const [i, task] of arm.tasks.entries()) {
		const at = `arms.${armName}.tasks[${i}]`;
		if (!isObject(task)) throw new Error(`${at}: task must be an object`);
		const taskId = nonEmptyString(task.taskId);
		if (taskId === null) throw new Error(`${at}: taskId must be a non-empty string`);
		if (seen.has(taskId)) throw new Error(`insufficient data: duplicate taskId ${taskId} in arm ${armName}`);
		seen.add(taskId);

		if (typeof task.quality !== "number" || !Number.isFinite(task.quality) || task.quality < 0 || task.quality > 1) {
			throw new Error(`missing data: arms.${armName} task ${taskId} quality must be a number in [0, 1]`);
		}
		if (!isObject(task.recall)) {
			throw new Error(`missing data: arms.${armName} task ${taskId} recall { hits, total } is required`);
		}
		if (!isNonNegativeInteger(task.recall.hits) || !isNonNegativeInteger(task.recall.total) || task.recall.total <= 0) {
			throw new Error(
				`missing data: arms.${armName} task ${taskId} recall needs integer hits >= 0 and total > 0`,
			);
		}
		if (task.recall.hits > task.recall.total) {
			throw new Error(`corrupt input: arms.${armName} task ${taskId} recall hits exceed total`);
		}
		if (!isObject(task.drift) || !isNonNegativeInteger(task.drift.alerts)) {
			throw new Error(`missing data: arms.${armName} task ${taskId} drift.alerts must be a non-negative integer`);
		}

		const baseline = validateBaseline(task.baseline, `arms.${armName} task ${taskId} baseline`);

		const taskProvider = task.provider === undefined ? armProvider : nonEmptyString(task.provider);
		const taskModel = task.model === undefined ? armModel : nonEmptyString(task.model);
		if (taskProvider === null || taskModel === null) {
			throw new Error(`missing data: arms.${armName} task ${taskId} has no provider/model`);
		}

		tasks.push({
			taskId,
			quality: task.quality,
			recall: { hits: task.recall.hits, total: task.recall.total },
			driftAlerts: task.drift.alerts,
			provider: taskProvider,
			model: taskModel,
			baseline,
		});
	}
	return tasks;
}

function checkProviders(byArm) {
	const seen = new Map();
	for (const armName of ARMS) {
		for (const task of byArm[armName]) {
			const key = `${task.provider}/${task.model}`;
			if (!seen.has(key)) seen.set(key, `arms.${armName} task ${task.taskId}`);
		}
	}
	if (seen.size > 1) {
		const detail = [...seen.entries()]
			.sort(([a], [b]) => a.localeCompare(b))
			.map(([key, where]) => `${key} (${where})`)
			.join(", ");
		throw new Error(`incomparable providers: the task set must use one provider/model, found ${detail}`);
	}
	const [key] = [...seen.keys()];
	const slash = key.indexOf("/");
	return { provider: key.slice(0, slash), model: key.slice(slash + 1), key };
}

function checkPairing(byArm) {
	const baseIds = byArm[BASELINE_ARM].map((task) => task.taskId).sort();
	const baseSet = new Set(baseIds);
	for (const armName of ARMS) {
		if (armName === BASELINE_ARM) continue;
		const ids = byArm[armName].map((task) => task.taskId).sort();
		const set = new Set(ids);
		const missing = baseIds.filter((id) => !set.has(id));
		const extra = ids.filter((id) => !baseSet.has(id));
		if (missing.length > 0 || extra.length > 0) {
			const parts = [];
			if (missing.length > 0) parts.push(`missing ${missing.join(", ")}`);
			if (extra.length > 0) parts.push(`extra ${extra.join(", ")}`);
			throw new Error(
				`insufficient data: task sets do not match — arm ${armName} ${parts.join("; ")} versus ${BASELINE_ARM}`,
			);
		}
	}
	const baseRecallTotals = new Map(byArm[BASELINE_ARM].map((task) => [task.taskId, task.recall.total]));
	for (const armName of ARMS) {
		if (armName === BASELINE_ARM) continue;
		for (const task of byArm[armName]) {
			const baseTotal = baseRecallTotals.get(task.taskId);
			if (task.recall.total !== baseTotal) {
				throw new Error(
					`insufficient data: recall total for task ${task.taskId} differs between ${BASELINE_ARM} (${baseTotal}) and ${armName} (${task.recall.total}); not a paired comparison`,
				);
			}
		}
	}
	return baseIds;
}

function summarizeArm(armName, tasks) {
	const sorted = [...tasks].sort((a, b) => a.taskId.localeCompare(b.taskId));
	const qualitySum = sorted.reduce((sum, task) => sum + task.quality, 0);
	const qualities = sorted.map((task) => task.quality);
	const recallHits = sorted.reduce((sum, task) => sum + task.recall.hits, 0);
	const recallTotal = sorted.reduce((sum, task) => sum + task.recall.total, 0);
	const tokens = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0 };
	let costUsd = 0;
	let costUnknownEntries = 0;
	let driftAlerts = 0;
	let totalCalls = 0;
	let reRetrieved = 0;
	const after = { samples: 0, totalTokens: 0, maxTokens: null };
	const success = {
		tasks: 0,
		costUsd: 0,
		calls: 0,
		tokens: { input: 0, cacheRead: 0, cacheWrite: 0 },
		after: { samples: 0, totalTokens: 0, maxTokens: null },
		reRetrieved: 0,
	};
	const compaction = { count: 0, summaryChars: 0, repeatedGroups: 0, repeatedEvents: 0 };
	for (const task of sorted) {
		const b = task.baseline;
		tokens.input += b.tokens.input;
		tokens.cacheRead += b.tokens.cacheRead;
		tokens.cacheWrite += b.tokens.cacheWrite;
		tokens.output += b.tokens.output;
		tokens.total += b.tokens.total;
		costUsd += b.costUsd;
		costUnknownEntries += b.costUnknownEntries;
		driftAlerts += task.driftAlerts;
		totalCalls += b.calls;
		reRetrieved += b.retrieval.reRetrievedAfterCompaction;
		after.samples += b.contextAfter.samples;
		after.totalTokens += b.contextAfter.totalTokens;
		if (b.contextAfter.maxTokens !== null) {
			after.maxTokens = after.maxTokens === null ? b.contextAfter.maxTokens : Math.max(after.maxTokens, b.contextAfter.maxTokens);
		}
		if (task.quality === 1) {
			success.tasks++;
			success.costUsd += b.costUsd;
			success.calls += b.calls;
			success.tokens.input += b.tokens.input;
			success.tokens.cacheRead += b.tokens.cacheRead;
			success.tokens.cacheWrite += b.tokens.cacheWrite;
			success.after.samples += b.contextAfter.samples;
			success.after.totalTokens += b.contextAfter.totalTokens;
			if (b.contextAfter.maxTokens !== null) {
				success.after.maxTokens =
					success.after.maxTokens === null
						? b.contextAfter.maxTokens
						: Math.max(success.after.maxTokens, b.contextAfter.maxTokens);
			}
			success.reRetrieved += b.retrieval.reRetrievedAfterCompaction;
		}
		compaction.count += b.compactions.count;
		compaction.summaryChars += b.compactions.summaryChars;
		compaction.repeatedGroups += b.compactions.repeatedGroups;
		compaction.repeatedEvents += b.compactions.repeatedEvents;
	}
	const cacheBase = tokens.input + tokens.cacheRead;
	const successCacheBase = success.tokens.input + success.tokens.cacheRead;
	return {
		arm: armName,
		tasks: sorted.length,
		quality: {
			mean: round6(qualitySum / sorted.length),
			min: round6(Math.min(...qualities)),
			max: round6(Math.max(...qualities)),
		},
		recall: {
			hits: recallHits,
			total: recallTotal,
			rate: round6(recallHits / recallTotal),
		},
		tokens: {
			input: tokens.input,
			cacheRead: tokens.cacheRead,
			cacheWrite: tokens.cacheWrite,
			output: tokens.output,
			total: tokens.total,
		},
		cache: {
			readShare: cacheBase > 0 ? round6(tokens.cacheRead / cacheBase) : null,
			writeShare: cacheBase > 0 ? round6(tokens.cacheWrite / cacheBase) : null,
		},
		cost: {
			loggedUsd: round6(costUsd),
			costUnknownEntries,
		},
		calls: {
			total: totalCalls,
			perSuccessfulTask: success.tasks > 0 ? round6(success.calls / success.tasks) : null,
		},
		contextAfterCompaction: {
			samples: after.samples,
			meanTokens: after.samples > 0 ? round6(after.totalTokens / after.samples) : null,
			maxTokens: after.maxTokens,
		},
		retrieval: { reRetrievedAfterCompaction: reRetrieved },
		perSuccessfulTask: {
			tasks: success.tasks,
			costLoggedUsd: round6(success.costUsd),
			costPerTask: success.tasks > 0 ? round6(success.costUsd / success.tasks) : null,
			calls: success.calls,
			callsPerTask: success.tasks > 0 ? round6(success.calls / success.tasks) : null,
			cache: {
				readTokens: success.tokens.cacheRead,
				writeTokens: success.tokens.cacheWrite,
				readShare: successCacheBase > 0 ? round6(success.tokens.cacheRead / successCacheBase) : null,
			},
			contextAfterCompaction: {
				samples: success.after.samples,
				meanTokens: success.after.samples > 0 ? round6(success.after.totalTokens / success.after.samples) : null,
				maxTokens: success.after.maxTokens,
			},
			reRetrievedAfterCompaction: success.reRetrieved,
		},
		drift: { alerts: driftAlerts },
		compaction: {
			count: compaction.count,
			summaryChars: compaction.summaryChars,
			repeatedGroups: compaction.repeatedGroups,
			repeatedEvents: compaction.repeatedEvents,
		},
	};
}

function compareArm(base, arm, opts) {
	const regressions = [];
	const qualityDelta = round6(arm.quality.mean - base.quality.mean);
	const qualityStatus = base.quality.mean - arm.quality.mean > opts.maxQualityDrop ? "regression" : "ok";
	if (qualityStatus === "regression") regressions.push("quality-drop");

	const recallDelta = round6(arm.recall.rate - base.recall.rate);
	const recallStatus = base.recall.rate - arm.recall.rate > opts.maxRecallDrop ? "regression" : "ok";
	if (recallStatus === "regression") regressions.push("recall-drop");

	const costDelta = round6(arm.cost.loggedUsd - base.cost.loggedUsd);
	const costStatus = arm.cost.loggedUsd - base.cost.loggedUsd > opts.maxCostIncreaseUsd ? "regression" : "ok";
	if (costStatus === "regression") regressions.push("cost-increase");

	const quotaStatus = arm.cost.loggedUsd > opts.quotaLimitUsd ? "over" : "ok";
	if (quotaStatus === "over") regressions.push("over-quota");

	const driftDelta = arm.drift.alerts - base.drift.alerts;
	const driftStatus = driftDelta > 0 ? "regression" : "ok";
	if (driftStatus === "regression") regressions.push("drift-increase");

	const compactionStatus = arm.compaction.repeatedEvents > 0 ? "regression" : "ok";
	if (compactionStatus === "regression") regressions.push("compaction-loop");

	regressions.sort();

	return {
		delta: {
			arm: arm.arm,
			comparedTo: base.arm,
			qualityMean: qualityDelta,
			recallRate: recallDelta,
			costLoggedUsd: costDelta,
			tokensTotal: arm.tokens.total - base.tokens.total,
			cacheReadShare:
				base.cache.readShare === null || arm.cache.readShare === null
					? null
					: round6(arm.cache.readShare - base.cache.readShare),
			driftAlerts: driftDelta,
			compactions: arm.compaction.count - base.compaction.count,
			compactionSummaryChars: arm.compaction.summaryChars - base.compaction.summaryChars,
		},
		checks: {
			quality: {
				status: qualityStatus,
				baseMean: base.quality.mean,
				armMean: arm.quality.mean,
				delta: qualityDelta,
				allowedDrop: opts.maxQualityDrop,
			},
			recall: {
				status: recallStatus,
				baseRate: base.recall.rate,
				armRate: arm.recall.rate,
				delta: recallDelta,
				allowedDrop: opts.maxRecallDrop,
			},
			cost: {
				status: costStatus,
				baseUsd: base.cost.loggedUsd,
				armUsd: arm.cost.loggedUsd,
				deltaUsd: costDelta,
				allowedIncreaseUsd: opts.maxCostIncreaseUsd,
			},
			quota: {
				status: quotaStatus,
				limitUsd: opts.quotaLimitUsd,
				armUsd: arm.cost.loggedUsd,
				withinQuota: quotaStatus === "ok",
			},
			drift: {
				status: driftStatus,
				baseAlerts: base.drift.alerts,
				armAlerts: arm.drift.alerts,
				delta: driftDelta,
			},
			compaction: {
				status: compactionStatus,
				repeatedGroups: arm.compaction.repeatedGroups,
				repeatedEvents: arm.compaction.repeatedEvents,
				summaryChars: arm.compaction.summaryChars,
			},
		},
		regressions,
	};
}

function buildReport(doc, opts, inputFile) {
	if (doc.schema !== SCHEMA) {
		throw new Error(
			`unsupported schema: expected ${JSON.stringify(SCHEMA)}, got ${JSON.stringify(doc.schema ?? null)}`,
		);
	}
	const taskSet = nonEmptyString(doc.taskSet);
	if (taskSet === null) throw new Error("missing data: taskSet must be a non-empty string");
	if (typeof doc.simulated !== "boolean") {
		throw new Error("missing data: simulated must be true or false (simulated inputs never recommend a rollout)");
	}
	if (!isObject(doc.arms)) throw new Error("missing data: arms { 120k, 40k, 32k } is required");

	const armNames = Object.keys(doc.arms).sort();
	const missingArms = ARMS.filter((name) => !armNames.includes(name));
	if (missingArms.length > 0) {
		throw new Error(`insufficient data: missing arm(s) ${missingArms.join(", ")} (need 120k, 40k and 32k)`);
	}
	const unknownArms = armNames.filter((name) => !ARMS.includes(name));
	if (unknownArms.length > 0) {
		throw new Error(`unknown arm(s) ${unknownArms.join(", ")} (expected 120k, 40k and 32k)`);
	}

	const quota = validateQuota(doc);
	const byArm = {};
	for (const armName of ARMS) byArm[armName] = validateTasks(doc, armName);

	const identity = checkProviders(byArm);
	const taskIds = checkPairing(byArm);

	for (const armName of ARMS) {
		for (const task of byArm[armName]) {
			if (task.baseline.costUnknownEntries > 0) {
				throw new Error(
					`insufficient data: arms.${armName} task ${task.taskId} baseline has ${task.baseline.costUnknownEntries} cost-unknown entry(ies); logged USD cannot be compared without estimates`,
				);
			}
		}
	}

	const arms = {};
	for (const armName of ARMS) arms[armName] = summarizeArm(armName, byArm[armName]);

	const base = arms[BASELINE_ARM];
	if (base.compaction.repeatedEvents > 0) {
		throw new Error(
			`insufficient data: baseline arm ${BASELINE_ARM} has ${base.compaction.repeatedEvents} repeated identical compaction summary event(s); not a clean baseline`,
		);
	}

	const checkOpts = {
		maxQualityDrop: opts.maxQualityDrop,
		maxRecallDrop: opts.maxRecallDrop,
		maxCostIncreaseUsd: opts.maxCostIncreaseUsd,
		quotaLimitUsd: quota.limitUsd,
	};
	const deltas = {};
	const checks = {};
	const regressions = {};
	for (const armName of ARMS) {
		if (armName === BASELINE_ARM) continue;
		const compared = compareArm(base, arms[armName], checkOpts);
		deltas[armName] = compared.delta;
		checks[armName] = compared.checks;
		regressions[armName] = compared.regressions;
	}

	let verdict;
	if (doc.simulated) {
		verdict = {
			action: "none",
			rolloutEligible: false,
			simulated: true,
			reason: "simulated inputs never justify a rollout; run the same fixed task set on real measurements first",
			regressions,
		};
	} else if (regressions["40k"].length > 0) {
		verdict = {
			action: "keep-120k",
			rolloutEligible: false,
			simulated: false,
			reason: `40k shows regression(s) vs 120k: ${regressions["40k"].join(", ")}; keep the 120k threshold`,
			regressions,
		};
	} else if (regressions["32k"].length > 0) {
		verdict = {
			action: "canary-40k",
			rolloutEligible: true,
			simulated: false,
			reason: `40k shows no regression vs 120k; 32k shows regression(s): ${regressions["32k"].join(", ")}; canary 40k first`,
			regressions,
		};
	} else {
		verdict = {
			action: "rollout-32k",
			rolloutEligible: true,
			simulated: false,
			reason: "40k and 32k both show no regression vs 120k; canary 40k first, then 32k",
			regressions,
		};
	}

	return {
		tool: TOOL,
		version: VERSION,
		input: inputFile,
		notice: NOTICE,
		taskSet,
		simulated: doc.simulated,
		provider: identity.provider,
		model: identity.model,
		baselineArm: BASELINE_ARM,
		taskIds,
		arms,
		deltas,
		checks,
		quota: {
			limitUsd: quota.limitUsd,
			note: "subscription quota is reported separately and is never added to logged cost",
			byArm: Object.fromEntries(
				ARMS.map((armName) => [
					armName,
					{
						loggedUsd: arms[armName].cost.loggedUsd,
						withinQuota: arms[armName].cost.loggedUsd <= quota.limitUsd,
						headroomUsd: round6(quota.limitUsd - arms[armName].cost.loggedUsd),
					},
				]),
			),
		},
		verdict,
	};
}

function fmt(value) {
	return value === null ? "n/a" : String(value);
}

function formatText(report) {
	const lines = [];
	lines.push(
		`${TOOL}: taskSet=${report.taskSet} simulated=${report.simulated} provider=${report.provider} model=${report.model} tasks=${report.taskIds.length}`,
	);
	if (report.simulated) lines.push(SIMULATED_NOTICE);
	lines.push("arms:");
	for (const armName of ARMS) {
		const arm = report.arms[armName];
		lines.push(
			`  arm ${armName}: quality=${arm.quality.mean.toFixed(6)} recall=${arm.recall.hits}/${arm.recall.total}=${arm.recall.rate.toFixed(6)} ` +
				`tokens(input=${arm.tokens.input} cacheRead=${arm.tokens.cacheRead} cacheWrite=${arm.tokens.cacheWrite} output=${arm.tokens.output} total=${arm.tokens.total}) ` +
				`cacheReadShare=${fmt(arm.cache.readShare)} costLoggedUsd=${arm.cost.loggedUsd.toFixed(6)} driftAlerts=${arm.drift.alerts} ` +
				`compactions=${arm.compaction.count} summaryChars=${arm.compaction.summaryChars} repeatedGroups=${arm.compaction.repeatedGroups} repeatedEvents=${arm.compaction.repeatedEvents}`,
		);
		const per = arm.perSuccessfulTask;
		lines.push(
			`  arm ${armName} perSuccessfulTask: tasks=${per.tasks} costLoggedUsd=${per.costLoggedUsd.toFixed(6)} ` +
				`costPerTask=${fmt(per.costPerTask)} calls=${per.calls} callsPerTask=${fmt(per.callsPerTask)} ` +
				`cacheReadShare=${fmt(per.cache.readShare)} cacheWriteTokens=${per.cache.writeTokens} ` +
				`contextAfterMean=${fmt(per.contextAfterCompaction.meanTokens)} contextAfterMax=${fmt(per.contextAfterCompaction.maxTokens)} ` +
				`reRetrieved=${per.reRetrievedAfterCompaction}`,
		);
	}
	lines.push(`deltas vs ${report.baselineArm}:`);
	for (const armName of ["40k", "32k"]) {
		const d = report.deltas[armName];
		lines.push(
			`  ${armName}: qualityMean=${d.qualityMean} recallRate=${d.recallRate} tokensTotal=${d.tokensTotal} costLoggedUsd=${d.costLoggedUsd} ` +
				`cacheReadShare=${fmt(d.cacheReadShare)} driftAlerts=${d.driftAlerts} compactions=${d.compactions} compactionSummaryChars=${d.compactionSummaryChars}`,
		);
	}
	lines.push("checks:");
	for (const armName of ["40k", "32k"]) {
		const c = report.checks[armName];
		lines.push(
			`  ${armName}: quality=${c.quality.status} recall=${c.recall.status} cost=${c.cost.status} quota=${c.quota.status} drift=${c.drift.status} compaction=${c.compaction.status}`,
		);
	}
	const quotaParts = ARMS.map(
		(armName) => `${armName}=${report.quota.byArm[armName].loggedUsd.toFixed(6)}(${report.quota.byArm[armName].withinQuota ? "ok" : "over"})`,
	).join(" ");
	lines.push(`quota: limitUsd=${report.quota.limitUsd.toFixed(6)} logged ${quotaParts} — separate from cost, never added`);
	lines.push(
		`verdict: ${report.verdict.action} (rolloutEligible=${report.verdict.rolloutEligible}) — ${report.verdict.reason}`,
	);
	lines.push(`note: ${report.notice}`);
	return lines.join("\n");
}

function main() {
	const opts = parseArgs(process.argv.slice(2));
	const inputFile = opts.files[0];
	let report;
	try {
		const doc = loadInput(inputFile);
		report = buildReport(doc, opts, inputFile);
	} catch (err) {
		fail(err && err.message ? err.message : String(err));
	}
	if (opts.json) process.stdout.write(`${JSON.stringify(report)}\n`);
	else process.stdout.write(`${formatText(report)}\n`);
	process.exit(report.verdict.action === "canary-40k" || report.verdict.action === "rollout-32k" ? 0 : 1);
}

main();
