// Unit tests for the cost/usage helpers in bin/usage.mjs: model rates, logged-vs-rate cost,
// duplicate skipping, session usage streaming without message content, and explicit unknowns.
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
	costOfUsage,
	dedupeRows,
	formatUsd,
	loadModelRates,
	rateForModel,
	readSessionUsage,
} from "../../bin/usage.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "fixtures", "usage-cost", "root");
const TASK_A_SESSION = path.join(ROOT, "sessions", "task-a.jsonl");
const TASK_C_SESSION = path.join(ROOT, "sessions", "task-c.jsonl");

test("loadModelRates reads per-million USD rates from the Pi model catalogue", () => {
	const rates = loadModelRates(ROOT);
	const rate = rateForModel(rates, "test-model", "test");
	assert.deepEqual(rate, { input: 2, output: 4, cacheRead: 0.5, cacheWrite: 2 });
	assert.equal(rateForModel(rates, "mystery-model", "test"), null);
});

test("costOfUsage prefers logged cost total, then logged parts", () => {
	const rates = loadModelRates(ROOT);
	const total = costOfUsage({ input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0.25 } }, { model: "test-model", provider: "test", rates });
	assert.deepEqual(total, { usd: 0.25, source: "logged" });
	const parts = costOfUsage(
		{ cost: { input: 0.1, output: 0.2, cacheRead: 0.05, cacheWrite: 0 } },
		{ model: "test-model", provider: "test", rates },
	);
	assert.equal(parts.usd, 0.35);
	assert.equal(parts.source, "logged");
});

test("costOfUsage computes tokens times the model rate when no cost is logged", () => {
	const rates = loadModelRates(ROOT);
	const cost = costOfUsage(
		{ input: 1000, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 1000 },
		{ model: "test-model", provider: "test", rates },
	);
	assert.deepEqual(cost, { usd: 0.002, source: "rates" });
});

test("costOfUsage is unknown (null), never 0, when rate or token fields are missing", () => {
	const rates = loadModelRates(ROOT);
	const noRate = costOfUsage(
		{ input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20 },
		{ model: "mystery-model", provider: "test", rates },
	);
	assert.equal(noRate.usd, null);
	assert.equal(noRate.source, "unknown");
	assert.match(noRate.reason, /no rate for model mystery-model/);
	const missingToken = costOfUsage({ input: 10 }, { model: "test-model", provider: "test", rates });
	assert.equal(missingToken.usd, null);
	assert.equal(missingToken.source, "unknown");
	const noUsage = costOfUsage(null, { rates });
	assert.equal(noUsage.usd, null);
});

test("a known zero cost stays zero, not unknown", () => {
	const rates = loadModelRates(ROOT);
	const zero = costOfUsage({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } }, { model: "test-model", provider: "test", rates });
	assert.deepEqual(zero, { usd: 0, source: "logged" });
});

test("dedupeRows keeps the first of an exact repeated row and reports how many it dropped", () => {
	const rows = [{ a: 1 }, { b: 2 }, { a: 1 }, { a: 1 }];
	const out = dedupeRows(rows);
	assert.deepEqual(out.rows, [{ a: 1 }, { b: 2 }]);
	assert.equal(out.duplicates, 2);
});

test("readSessionUsage sums deduplicated usage and never returns message content", async () => {
	const rates = loadModelRates(ROOT);
	const summary = await readSessionUsage(TASK_A_SESSION, rates);
	assert.equal(summary.exists, true);
	assert.equal(summary.calls, 2);
	assert.equal(summary.duplicates, 2);
	assert.equal(summary.unknown_calls, 0);
	assert.equal(summary.known_usd, 0.007);
	assert.deepEqual(summary.sources, { logged: 1, rates: 1, unknown: 0 });
	assert.deepEqual(summary.models, ["test-model"]);
	assert.equal(summary.last_activity, "2026-12-28T09:00:04.000Z");
	const serialized = JSON.stringify(summary);
	assert.equal(serialized.includes("SECRET-"), false);
	assert.equal(serialized.includes("content"), false);
});

test("readSessionUsage marks a call with no usable rate as unknown, never 0", async () => {
	const rates = loadModelRates(ROOT);
	const summary = await readSessionUsage(TASK_C_SESSION, rates);
	assert.equal(summary.calls, 1);
	assert.equal(summary.known_usd, 0);
	assert.equal(summary.unknown_calls, 1);
	assert.equal(summary.usd, undefined);
	assert.deepEqual(summary.sources, { logged: 0, rates: 0, unknown: 1 });
});

test("readSessionUsage reports a missing file as unknown with a reason", async () => {
	const summary = await readSessionUsage(path.join(ROOT, "sessions", "missing.jsonl"), new Map());
	assert.equal(summary.exists, false);
	assert.equal(summary.calls, 0);
	assert.equal(summary.known_usd, 0);
	assert.equal(summary.reason, "session file missing");
});

test("readSessionUsage is idempotent across repeated reads", async () => {
	const rates = loadModelRates(ROOT);
	const a = await readSessionUsage(TASK_A_SESSION, rates);
	const b = await readSessionUsage(TASK_A_SESSION, rates);
	assert.deepEqual(a, b);
});

test("formatUsd prints unknown for anything that is not a finite number", () => {
	assert.equal(formatUsd(null), "unknown");
	assert.equal(formatUsd(undefined), "unknown");
	assert.equal(formatUsd(Number.NaN), "unknown");
	assert.equal(formatUsd(Infinity), "unknown");
	assert.equal(formatUsd(0), "$0.000000");
	assert.equal(formatUsd(0.1234567), "$0.123457");
});
