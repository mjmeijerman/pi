// Tests for bin/context-rollout.mjs — the offline, fail-closed rollout controller for the
// 120k / 40k / 32k compaction thresholds (requirement 30 of specs/areas/context-budget.md).
//
// Radar basis: blip 29 (Harness quality evaluation). Every case runs the real
// bin/context-rollout.mjs, which in turn spawns the real bin/context-compare.mjs over synthetic
// benchmark fixtures in a temp directory, so the controller-to-comparison integration, the
// 120k -> 40k -> 32k order, the automatic fallback and the isolated state ledger are all pinned
// on the shipped code. Synthetic fixtures only: no settings, sessions, memory or model calls.

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CLI = join(ROOT, "bin/context-rollout.mjs");
const BASELINE = join(ROOT, "bin/context-baseline.mjs");
const tmp = mkdtempSync(join(tmpdir(), "context-rollout-"));

let n = 0;

function freshPath(label = "state") {
	return join(tmp, `${label}-${n++}.json`);
}

function writeInput(body) {
	const path = join(tmp, `input-${n++}.json`);
	writeFileSync(path, typeof body === "string" ? body : JSON.stringify(body, null, 2));
	return path;
}

function run(args) {
	return spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8" });
}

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
		files: [],
		records: { total: 3, byType: { session: 1 }, messagesByRole: {}, malformedLines, duplicatesSkipped: 0 },
		tokens: {
			actual: {
				input,
				cacheRead,
				cacheWrite,
				output,
				total: total === null ? input + cacheRead + cacheWrite + output : total,
			},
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

function initState(profile = "trial-a") {
	const state = freshPath(`${profile}-state`);
	const res = run(["init", "--state", state, "--profile", profile, "--opt-in"]);
	assert.equal(res.status, 0, `init failed: ${res.stderr}`);
	return state;
}

function readState(file) {
	return JSON.parse(readFileSync(file, "utf8"));
}

function applyJson(state, doc) {
	const res = run(["--json", "apply", "--state", state, "--compare", writeInput(doc)]);
	return { res, out: res.stdout ? JSON.parse(res.stdout) : null };
}

function expectFail(args, pattern) {
	const res = run(args);
	assert.equal(res.status, 2, `expected exit 2, got ${res.status}: ${res.stdout}${res.stderr}`);
	assert.equal(res.stdout, "", "a fail-closed run prints no partial report");
	assert.match(res.stderr, /^context-rollout: /);
	if (pattern) assert.match(res.stderr, pattern);
	return res;
}

/** clean32 — a real (non-simulated) benchmark where 40k and 32k show no regression. */
function clean32() {
	return benchmark();
}

/** clean40Only — 32k recall regressed, 40k clean: compare verdict canary-40k. */
function clean40Only() {
	const doc = benchmark();
	for (const t of doc.arms["32k"].tasks) t.recall = { hits: 2, total: 4 };
	return doc;
}

/** regressed40 — 40k quality dropped: compare verdict keep-120k. */
function regressed40() {
	const doc = benchmark();
	doc.arms["40k"].tasks[0].quality = 0.5;
	return doc;
}

describe("context-rollout: opt-in init and isolated state", () => {
	test("init creates a fresh 120k trial state only with an explicit --opt-in", () => {
		const state = freshPath("no-opt-in");
		const refused = expectFail(["init", "--state", state, "--profile", "p", "--json"], /--opt-in/);
		assert.match(refused.stderr, /opt-in only/);
		assert.equal(existsSync(state), false, "no state file is written without --opt-in");

		const noProfile = expectFail(["init", "--state", state, "--opt-in"], /--profile/);
		assert.match(noProfile.stderr, /--profile/);

		const ok = run(["--json", "init", "--state", state, "--profile", "trial-a", "--opt-in"]);
		assert.equal(ok.status, 0, ok.stderr);
		const out = JSON.parse(ok.stdout);
		assert.equal(out.tool, "context-rollout");
		assert.equal(out.profile, "trial-a");
		assert.equal(out.optIn, true);
		assert.equal(out.selected, "120k");
		assert.equal(out.command, "init");
		assert.match(out.notice, /never edits settings/);

		const saved = readState(state);
		assert.equal(saved.schema, "context-rollout.v1");
		assert.equal(saved.selected, "120k");
		assert.deepEqual(saved.validated, { "40k": false, "32k": false });

		const again = expectFail(["init", "--state", state, "--profile", "trial-a", "--opt-in"], /already exists/);
		assert.match(again.stderr, /refusing to overwrite/);
	});

	test("the state path never points at Pi's global agent config or sessions", () => {
		const fakeHome = join(tmp, "home");
		const env = { ...process.env, HOME: fakeHome };
		for (const protectedPath of [
			join(fakeHome, ".pi", "agent", "settings.json"),
			join(fakeHome, ".pi", "agent", "sessions", "trial.json"),
			join(fakeHome, ".pi", "agent", "auth.json"),
			join(tmp, "settings.json"),
		]) {
			const res = spawnSync(
				process.execPath,
				[CLI, "init", "--state", protectedPath, "--profile", "p", "--opt-in"],
				{ encoding: "utf8", env },
			);
			assert.equal(res.status, 2, `expected refusal for ${protectedPath}: ${res.stdout}${res.stderr}`);
			assert.match(res.stderr, /refusing to use global config or session path/);
			assert.equal(existsSync(protectedPath), false);
		}
		const okState = join(fakeHome, ".pi", "rollout-trial-state.json");
		const ok = spawnSync(
			process.execPath,
			[CLI, "init", "--state", okState, "--profile", "p", "--opt-in"],
			{ encoding: "utf8", env },
		);
		assert.equal(ok.status, 0, ok.stderr);
		assert.equal(existsSync(okState), true);
	});

	test("status reports the selected threshold, validation flags and the isolated notice", () => {
		const state = initState("trial-status");
		const res = run(["status", "--state", state]);
		assert.equal(res.status, 0, res.stderr);
		assert.match(res.stdout, /context-rollout: profile=trial-status optIn=true selected=120k validated40k=false validated32k=false/);
		assert.match(res.stdout, /note: Isolated trial state only/);
		assert.match(res.stdout, /never edits settings, sessions, memory, credentials or live activation/);

		const json = run(["--json", "status", "--state", state]);
		const out = JSON.parse(json.stdout);
		assert.equal(out.command, "status");
		assert.equal(out.selected, "120k");
		assert.deepEqual(out.validated, { "40k": false, "32k": false });
		assert.equal(out.last.command, "init");

		expectFail(["status", "--state", freshPath("missing")], /does not exist/);
		expectFail(["status", "--state", state, "--profile", "other"], /belongs to profile trial-status/);
	});
});

describe("context-rollout: real comparison verdict drives 120k -> 40k -> 32k in order", () => {
	test("a clean real comparison selects 40k first, then 32k on the next one", () => {
		const state = initState();
		const first = applyJson(state, clean32());
		assert.equal(first.res.status, 0, first.res.stderr);
		assert.equal(first.out.selected, "40k");
		assert.equal(first.out.validated["40k"], true);
		assert.equal(first.out.validated["32k"], false);
		assert.equal(first.out.evidence.action, "rollout-32k");
		assert.match(first.out.note, /canary 40k first/);
		assert.equal(readState(state).selected, "40k");

		const second = applyJson(state, clean32());
		assert.equal(second.res.status, 0, second.res.stderr);
		assert.equal(second.out.selected, "32k");
		assert.equal(second.out.validated["40k"], true);
		assert.equal(second.out.validated["32k"], true);
		assert.match(second.out.note, /selected 32k/);

		const saved = readState(state);
		assert.equal(saved.selected, "32k");
		assert.equal(saved.history.length, 3);

		const third = applyJson(state, clean32());
		assert.equal(third.res.status, 0, third.res.stderr);
		assert.equal(third.out.selected, "32k");
	});

	test("a 32k regression selects 40k on a fresh profile and falls back from 32k to 40k", () => {
		const fresh = initState("fresh-canary");
		const first = applyJson(fresh, clean40Only());
		assert.equal(first.res.status, 0, first.res.stderr);
		assert.equal(first.out.selected, "40k");
		assert.equal(first.out.validated["40k"], true);
		assert.equal(first.out.validated["32k"], false);
		assert.equal(first.out.evidence.action, "canary-40k");
		assert.match(first.out.note, /40k clean on real evidence/);

		// Put the same profile on 32k via two clean comparisons, then feed the 32k regression.
		const at32 = initState("fallback-32k");
		assert.equal(applyJson(at32, clean32()).out.selected, "40k");
		assert.equal(applyJson(at32, clean32()).out.selected, "32k");
		const fallback = applyJson(at32, clean40Only());
		assert.equal(fallback.res.status, 0, fallback.res.stderr);
		assert.equal(fallback.out.selected, "40k");
		assert.equal(fallback.out.validated["40k"], true);
		assert.equal(fallback.out.validated["32k"], false);
		assert.match(fallback.out.note, /32k trial regressed on real evidence; fell back to the validated 40k/);
		assert.equal(readState(at32).selected, "40k");
	});

	test("a 40k regression keeps 120k and rolls an existing 40k back to 120k", () => {
		const fresh = initState("keep-120k");
		const first = applyJson(fresh, regressed40());
		assert.equal(first.res.status, 1, "keep-120k is exit 1, like context-compare");
		assert.equal(first.out.selected, "120k");
		assert.equal(first.out.validated["40k"], false);
		assert.equal(first.out.evidence.action, "keep-120k");
		assert.match(first.out.note, /40k regressed vs 120k/);
		assert.equal(readState(fresh).history.at(-1).action, "keep-120k");

		const at40 = initState("rollback-120k");
		assert.equal(applyJson(at40, clean32()).out.selected, "40k");
		const back = applyJson(at40, regressed40());
		assert.equal(back.res.status, 1);
		assert.equal(back.out.selected, "120k");
		assert.equal(back.out.validated["40k"], false);
		assert.equal(readState(at40).selected, "120k");
	});

	test("real baseline output from bin/context-baseline.mjs feeds the controller end to end", () => {
		const session = join(tmp, `session-${n++}.jsonl`);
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
		];
		writeFileSync(session, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
		const measured = spawnSync(process.execPath, [BASELINE, "--json", session], { encoding: "utf8" });
		assert.equal(measured.status, 0, measured.stderr);
		const report = JSON.parse(measured.stdout);

		const doc = benchmark();
		for (const arm of ["120k", "40k", "32k"]) doc.arms[arm].tasks[0].baseline = report;
		const state = initState("baseline-e2e");
		const first = applyJson(state, doc);
		assert.equal(first.res.status, 0, first.res.stderr);
		assert.equal(first.out.selected, "40k");
		assert.equal(first.out.evidence.taskSet, "fixed-taskset-v1");
		assert.equal(first.out.evidence.tasks, 2);
	});
});

describe("context-rollout: synthetic or missing evidence never downgrades", () => {
	test("a simulated clean comparison leaves the state byte-identical at 120k and at 40k", () => {
		const state = initState("simulated");
		const before = readFileSync(state, "utf8");
		const { res, out } = applyJson(state, benchmark({ simulated: true }));
		assert.equal(res.status, 1);
		assert.equal(out.selected, "120k");
		assert.equal(out.evidence.simulated, true);
		assert.match(out.note, /simulated inputs never justify a rollout; threshold unchanged/);
		assert.equal(readFileSync(state, "utf8"), before, "simulated input never changes the state");

		const at40 = initState("simulated-at-40");
		assert.equal(applyJson(at40, clean32()).out.selected, "40k");
		const held = readFileSync(at40, "utf8");
		const stay = applyJson(at40, benchmark({ simulated: true }));
		assert.equal(stay.res.status, 1);
		assert.equal(stay.out.selected, "40k");
		assert.equal(readFileSync(at40, "utf8"), held);
	});

	test("a comparison that fails closed exits 2 and leaves the state untouched", () => {
		const state = initState("fail-closed");
		const before = readFileSync(state, "utf8");

		const missingArm = benchmark();
		delete missingArm.arms["32k"];
		const r1 = run(["--json", "apply", "--state", state, "--compare", writeInput(missingArm)]);
		assert.equal(r1.status, 2, r1.stderr);
		assert.equal(r1.stdout, "");
		assert.match(r1.stderr, /comparison failed closed \(exit 2\).*missing arm/);
		assert.equal(readFileSync(state, "utf8"), before);

		const corrupt = run(["--json", "apply", "--state", state, "--compare", writeInput("not json")]);
		assert.equal(corrupt.status, 2);
		assert.match(corrupt.stderr, /corrupt input/);
		assert.equal(readFileSync(state, "utf8"), before);

		const unpaired = benchmark();
		unpaired.arms["32k"].tasks = [task("t1")];
		const r3 = run(["--json", "apply", "--state", state, "--compare", writeInput(unpaired)]);
		assert.equal(r3.status, 2);
		assert.match(r3.stderr, /task sets do not match/);
		assert.equal(readFileSync(state, "utf8"), before);
	});

	test("bad usage, missing compare input and corrupt or non-opt-in state fail closed", () => {
		const state = initState("bad-inputs");
		expectFail(["apply", "--state", state], /--compare/);
		expectFail(["apply", "--state", state, "--compare", join(tmp, "nope.json")], /does not exist/);
		expectFail(["nonsense", "--state", state], /unknown command/);
		expectFail(["--nope", "status", "--state", state], /unknown option/);
		expectFail(["status"], /--state <file> is required/);

		const badJson = freshPath("bad-json");
		writeFileSync(badJson, "{not json");
		expectFail(["status", "--state", badJson], /corrupt state/);

		const notOptedIn = freshPath("not-optin");
		writeFileSync(notOptedIn, JSON.stringify(readState(state)).replace('"optIn":true', '"optIn":false'));
		expectFail(["status", "--state", notOptedIn], /not an opted-in trial profile/);
		expectFail(["apply", "--state", notOptedIn, "--compare", writeInput(clean32())], /not an opted-in/);

		const wrongSchema = freshPath("wrong-schema");
		const other = readState(state);
		other.schema = "context-rollout.v9";
		writeFileSync(wrongSchema, JSON.stringify(other));
		expectFail(["status", "--state", wrongSchema], /unsupported state schema/);
	});
});

describe("context-rollout: explicit rollback and output hygiene", () => {
	test("rollback falls 32k -> validated 40k, 32k without 40k -> 120k, 40k -> 120k", () => {
		const at32 = initState("rb-32");
		assert.equal(applyJson(at32, clean32()).out.selected, "40k");
		assert.equal(applyJson(at32, clean32()).out.selected, "32k");
		const rb = run(["--json", "rollback", "--state", at32]);
		assert.equal(rb.status, 0, rb.stderr);
		const out = JSON.parse(rb.stdout);
		assert.equal(out.selected, "40k");
		assert.equal(out.validated["40k"], true);
		assert.equal(out.validated["32k"], false);
		assert.match(out.note, /rolled back from 32k to the last validated 40k/);

		const rb2 = run(["--json", "rollback", "--state", at32]);
		assert.equal(JSON.parse(rb2.stdout).selected, "120k");
		assert.equal(JSON.parse(rb2.stdout).validated["40k"], false);

		const rb3 = run(["--json", "rollback", "--state", at32]);
		assert.equal(JSON.parse(rb3.stdout).selected, "120k");
		assert.match(JSON.parse(rb3.stdout).note, /already at 120k/);

		// Crafted state: 32k selected with only 32k validated must still land on 120k.
		const orphan = freshPath("rb-orphan");
		writeFileSync(
			orphan,
			JSON.stringify({
				schema: "context-rollout.v1",
				profile: "orphan",
				optIn: true,
				selected: "32k",
				validated: { "40k": false, "32k": true },
				history: [],
			}),
		);
		const orphanRes = run(["--json", "rollback", "--state", orphan]);
		assert.equal(orphanRes.status, 0, orphanRes.stderr);
		const orphanOut = JSON.parse(orphanRes.stdout);
		assert.equal(orphanOut.selected, "120k");
		assert.match(orphanOut.note, /no validated 40k to fall back to/);
		assert.equal(readState(orphan).selected, "120k");
	});

	test("the same command sequence produces identical stdout and state bytes", () => {
		const a = initState("det");
		const b = initState("det");
		const input = writeInput(clean32());
		const outs = [];
		for (const state of [a, b]) {
			for (const step of [
				["status", "--state", state],
				["apply", "--state", state, "--compare", input],
				["apply", "--state", state, "--compare", input],
				["rollback", "--state", state],
			]) {
				const res = run(["--json", ...step]);
				assert.equal(res.status, 0, res.stderr);
				outs.push(res.stdout.replaceAll(state, "STATE"));
			}
		}
		assert.deepEqual(outs.slice(0, 4), outs.slice(4), "same inputs must print the same bytes");
		assert.deepEqual(readState(a), readState(b));
	});

	test("output and state stay metadata only and never echo benchmark content", () => {
		const state = initState("markers");
		const doc = benchmark();
		doc.arms["40k"].tasks[0].secretMarker = "sk-MARKER-DO-NOT-PRINT";
		doc.arms["40k"].tasks[0].baseline.messageText = "content-MARKER-DO-NOT-PRINT";
		doc.note = "top-MARKER-DO-NOT-PRINT";
		const path = writeInput(doc);

		for (const args of [
			["--json", "apply", "--state", state, "--compare", path],
			["apply", "--state", state, "--compare", path],
			["--json", "status", "--state", state],
		]) {
			const res = run(args);
			assert.ok(res.status === 0 || res.status === 1, res.stderr);
			assert.equal(res.stdout.includes("MARKER"), false, "output must never echo input content");
			assert.equal(res.stderr.includes("MARKER"), false);
		}
		assert.equal(readFileSync(state, "utf8").includes("MARKER"), false, "state must never store input content");

		const help = run(["--help"]);
		assert.equal(help.status, 0);
		assert.match(help.stdout, /Usage: node bin\/context-rollout\.mjs/);
		assert.match(help.stdout, /requirement 30/);
		assert.match(help.stdout, /Simulated or missing evidence never changes the state/);
	});
});
