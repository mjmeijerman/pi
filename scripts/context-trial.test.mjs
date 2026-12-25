// Tests for bin/context-audit trial — the practical paired trial kit for requirement 29 of
// specs/areas/context-budget.md.
//
// Radar basis: blip 29 (Harness quality evaluation). The kit turns explicitly supplied real
// session paths plus an independent observer's checklist/recall/drift scores into one
// context-compare.v1 document through bin/context-audit baseline, keeps the paired 120k baseline
// vs opt-in 120k canary control separate, and fails closed on unmatched providers, unknown
// settings and simulated data presented as real. Every case runs the real CLI over synthetic
// fixtures; the comparison cases also run the real bin/context-audit compare on the produced
// document, so the whole chain is proven end to end.

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CLI = join(ROOT, "bin/context-audit");
const COMPARE = join(ROOT, "bin/context-audit");
const tmp = mkdtempSync(join(tmpdir(), "context-trial-"));
const MARKER = "PRIVATE-TRANSCRIPT-MARKER";

let n = 0;

function run(args) {
	return spawnSync(CLI, ["trial", ...args], { encoding: "utf8" });
}

function runCompare(args) {
	return spawnSync(COMPARE, ["compare", ...args], { encoding: "utf8" });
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

function pack() {
	const result = run(["pack", "--json"]);
	assert.equal(result.status, 0, result.stderr);
	return JSON.parse(result.stdout);
}

function checksTrue(task) {
	return Object.fromEntries(task.checks.map((check) => [check.id, true]));
}

function recallTrue(task) {
	return Object.fromEntries(task.recall.map((question) => [question.id, true]));
}

/** writeSession — one synthetic Pi session JSONL with marker-bearing content on purpose. */
function writeSession({
	provider = "deepseek",
	model = "deepseek-v4-flash",
	input = 100,
	cacheRead = 200,
	cacheWrite = 10,
	output = 5,
	cost = 0.002,
	compactions = 0,
} = {}) {
	const file = join(tmp, `session-${n++}.jsonl`);
	const id = `s${n++}`;
	const lines = [
		{ type: "session", id: `h-${id}`, version: 3, timestamp: "2026-12-23T10:00:00.000Z", cwd: "/project" },
		{
			type: "message",
			id: `u-${id}`,
			parentId: null,
			timestamp: "2026-12-23T10:00:01.000Z",
			message: { role: "user", content: `${MARKER} user prompt`, timestamp: 1 },
		},
	];
	const usage = {
		input,
		cacheRead,
		cacheWrite,
		output,
		totalTokens: input + cacheRead + cacheWrite + output,
		...(cost === null ? {} : { cost: { total: cost } }),
	};
	lines.push({
		type: "message",
		id: `a-${id}`,
		parentId: `u-${id}`,
		timestamp: "2026-12-23T10:00:02.000Z",
		message: {
			role: "assistant",
			content: [{ type: "text", text: `${MARKER} assistant reply` }],
			provider,
			model,
			usage,
			stopReason: "stop",
			timestamp: 2,
		},
	});
	lines.push({
		type: "message",
		id: `t-${id}`,
		parentId: `a-${id}`,
		timestamp: "2026-12-23T10:00:03.000Z",
		message: {
			role: "toolResult",
			toolCallId: "call_1",
			toolName: "bash",
			content: [{ type: "text", text: `${MARKER} tool output` }],
			isError: false,
			timestamp: 3,
		},
	});
	for (let i = 0; i < compactions; i++) {
		lines.push({
			type: "compaction",
			id: `c-${id}-${i}`,
			parentId: `t-${id}`,
			timestamp: "2026-12-23T10:00:04.000Z",
			summary: `${MARKER} identical summary`,
			firstKeptEntryId: `u-${id}`,
			tokensBefore: 40000,
			usage: { input: 10, cacheRead: 20, cacheWrite: 0, output: 5, totalTokens: 35, cost: { total: 0.001 } },
		});
	}
	writeFileSync(file, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
	return file;
}

function writeRaw(name, body) {
	const file = join(tmp, name || `raw-${n++}.jsonl`);
	writeFileSync(file, body);
	return file;
}

const SETTINGS = {
	"120k": { contextBudgetTokens: 120000, toolContextBudget: false, contextUsageMeter: false },
	"120k-canary": { contextBudgetTokens: 120000, toolContextBudget: true, contextUsageMeter: true },
	"40k": { contextBudgetTokens: 40000, toolContextBudget: false, contextUsageMeter: false },
	"32k": { contextBudgetTokens: 32000, toolContextBudget: false, contextUsageMeter: false },
};

const sessionCache = new Map();

/** sessionFor — one dedicated synthetic session per arm and task (no path is reused in a trial). */
function sessionFor(arm, taskId, overrides = undefined) {
	const key = `${arm}|${taskId}`;
	if (!sessionCache.has(key)) sessionCache.set(key, writeSession(overrides));
	return sessionCache.get(key);
}

function observations({ arms = ["120k", "40k", "32k"], mutate = null, extra = {} } = {}) {
	const fixed = pack();
	const doc = {
		schema: "context-trial-observations.v1",
		taskSet: fixed.taskSet,
		simulated: false,
		observer: "boss-session-independent-review",
		quota: { limitUsd: 5 },
		arms: {},
	};
	for (const arm of arms) {
		doc.arms[arm] = {
			settings: { ...SETTINGS[arm] },
			tasks: fixed.tasks.map((task) => ({
				taskId: task.taskId,
				sessions: [sessionFor(arm, task.taskId)],
				checks: checksTrue(task),
				recall: recallTrue(task),
				drift: { alerts: 0 },
			})),
		};
	}
	if (mutate) mutate(doc, fixed);
	return { ...doc, ...extra };
}

function writeObs(doc) {
	const file = join(tmp, `obs-${n++}.json`);
	writeFileSync(file, typeof doc === "string" ? doc : JSON.stringify(doc, null, 2));
	return file;
}

function expectReject(doc, pattern, mode = "compare") {
	const result = run([mode, "--observations", writeObs(doc)]);
	assert.equal(result.status, 2, `expected exit 2, got ${result.status}: ${result.stderr}`);
	assert.equal(result.stdout, "", "a rejected trial prints no partial document");
	assert.match(result.stderr, /^context-trial: /);
	if (pattern) assert.match(result.stderr, pattern);
	assert.equal(result.stderr.includes(MARKER), false, "an error must never quote session content");
	return result;
}

describe("context-trial: fixed deterministic task pack and rubric", () => {
	test("pack --json is deterministic with five representative tasks, four checks and two recall questions each", () => {
		const first = run(["pack", "--json"]);
		const second = run(["pack", "--json"]);
		assert.equal(first.status, 0, first.stderr);
		assert.equal(first.stdout, second.stdout, "same input must print the same bytes");
		const doc = JSON.parse(first.stdout);
		assert.equal(doc.taskSet, "context-trial-taskset-v1");
		assert.equal(doc.tasks.length, 5);
		const ids = new Set();
		for (const task of doc.tasks) {
			assert.ok(!ids.has(task.taskId), `duplicate taskId ${task.taskId}`);
			ids.add(task.taskId);
			assert.equal(typeof task.task, "string");
			assert.equal(task.checks.length, 4);
			assert.equal(task.recall.length, 2);
			assert.equal(new Set(task.checks.map((c) => c.id)).size, 4);
			assert.equal(new Set(task.recall.map((q) => q.id)).size, 2);
			for (const check of task.checks) assert.match(check.description, /\S/);
			for (const question of task.recall) {
				assert.match(question.question, /\S/);
				assert.match(question.hitMeans, /\S/);
			}
		}
		for (const key of ["quality", "recall", "drift", "independent", "paired"]) {
			assert.match(doc.rubric[key], /\S/);
		}
		for (const arm of ["120k", "120k-canary", "40k", "32k"]) assert.match(doc.arms[arm], /\S/);
	});

	test("pack text lists the rubric and task ids and contains no session content", () => {
		const result = run(["pack"]);
		assert.equal(result.status, 0, result.stderr);
		const doc = pack();
		assert.match(result.stdout, /fixed task pack context-trial-taskset-v1/);
		for (const task of doc.tasks) assert.ok(result.stdout.includes(task.taskId));
		assert.equal(result.stdout.includes(MARKER), false);
		assert.equal(result.stderr.includes(MARKER), false);
	});
});

describe("context-trial: compare builds a real context-compare.v1 document", () => {
	test("ingests sessions through context-baseline and the real comparator accepts the result", () => {
		const obsFile = writeObs(observations());
		const result = run(["compare", "--observations", obsFile, "--require-real"]);
		assert.equal(result.status, 0, result.stderr);
		const doc = JSON.parse(result.stdout);
		assertNoNaN(doc);
		assert.equal(doc.schema, "context-compare.v1");
		assert.equal(doc.taskSet, "context-trial-taskset-v1");
		assert.equal(doc.simulated, false);
		assert.equal(doc.provider, "deepseek");
		assert.equal(doc.model, "deepseek-v4-flash");
		assert.deepEqual(doc.quota, { limitUsd: 5 });
		assert.deepEqual(Object.keys(doc.arms).sort(), ["120k", "32k", "40k"]);
		for (const armName of ["120k", "40k", "32k"]) {
			assert.equal(doc.arms[armName].tasks.length, 5);
			for (const task of doc.arms[armName].tasks) {
				assert.equal(task.quality, 1);
				assert.deepEqual(task.recall, { hits: 2, total: 2 });
				assert.deepEqual(task.drift, { alerts: 0 });
				assert.equal(task.baseline.tool, "context-baseline");
				assert.equal(task.baseline.tokens.actual.input, 100);
				assert.equal(task.baseline.tokens.actual.cacheRead, 200);
				assert.equal(task.baseline.tokens.actual.cacheWrite, 10);
				assert.equal(task.baseline.tokens.actual.output, 5);
				assert.equal(task.baseline.cost.loggedUsd, 0.002);
				assert.equal(task.baseline.cache.readTokens, 200);
				assert.equal(task.baseline.cache.writeTokens, 10);
				assert.equal(task.baseline.compactions.contextAfter.samples, 0);
				assert.equal(task.baseline.retrieval.toolCalls, 0);
			}
		}

		const docFile = writeObs(doc);
		const compared = runCompare(["--json", docFile]);
		assert.equal(compared.status, 0, compared.stderr);
		const out = JSON.parse(compared.stdout);
		assertNoNaN(out);
		assert.equal(out.verdict.action, "rollout-32k");
		assert.equal(out.provider, "deepseek");
		assert.equal(out.model, "deepseek-v4-flash");
		assert.equal(out.arms["120k"].tasks, 5);
		assert.equal(out.arms["120k"].tokens.input, 500);
		assert.equal(out.arms["120k"].tokens.cacheRead, 1000);
		assert.equal(out.arms["120k"].tokens.cacheWrite, 50);
		assert.equal(out.arms["120k"].tokens.output, 25);
		assert.equal(out.arms["120k"].tokens.total, 1575);
		assert.equal(out.arms["120k"].cost.loggedUsd, 0.01);
		assert.equal(out.arms["120k"].quality.mean, 1);
		assert.equal(out.arms["120k"].recall.rate, 1);
	});

	test("the real comparator reports keep-120k when the 40k rubric scores regress", () => {
		const doc = observations({
			mutate(d) {
				const task = d.arms["40k"].tasks[0];
				task.checks = { ...task.checks, "root-cause-stated": false };
			},
		});
		const built = run(["compare", "--observations", writeObs(doc)]);
		assert.equal(built.status, 0, built.stderr);
		const builtDoc = JSON.parse(built.stdout);
		assert.equal(builtDoc.arms["40k"].tasks[0].quality, 0.75);

		const compared = runCompare(["--json", writeObs(builtDoc)]);
		assert.equal(compared.status, 1, compared.stderr);
		const out = JSON.parse(compared.stdout);
		assert.equal(out.verdict.action, "keep-120k");
		assert.equal(out.checks["40k"].quality.status, "regression");
		assert.equal(out.deltas["40k"].qualityMean, -0.05);
	});

	test("same observations print the same bytes and relative session paths resolve from the file", () => {
		const obsFile = writeObs(observations());
		const first = run(["compare", "--observations", obsFile]);
		const second = run(["compare", "--observations", obsFile]);
		assert.equal(first.status, 0, first.stderr);
		assert.equal(first.stdout, second.stdout);

		const withRelative = observations();
		const sessionPath = sessionFor("120k", pack().tasks[0].taskId);
		withRelative.arms["120k"].tasks[0].sessions = [basename(sessionPath)];
		const relObs = writeObs(withRelative);
		const rel = run(["compare", "--observations", relObs]);
		assert.equal(rel.status, 0, rel.stderr);
		assert.equal(JSON.parse(rel.stdout).arms["120k"].tasks[0].baseline.files[0].path, sessionPath);
	});

	test("compare validates the canary arm when supplied but emits only the three threshold arms", () => {
		const doc = observations({ arms: ["120k", "120k-canary", "40k", "32k"] });
		const result = run(["compare", "--observations", writeObs(doc)]);
		assert.equal(result.status, 0, result.stderr);
		const out = JSON.parse(result.stdout);
		assert.deepEqual(Object.keys(out.arms).sort(), ["120k", "32k", "40k"]);
	});
});

describe("context-trial: paired 120k baseline vs opt-in 120k canary control is separate", () => {
	test("control stays clean at equal observations and compare refuses without the threshold arms", () => {
		const doc = observations({ arms: ["120k", "120k-canary"] });
		const obsFile = writeObs(doc);
		const compareAttempt = run(["compare", "--observations", obsFile]);
		assert.equal(compareAttempt.status, 2);
		assert.match(compareAttempt.stderr, /missing arm\(s\) 40k, 32k/);

		const control = run(["control", "--observations", obsFile, "--require-real"]);
		assert.equal(control.status, 0, control.stderr);
		const out = JSON.parse(control.stdout);
		assertNoNaN(out);
		assert.equal(out.schema, "context-trial-control.v1");
		assert.equal(out.simulated, false);
		assert.equal(out.baselineArm, "120k");
		assert.equal(out.controlArm, "120k-canary");
		assert.equal(out.verdict.action, "control-clean");
		assert.equal(out.verdict.clean, true);
		assert.deepEqual(out.verdict.regressions, []);
		assert.equal(out.deltas.qualityMean, 0);
		assert.equal(out.deltas.costLoggedUsd, 0);
		assert.equal(out.checks.quality.status, "ok");
		assert.equal(out.checks.cost.status, "ok");
		assert.equal(out.checks.quota.status, "ok");
		assert.equal(out.arms["120k"].tasks, 5);
		assert.equal(out.arms["120k-canary"].tasks, 5);
		assert.equal(out.arms["120k"].perSuccessfulTask.tasks, 5);
		assert.equal(out.arms["120k"].perSuccessfulTask.costLoggedUsd, 0.01);
		assert.equal(out.arms["120k"].perSuccessfulTask.calls, 0);
		assert.equal(out.quota.byArm["120k"].loggedUsd, 0.01);
	});

	test("control reports a regression when the canary arm drops quality or drifts", () => {
		const quality = observations({
			arms: ["120k", "120k-canary"],
			mutate(d, fixed) {
				const task = d.arms["120k-canary"].tasks[2];
				task.checks = { ...checksTrue(fixed.tasks[2]), "limits-stated": false };
			},
		});
		const first = run(["control", "--observations", writeObs(quality)]);
		assert.equal(first.status, 1, first.stderr);
		const firstOut = JSON.parse(first.stdout);
		assert.equal(firstOut.verdict.action, "control-regression");
		assert.equal(firstOut.verdict.clean, false);
		assert.deepEqual(firstOut.verdict.regressions, ["quality-drop"]);
		assert.equal(firstOut.checks.quality.status, "regression");

		const drift = observations({
			arms: ["120k", "120k-canary"],
			mutate(d) {
				d.arms["120k-canary"].tasks[1].drift = { alerts: 2 };
			},
		});
		const second = run(["control", "--observations", writeObs(drift)]);
		assert.equal(second.status, 1, second.stderr);
		const secondOut = JSON.parse(second.stdout);
		assert.equal(secondOut.verdict.action, "control-regression");
		assert.deepEqual(secondOut.verdict.regressions, ["drift-increase"]);
		assert.equal(secondOut.checks.drift.status, "regression");
	});

	test("a repeated identical baseline compaction is not a clean baseline", () => {
		const doc = observations({ arms: ["120k", "120k-canary"] });
		const repeated = writeSession({ compactions: 2 });
		doc.arms["120k"].tasks[0].sessions = [repeated];
		doc.arms["120k-canary"].tasks[0].sessions = [sessionFor("120k-canary", pack().tasks[0].taskId)];
		const result = run(["control", "--observations", writeObs(doc)]);
		assert.equal(result.status, 2, result.stderr);
		assert.equal(result.stdout, "");
		assert.match(result.stderr, /not a clean baseline/);
	});
});

describe("context-trial: simulated data is never treated as real", () => {
	test("compare labels simulated observations simulated and the comparator refuses a rollout", () => {
		const doc = observations({ extra: { simulated: true } });
		const built = run(["compare", "--observations", writeObs(doc)]);
		assert.equal(built.status, 0, built.stderr);
		const builtDoc = JSON.parse(built.stdout);
		assert.equal(builtDoc.simulated, true);

		const compared = runCompare(["--json", writeObs(builtDoc)]);
		assert.equal(compared.status, 1, compared.stderr);
		const out = JSON.parse(compared.stdout);
		assert.equal(out.simulated, true);
		assert.equal(out.verdict.action, "none");
		assert.equal(out.verdict.rolloutEligible, false);

		const strict = run(["compare", "--observations", writeObs(doc), "--require-real"]);
		assert.equal(strict.status, 2);
		assert.equal(strict.stdout, "");
		assert.match(strict.stderr, /simulated observations are not a real trial/);
	});

	test("control labels simulated observations none and --require-real refuses them", () => {
		const doc = observations({ arms: ["120k", "120k-canary"], extra: { simulated: true } });
		const control = run(["control", "--observations", writeObs(doc)]);
		assert.equal(control.status, 1, control.stderr);
		const out = JSON.parse(control.stdout);
		assert.equal(out.simulated, true);
		assert.equal(out.verdict.action, "none");
		assert.equal(out.verdict.clean, false);

		const strict = run(["control", "--observations", writeObs(doc), "--require-real"]);
		assert.equal(strict.status, 2);
		assert.equal(strict.stdout, "");
		assert.match(strict.stderr, /simulated observations are not a real trial/);
	});
});

describe("context-trial: providers and settings fail closed", () => {
	test("unmatched provider across arms is rejected", () => {
		const doc = observations();
		doc.arms["40k"].tasks[0].sessions = [writeSession({ provider: "openai", model: "gpt-4o" })];
		expectReject(doc, /unmatched providers: arms\.40k task .* answered openai\/gpt-4o/);
	});

	test("a session mixing providers is rejected", () => {
		const doc = observations();
		const mixed = writeRaw(
			undefined,
			[
				{ type: "session", id: "h", version: 3 },
				{ type: "message", id: "a1", message: { role: "assistant", provider: "deepseek", model: "deepseek-v4-flash", content: [] } },
				{ type: "message", id: "a2", message: { role: "assistant", provider: "openai", model: "gpt-4o", content: [] } },
			]
				.map((line) => JSON.stringify(line))
				.join("\n") + "\n",
		);
		doc.arms["120k"].tasks[0].sessions = [mixed];
		expectReject(doc, /unmatched providers: session .* records more than one provider\/model/);
	});

	test("a model_change entry to another provider is rejected", () => {
		const doc = observations();
		const changed = writeRaw(
			undefined,
			[
				{ type: "session", id: "h", version: 3 },
				{ type: "message", id: "a1", message: { role: "assistant", provider: "deepseek", model: "deepseek-v4-flash", content: [] } },
				{ type: "model_change", id: "m1", provider: "openai", modelId: "gpt-4o" },
			]
				.map((line) => JSON.stringify(line))
				.join("\n") + "\n",
		);
		doc.arms["120k"].tasks[0].sessions = [changed];
		expectReject(doc, /records more than one provider\/model/);
	});

	test("a declared provider that disagrees with the sessions is rejected", () => {
		const doc = observations();
		doc.arms["120k"].provider = "openai";
		expectReject(doc, /unmatched providers: arms\.120k\.provider declares "openai"/);
	});

	test("a session with no assistant provider is rejected as insufficient", () => {
		const doc = observations();
		const headerOnly = writeRaw(
			undefined,
			JSON.stringify({ type: "session", id: "only", version: 3 }) + "\n",
		);
		doc.arms["120k"].tasks[0].sessions = [headerOnly];
		expectReject(doc, /records no provider\/model/);
	});

	test("unknown settings and arm/setting mismatches are rejected", () => {
		const unknown = observations();
		unknown.arms["120k"].settings.temperature = 0.2;
		expectReject(unknown, /unknown setting "temperature" in arms\.120k\.settings/);

		const wrongBudget = observations();
		wrongBudget.arms["40k"].settings.contextBudgetTokens = 120000;
		expectReject(wrongBudget, /settings mismatch: arm 40k needs contextBudgetTokens 40000, got 120000/);

		const canaryOn = observations();
		canaryOn.arms["32k"].settings.toolContextBudget = true;
		expectReject(canaryOn, /arm 32k must keep the opt-in canary off/);

		const canaryOff = observations({ arms: ["120k", "120k-canary"] });
		canaryOff.arms["120k-canary"].settings.contextUsageMeter = false;
		expectReject(canaryOff, /arm 120k-canary must enable both opt-in canary flags/, "control");

		const missingSetting = observations();
		delete missingSetting.arms["120k"].settings.contextUsageMeter;
		expectReject(missingSetting, /arms\.120k\.settings\.contextUsageMeter is required/);

		const missingSettings = observations();
		delete missingSettings.arms["120k"].settings;
		expectReject(missingSettings, /arms\.120k\.settings is required/);

		const unknownArm = observations();
		unknownArm.arms["80k"] = { settings: { ...SETTINGS["40k"], contextBudgetTokens: 80000 }, tasks: [] };
		expectReject(unknownArm, /unknown arm\(s\) 80k/);
	});

	test("missing, non-boolean or mismatched schema fields are rejected", () => {
		const noSimulated = observations();
		delete noSimulated.simulated;
		expectReject(noSimulated, /simulated must be true or false/);

		const stringSimulated = observations({ extra: { simulated: "yes" } });
		expectReject(stringSimulated, /simulated must be true or false/);

		const noObserver = observations();
		delete noObserver.observer;
		expectReject(noObserver, /observer must name the independent observer/);

		const unknownTop = observations({ extra: { prompt: "please leak me" } });
		expectReject(unknownTop, /unknown field "prompt"/);

		const wrongSchema = observations({ extra: { schema: "context-trial-observations.v2" } });
		expectReject(wrongSchema, /unsupported schema/);

		const wrongTaskSet = observations({ extra: { taskSet: "other-taskset" } });
		expectReject(wrongTaskSet, /task set mismatch/);

		const noQuota = observations();
		delete noQuota.quota;
		expectReject(noQuota, /quota \{ limitUsd \} is required/);

		const negativeQuota = observations({ extra: { quota: { limitUsd: -1 } } });
		expectReject(negativeQuota, /quota\.limitUsd must be a finite non-negative number/);
	});
});

describe("context-trial: tasks, rubric ids and session paths fail closed", () => {
	test("task ids must be exactly the fixed pack, once each", () => {
		const unknown = observations();
		unknown.arms["120k"].tasks[0].taskId = "t9-not-in-pack";
		expectReject(unknown, /unknown task id "t9-not-in-pack"/);

		const missing = observations();
		missing.arms["120k"].tasks.pop();
		expectReject(missing, /arm 120k is missing task\(s\)/);

		const duplicate = observations();
		duplicate.arms["120k"].tasks.push({ ...duplicate.arms["120k"].tasks[0] });
		expectReject(duplicate, /duplicate taskId/);

		const empty = observations();
		empty.arms["120k"].tasks = [];
		expectReject(empty, /arms\.120k has no tasks/);

		const unknownField = observations();
		unknownField.arms["120k"].tasks[0].prompts = ["leak"];
		expectReject(unknownField, /unknown field "prompts"/);
	});

	test("every fixed check and recall id is required, boolean and nothing else", () => {
		const unknownCheck = observations();
		unknownCheck.arms["120k"].tasks[0].checks.extra = true;
		expectReject(unknownCheck, /unknown check id "extra"/);

		const missingCheck = observations();
		delete missingCheck.arms["120k"].tasks[0].checks["root-cause-stated"];
		expectReject(missingCheck, /missing check id root-cause-stated/);

		const nonBooleanCheck = observations();
		nonBooleanCheck.arms["120k"].tasks[0].checks["root-cause-stated"] = "yes";
		expectReject(nonBooleanCheck, /must be true or false/);

		const unknownRecall = observations();
		unknownRecall.arms["120k"].tasks[0].recall.extra = true;
		expectReject(unknownRecall, /unknown recall id "extra"/);

		const missingRecall = observations();
		delete missingRecall.arms["120k"].tasks[0].recall["q-test-command"];
		expectReject(missingRecall, /missing recall id q-test-command/);

		const badDrift = observations();
		badDrift.arms["120k"].tasks[0].drift = { alerts: 1.5 };
		expectReject(badDrift, /drift\.alerts must be a non-negative integer/);

		const noDrift = observations();
		delete noDrift.arms["120k"].tasks[0].drift;
		expectReject(noDrift, /drift \{ alerts \} is required/);
	});

	test("explicit session paths must exist, be regular files and never be reused", () => {
		const emptySessions = observations();
		emptySessions.arms["120k"].tasks[0].sessions = [];
		expectReject(emptySessions, /sessions must be a non-empty array/);

		const missingFile = observations();
		missingFile.arms["120k"].tasks[0].sessions = [join(tmp, "does-not-exist.jsonl")];
		expectReject(missingFile, /cannot read session/);

		const asDir = observations();
		asDir.arms["120k"].tasks[0].sessions = [tmp];
		expectReject(asDir, /not a regular file/);

		const reused = observations();
		reused.arms["40k"].tasks[0].sessions = [reused.arms["120k"].tasks[0].sessions[0]];
		expectReject(reused, /is supplied more than once/);
	});

	test("a malformed or non-object session line fails without quoting it", () => {
		const malformed = observations();
		malformed.arms["120k"].tasks[0].sessions = [writeRaw(undefined, `{ broken ${MARKER}\n`)];
		expectReject(malformed, /corrupt session .* line 1 is not valid JSON/);

		const arrayLine = observations();
		arrayLine.arms["120k"].tasks[0].sessions = [writeRaw(undefined, '[]\n')];
		expectReject(arrayLine, /line 1 is not a JSON object/);
	});

	test("a session with an unknown cost entry is rejected instead of estimated", () => {
		const doc = observations();
		doc.arms["120k"].tasks[0].sessions = [writeSession({ cost: null })];
		expectReject(doc, /cost-unknown entry/);
	});
});

describe("context-trial: output is metadata only and usage errors are named", () => {
	test("prompt, assistant, tool output and summary marker never reach stdout or stderr", () => {
		const obsFile = writeObs(observations());
		for (const args of [
			["pack"],
			["pack", "--json"],
			["compare", "--observations", obsFile],
		]) {
			const result = run(args);
			assert.ok(result.status === 0 || result.status === 1, result.stderr);
			assert.equal(result.stdout.includes(MARKER), false, `${args[0]} output quoted session content`);
			assert.equal(result.stderr.includes(MARKER), false, `${args[0]} error quoted session content`);
		}
		const controlObs = writeObs(observations({ arms: ["120k", "120k-canary"] }));
		const control = run(["control", "--observations", controlObs]);
		assert.equal(control.status, 0, control.stderr);
		assert.equal(control.stdout.includes(MARKER), false);
		assert.equal(control.stderr.includes(MARKER), false);
	});

	test("corrupt observations JSON is named without quoting its content", () => {
		const path = join(tmp, `bad-obs-${n++}.json`);
		writeFileSync(path, `{"schema": "${MARKER} broken`);
		const result = run(["compare", "--observations", path]);
		assert.equal(result.status, 2);
		assert.equal(result.stdout, "");
		assert.match(result.stderr, /corrupt observations .*: not valid JSON/);
		assert.equal(result.stderr.includes(MARKER), false);
	});

	test("--help, missing commands and unknown flags exit with named usage errors", () => {
		const help = run(["--help"]);
		assert.equal(help.status, 0, help.stderr);
		assert.match(help.stdout, /Usage: bin\/context-audit trial/);
		assert.match(help.stdout, /never exports session prompts/);

		for (const [args, pattern] of [
			[[], /needs a command/],
			[["frobnicate"], /unknown command: frobnicate/],
			[["compare"], /compare needs --observations FILE/],
			[["control", "--observations"], /--observations needs a file path/],
			[["compare", "--observations", "x.json", "--json"], /always prints one JSON document/],
			[["pack", "--require-real"], /--require-real belongs to compare or control/],
			[["pack", "--observations", "x.json"], /--observations belongs to compare or control/],
			[["pack", "--nope"], /unknown option: --nope/],
		]) {
			const result = run(args);
			assert.equal(result.status, 2, `expected exit 2 for ${args.join(" ")}`);
			assert.match(result.stderr, /^context-trial: /);
			assert.match(result.stderr, pattern);
		}
	});
});
