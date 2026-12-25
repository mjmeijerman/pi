// Tests for bin/context-audit compare — the offline, deterministic paired quality and cost
// benchmark across the 120k / 40k / 32k compaction thresholds.
//
// Radar basis: blip 29 (Harness quality evaluation). Requirement 29 of
// specs/areas/context-budget.md: the same fixed task set runs on 120k, 40k-canary and 32k,
// quality and cost are compared, and only with no regression does the threshold move to 40k
// and then 32k. Every case runs the real bin/context-audit compare over synthetic fixture input,
// so the shipped comparison cannot drift unnoticed.

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CLI = join(ROOT, "bin/context-audit");
const BASELINE = join(ROOT, "bin/context-audit");
const tmp = mkdtempSync(join(tmpdir(), "context-compare-"));

let n = 0;

function writeFile(body) {
	const path = join(tmp, `input-${n++}.json`);
	writeFileSync(path, typeof body === "string" ? body : JSON.stringify(body, null, 2));
	return path;
}

function run(args) {
	return spawnSync(CLI, ["compare", ...args], { encoding: "utf8" });
}

function assertNoNaN(value, where = "report") {
	if (typeof value === "number") {
		assert.ok(Number.isFinite(value), `${where} must be finite, got ${value}`);
		return;
	}
	if (Array.isArray(value)) {
		value.forEach((item, i) => assertNoNaN(item, `${where}[${i}]`));
		return;
	}
	if (value && typeof value === "object") {
		for (const [key, item] of Object.entries(value)) assertNoNaN(item, `${where}.${key}`);
	}
}

/** baselineReport — a report shaped exactly like bin/context-audit baseline --json output. */
function baselineReport({
	input = 1000,
	cacheRead = 2000,
	cacheWrite = 100,
	output = 200,
	total = null,
	costUsd = 0.01,
	unknownEntries = 0,
	compactionCount = 0,
	summaryChars = 0,
	repeated = [],
	malformedLines = 0,
} = {}) {
	return {
		tool: "context-baseline",
		version: 1,
		files: [
			{
				path: "synthetic.jsonl",
				bytes: 10,
				records: 3,
				malformedLines: 0,
				duplicatesSkipped: 0,
				sessionHeader: true,
				sessionVersion: 3,
			},
		],
		records: { total: 3, byType: { session: 1 }, messagesByRole: {}, malformedLines, duplicatesSkipped: 0 },
		tokens: {
			actual: { input, cacheRead, cacheWrite, output, total: total === null ? input + cacheRead + cacheWrite + output : total },
			bySource: {},
		},
		cost: { loggedUsd: costUsd, loggedEntries: 1, unknownEntries, estimatedUsd: null, estimate: "not computed" },
		tools: {
			calls: 0,
			callArgChars: 0,
			results: 0,
			textChars: 0,
			imageChars: 0,
			otherChars: 0,
			totalChars: 0,
			firstResultChars: null,
			maxResultChars: 0,
			byName: {},
		},
		compactions: {
			count: compactionCount,
			summaryChars,
			reportedTokensBeforeEntries: 0,
			reportedTokensBeforeTotal: 0,
			repeated,
		},
		missing: {},
	};
}

function task(taskId, overrides = {}) {
	return {
		taskId,
		quality: 1,
		recall: { hits: 4, total: 4 },
		drift: { alerts: 0 },
		baseline: baselineReport(),
		...overrides,
	};
}

function benchmark(overrides = {}) {
	return {
		schema: "context-compare.v1",
		taskSet: "fixed-taskset-v1",
		simulated: false,
		provider: "deepseek",
		model: "deepseek-v4-flash",
		quota: { limitUsd: 5 },
		arms: {
			"120k": { tasks: [task("t1"), task("t2")] },
			"40k": { tasks: [task("t1"), task("t2")] },
			"32k": { tasks: [task("t1"), task("t2")] },
		},
		...overrides,
	};
}

function expectFail(doc, pattern) {
	const result = run(["--json", writeFile(doc)]);
	assert.equal(result.status, 2, `expected exit 2, got ${result.status}: ${result.stdout}${result.stderr}`);
	assert.equal(result.stdout, "", "a failed comparison prints no partial report");
	assert.match(result.stderr, /^context-compare: /);
	if (pattern) assert.match(result.stderr, pattern);
	return result;
}

