/**
 * Covers the content-free measurement pieces of the Overleg budget:
 * `agent/extensions/lib/overleg-budget.ts` (provider-shaped tools, model-visible messages, OM
 * summary lookup), `agent/extensions/lib/overleg-measurement.ts` (per-call trace: projection
 * estimate vs serialized payload estimate vs provider exact usage/footer) and the
 * estimate/exact labels in `agent/extensions/lib/usage-format.ts`.
 *
 * Regression: a projection over raw session entries (compaction `details`/`systemMessage`, entry
 * metadata) and registry tool objects (`outputSchema`, `promptGuidelines`, `sourceInfo`) printed
 * `~128936` as if exact while Astra reported 54098 input incl cache + 1912 output = 56010 and the
 * footer showed 56k. The fix measures only what the provider receives, labels every estimate and
 * records provider usage as exact.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";

const budget = await import("../lib/overleg-budget.ts");
const measurement = await import("../lib/overleg-measurement.ts");
const format = await import("../lib/usage-format.ts");

const {
	measureParts,
	measurePayload,
	measurePayloadChars,
	modelVisibleMessages,
	omSummaryOf,
	providerTools,
} = budget;
const {
	createCallTrace,
	explainDifference,
	formatCallTrace,
	formatTraceReport,
	readExactUsage,
	recordPayload,
	recordUsage,
} = measurement;
const { fmtEstimateTokens, fmtExactTokens, fmtExactAccounting, fmtTokens } = format;

describe("overleg-budget measurement shapes", () => {
	test("providerTools keeps only the declarations the provider receives", () => {
		const tools = [
			{
				name: "read",
				description: "read a file",
				parameters: { type: "object", properties: { path: { type: "string" } } },
				outputSchema: { huge: "o".repeat(5000) },
				promptGuidelines: ["g".repeat(2000)],
				exposure: "direct",
				sourceInfo: { path: "/home/x/read.ts", bytes: 9 },
				annotations: { title: "Read" },
			},
		];
		const shaped = providerTools(tools) as any[];
		assert.deepEqual(shaped, [
			{
				name: "read",
				description: "read a file",
				parameters: { type: "object", properties: { path: { type: "string" } } },
			},
		]);
		assert.equal("outputSchema" in shaped[0], false);
		assert.equal("promptGuidelines" in shaped[0], false);
		assert.equal("sourceInfo" in shaped[0], false);
		// Missing fields are not invented, non-arrays and primitives pass through untouched.
		assert.deepEqual(providerTools([{ name: "x" }]), [{ name: "x" }]);
		assert.equal(providerTools("nope"), "nope");
		assert.equal(providerTools(undefined), undefined);
		assert.deepEqual(providerTools([null, 5]), [null, 5]);
	});

	test("modelVisibleMessages prefers the session projection and falls back safely", () => {
		const visible = [{ role: "user", content: "hi" }];
		const manager = {
			buildContextEntries: () => [{ type: "compaction", summary: "raw", details: { huge: true } }],
			buildSessionProjection: () => ({ messages: visible }),
		};
		assert.deepEqual(modelVisibleMessages(manager), visible);

		const entriesOnly = { buildContextEntries: () => [{ type: "message" }] };
		assert.deepEqual(modelVisibleMessages(entriesOnly), [{ type: "message" }]);

		// A throwing projection falls back to the entries; both throwing or absent gives undefined.
		const fallback = {
			buildSessionProjection: () => {
				throw new Error("boom");
			},
			buildContextEntries: () => [{ type: "message", ok: true }],
		};
		assert.deepEqual(modelVisibleMessages(fallback), [{ type: "message", ok: true }]);
		// A projection without a messages array falls back to the entries too.
		const notAnArray = {
			buildSessionProjection: () => ({ messages: "not-an-array" }),
			buildContextEntries: () => [{ type: "message", fallback: true }],
		};
		assert.deepEqual(modelVisibleMessages(notAnArray), [{ type: "message", fallback: true }]);
		const broken = {
			buildSessionProjection: () => ({ messages: "not-an-array" }),
			buildContextEntries: () => {
				throw new Error("boom");
			},
		};
		assert.equal(modelVisibleMessages(broken), undefined);
		assert.equal(modelVisibleMessages(undefined), undefined);
		assert.equal(modelVisibleMessages(null), undefined);
	});

	test("omSummaryOf reads a raw compaction entry and a model-visible compactionSummary message", () => {
		assert.equal(omSummaryOf([{ type: "compaction", summary: "raw summary" }]), "raw summary");
		assert.equal(
			omSummaryOf([
				{ role: "user", content: "hi" },
				{ role: "compactionSummary", summary: "visible summary", tokensBefore: 5, timestamp: 1 },
			]),
			"visible summary",
		);
		assert.equal(omSummaryOf([{ role: "compactionSummary", summary: 42 }]), undefined);
		assert.equal(omSummaryOf("nope"), undefined);
	});

	test("the projection gap: raw session entries and registry tools are ~128936, model-visible content is ~56k", () => {
		// Reproduces the recorded session shape: a 75,741-char stored OM summary inside a raw
		// compaction entry that also carries 79,848 chars of details and a 26,565-char systemMessage,
		// plus registry tool metadata that is never serialized to the provider.
		const summaryChars = 75_741;
		const tailChars = 47_581;
		const rawEntries = [
			{
				type: "compaction",
				id: "c1",
				parentId: "m0",
				timestamp: 1,
				summary: "s".repeat(summaryChars),
				details: "d".repeat(79_848),
				systemMessage: "m".repeat(26_565),
			},
			{ type: "message", message: { role: "tool_result", content: "t".repeat(tailChars) } },
		];
		const visible = [
			{ role: "compactionSummary", summary: "s".repeat(summaryChars), tokensBefore: 59_811, timestamp: 1 },
			{ role: "toolResult", content: "t".repeat(tailChars) },
		];
		const registryTools = [
			{
				name: "read",
				description: "read a file",
				parameters: { type: "object" },
				outputSchema: "o".repeat(120_000),
				promptGuidelines: ["g".repeat(40_000)],
				sourceInfo: { path: "/x", bytes: 1 },
			},
		];
		const oldProjection = measureParts({ system: "system", tools: registryTools, messages: rawEntries });
		const fixedProjection = measureParts({
			system: "system",
			tools: providerTools(registryTools),
			messages: modelVisibleMessages({ buildSessionProjection: () => ({ messages: visible }) }),
		});
		assert.ok(oldProjection.tokens > 70_000, `raw projection ${oldProjection.tokens} includes details/registry metadata`);
		assert.ok(fixedProjection.tokens < 40_000, `model-visible projection ${fixedProjection.tokens} is near the payload`);
		assert.equal(oldProjection.messagesChars, JSON.stringify(rawEntries).length);
		assert.equal(fixedProjection.messagesChars, JSON.stringify(visible).length);
		assert.ok(fixedProjection.chars < oldProjection.chars);
		// The provider reported 56010 total (54098 input incl cache + 1912 output); the fixed
		// estimate is in the same ballpark, the old one was 2.3x off and unlabelled.
		const trace = createCallTrace(1, 16_000, fixedProjection);
		recordPayload(trace, 210_000);
		recordUsage(trace, { input: 54_098, cacheRead: 0, cacheWrite: 0, output: 1_912, totalTokens: 56_010 });
		const explanation = explainDifference(trace);
		assert.match(explanation, /projection ~\d+ tokens \(estimate, ceil\(chars\/4\)\) vs provider exact 56010 tokens \(provider exact\)/);
		assert.match(explanation, /serialized payload ~\d+ tokens \(estimate, ceil\(chars\/4\)\)/);
		assert.match(explanation, /raw session entries such as compaction details\/systemMessage and registry-only tool fields/);
		assert.match(explanation, /footer prints the provider's exact totalTokens/);
		// Same call under the old inflated projection: the ratio is ~2.3x and still labelled an estimate.
		const oldTrace = createCallTrace(2, 16_000, oldProjection);
		recordUsage(oldTrace, { input: 54_098, cacheRead: 0, cacheWrite: 0, output: 1_912, totalTokens: 56_010 });
		assert.match(
			explainDifference(oldTrace),
			/projection ~\d+ tokens \(estimate, ceil\(chars\/4\)\) vs provider exact 56010 tokens \(provider exact\) \(\d+\.\d+x\)/,
		);
	});
});

describe("exact provider usage accounting", () => {
	test("reads input, cache read, cache write and output separately and sums the prompt once", () => {
		const usage = readExactUsage({
			input: 8100,
			cacheRead: 40_000,
			cacheWrite: 500,
			output: 1912,
			totalTokens: 50_512,
			// Subsets of output/cacheWrite that must never be added twice.
			reasoning: 900,
			cacheWrite1h: 100,
		});
		assert.deepEqual(usage, {
			kind: "exact",
			input: 8100,
			cacheRead: 40_000,
			cacheWrite: 500,
			output: 1912,
			promptTokens: 48_600,
			total: 50_512,
			recordedTotal: 50_512,
		});
	});

	test("derives total from the components when totalTokens is absent, and ignores junk", () => {
		const derived = readExactUsage({ input: 10, cacheRead: 20, cacheWrite: 30, output: 40 });
		assert.equal(derived!.promptTokens, 60);
		assert.equal(derived!.total, 100);
		assert.equal(derived!.recordedTotal, null);
		// Negative, NaN, string and missing fields are treated as absent (or zeroed), never summed.
		const junk = readExactUsage({ input: -5, cacheRead: "9", cacheWrite: Number.NaN, output: 7, totalTokens: -1 });
		assert.deepEqual(junk, {
			kind: "exact",
			input: 0,
			cacheRead: 0,
			cacheWrite: 0,
			output: 7,
			promptTokens: 0,
			total: 7,
			recordedTotal: null,
		});
		assert.equal(readExactUsage(null), null);
		assert.equal(readExactUsage(undefined), null);
		assert.equal(readExactUsage({}), null);
		assert.equal(readExactUsage({ reasoning: 5, cacheWrite1h: 2 }), null);
	});

	test("labels: estimates say estimate, provider figures say provider exact", () => {
		assert.equal(fmtEstimateTokens(128_936), "~128936 tokens (estimate, ceil(chars/4))");
		assert.equal(fmtEstimateTokens(-1), "~0 tokens (estimate, ceil(chars/4))");
		assert.equal(fmtEstimateTokens(Number.NaN), "~0 tokens (estimate, ceil(chars/4))");
		assert.equal(fmtEstimateTokens(15_000.4), "~15000 tokens (estimate, ceil(chars/4))");
		assert.equal(fmtExactTokens(56_010), "56010 tokens (provider exact)");
		assert.equal(fmtExactTokens(Number.NaN), "0 tokens (provider exact)");
		assert.equal(
			fmtExactAccounting({
				input: 54_098,
				cacheRead: 0,
				cacheWrite: 0,
				output: 1_912,
				promptTokens: 54_098,
				total: 56_010,
			}),
			"input 54098 + cache read 0 + cache write 0 = prompt 54098; output 1912; total 56010 (provider exact)",
		);
		assert.equal(fmtTokens(56_010), "56k");
	});
});

describe("per-call trace", () => {
	const projection = measureParts({ system: "sys", tools: [], messages: [{ role: "user", content: "hi" }] });

	test("records projection, payload, exact usage and the footer figure, and labels each one", () => {
		const trace = createCallTrace(3, 16_000, projection);
		assert.equal(trace.call, 3);
		assert.equal(trace.deferred, false);
		assert.equal(trace.payload, null);
		assert.equal(trace.usage, null);
		assert.equal(trace.footer, null);
		recordPayload(trace, 64_000);
		assert.deepEqual(trace.payload, { chars: 64_000, tokens: 16_000 });
		recordPayload(trace, Number.NaN);
		assert.deepEqual(trace.payload, { chars: 0, tokens: 0 });
		recordPayload(trace, 64_001);
		recordUsage(trace, { input: 54_098, cacheRead: 0, cacheWrite: 0, output: 1_912, totalTokens: 56_010 });
		assert.equal(trace.footer, 56_010);
		const text = formatCallTrace(trace);
		assert.match(text, /^overleg-measure call 3 \(limit 16000, content-free\)/);
		assert.match(text, /projection estimate: ~\d+ tokens \(estimate, ceil\(chars\/4\)\)/);
		assert.match(text, /payload estimate\s+: ~16001 tokens \(estimate, ceil\(chars\/4\)\) — 64001 serialized chars/);
		assert.match(text, /provider exact\s+: input 54098 \+ cache read 0 \+ cache write 0 = prompt 54098; output 1912; total 56010 \(provider exact\)/);
		assert.match(text, /footer\s+: 56010 tokens \(provider exact totalTokens, 56k\)/);
		assert.equal(text.includes("(estimate, ceil(chars/4)) of"), false);
	});

	test("a trace with no payload or usage says so instead of inventing a number", () => {
		const trace = createCallTrace(1, 16_000, projection);
		trace.deferred = true;
		const text = formatCallTrace(trace);
		assert.match(text, /call 1 \(not sent\)/);
		assert.match(text, /payload estimate\s+: not measured/);
		assert.match(text, /provider exact\s+: no provider usage recorded/);
		assert.match(text, /footer\s+: no provider usage recorded/);
		assert.match(text, /with no provider usage recorded yet/);
	});

	test("recordUsage ignores unusable usage and keeps the trace's null usage", () => {
		const trace = createCallTrace(1, 16_000, projection);
		assert.equal(recordUsage(trace, null), false);
		assert.equal(recordUsage(trace, { reasoning: 3 }), false);
		assert.equal(trace.usage, null);
		assert.equal(trace.footer, null);
		assert.equal(recordUsage(trace, { input: 5, output: 6 }), true);
		assert.equal(trace.footer, 11, "footer uses the derived total when totalTokens is absent");
		assert.equal(recordUsage(null, { input: 1 }), false);
		recordPayload(null, 100);
		// A second usage record overwrites the trace rather than summing calls.
		recordUsage(trace, { input: 2, output: 3, totalTokens: 5 });
		assert.equal(trace.footer, 5);
	});

	test("formatTraceReport lists newest first and says when nothing was measured", () => {
		assert.match(formatTraceReport([]), /no Overleg Astra call measured yet/);
		const a = createCallTrace(1, 16_000, projection);
		const b = createCallTrace(2, 16_000, projection);
		const report = formatTraceReport([a, b]);
		assert.match(report, /^overleg-measure \(content-free: estimates are ceil\(chars\/4\), provider figures are exact\)/);
		assert.ok(report.indexOf("call 2") < report.indexOf("call 1"), "newest call first");
	});
});