describe("context-compare: baseline format and paired aggregates", () => {
	test("accepts a real bin/context-audit baseline --json report and compares the paired task set", () => {
		const session = join(tmp, "session.jsonl");
		const lines = [
			{ type: "session", id: "s1", version: 3, timestamp: "2026-12-23T10:00:00.000Z", cwd: "/project" },
			{
				type: "message",
				id: "a1",
				timestamp: "2026-12-23T10:00:01.000Z",
				message: {
					role: "assistant",
					content: [],
					provider: "deepseek",
					model: "deepseek-v4-flash",
					usage: { input: 500, cacheRead: 1000, cacheWrite: 100, output: 100, totalTokens: 1700, cost: { total: 0.02 } },
					stopReason: "stop",
					timestamp: 1,
				},
			},
			{
				type: "compaction",
				id: "c1",
				timestamp: "2026-12-23T10:00:02.000Z",
				summary: "synthetic summary",
				tokensBefore: 40000,
				usage: { input: 100, cacheRead: 200, cacheWrite: 0, output: 50, totalTokens: 350, cost: { total: 0.005 } },
			},
		];
		writeFileSync(session, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
		const measured = spawnSync(BASELINE, ["baseline", "--json", session], { encoding: "utf8" });
		assert.equal(measured.status, 0, measured.stderr);
		const report = JSON.parse(measured.stdout);
		assert.equal(report.tool, "context-baseline");

		const doc = benchmark();
		doc.arms["120k"].tasks[0].baseline = report;
		doc.arms["40k"].tasks[0].baseline = report;
		doc.arms["32k"].tasks[0].baseline = report;

		const result = run(["--json", writeFile(doc)]);
		assert.equal(result.status, 0, result.stderr);
		const out = JSON.parse(result.stdout);
		assertNoNaN(out);
		assert.equal(out.tool, "context-compare");
		assert.equal(out.arms["120k"].tokens.input, 500 + 100 + 1000);
		assert.equal(out.arms["120k"].tokens.cacheRead, 1000 + 200 + 2000);
		assert.equal(out.arms["120k"].cost.loggedUsd, 0.035);
		assert.equal(out.arms["120k"].compaction.count, 1);
		assert.equal(out.verdict.action, "rollout-32k");
	});

	test("clean 40k and 32k recommend 32k after the 40k canary, deterministically", () => {
		const path = writeFile(benchmark());
		const first = run(["--json", path]);
		const second = run(["--json", path]);
		assert.equal(first.status, 0, first.stderr);
		assert.equal(first.stdout, second.stdout, "same input must print the same bytes");
		const out = JSON.parse(first.stdout);
		assertNoNaN(out);
		assert.equal(out.verdict.action, "rollout-32k");
		assert.equal(out.verdict.rolloutEligible, true);
		assert.deepEqual(out.taskIds, ["t1", "t2"]);
		assert.deepEqual(Object.keys(out.arms), ["120k", "40k", "32k"]);
		assert.equal(out.arms["120k"].quality.mean, 1);
		assert.equal(out.arms["120k"].recall.rate, 1);
	});

	test("tokens and cache are summed per component and paired per task", () => {
		const doc = benchmark();
		doc.arms["120k"].tasks[0].baseline = baselineReport({ input: 100, cacheRead: 300, cacheWrite: 50, output: 10, total: 460 });
		doc.arms["120k"].tasks[1].baseline = baselineReport({ input: 100, cacheRead: 100, cacheWrite: 50, output: 10, total: 260 });
		doc.arms["40k"].tasks[0].baseline = baselineReport({ input: 80, cacheRead: 320, cacheWrite: 40, output: 10, total: 450 });
		doc.arms["40k"].tasks[1].baseline = baselineReport({ input: 80, cacheRead: 120, cacheWrite: 40, output: 10, total: 250 });
		doc.arms["32k"].tasks[0].baseline = baselineReport({ input: 80, cacheRead: 300, cacheWrite: 30, output: 10, total: 420 });
		doc.arms["32k"].tasks[1].baseline = baselineReport({ input: 80, cacheRead: 100, cacheWrite: 30, output: 10, total: 220 });

		const result = run(["--json", writeFile(doc)]);
		assert.equal(result.status, 0, result.stderr);
		const out = JSON.parse(result.stdout);
		assert.deepEqual(out.arms["120k"].tokens, { input: 200, cacheRead: 400, cacheWrite: 100, output: 20, total: 720 });
		assert.deepEqual(out.arms["40k"].tokens, { input: 160, cacheRead: 440, cacheWrite: 80, output: 20, total: 700 });
		assert.equal(out.arms["120k"].cache.readShare, 0.666667);
		assert.equal(out.arms["40k"].cache.readShare, 0.733333);
		assert.equal(out.deltas["40k"].tokensTotal, -20);
		assert.equal(out.deltas["40k"].cacheReadShare, 0.066666);
	});

	test("close enough numbers are rounded so float noise cannot change the bytes", () => {
		const doc = benchmark();
		for (const arm of ["120k", "40k", "32k"]) {
			doc.arms[arm].tasks[0].baseline = baselineReport({ costUsd: 0.1 });
			doc.arms[arm].tasks[1].baseline = baselineReport({ costUsd: 0.2 });
		}
		const result = run(["--json", writeFile(doc)]);
		assert.equal(result.status, 0, result.stderr);
		const out = JSON.parse(result.stdout);
		assert.equal(out.arms["120k"].cost.loggedUsd, 0.3);
		assert.equal(out.deltas["40k"].costLoggedUsd, 0);
	});
});

describe("context-compare: regressions and rollout order", () => {
	test("a 40k quality drop keeps 120k, even when 32k looks clean", () => {
		const doc = benchmark();
		doc.arms["40k"].tasks[0].quality = 0.5;
		const result = run(["--json", writeFile(doc)]);
		assert.equal(result.status, 1);
		const out = JSON.parse(result.stdout);
		assert.equal(out.verdict.action, "keep-120k");
		assert.equal(out.verdict.rolloutEligible, false);
		assert.deepEqual(out.verdict.regressions["40k"], ["quality-drop"]);
		assert.equal(out.checks["40k"].quality.status, "regression");
		assert.equal(out.deltas["40k"].qualityMean, -0.25);
	});

	test("a 32k recall drop allows only the 40k canary", () => {
		const doc = benchmark();
		doc.arms["32k"].tasks[0].recall = { hits: 2, total: 4 };
		doc.arms["32k"].tasks[1].recall = { hits: 2, total: 4 };
		const result = run(["--json", writeFile(doc)]);
		assert.equal(result.status, 0, "40k is clean, so the 40k canary is the recommended step");
		const out = JSON.parse(result.stdout);
		assert.equal(out.verdict.action, "canary-40k");
		assert.equal(out.verdict.rolloutEligible, true);
		assert.deepEqual(out.verdict.regressions["32k"], ["recall-drop"]);
		assert.match(out.verdict.reason, /32k shows regression/);
	});

	test("a cost increase is a regression and tolerance flags change the bar", () => {
		const doc = benchmark();
		doc.arms["40k"].tasks[0].baseline = baselineReport({ costUsd: 0.06 });
		const strict = run(["--json", writeFile(doc)]);
		assert.equal(strict.status, 1);
		assert.deepEqual(JSON.parse(strict.stdout).verdict.regressions["40k"], ["cost-increase"]);

		const relaxed = run(["--json", "--max-cost-increase-usd", "0.1", writeFile(doc)]);
		assert.equal(relaxed.status, 0, relaxed.stderr);
		assert.equal(JSON.parse(relaxed.stdout).verdict.action, "rollout-32k");

		doc.arms["40k"].tasks[0].quality = 0.95;
		const qualityStrict = run(["--json", writeFile(doc)]);
		assert.equal(JSON.parse(qualityStrict.stdout).checks["40k"].quality.status, "regression");
		const qualityRelaxed = run(["--json", "--max-quality-drop=0.1", "--max-cost-increase-usd=0.1", writeFile(doc)]);
		assert.equal(qualityRelaxed.status, 0, qualityRelaxed.stderr);
		assert.equal(JSON.parse(qualityRelaxed.stdout).checks["40k"].quality.status, "ok");

		doc.arms["32k"].tasks[0].recall = { hits: 3, total: 4 };
		const recallRelaxed = run(["--json", "--max-recall-drop=0.2", "--max-quality-drop=0.1", "--max-cost-increase-usd=0.1", writeFile(doc)]);
		assert.equal(recallRelaxed.status, 0, recallRelaxed.stderr);
		assert.equal(JSON.parse(recallRelaxed.stdout).checks["32k"].recall.status, "ok");
	});

	test("drift alerts above the 120k arm are a regression", () => {
		const doc = benchmark();
		doc.arms["32k"].tasks[0].drift = { alerts: 2 };
		const result = run(["--json", writeFile(doc)]);
		assert.equal(result.status, 0);
		const out = JSON.parse(result.stdout);
		assert.deepEqual(out.verdict.regressions["32k"], ["drift-increase"]);
		assert.equal(out.checks["32k"].drift.status, "regression");
		assert.equal(out.deltas["32k"].driftAlerts, 2);
	});

	test("repeated identical compaction summaries are a futile loop and block rollout", () => {
		const doc = benchmark();
		doc.arms["40k"].tasks[0].baseline = baselineReport({
			compactionCount: 4,
			summaryChars: 375580,
			repeated: [{ count: 4, summaryChars: 93895, spanSeconds: 37 }],
		});
		const result = run(["--json", writeFile(doc)]);
		assert.equal(result.status, 1);
		const out = JSON.parse(result.stdout);
		assert.deepEqual(out.verdict.regressions["40k"], ["compaction-loop"]);
		assert.equal(out.arms["40k"].compaction.repeatedEvents, 4);
		assert.equal(out.arms["40k"].compaction.repeatedGroups, 1);
		assert.equal(out.deltas["40k"].compactions, 4);
		assert.equal(out.checks["40k"].compaction.status, "regression");
	});

	test("a baseline arm with repeated summaries is refused as not a clean baseline", () => {
		const doc = benchmark();
		doc.arms["120k"].tasks[0].baseline = baselineReport({
			compactionCount: 2,
			repeated: [{ count: 2, summaryChars: 100, spanSeconds: 5 }],
		});
		expectFail(doc, /not a clean baseline/);
	});
});

describe("context-compare: cost vs quota stays separate", () => {
	test("quota is reported beside logged cost and never added to it", () => {
		const doc = benchmark();
		doc.arms["40k"].tasks[0].baseline = baselineReport({ costUsd: 0.5 });
		const loose = run(["--json", "--max-cost-increase-usd", "1", writeFile(doc)]);
		assert.equal(loose.status, 0, loose.stderr);
		const looseOut = JSON.parse(loose.stdout);

		doc.quota = { limitUsd: 0.2 };
		const tight = run(["--json", "--max-cost-increase-usd", "1", writeFile(doc)]);
		assert.equal(tight.status, 1);
		const tightOut = JSON.parse(tight.stdout);

		assert.equal(looseOut.arms["40k"].cost.loggedUsd, tightOut.arms["40k"].cost.loggedUsd);
		assert.equal(looseOut.deltas["40k"].costLoggedUsd, tightOut.deltas["40k"].costLoggedUsd);
		assert.equal(tightOut.quota.limitUsd, 0.2);
		assert.equal(tightOut.quota.byArm["120k"].loggedUsd, 0.02);
		assert.equal(tightOut.quota.byArm["120k"].withinQuota, true);
		assert.equal(tightOut.quota.byArm["40k"].withinQuota, false);
		assert.equal(tightOut.quota.byArm["40k"].headroomUsd, -0.31);
		assert.deepEqual(tightOut.verdict.regressions["40k"], ["over-quota"]);
		assert.equal(tightOut.arms["40k"].cost.loggedUsd, 0.51, "logged cost is the baseline sum, not limit plus cost");
		assert.equal(Object.prototype.hasOwnProperty.call(tightOut, "totalCostUsd"), false);
	});
});

describe("context-compare: simulated inputs never recommend a rollout", () => {
	test("a simulated clean comparison yields no action even when the numbers look perfect", () => {
		const doc = benchmark({ simulated: true });
		const result = run(["--json", writeFile(doc)]);
		assert.equal(result.status, 1);
		const out = JSON.parse(result.stdout);
		assert.equal(out.verdict.action, "none");
		assert.equal(out.verdict.rolloutEligible, false);
		assert.equal(out.verdict.simulated, true);
		assert.match(out.verdict.reason, /simulated inputs never justify a rollout/);
		assert.match(out.notice, /never claims real savings/);
	});

	test("text output names the simulated notice and the verdict", () => {
		const doc = benchmark({ simulated: true });
		const result = run([writeFile(doc)]);
		assert.equal(result.status, 1);
		assert.match(result.stdout, /Simulated inputs: fixture comparison only/);
		assert.match(result.stdout, /verdict: none \(rolloutEligible=false\)/);
		assert.match(result.stdout, /never claims real savings/);
	});
});

describe("context-compare: fail closed on missing, corrupt or incomparable input", () => {
	test("missing or unknown arms fail closed", () => {
		const no32 = benchmark();
		delete no32.arms["32k"];
		expectFail(no32, /missing arm\(s\) 32k/);

		const no120 = benchmark();
		delete no120.arms["120k"];
		expectFail(no120, /missing arm\(s\) 120k/);

		const extra = benchmark();
		extra.arms["64k"] = { tasks: [task("t1"), task("t2")] };
		expectFail(extra, /unknown arm\(s\) 64k/);

		const empty = benchmark();
		empty.arms["32k"].tasks = [];
		expectFail(empty, /empty task set/);
	});

	test("unpaired or duplicated task sets fail closed", () => {
		const missing = benchmark();
		missing.arms["32k"].tasks = [task("t1")];
		expectFail(missing, /task sets do not match.*missing t2/);

		const extra = benchmark();
		extra.arms["40k"].tasks = [task("t1"), task("t2"), task("t3")];
		expectFail(extra, /task sets do not match.*extra t3/);

		const duplicate = benchmark();
		duplicate.arms["40k"].tasks = [task("t1"), task("t1")];
		expectFail(duplicate, /duplicate taskId t1/);

		const recallShape = benchmark();
		recallShape.arms["32k"].tasks[0].recall = { hits: 5, total: 5 };
		expectFail(recallShape, /recall total for task t1 differs between 120k \(4\) and 32k \(5\)/);
	});

	test("missing quality, recall, drift and quota each fail closed with a name", () => {
		const noQuality = benchmark();
		delete noQuality.arms["32k"].tasks[0].quality;
		expectFail(noQuality, /quality must be a number/);

		const badQuality = benchmark();
		badQuality.arms["32k"].tasks[0].quality = 1.5;
		expectFail(badQuality, /quality must be a number in \[0, 1\]/);

		const noRecall = benchmark();
		delete noRecall.arms["40k"].tasks[0].recall;
		expectFail(noRecall, /recall \{ hits, total \} is required/);

		const badRecall = benchmark();
		badRecall.arms["40k"].tasks[0].recall = { hits: 5, total: 4 };
		expectFail(badRecall, /recall hits exceed total/);

		const zeroRecall = benchmark();
		zeroRecall.arms["40k"].tasks[0].recall = { hits: 0, total: 0 };
		expectFail(zeroRecall, /total > 0/);

		const noDrift = benchmark();
		delete noDrift.arms["40k"].tasks[0].drift;
		expectFail(noDrift, /drift\.alerts must be a non-negative integer/);

		const noQuota = benchmark();
		delete noQuota.quota;
		expectFail(noQuota, /quota \{ limitUsd \} is required/);

		const badQuota = benchmark();
		badQuota.quota = { limitUsd: -1 };
		expectFail(badQuota, /quota\.limitUsd must be a finite non-negative number/);
	});

	test("missing provider or model, and mixed providers, are incomparable", () => {
		const noProvider = benchmark();
		delete noProvider.provider;
		expectFail(noProvider, /has no provider\/model/);

		const armProvider = benchmark();
		armProvider.arms["40k"].provider = "openai";
		expectFail(armProvider, /incomparable providers/);

		const taskModel = benchmark();
		taskModel.arms["32k"].tasks[0].provider = "openai";
		taskModel.arms["32k"].tasks[0].model = "gpt-6.3-astra";
		const result = expectFail(taskModel, /incomparable providers/);
		assert.match(result.stderr, /openai\/gpt-6\.3-astra/);
		assert.match(result.stderr, /deepseek\/deepseek-v4-flash/);

		const sameAtArmLevel = benchmark();
		for (const arm of ["120k", "40k", "32k"]) {
			sameAtArmLevel.arms[arm].provider = "deepseek";
			sameAtArmLevel.arms[arm].model = "deepseek-v4-flash";
		}
		const accepted = run(["--json", writeFile(sameAtArmLevel)]);
		assert.equal(accepted.status, 0, accepted.stderr);
	});

	test("corrupt input files and unsupported schema fail closed", () => {
		expectFail("not json at all", /corrupt input/);
		expectFail([], /expected one JSON object/);
		expectFail(benchmark({ schema: "context-compare.v2" }), /unsupported schema/);
		const noSchema = benchmark();
		delete noSchema.schema;
		expectFail(noSchema, /unsupported schema/);
		expectFail(benchmark({ taskSet: "" }), /taskSet must be a non-empty string/);
		const noSimulated = benchmark();
		delete noSimulated.simulated;
		expectFail(noSimulated, /simulated must be true or false/);
		expectFail(benchmark({ simulated: "yes" }), /simulated must be true or false/);
	});

	test("a corrupt or incomplete baseline report fails closed and names the task", () => {
		const wrongTool = benchmark();
		wrongTool.arms["40k"].tasks[1].baseline.tool = "context-meter";
		expectFail(wrongTool, /arms\.40k task t2 baseline: not a context-baseline report/);

		const wrongVersion = benchmark();
		wrongVersion.arms["32k"].tasks[0].baseline.version = 2;
		expectFail(wrongVersion, /unsupported baseline version/);

		const missingBaseline = benchmark();
		delete missingBaseline.arms["32k"].tasks[0].baseline;
		expectFail(missingBaseline, /arms\.32k task t1 baseline: missing or invalid context-baseline report/);

		const malformed = benchmark();
		malformed.arms["40k"].tasks[0].baseline.records.malformedLines = 3;
		expectFail(malformed, /corrupt measurement — baseline counted 3 malformed line\(s\)/);

		const badTokens = benchmark();
		badTokens.arms["40k"].tasks[0].baseline.tokens.actual.cacheRead = "1000";
		expectFail(badTokens, /tokens\.actual\.cacheRead must be a finite non-negative number/);

		const badTotal = benchmark();
		badTotal.arms["40k"].tasks[0].baseline.tokens.actual.total = -5;
		expectFail(badTotal, /tokens\.actual\.total must be a finite non-negative number/);

		const badCost = benchmark();
		delete badCost.arms["40k"].tasks[0].baseline.cost.loggedUsd;
		expectFail(badCost, /cost\.loggedUsd must be a finite non-negative number/);

		const noCostUnknown = benchmark();
		delete noCostUnknown.arms["40k"].tasks[0].baseline.cost.unknownEntries;
		expectFail(noCostUnknown, /cost unknown entry count is missing or invalid/);

		const badCompactions = benchmark();
		badCompactions.arms["40k"].tasks[0].baseline.compactions.repeated = [{ count: 1, summaryChars: 5, spanSeconds: null }];
		expectFail(badCompactions, /repeated\[0\]\.count must be an integer >= 2/);

		const notArray = benchmark();
		notArray.arms["40k"].tasks[0].baseline.compactions.repeated = {};
		expectFail(notArray, /compactions\.repeated must be an array/);
	});

	test("unknown cost entries make cost incomparable and fail closed", () => {
		const doc = benchmark();
		doc.arms["40k"].tasks[0].baseline.cost.unknownEntries = 2;
		expectFail(doc, /arms\.40k task t1 baseline has 2 cost-unknown entry\(ies\)/);
	});

	test("bad flags and missing files fail closed", () => {
		const noFile = run([]);
		assert.equal(noFile.status, 2);
		assert.match(noFile.stderr, /needs exactly one benchmark input JSON path/);

		const twoFiles = run([writeFile(benchmark()), writeFile(benchmark())]);
		assert.equal(twoFiles.status, 2);

		const unknownOption = run(["--nope", writeFile(benchmark())]);
		assert.equal(unknownOption.status, 2);
		assert.match(unknownOption.stderr, /unknown option: --nope/);

		const badFlag = run(["--max-quality-drop", "-0.5", writeFile(benchmark())]);
		assert.equal(badFlag.status, 2);
		assert.match(badFlag.stderr, /--max-quality-drop needs a finite non-negative number/);
	});
});

describe("context-compare: output is metadata only", () => {
	test("extra fields never reach stdout, in text or JSON mode, and --help exits 0", () => {
		const doc = benchmark();
		doc.arms["40k"].tasks[0].secretMarker = "sk-MARKER-DO-NOT-PRINT";
		doc.arms["40k"].tasks[0].baseline.messageText = "content-MARKER-DO-NOT-PRINT";
		doc.note = "top-MARKER-DO-NOT-PRINT";
		const path = writeFile(doc);
		for (const args of [["--json", path], [path]]) {
			const result = run(args);
			assert.ok(result.status === 0 || result.status === 1, result.stderr);
			assert.equal(result.stdout.includes("MARKER"), false, "output must never echo input content");
			assert.equal(result.stderr.includes("MARKER"), false);
		}

		const help = run(["--help"]);
		assert.equal(help.status, 0);
		assert.match(help.stdout, /Usage: bin\/context-audit compare/);
		assert.match(help.stdout, /never claims real savings/);
	});

	test("text mode reports every arm, the quota line and the verdict", () => {
		const result = run([writeFile(benchmark())]);
		assert.equal(result.status, 0, result.stderr);
		assert.match(result.stdout, /arm 120k: quality=1\.000000 recall=8\/8=1\.000000/);
		assert.match(result.stdout, /arm 40k:/);
		assert.match(result.stdout, /arm 32k:/);
		assert.match(result.stdout, /deltas vs 120k:/);
		assert.match(result.stdout, /checks:/);
		assert.match(result.stdout, /quota: limitUsd=5\.000000/);
		assert.match(result.stdout, /separate from cost, never added/);
		assert.match(result.stdout, /verdict: rollout-32k \(rolloutEligible=true\)/);
	});
});

describe("context-audit compare: per-successful-task, cache, compaction context and re-retrieval", () => {
	test("aggregates cost and calls per successful task and the cache/after-compaction/retrieval metrics", () => {
		const doc = benchmark();
		const t1 = doc.arms["120k"].tasks[0];
		t1.baseline.cost.loggedUsd = 0.1;
		t1.baseline.tools.calls = 4;
		t1.baseline.tokens.actual = { input: 100, cacheRead: 300, cacheWrite: 50, output: 10, total: 460 };
		t1.baseline.compactions.contextAfter = { samples: 1, totalTokens: 200, maxTokens: 200, lastTokens: 200 };
		t1.baseline.retrieval = { duplicateCalls: 1, reRetrievedAfterCompaction: 1 };
		const t2 = doc.arms["120k"].tasks[1];
		t2.quality = 0.5;
		t2.baseline.cost.loggedUsd = 0.3;
		t2.baseline.tools.calls = 10;
		t2.baseline.tokens.actual = { input: 100, cacheRead: 100, cacheWrite: 50, output: 10, total: 260 };
		t2.baseline.compactions.contextAfter = { samples: 1, totalTokens: 400, maxTokens: 400, lastTokens: 400 };
		t2.baseline.retrieval = { duplicateCalls: 0, reRetrievedAfterCompaction: 3 };

		const result = run(["--json", writeFile(doc)]);
		assert.equal(result.status, 0, result.stderr);
		const out = JSON.parse(result.stdout);
		assert.deepEqual(out.arms["120k"].calls, { total: 14, perSuccessfulTask: 4 });
		assert.deepEqual(out.arms["120k"].perSuccessfulTask, {
			tasks: 1,
			costLoggedUsd: 0.1,
			costPerTask: 0.1,
			calls: 4,
			callsPerTask: 4,
			cache: { readTokens: 300, writeTokens: 50, readShare: 0.75 },
			contextAfterCompaction: { samples: 1, meanTokens: 200, maxTokens: 200 },
			reRetrievedAfterCompaction: 1,
		});
		assert.deepEqual(out.arms["120k"].contextAfterCompaction, { samples: 2, meanTokens: 300, maxTokens: 400 });
		assert.deepEqual(out.arms["120k"].retrieval, { reRetrievedAfterCompaction: 4 });
		assert.equal(out.arms["120k"].cache.writeShare, 0.166667);

		const text = run([writeFile(doc)]).stdout;
		assert.ok(
			text.includes(
				"arm 120k perSuccessfulTask: tasks=1 costLoggedUsd=0.100000 costPerTask=0.1 calls=4 callsPerTask=4 cacheReadShare=0.75 cacheWriteTokens=50 contextAfterMean=200 contextAfterMax=200 reRetrieved=1",
			),
			text,
		);
	});

	test("malformed cache/context-after/retrieval metrics fail closed with a named error", () => {
		const badAfter = benchmark();
		badAfter.arms["120k"].tasks[0].baseline.compactions.contextAfter = {
			samples: -1,
			totalTokens: 0,
			maxTokens: null,
			lastTokens: null,
		};
		expectFail(badAfter, /compactions\.contextAfter\.samples must be a non-negative integer/);

		const badRetrieval = benchmark();
		badRetrieval.arms["120k"].tasks[0].baseline.retrieval = {
			duplicateCalls: 0,
			reRetrievedAfterCompaction: -2,
		};
		expectFail(badRetrieval, /retrieval\.reRetrievedAfterCompaction must be a non-negative integer/);
	});
});
