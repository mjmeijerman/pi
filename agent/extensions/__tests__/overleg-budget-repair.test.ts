/**
 * Covers agent/extensions/lib/overleg-budget.ts and agent/extensions/overleg-router.ts:
 * fitting every Overleg request inside the hard 16k limit at 8k/12k/16k, tool/system reduction,
 * retrieval references for old tool output, preserved critical state and latest failure,
 * clear recovery notices with no silent model fallback, the ~17,593 insufficient-space regression,
 * the 50,748-token post-compaction regression on Astra and DeepSeek, and provider-context
 * calibration so a chars/4 overestimate does not falsely block an 11.3k real prompt.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";

const budget = await import("../lib/overleg-budget.ts");
const router = await import("../overleg-router.ts");
const fake = await import("./helpers/fake-pi.ts");

const {
	ASTRA_MAX_TOKENS,
	BUDGET_MARKER,
	MIN_KEEP_CHARS,
	TOOL_DESCRIPTION_MAX_CHARS,
	applyOmOverride,
	calibrateTokens,
	clipForRequest,
	budgetReasonText: _unused = undefined,
	condenseOm,
	estimateTokens,
	fitAstraRequest,
	measureParts,
	omMarker,
	planAstraBudget,
	reduceTools,
	shrinkSystem,
	toolRetrievalReference,
	trimMessagesToBudget,
} = budget as any;

const {
	BUDGET_RECOVERY_TEXT,
	applyRequestOverrides,
	budgetBlockedNoticeText,
	budgetNoticeText,
	budgetTrimmedNoticeText,
	contextCalibration,
	createOverlegRouter,
	createRouterState,
	manualBudgetNoticeText,
} = router;

function tool(name: string, description = "x", parameters: any = { type: "object" }) {
	return { name, description, parameters };
}

describe("overleg budget repair: fitAstraRequest at 8k/12k/16k", () => {
	for (const limitTokens of [8000, 12_000, ASTRA_MAX_TOKENS]) {
		test(`a realistic oversized request fits at ${limitTokens} tokens, keeping critical state and the latest failure`, () => {
			const oldOutput = "old output ".repeat(10_000);
			const secondOld = "grep hits ".repeat(5000);
			const failure = "FAIL test suite\nAssertionError: budget failed\n" + "detail ".repeat(400);
			const messages = [
				{ role: "user", content: "Earlier chat" },
				{ role: "assistant", content: "Goal: keep Astra usable\nAgreement: never silently fall back" },
				{
					role: "toolResult",
					toolName: "read",
					toolCallId: "call_old",
					content: "path=/repo/src/a.ts " + oldOutput,
				},
				{ role: "assistant", content: "Constraint: preserve original session\nOpen work: verify the repair" },
				{
					role: "toolResult",
					toolName: "bash",
					toolCallId: "call_older2",
					content: secondOld,
				},
				{ role: "assistant", content: "Decision: use retrieval pointers for old tool output\nNext step: run the gates" },
				{
					role: "toolResult",
					toolName: "bash",
					toolCallId: "call_fail",
					isError: true,
					content: failure,
				},
				{ role: "user", content: "Please continue" },
			];
			const fit = fitAstraRequest({
				parts: { system: "system prompt", tools: [tool("read")], messages },
				limitTokens,
				summarize: condenseOm,
			});
			assert.equal(fit.allowed, true);
			assert.ok(fit.finalTokens <= limitTokens);
			assert.ok(measureParts({ system: fit.system, tools: fit.tools, messages: fit.messages }).tokens <= limitTokens);
			const text = JSON.stringify(fit.messages);
			assert.ok(text.includes("Goal: keep Astra usable"));
			assert.ok(text.includes("Agreement: never silently fall back"));
			assert.ok(text.includes("Constraint: preserve original session"));
			assert.ok(text.includes("Open work: verify the repair"));
			assert.ok(text.includes("Decision: use retrieval pointers for old tool output"));
			assert.ok(text.includes("Next step: run the gates"));
			assert.ok(text.includes("FAIL test suite"));
			assert.ok(text.includes("context_retrieval"));
			assert.equal(fit.messages.some((m: any) => m.role === "toolResult" && String(m.content).includes("old output old output")), false);
			assert.ok(fit.messages.some((m: any) => m.role === "toolResult" && String(m.content).includes("AssertionError")));
			assert.equal(fit.reason, "trimmed");
			assert.equal(fit.changedMessages, true);
		});
	}

	test("fits returns the untouched parts with exact shape", () => {
		const parts = { system: "sys", tools: [tool("read")], messages: [{ role: "user", content: "hi" }] };
		const fit = fitAstraRequest({
			parts,
			limitTokens: 16_000,
			summarize: () => {
				throw new Error("must not summarize");
			},
		});
		assert.equal(fit.allowed, true);
		assert.equal(fit.reason, "fits");
		assert.equal(fit.changedMessages, false);
		assert.equal(fit.trimmedMessages, false);
		assert.equal(fit.changedTools, false);
		assert.equal(fit.changedSystem, false);
		assert.equal(fit.trimmedToolResults, 0);
		assert.deepEqual(fit.droppedTools, []);
		assert.equal(fit.messages, parts.messages);
		assert.equal(fit.tools, parts.tools);
		assert.equal(fit.system, parts.system);
		assert.equal(fit.condensed, null);
	});

	test("an over-limit request with a huge non-string system part is blocked with the final reason", () => {
		const fit = fitAstraRequest({
			parts: { system: { huge: "x".repeat(5000) }, tools: [], messages: [] },
			limitTokens: 100,
			summarize: condenseOm,
		});
		assert.equal(fit.allowed, false);
		assert.equal(fit.reason, "request-too-large");
		assert.ok(fit.finalTokens > 100);
	});

	test("system prompt over the 35% share is shortened with a visible marker and counted", () => {
		const system = "S".repeat(1000);
		const fit = fitAstraRequest({
			parts: { system, tools: [], messages: [{ role: "user", content: "hi" }] },
			limitTokens: 200,
			summarize: condenseOm,
		});
		// limitChars = 800, 35% = 280 chars.
		assert.equal(fit.allowed, true);
		assert.equal(fit.changedSystem, true);
		assert.equal(typeof fit.system, "string");
		assert.ok(String(fit.system).length <= 280);
		assert.ok(String(fit.system).includes(`${BUDGET_MARKER} system prompt shortened for this request;`));
		assert.ok(String(fit.system).includes("context_retrieval"));
	});

	test("system clipping runs a second time when huge tools leave no room, and empty clips to empty", () => {
		const fit = fitAstraRequest({
			parts: { system: "s".repeat(120), tools: { big: "t".repeat(500) }, messages: [] },
			limitTokens: 100,
			summarize: condenseOm,
		});
		assert.equal(fit.changedSystem, true);
		assert.equal(fit.system, "");
		assert.equal(fit.allowed, false);
	});

	test("an oversized toolset drops low-priority tools, keeps core tools and reports their names", () => {
		const tools = [
			tool("zeta", "z".repeat(100)),
			tool("read", "r".repeat(100)),
			{ name: "", description: "u", parameters: {} },
			null,
			{ name: "nodesc", description: 42, parameters: {} },
		];
		const fit = fitAstraRequest({
			parts: { system: "sys", tools, messages: [{ role: "user", content: "hi" }] },
			limitTokens: 100,
			summarize: condenseOm,
		});
		assert.equal(fit.changedTools, true);
		assert.ok(Array.isArray(fit.tools));
		assert.ok(fit.droppedTools.length > 0);
		assert.ok(fit.droppedTools.some((name: string) => name === "zeta" || name === "#2"));
	});

	test("a compaction summary is condensed when needed and the stored copy is untouched", () => {
		const summary = bigSummary(80_000);
		const messages = [
			{ role: "compactionSummary", summary, tokensBefore: 1 },
			{ role: "user", content: "hi" },
		];
		const fit = fitAstraRequest({
			parts: { system: "sys", tools: [], messages },
			limitTokens: 2000,
			summarize: condenseOm,
		});
		assert.equal(fit.allowed, true);
		assert.equal(fit.reason, "summarized");
		const out = (fit.messages as any[]).find((m) => m.role === "compactionSummary");
		assert.ok(out.summary.length < summary.length);
		assert.equal(messages[0].summary, summary);
		assert.ok(fit.condensed);
	});

	test("a raw compaction entry is condensed too", () => {
		const summary = bigSummary(80_000);
		const entries = [{ type: "compaction", summary, id: "c1" }];
		const merged = applyOmOverride(entries, "short");
		assert.equal(merged[0].summary, "short");
		const fit = fitAstraRequest({
			parts: { system: "sys", tools: [], messages: entries },
			omSummary: summary,
			limitTokens: 2000,
			summarize: condenseOm,
		});
		assert.equal(fit.allowed, true);
		assert.equal((fit.messages as any[])[0].summary.length < summary.length, true);
	});

	test("a request that cannot fit after trimming returns plan fields and keeps reasons", () => {
		const fit = fitAstraRequest({
			parts: { system: { huge: "x".repeat(9000) }, tools: [], messages: [{ role: "user", content: "hi" }] },
			limitTokens: 100,
			summarize: condenseOm,
		});
		assert.equal(fit.allowed, false);
		assert.equal(fit.reason, "request-too-large");
		assert.equal(fit.condensed, null);
		assert.ok(fit.finalTokens > 0);
	});
});

function bigSummary(chars: number): string {
	return `These are condensed memories from earlier in this session.\n${"OM observation line. ".repeat(Math.ceil(chars / 21))}`;
}

describe("overleg budget repair: message trimming", () => {
	test("non-array messages stay untouched; fitting arrays are untouched; summary text is excluded", () => {
		assert.deepEqual(trimMessagesToBudget("nope", 10), { messages: "nope", changed: false, trimmedToolResults: 0 });
		const small = [{ role: "user", content: "hi" }];
		assert.equal(trimMessagesToBudget(small, 1000).changed, false);
		const summary = "s".repeat(5000);
		const withSummary = [{ role: "compactionSummary", summary }, { role: "user", content: "hi" }];
		assert.equal(trimMessagesToBudget(withSummary, 200, summary.length).changed, false);
	});

	test("old tool outputs become retrieval references with tool, call, path and original size", () => {
		const messages = [
			{ role: "user", content: "old question" },
			{ role: "assistant", content: "old answer" },
			{
				role: "toolResult",
				toolName: "read",
				toolCallId: "call_1",
				content: "/repo/a.ts " + "z".repeat(2000),
			},
			{ role: "toolResult", toolName: "bash", toolCallId: "call_2", content: "latest result" },
			{ role: "user", content: "latest" },
		];
		const trimmed = trimMessagesToBudget(messages, 500);
		const out = trimmed.messages as any[];
		assert.equal(trimmed.changed, true);
		assert.equal(trimmed.trimmedToolResults, 1);
		const ref = out.find((m) => m.role === "toolResult" && String(m.content).includes("retrieval reference"));
		assert.ok(ref);
		assert.match(ref.content, /old tool output replaced by retrieval reference/);
		assert.match(ref.content, /tool=read/);
		assert.match(ref.content, /call=call_1/);
		assert.match(ref.content, /path=\/repo\/a\.ts/);
		assert.match(ref.content, /original=\d+ chars/);
		assert.match(ref.content, /read offset\/limit or context_retrieval/);
		assert.equal(JSON.stringify(out).includes("z".repeat(100)), false);
		assert.equal(JSON.stringify(out).includes("old question"), false);
		assert.equal(JSON.stringify(out).includes("old answer"), false);
	});

	test("without user messages the last two entries count as the recent tail", () => {
		const trimmed = trimMessagesToBudget(
			[
				{ role: "toolResult", toolName: "bash", content: "a".repeat(2000) },
				{ role: "toolResult", toolName: "bash", content: "b".repeat(2000) },
				{ role: "toolResult", toolName: "bash", content: "c".repeat(2000) },
			],
			1500,
		);
		const out = trimmed.messages as any[];
		assert.equal(out.length >= 2, true);
		assert.ok(JSON.stringify(out).includes("ccc") || JSON.stringify(out).includes("retrieval reference"));
	});

	test("the latest error tool result is kept over a newer non-error result; without errors the newest tool result is kept", () => {
		const withError = trimMessagesToBudget(
			[
				{ role: "user", content: "go" },
				{ role: "toolResult", toolName: "bash", isError: true, content: "AssertionError: boom" },
				{ role: "toolResult", toolName: "read", content: "newer ok output" },
			],
			500,
		);
		const errOut = withError.messages as any[];
		assert.ok(JSON.stringify(errOut).includes("AssertionError: boom"));

		const noError = trimMessagesToBudget(
			[
				{ role: "user", content: "go" },
				{ role: "toolResult", toolName: "read", content: "first ok output" },
				{ role: "toolResult", toolName: "read", content: "newest ok output" },
			],
			500,
		);
		const out = noError.messages as any[];
		assert.ok(JSON.stringify(out).includes("newest ok output"));
	});

	test("error text without isError is treated as the relevant failure", () => {
		const messages = [
			{ role: "user", content: "go" },
			{ role: "toolResult", toolName: "bash", content: "FAIL test thing" },
			{ role: "toolResult", toolName: "bash", content: "quiet output" },
		];
		const out = trimMessagesToBudget(messages, 400).messages as any[];
		assert.ok(JSON.stringify(out).includes("FAIL test thing"));
	});

	test("critical state lines become one retained-state note with all categories", () => {
		const messages = [
			{ role: "assistant", content: "Goal: ship\nAgreement: keep it\nConstraint: no drop\nOpen work: tests\nNext step: commit" },
			{ role: "user", content: "x".repeat(5000) },
		];
		const out = trimMessagesToBudget(messages, 600).messages as any[];
		const note = out.find((m) => typeof m.content === "string" && m.content.startsWith("[pi context-retention] retained state"));
		assert.ok(note);
		for (const part of [
			"agreements, open work and decisions kept for this request",
			"full text stays in the session history",
			"fetch with read offset/limit or context_retrieval",
			"Goal: ship",
			"Agreement: keep it",
			"Constraint: no drop",
			"Open work: tests",
			"Next step: commit",
		]) {
			assert.ok(note.content.includes(part), part);
		}
		assert.ok(note.content.includes("\n- Goal: ship"));
	});

	test("raw session wrapper entries and block-content messages are trimmed and preserved in shape", () => {
		const wrapped = {
			type: "message",
			message: { role: "tool_result", toolName: "read", content: "q".repeat(3000) },
		};
		const blocks = {
			role: "assistant",
			content: [
				{ type: "text", text: "A".repeat(1000) },
				{ type: "text", text: "B".repeat(1000) },
				{ type: "image", source: "keep" },
			],
		};
		const noTextBlock = { role: "assistant", content: [{ type: "image", source: "keep" }] };
		const stringEntry = "M".repeat(2000);
		const newer = { role: "toolResult", toolName: "read", content: "newest" };
		const out = trimMessagesToBudget([wrapped, { role: "user", content: "last" }, blocks, noTextBlock, stringEntry, newer], 5000).messages as any[];
		const wrappedOut = out.find((m) => m.type === "message");
		assert.equal(typeof wrappedOut.message.content, "string");
		assert.ok(wrappedOut.message.content.includes("retrieval reference"));
		const blocksOut = out.find((m) => m.role === "assistant" && Array.isArray(m.content));
		assert.equal(typeof blocksOut.content[0].text, "string");
		assert.ok(blocksOut.content.some((b: any) => b.type === "image" && b.source === "keep"));
		assert.ok(out.some((m) => m.role === "assistant" && m.content.some((b: any) => b.type === "text" && b.text.length >= 0)));
	});

	test("non-text tool content without a text block gets a new text block when replaced by a retrieval reference", () => {
		const oldImage = { role: "toolResult", toolName: "read", content: [{ type: "image", source: "x" }] };
		const oldText = { role: "toolResult", toolName: "bash", content: "z".repeat(1000) };
		const newer = { role: "toolResult", toolName: "bash", content: "latest ok" };
		const out = trimMessagesToBudget([{ role: "user", content: "go" }, oldImage, oldText, newer], 700).messages as any[];
		const oldOut = out.find((m: any) => m.toolName === "read");
		assert.equal(Array.isArray(oldOut.content), true);
		assert.ok(oldOut.content.some((b: any) => b.type === "image" && b.source === "x"));
		assert.ok(oldOut.content.some((b: any) => b.type === "text" && b.text.includes("retrieval reference")));
	});

	test("an over-budget protected-only transcript clips the message with the visible marker", () => {
		const messages = [{ role: "user", content: "U".repeat(500) }];
		const trimmed = trimMessagesToBudget(messages, 240);
		const out = trimmed.messages as any[];
		assert.ok(out[0].content.length <= 240);
		assert.ok(out[0].content.includes("message shortened for this request;"));
		assert.ok(out[0].content.includes("full original stays in the session history"));
	});

	test("a tiny budget can reduce a protected message to an empty string and stays within the budget", () => {
		const trimmed = trimMessagesToBudget([{ role: "user", content: "U".repeat(500) }], 20);
		const out = trimmed.messages as any[];
		assert.equal(typeof out[0].content, "string");
		assert.ok(out[0].content.length <= 20);
	});

	test("a budget with only a summary cannot keep blowing up the loop", () => {
		const summary = "s".repeat(80);
		const trimmed = trimMessagesToBudget([{ role: "compactionSummary", summary }], 0, summary.length);
		assert.equal(trimmed.changed, true);
	});

	test("tool output content block replacement and missing fields", () => {
		const msg = {
			role: "toolResult",
			content: [{ type: "text", text: "big ".repeat(1000) }, { type: "image", source: "pic" }],
		};
		const ref = toolRetrievalReference(msg);
		assert.match(ref, /old tool output replaced by retrieval reference:/);
		assert.match(ref, /original=\d+ chars/);
		assert.equal(ref.includes("tool="), false);
		assert.equal(ref.includes("call="), false);
		assert.equal(ref.includes("path="), false);
		assert.match(ref, /context_retrieval/);
		assert.equal(ref.includes("Stryker was here!"), false);
		assert.ok(ref.includes("reference: original="));
	});
});

describe("overleg budget repair: tools, system and notices", () => {
	test("reduceTools passes non-arrays and already-fitting arrays through", () => {
		assert.deepEqual(reduceTools("x", 100), { tools: "x", changed: false, dropped: [] });
		const tools = [tool("read", "short")];
		const same = reduceTools(tools, 1000);
		assert.equal(same.changed, false);
		assert.deepEqual(same.tools, tools);
		assert.deepEqual(same.dropped, []);
	});

	test("reduceTools clips long descriptions with the exact visible marker and keeps harmless entries", () => {
		const long = "d".repeat(TOOL_DESCRIPTION_MAX_CHARS + 100);
		const tools = [tool("read", long), null, { name: "nodesc", description: 42, parameters: {} }];
		const res = reduceTools(tools, 10_000);
		assert.equal(res.changed, true);
		const described = res.tools[0];
		assert.equal(described.description.endsWith(" …[tool description shortened for this request]"), true);
		assert.equal(described.description.length <= TOOL_DESCRIPTION_MAX_CHARS, true);
		assert.equal(res.tools[1], null);
		assert.deepEqual(res.tools[2], tools[2]);
		assert.deepEqual(res.dropped, []);
	});

	test("reduceTools drops tools by priority and labels unnamed tools by index", () => {
		const tools = [tool("zeta", "z".repeat(200)), tool("read", "r".repeat(200)), { parameters: {} }];
		const res = reduceTools(tools, 300);
		assert.equal(res.changed, true);
		assert.ok(Array.isArray(res.tools));
		assert.equal(res.dropped.some((d: string) => d === "zeta" || d === "#2" || d === "read"), true);
		assert.equal(res.dropped.length > 0, true);
	});

	test("reduceTools with room for nothing drops every tool", () => {
		const res = reduceTools([tool("read"), tool("bash")], 1);
		assert.deepEqual(res.tools, []);
		assert.equal(res.changed, true);
		assert.deepEqual(res.dropped, ["read", "bash"]);
	});

	test("reduceTools keeps core tools before unknown tools when space is tight", () => {
		const tools = [tool("custom", "c"), tool("read", "r")];
		const res = reduceTools(tools, 120);
		assert.equal(res.changed, true);
		assert.equal(res.tools.some((t: any) => t.name === "read"), true);
	});

	test("shrinkSystem handles non-strings, fitting strings, long markers and tiny budgets", () => {
		assert.deepEqual(shrinkSystem(undefined, 10), { system: undefined, changed: false });
		assert.deepEqual(shrinkSystem(123, 10), { system: 123, changed: false });
		assert.deepEqual(shrinkSystem("short", 10), { system: "short", changed: false });
		const clipped = shrinkSystem("x".repeat(1000), 400);
		assert.equal(clipped.changed, true);
		assert.equal(String(clipped.system).length <= 400, true);
		assert.ok(String(clipped.system).includes("[overleg-budget] system prompt shortened for this request; original=1000 chars"));
		const tiny = shrinkSystem("y".repeat(1000), 5);
		assert.equal(tiny.changed, true);
		assert.equal(tiny.system, "yyyyy");
	});

	test("calibrateTokens and fitAstraRequest use the provider/estimate calibration ratio", () => {
		assert.equal(calibrateTokens(17_769, 11_908 / 17_769), 11_908);
		assert.equal(calibrateTokens(100, 1), 100);
		const big = {
			system: "system prompt",
			tools: [tool("read")],
			messages: [
				{ type: "compaction", summary: "s".repeat(6000) },
				{ type: "message", message: { role: "user", content: "x".repeat(68_000) } },
			],
		};
		const estimate = measureParts(big).tokens;
		assert.ok(estimate > ASTRA_MAX_TOKENS);
		const fit = fitAstraRequest({
			parts: big,
			omSummary: "s".repeat(6000),
			limitTokens: ASTRA_MAX_TOKENS,
			calibration: 11_908 / estimate,
			summarize: condenseOm,
		});
		assert.equal(fit.allowed, true);
		assert.equal(fit.reason, "fits", "a calibrated provider count under 16k is allowed untouched");
		assert.equal(fit.changedMessages, false);
		assert.equal(fit.changedTools, false);
		assert.equal(fit.changedSystem, false);
		assert.equal(fit.finalTokens, 11_908);
		// A calibration of zero, NaN or negative falls back to no calibration.
		for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
			const uncalibrated = fitAstraRequest({
				parts: big,
				omSummary: "s".repeat(6000),
				limitTokens: ASTRA_MAX_TOKENS,
				calibration: bad,
				summarize: condenseOm,
			});
			assert.equal(uncalibrated.projectedTokens, estimate, String(bad));
		}
	});

	test("contextCalibration returns the provider ratio and falls back to 1 on missing or bad usage", () => {
		assert.equal(contextCalibration({}, 17_000), 1);
		assert.equal(contextCalibration({ getContextUsage: () => ({ tokens: 12_000 }) }, 0), 1);
		assert.equal(contextCalibration({ getContextUsage: () => ({ tokens: 12_000 }) }, 24_000), 0.5);
		assert.equal(
			contextCalibration(
				{
					getContextUsage: () => {
						throw new Error("boom");
					},
				},
				1000,
			),
			1,
		);
		for (const tokens of [undefined, null, "5", Number.NaN, 0, -4]) {
			assert.equal(contextCalibration({ getContextUsage: () => ({ tokens }) }, 1000), 1, String(tokens));
		}
	});

	test("a blocked request names the real blocker, not Observational Memory when OM is not the limit", () => {
		const base = { allowed: false, projectedTokens: 17_593, finalTokens: 17_593, condensed: null };
		const tooLarge = budgetNoticeText({ ...base, reason: "request-too-large" } as any, 16_000);
		assert.ok(tooLarge.includes("system prompt, tools and transcript exceed the limit after trimming"));
		assert.equal(tooLarge.includes("not enough room to condense Observational Memory"), false);
		assert.equal(tooLarge.includes("no Observational Memory summary to condense"), false);
		// The old-chars/4 false positive: a summary of 6000 chars plus the rest estimates >16k,
		// but the provider-grounded context usage 11.3k tokens says it fits.
		const summary = "s".repeat(6000);
		const parts = {
			system: "system prompt",
			tools: [tool("read")],
			messages: [
				{ type: "compaction", summary },
				{ type: "message", message: { role: "user", content: "x".repeat(68_000) } },
			],
		};
		const measured = measureParts(parts);
		assert.ok(measured.tokens > ASTRA_MAX_TOKENS);
		const oldPlan = planAstraBudget({
			projection: measured,
			omSummary: summary,
			limitTokens: ASTRA_MAX_TOKENS,
			summarize: condenseOm,
		});
		assert.equal(oldPlan.reason, "insufficient-space");
		assert.equal(oldPlan.allowed, false);
	});

	test("core tool priority covers every core name", () => {
		for (const name of ["read", "bash", "edit", "write", "grep", "glob", "context_retrieval"]) {
			const res = reduceTools([tool("custom"), tool(name)], 120);
			assert.equal(res.changed, true);
			assert.deepEqual((res.tools as any[]).map((t) => t.name), [name], name);
		}
	});

	test("applyOmOverride rewrites visible and raw summaries only, leaving other messages untouched", () => {
		const other = { role: "user", summary: "untouched", content: "x" };
		const visible = { role: "compactionSummary", summary: "old visible" };
		const raw = { type: "compaction", summary: "old raw" };
		const out = applyOmOverride([other, visible, raw], "new") as any[];
		assert.equal(out[0], other);
		assert.equal(out[1].summary, "new");
		assert.equal(out[2].summary, "new");
		assert.equal(visible.summary, "old visible");
		assert.equal(applyOmOverride([other, null, 5], "new"), undefined);
		assert.equal(applyOmOverride([], "new"), undefined);
		assert.equal(applyOmOverride([visible], ""), undefined);
		assert.equal(applyOmOverride([visible], null), undefined);
		assert.equal(applyOmOverride("not-array", "new"), undefined);
	});

	test("entry text reads nested blocks and summaries and ignores malformed blocks", () => {
		const content = [
			null,
			5,
			{ type: "image", text: "ignored image text" },
			{ type: "text", text: 7 },
			{ type: "text", text: "ok" },
			{ type: "text", text: "second" },
		];
		const direct = toolRetrievalReference({ role: "toolResult", content });
		assert.ok(direct.includes("original=9 chars"));
		const wrapped = toolRetrievalReference({ type: "message", message: { role: "tool_result", content } });
		assert.ok(wrapped.includes("original=9 chars"));
		const summary = toolRetrievalReference({ role: "compactionSummary", summary: "abcd" });
		assert.ok(summary.includes("original=4 chars"));
		assert.ok(toolRetrievalReference({ role: "compactionSummary", summary: 42 }).includes("original=0 chars"));
		assert.ok(toolRetrievalReference({ type: "message", message: 5 }).includes("original=0 chars"));
		assert.ok(toolRetrievalReference("text entry").includes("original=0 chars"));
		assert.ok(toolRetrievalReference(null).includes("original=0 chars"));
		assert.ok(toolRetrievalReference({ message: { role: "toolResult", content: "hi" } }).includes("original=0 chars"));
	});

	test("replace tool output blocks: first text block is replaced, extras dropped, images kept, new text added when none", () => {
		const newer = { role: "toolResult", toolName: "bash", content: "latest ok" };
		const mixed = {
			role: "toolResult",
			toolName: "read",
			content: [
				null,
				5,
				{ type: "image", source: "img", text: "not a text block" },
				{ type: "text", text: 7 },
				{ type: "text", text: "old one", marker: "kept" },
				{ type: "text", text: "old two" },
				{ type: "text", text: "old three" },
				{ type: "image", source: "img2" },
			],
		};
		const hugeOld = { role: "toolResult", toolName: "bash", content: "z".repeat(2000) };
		const out = trimMessagesToBudget([{ role: "user", content: "go" }, hugeOld, mixed, newer], 600).messages as any[];
		const oldOut = out.find((m: any) => m.toolName === "read");
		assert.deepEqual(oldOut.content, [
			{ type: "image", source: "img", text: "not a text block" },
			{ type: "text", text: oldOut.content[1].text, marker: "kept" },
			{ type: "image", source: "img2" },
		]);
		assert.ok(oldOut.content[1].text.includes("retrieval reference"));
	});

	test("withBudgetEntryText adds content when a stubbed tool result has only summary or no content", () => {
		const newer = { role: "toolResult", toolName: "bash", content: "latest ok" };
		const summaryOnly = { role: "toolResult", toolName: "read", summary: "old" };
		const empty = { role: "toolResult", toolName: "read" };
		const hugeOld = { role: "toolResult", toolName: "bash", content: "z".repeat(2000) };
		const out = trimMessagesToBudget(
			[{ role: "user", content: "go" }, hugeOld, summaryOnly, empty, newer],
			1000,
		).messages as any[];
		const refs = out.filter((m: any) => m.role === "toolResult" && String(m.content).includes("retrieval reference"));
		assert.equal(refs.length, 3);
		assert.match(refs[0].content, /original=2000 chars/);
		assert.match(refs[1].content, /original=3 chars/);
		assert.match(refs[2].content, /original=0 chars/);
	});

	test("summary recognition keeps role and raw compaction entries and ignores a numeric summary", () => {
		const summary = "s".repeat(200);
		const messages = [
			null,
			{ role: "compactionSummary", summary },
			{ type: "compaction", summary },
			{ type: "compaction", summary: 5 },
			{ role: "user", content: "hi" },
		];
		const out = trimMessagesToBudget(messages, 100, 400).messages as any[];
		assert.equal(out.filter((m: any) => m && m.summary === summary).length, 2);
		assert.equal(out.some((m: any) => m && m.summary === 5), false);
		const malformed = trimMessagesToBudget([{ type: "compaction", summary: 5 }, { role: "user", content: "hi" }], 20);
		assert.equal(malformed.messages.some((m: any) => m && m.summary === 5), false);
	});

	test("clipForRequest respects the exact boundary, marker budget and empty slice", () => {
		assert.equal(clipForRequest("abc", 300, "note;"), "abc");
		assert.equal(clipForRequest("x".repeat(200), 200, "note;"), "x".repeat(200));
		assert.equal(clipForRequest("abcd", 4, "note;"), "abcd");
		const markerLen = ` …[overleg-budget] note; original=500 chars; full original stays in the session history (read offset/limit or context_retrieval).`.length;
		assert.equal(clipForRequest("x".repeat(500), markerLen, "note;"), "x".repeat(markerLen));
		assert.equal(clipForRequest("abcde", 20, "note;"), "abcde");
		const clipped = clipForRequest("abcdefghij", 8, "note;");
		assert.equal(clipped.length <= 8, true);
		assert.equal(clipped, "abcdefgh");
		const marked = clipForRequest("x".repeat(300), 200, "note;");
		assert.equal(marked.length <= 200, true);
		assert.ok(marked.includes("[overleg-budget] note; original=300 chars"));
		const noMarker = clipForRequest("x".repeat(300), 20, "note;");
		assert.equal(noMarker, "x".repeat(20));
		assert.equal(clipForRequest("x", 0, "note;"), "");
	});

	test("malformed entries are tolerated and a budget of zero can drop them", () => {
		const trimmed = trimMessagesToBudget([null, 5, { type: "message" }, { type: "message", message: null }, {}], 0);
		assert.equal(trimmed.changed, true);
		assert.deepEqual(trimmed.messages, []);
	});

	test("toolRetrievalReference includes all available metadata", () => {
		const ref = toolRetrievalReference({
			role: "toolResult",
			toolName: "bash",
			toolCallId: "c1",
			content: "/tmp/file.ts " + "x".repeat(100),
		});
		assert.equal(ref.includes("[overleg-budget] old tool output replaced by retrieval reference: tool=bash call=c1 path=/tmp/file.ts original="), true);
		assert.ok(ref.endsWith("Full original stays in the session history; retrieve with read offset/limit or context_retrieval."));
	});

	test("budgetTrimmedNoticeText reports counts and reduced tools", () => {
		const fit = {
			allowed: true,
			reason: "trimmed",
			projectedTokens: 20_000,
			finalTokens: 15_000,
			condensed: null,
			messages: [],
			tools: [],
			system: "",
			changedMessages: true,
			trimmedMessages: true,
			changedTools: true,
			changedSystem: false,
			trimmedToolResults: 2,
			droppedTools: ["zeta", "omega"],
		};
		const text = budgetTrimmedNoticeText(fit as any, 16_000);
		assert.ok(text.includes("[overleg-budget] request trimmed to ~15000 tokens (estimate, ceil(chars/4)) of limit 16000"));
		assert.ok(text.includes("2 old tool output(s) became retrieval references"));
		assert.ok(text.includes("reduced tools: zeta, omega"));
		assert.ok(text.includes("critical state kept"));
		assert.ok(text.includes("the session stays unchanged"));
		const plain = budgetTrimmedNoticeText({ ...fit, trimmedToolResults: 0, droppedTools: [] } as any);
		assert.equal(plain.includes("old tool output"), false);
		assert.equal(plain.includes("reduced tools"), false);
		assert.equal(plain.includes("Stryker was here!"), false);
		assert.ok(plain.endsWith("(critical state kept); the session stays unchanged."));
	});

	test("blocked notices carry the recovery step and no model switch, and unknown/trimmed plan labels are explicit", () => {
		const base = { allowed: false, projectedTokens: 17_593, finalTokens: 17_593, condensed: null };
		const blocked = budgetNoticeText({ ...base, reason: "insufficient-space" } as any, 16_000);
		assert.ok(blocked.includes("not enough room to condense Observational Memory"));
		assert.ok(blocked.includes("not sent before dispatch; nothing dropped and no other model sent."));
		assert.ok(blocked.includes(BUDGET_RECOVERY_TEXT));
		const manual = manualBudgetNoticeText({ ...base, reason: "no-om" } as any, 16_000);
		assert.ok(manual.includes("keeping Astra because you chose it, nothing dropped."));
		assert.ok(manual.includes("Recovery: your session is intact"));
		assert.equal(/DeepSeek|switch/.test(manual), false);
		const trimmed = budgetNoticeText({ ...base, allowed: true, reason: "trimmed" } as any, 16_000);
		assert.ok(trimmed.includes("request trimmed to fit the limit"));
		const labelled = budgetBlockedNoticeText({ ...base, reason: "still-over", finalTokens: 18_000 } as any, 16_000, "DeepSeek Flash high");
		assert.ok(labelled.includes("on DeepSeek Flash high"));
	});

	test("applyRequestOverrides rewrites tools, system or instructions only when present", () => {
		const state = createRouterState();
		assert.deepEqual(applyRequestOverrides(undefined, state), { payload: undefined, changed: false });
		assert.deepEqual(applyRequestOverrides(null, state), { payload: null, changed: false });
		assert.deepEqual(applyRequestOverrides("x", state), { payload: "x", changed: false });
		assert.deepEqual(applyRequestOverrides([], state), { payload: [], changed: false });
		const active = createRouterState();
		active.requestTools = [tool("read")];
		active.requestSystem = "new";
		assert.deepEqual(applyRequestOverrides(undefined, active), { payload: undefined, changed: false });
		assert.deepEqual(applyRequestOverrides(null, active), { payload: null, changed: false });
		const nonObject: any = Object.assign(() => {}, { tools: [tool("a")], system: "old", instructions: "inst" });
		assert.deepEqual(applyRequestOverrides(nonObject, active), { payload: nonObject, changed: false });
		const payload: any = { tools: [tool("a")], system: "old", instructions: "inst", messages: [] };
		assert.deepEqual(applyRequestOverrides(payload, state), { payload, changed: false });

		state.requestTools = [tool("read")];
		state.requestSystem = "new";
		const out = applyRequestOverrides(payload, state);
		assert.equal(out.changed, true);
		assert.deepEqual((out.payload as any).tools, [tool("read")]);
		assert.equal((out.payload as any).system, "new");
		assert.equal((out.payload as any).instructions, "inst");
		assert.deepEqual(payload.tools, [tool("a")], "input payload is not mutated");

		const instructionOnly = applyRequestOverrides({ instructions: "old", tools: [] }, state);
		assert.equal((instructionOnly.payload as any).instructions, "new");
		assert.equal(instructionOnly.changed, true);

		const toolsOnly = createRouterState();
		toolsOnly.requestTools = [tool("read")];
		const toolsOut = applyRequestOverrides({ tools: [tool("zeta")] }, toolsOnly);
		assert.equal(toolsOut.changed, true);
		assert.deepEqual((toolsOut.payload as any).tools, [tool("read")]);

		const systemOnly = createRouterState();
		systemOnly.requestSystem = "short";
		const systemOut = applyRequestOverrides({ system: "long" }, systemOnly);
		assert.equal(systemOut.changed, true);
		assert.equal((systemOut.payload as any).system, "short");
		state.requestTools = null;
		state.requestSystem = null;
		const neither = applyRequestOverrides({ tools: [] }, state);
		assert.equal(neither.changed, false);
		state.requestSystem = "new";
		const noTools = applyRequestOverrides({ tools: "not-array" }, state);
		assert.equal(noTools.changed, false);
	});

	test("post-compaction 70,887-char summary fits under 16k on Astra and on DeepSeek, with no silent fallback", async () => {
		const summary = "These are condensed memories from earlier in this session.\n" + "OM fact line about agreements.\n".repeat(2400);
		assert.ok(summary.length > 70_000);
		for (const limit of [8000, 12_000, 16_000]) {
			const fit = fitAstraRequest({
				parts: {
					system: "system prompt",
					tools: [tool("read")],
					messages: [
						{ type: "compaction", summary, id: "c1" },
						{ type: "message", message: { role: "tool_result", content: "z".repeat(120_000) } },
						{ type: "message", message: { role: "user", content: "Agreement: keep Astra" } },
					],
				},
				limitTokens: limit,
				summarize: condenseOm,
			});
			assert.equal(fit.allowed, true, `limit ${limit}`);
			assert.ok(fit.finalTokens <= limit);
			assert.ok(JSON.stringify(fit.messages).includes("Agreement: keep Astra"));
			assert.equal(JSON.stringify(fit.messages).includes(summary), false);
		}
		const model = { provider: "openai", id: "gpt-6.3-astra" };
		const deepseek = { provider: "deepseek", id: "deepseek-flash" };
		const models = new Map<string, any>([
			["openai/gpt-6.3-astra", model],
			["deepseek/deepseek-flash", deepseek],
		]);
		let aborts = 0;
		const entries = [
			{ type: "compaction", summary, id: "c1" },
			{ type: "message", message: { role: "tool_result", content: "z".repeat(120_000) } },
			{ type: "message", message: { role: "user", content: "Agreement: keep Astra" } },
		];
		const bundle = fake.createFakeCtx({
			model: deepseek,
			thinkingLevel: "high",
			getSystemPrompt: () => "system prompt",
			abort: () => {
				aborts += 1;
			},
			sessionManager: {
				getSessionFile: () => "/home/mark/.pi/agent/sessions/--proj--/overleg.jsonl",
				buildContextEntries: () => entries,
			},
			modelRegistry: {
				find: (p: string, id: string) => models.get(`${p}/${id}`),
				getProviderAuthStatus: () => ({ configured: true }),
				isUsingOAuth: () => true,
			},
		});
		const fakePi = fake.createFakePi({
			async setModel(m: any) {
				bundle.ctx.model = m;
				return true;
			},
			setThinkingLevel(level: string) {
				bundle.ctx.thinkingLevel = level;
			},
			getThinkingLevel: () => bundle.ctx.thinkingLevel,
			getAllTools: () => [tool("read")],
		});
		const r = createOverlegRouter(fakePi.pi, { env: { PI_SPACE_ROOT: "/nonexistent" } as any, now: () => 1_000_000 });
		await fakePi.emit("input", { text: "hoi", source: "interactive" }, bundle.ctx);
		await fakePi.emit("model_select", { model: deepseek, source: "set" }, bundle.ctx);
		await fakePi.emit("input", { text: "weer", source: "interactive" }, bundle.ctx);
		await fakePi.emit("turn_start", { turnIndex: 0 }, bundle.ctx);
		assert.equal(bundle.ctx.model.provider, "deepseek");
		assert.equal(aborts, 0, "the trimmed DeepSeek request fits, no blocked/fallback loop");
		const applied = (await fakePi.emit("context", { messages: entries }, bundle.ctx)).find((x: any) => x);
		assert.ok(applied);
		assert.ok(measureParts({ system: "system prompt", tools: [tool("read")], messages: applied.messages }).tokens <= 16_000);
		assert.ok(JSON.stringify(applied.messages).includes("Agreement: keep Astra"));
		assert.equal(JSON.stringify(applied.messages).includes(summary), false);
		assert.equal(r.state.manual, "deepseek");
	});

	test("router uses provider context usage to avoid the false 17.7k-vs-11.9k block on Astra and DeepSeek", async () => {
		const model = { provider: "openai", id: "gpt-6.3-astra" };
		const deepseek = { provider: "deepseek", id: "deepseek-flash" };
		const models = new Map<string, any>([
			["openai/gpt-6.3-astra", model],
			["deepseek/deepseek-flash", deepseek],
		]);
		const entries = [
			{ type: "compaction", summary: "s".repeat(6000), id: "c1" },
			{ type: "message", message: { role: "user", content: "x".repeat(68_000) } },
		];
		let aborts = 0;
		const bundle = fake.createFakeCtx({
			model: deepseek,
			thinkingLevel: "high",
			getSystemPrompt: () => "system prompt",
			abort: () => {
				aborts += 1;
			},
			getContextUsage: () => ({ tokens: 11_908, contextWindow: 120_000, percent: 9.9 }),
			sessionManager: {
				getSessionFile: () => "/sessions/x/overleg.jsonl",
				buildContextEntries: () => entries,
			},
			modelRegistry: {
				find: (p: string, id: string) => models.get(`${p}/${id}`),
				getProviderAuthStatus: () => ({ configured: true }),
				isUsingOAuth: () => true,
			},
		});
		const fakePi = fake.createFakePi({
			async setModel(m: any) {
				bundle.ctx.model = m;
				return true;
			},
			setThinkingLevel(level: string) {
				bundle.ctx.thinkingLevel = level;
			},
			getThinkingLevel: () => bundle.ctx.thinkingLevel,
			getAllTools: () => [tool("read")],
		});
		const r = createOverlegRouter(fakePi.pi, { env: { PI_SPACE_ROOT: "/nonexistent" } as any, now: () => 1_000_000 });
		await fakePi.emit("input", { text: "hoi", source: "interactive" }, bundle.ctx);
		await fakePi.emit("turn_start", { turnIndex: 0 }, bundle.ctx);
		assert.equal(bundle.ctx.model.provider, "openai");
		assert.equal(r.state.astraCalls, 1);
		assert.equal(aborts, 0);
		assert.equal(bundle.notices.length, 0, "no false insufficient-space warning");
		assert.equal(r.state.requestMessages, null);
		assert.equal(r.state.requestTools, null, "untouched allowed tools stay unset");
		assert.equal(r.state.requestSystem, null, "untouched allowed system stays unset");
		// The same calibrated 11.9k request on DeepSeek is allowed without trimming or blocking.
		await fakePi.emit("input", { text: "weer", source: "interactive" }, bundle.ctx);
		await fakePi.emit("model_select", { model: deepseek, source: "set" }, bundle.ctx);
		await fakePi.emit("turn_start", { turnIndex: 1 }, bundle.ctx);
		assert.equal(bundle.ctx.model.provider, "deepseek");
		assert.equal(aborts, 0);
		assert.equal(bundle.notices.length, 0);
	});

	test("router records tool/system overrides and applies only tools to payloads; empty payload events are ignored", async () => {
		const model = { provider: "openai", id: "gpt-6.3-astra" };
		const deepseek = { provider: "deepseek", id: "deepseek-flash" };
		const models = new Map<string, any>([
			["openai/gpt-6.3-astra", model],
			["deepseek/deepseek-flash", deepseek],
		]);
		let aborts = 0;
		const hugeTools = Array.from({ length: 60 }, (_, i) => tool(`tool${i}`, "d".repeat(400), { type: "object" }));
		const bundle = fake.createFakeCtx({
			model: deepseek,
			thinkingLevel: "high",
			getSystemPrompt: () => "s".repeat(80_000),
			abort: () => {
				aborts += 1;
			},
			sessionManager: {
				getSessionFile: () => "/sessions/x/overleg.jsonl",
				buildContextEntries: () => [{ type: "message", message: { role: "user", content: "hi" } }],
			},
			modelRegistry: {
				find: (p: string, id: string) => models.get(`${p}/${id}`),
				getProviderAuthStatus: () => ({ configured: true }),
				isUsingOAuth: () => true,
			},
		});
		const fakePi = fake.createFakePi({
			async setModel(m: any) {
				bundle.ctx.model = m;
				return true;
			},
			setThinkingLevel(level: string) {
				bundle.ctx.thinkingLevel = level;
			},
			getThinkingLevel: () => bundle.ctx.thinkingLevel,
			getAllTools: () => hugeTools,
		});
		const r = createOverlegRouter(fakePi.pi, {
			env: { PI_SPACE_ROOT: "/nonexistent", PI_OVERLEG_ASTRA_MAX_TOKENS: "4000" } as any,
			now: () => 1_000_000,
		});
		await fakePi.emit("input", { text: "hoi", source: "interactive" }, bundle.ctx);
		await fakePi.emit("turn_start", { turnIndex: 0 }, bundle.ctx);
		assert.equal(aborts, 0);
		assert.equal(bundle.notices[0].level, "info");
		assert.equal(typeof r.state.requestSystem, "string");
		assert.ok(Array.isArray(r.state.requestTools));
		const payload = { model: "gpt-6.3-astra", system: "old", tools: [tool("a")] };
		const out = (await fakePi.emit("before_provider_request", { payload }, bundle.ctx)).find((x: any) => x);
		assert.ok(out);
		assert.equal(out.system, r.state.requestSystem);
		assert.equal(out.tools.length, r.state.requestTools.length);
		const measuredPayloadTokens = r.state.payloadTokens;
		assert.ok(measuredPayloadTokens > 0);
		const undef = await fakePi.emit("before_provider_request", undefined, bundle.ctx);
		assert.equal(undef.some((x: any) => x !== undefined), false);
		assert.equal(r.state.payloadTokens, measuredPayloadTokens, "undefined payload event is ignored");
		const nullPayload = await fakePi.emit("before_provider_request", { payload: null }, bundle.ctx);
		assert.equal(nullPayload.some((x: any) => x !== undefined), false);
		assert.equal(r.state.payloadTokens, measuredPayloadTokens, "null payload event is ignored");
		const stringPayload = await fakePi.emit("before_provider_request", { payload: "x" }, bundle.ctx);
		assert.equal(stringPayload.some((x: any) => x !== undefined), false);
		assert.equal(r.state.payloadTokens, measuredPayloadTokens, "string payload event is ignored");
		r.state.omOverride = "condensed";
		const noEvent = await fakePi.emit("context", undefined, bundle.ctx);
		assert.equal(noEvent.some((x: any) => x !== undefined), false);
		r.state.omOverride = null;
	});

	test("router trims at 8k/12k/16k, keeps Astra and resumes; a truly unfittable request gets recovery and no fallback", async () => {
		for (const limit of [8000, 12_000, 16_000]) {
			const model = { provider: "openai", id: "gpt-6.3-astra" };
			const deepseek = { provider: "deepseek", id: "deepseek-flash" };
			const models = new Map<string, any>([
				["openai/gpt-6.3-astra", model],
				["deepseek/deepseek-flash", deepseek],
			]);
			const setCalls: string[] = [];
			let aborts = 0;
			const bundle = fake.createFakeCtx({
				model: deepseek,
				thinkingLevel: "high",
				getSystemPrompt: () => "system prompt",
				abort: () => {
					aborts += 1;
				},
				sessionManager: {
					getSessionFile: () => "/sessions/x/overleg.jsonl",
					buildContextEntries: () => [
						{
							type: "message",
							message: {
								role: "tool_result",
								toolName: "read",
								content: "/repo/a.ts " + "z".repeat(80_000),
							},
						},
						{ type: "message", message: { role: "user", content: "Agreement: keep Astra" } },
					],
				},
				modelRegistry: {
					find: (p: string, id: string) => models.get(`${p}/${id}`),
					getProviderAuthStatus: () => ({ configured: true }),
					isUsingOAuth: () => true,
				},
			});
			const fakePi = fake.createFakePi({
				async setModel(m: any) {
					bundle.ctx.model = m;
					setCalls.push(m.provider);
					return true;
				},
				setThinkingLevel(level: string) {
					bundle.ctx.thinkingLevel = level;
				},
				getThinkingLevel: () => bundle.ctx.thinkingLevel,
				getAllTools: () => [tool("read")],
			});
			const r = createOverlegRouter(fakePi.pi, {
				env: { PI_SPACE_ROOT: "/nonexistent", PI_LEGACY: "", [`PI_OVERLEG_ASTRA_MAX_TOKENS`]: String(limit) } as any,
				now: () => 1_000_000,
			});
			await fakePi.emit("input", { text: "hoi", source: "interactive" }, bundle.ctx);
			await fakePi.emit("turn_start", { turnIndex: 0 }, bundle.ctx);
			assert.equal(bundle.ctx.model.provider, "openai");
			assert.equal(r.state.astraCalls, 1);
			assert.equal(aborts, 0);
			assert.ok(bundle.notices.some((n: any) => n.message.includes("request trimmed")));
			const applied = (await fakePi.emit("context", {
				messages: [{ role: "toolResult", toolName: "read", content: "z".repeat(80_000) }, { role: "user", content: "Agreement: keep Astra" }],
			}, bundle.ctx)).find((x: any) => x);
			assert.ok(applied);
			assert.ok(JSON.stringify(applied.messages).includes("Agreement: keep Astra"));
			assert.ok(JSON.stringify(applied.messages).includes("context_retrieval"));
		}

		const model = { provider: "openai", id: "gpt-6.3-astra" };
		const deepseek = { provider: "deepseek", id: "deepseek-flash" };
		const models = new Map<string, any>([
			["openai/gpt-6.3-astra", model],
			["deepseek/deepseek-flash", deepseek],
		]);
		let aborts = 0;
		const bundle = fake.createFakeCtx({
			model: deepseek,
			thinkingLevel: "high",
			getSystemPrompt: () => ({ huge: "x".repeat(5000) }),
			abort: () => {
				aborts += 1;
			},
			sessionManager: {
				getSessionFile: () => "/sessions/x/overleg.jsonl",
				buildContextEntries: () => [],
			},
			modelRegistry: {
				find: (p: string, id: string) => models.get(`${p}/${id}`),
				getProviderAuthStatus: () => ({ configured: true }),
				isUsingOAuth: () => true,
			},
		});
		const fakePi = fake.createFakePi({
			async setModel(m: any) {
				bundle.ctx.model = m;
				return true;
			},
			setThinkingLevel(level: string) {
				bundle.ctx.thinkingLevel = level;
			},
			getThinkingLevel: () => bundle.ctx.thinkingLevel,
			getAllTools: () => [],
		});
		const r = createOverlegRouter(fakePi.pi, {
			env: { PI_SPACE_ROOT: "/nonexistent", PI_OVERLEG_ASTRA_MAX_TOKENS: "100" } as any,
			now: () => 1_000_000,
		});
		await fakePi.emit("input", { text: "hoi", source: "interactive" }, bundle.ctx);
		await fakePi.emit("turn_start", { turnIndex: 0 }, bundle.ctx);
		assert.equal(bundle.ctx.model.provider, "openai", "no silent DeepSeek fallback");
		assert.equal(r.state.astraCalls, 0);
		assert.equal(aborts, 1);
		assert.equal(r.state.traces.at(-1).deferred, true);
		const notice = bundle.notices.find((n: any) => n.message.includes("Recovery:"));
		assert.ok(notice);
		assert.ok(notice.message.includes("Astra is tried again on the next message"));
		assert.ok(notice.message.includes("system prompt, tools and transcript exceed the limit after trimming"));
		assert.equal(notice.message.includes("not enough room to condense Observational Memory"), false);
		// Next message tries Astra again and still gets the clear stop, not a switched model.
		await fakePi.emit("input", { text: "nogmaals", source: "interactive" }, bundle.ctx);
		await fakePi.emit("turn_start", { turnIndex: 1 }, bundle.ctx);
		assert.equal(bundle.ctx.model.provider, "openai");
		assert.equal(r.state.astraCalls, 0);
		assert.equal(aborts, 2);
	});
});

describe("mutation boundaries: tools, message trimming and fit", () => {
	test("reduceTools exact description, rank, char and label boundaries", () => {
		const exactDesc = "d".repeat(TOOL_DESCRIPTION_MAX_CHARS);
		const exactTool = tool("read", exactDesc);
		const unchanged = reduceTools([exactTool], 10_000);
		assert.equal(unchanged.changed, false);
		assert.deepEqual(unchanged.tools, [exactTool]);
		const oneMore = reduceTools([tool("read", "d".repeat(TOOL_DESCRIPTION_MAX_CHARS + 1))], 10_000);
		assert.equal(oneMore.changed, true);

		const one = tool("aaa", "a".repeat(20));
		const two = tool("bbb", "b".repeat(20));
		const maxOne = measureParts({ tools: [one] }).toolsChars;
		const onlyOne = reduceTools([one, two], maxOne);
		assert.deepEqual(onlyOne.tools, [one]);
		assert.deepEqual(onlyOne.dropped, ["bbb"]);
		const maxTwoMinusOne = measureParts({ tools: [one, two] }).toolsChars - 1;
		const tooSmall = reduceTools([one, two], maxTwoMinusOne);
		assert.equal((tooSmall.tools as any[]).length, 1);
		assert.deepEqual(tooSmall.dropped, ["bbb"]);

		const unnamed = { parameters: {} };
		const labels = reduceTools([unnamed], 0);
		assert.deepEqual(labels.tools, []);
		assert.deepEqual(labels.dropped, ["#0"]);
	});

	test("shrinkSystem exact maxChars boundary and trim non-array/exact budget guards", () => {
		const exact = "x".repeat(10);
		assert.deepEqual(shrinkSystem(exact, 10), { system: exact, changed: false });
		const hugeString = "x".repeat(100);
		assert.deepEqual(trimMessagesToBudget(hugeString, 10), { messages: hugeString, changed: false, trimmedToolResults: 0 });
		const small = [{ role: "user", content: "hello" }];
		const exactChars = measureParts({ messages: small }).messagesChars;
		assert.equal(trimMessagesToBudget(small, exactChars).changed, false);
	});

	test("trimMessagesToBudget excludes summary text from state extraction and keeps exact shapes", () => {
		const summaryText = "Goal: leaked from summary\n" + "s".repeat(200);
		const msgs = [
			{ role: "compactionSummary", summary: summaryText },
			{ role: "user", content: "U".repeat(200) },
		];
		const out = trimMessagesToBudget(msgs, 80, summaryText.length).messages as any[];
		assert.equal(out.length, 2);
		assert.equal(JSON.stringify(out).includes("retained state"), false);
		const tiny = trimMessagesToBudget([{ role: "user", content: "U".repeat(500) }], 20);
		assert.deepEqual(tiny.messages, [{ role: "user", content: "" }]);
	});

	test("trimMessagesToBudget handles user at index 0, no-user tail fallback and no-tool index init", () => {
		const firstUser = [
			{ role: "user", content: "U".repeat(100) },
			{ role: "assistant", content: "A" },
			{ role: "assistant", content: "B" },
		];
		const out = trimMessagesToBudget(firstUser, 20).messages as any[];
		assert.equal(out.length, 1);
		assert.equal(out[0].role, "user");

		const noUser = [
			{ role: "assistant", content: "A".repeat(100) },
			{ role: "assistant", content: "B".repeat(30) },
			{ role: "assistant", content: "C".repeat(40) },
		];
		const fallbackOut = trimMessagesToBudget(noUser, 120).messages as any[];
		assert.equal(fallbackOut.length, 1);
		assert.equal(fallbackOut[0].content, "C".repeat(40));

		const noTools = [
			{ role: "user", content: "U".repeat(200) },
			{ role: "assistant", content: "VICTIM" },
			{ role: "assistant", content: "other" },
		];
		const noToolOut = trimMessagesToBudget(noTools, 20).messages as any[];
		assert.deepEqual(noToolOut.map((e) => e.role), ["user"]);
	});

	test("trimMessagesToBudget keeps a protected error result and drops unprotected entries with tight budgets", () => {
		const msgs = [
			{ role: "assistant", content: "H".repeat(5000) },
			{ role: "user", content: "go" },
			{ role: "toolResult", isError: true, content: "ERRORKEEP" },
			{ role: "toolResult", content: "LATERNORMAL" },
		];
		const stubText = toolRetrievalReference(msgs[3]);
		const outInitial = [msgs[1], msgs[2], { ...msgs[3], content: stubText }];
		const maxChars = measureParts({ messages: outInitial }).messagesChars - 1;
		const trimmed = trimMessagesToBudget(msgs, maxChars);
		const rendered = JSON.stringify(trimmed.messages);
		assert.ok(rendered.includes("ERRORKEEP"));
		assert.equal(rendered.includes("LATERNORMAL"), false);
		assert.equal(trimmed.trimmedToolResults, 1);

		const early = [
			{ role: "assistant", content: "H".repeat(5000) },
			{ role: "toolResult", isError: true, content: "EARLYERR" },
			{ role: "toolResult", content: "LATERNORMAL" },
			{ role: "user", content: "go" },
		];
		const earlyStub = { ...early[2], content: toolRetrievalReference(early[2]) };
		const earlyMax = measureParts({ messages: [early[1], earlyStub, early[3]] }).messagesChars - 1;
		const earlyOut = trimMessagesToBudget(early, earlyMax).messages as any[];
		assert.equal(earlyOut.length, 3);
		assert.ok(JSON.stringify(earlyOut).includes("EARLYERR"));
		assert.equal(JSON.stringify(earlyOut).includes("LATERNORMAL"), false);

		const zeroError = [
			{ role: "toolResult", isError: true, content: "ZEROERR" },
			{ role: "toolResult", content: "LATERNORMAL" },
			{ role: "user", content: "U".repeat(5000) },
		];
		const zeroOut = trimMessagesToBudget(zeroError, 700).messages as any[];
		assert.ok(JSON.stringify(zeroOut).includes("ZEROERR"));
		assert.equal(JSON.stringify(zeroOut).includes("LATERNORMAL"), false);

		const regexError = [
			{ role: "assistant", content: "H".repeat(5000) },
			{ role: "user", content: "go" },
			{ role: "toolResult", content: "Error: boom" },
			{ role: "toolResult", content: "quiet" },
		];
		const regexOut = trimMessagesToBudget(regexError, 700).messages as any[];
		assert.ok(JSON.stringify(regexOut).includes("Error: boom"));
		assert.equal(JSON.stringify(regexOut).includes("quiet"), false);
	});

	test("trimMessagesToBudget keeps one retained-state note and drops unprotected entries with protected tools", () => {
		const stateMsgs = [
			{ role: "assistant", content: "Goal: ship\nAgreement: keep\n" + "A".repeat(5000) },
			{ role: "user", content: "hi" },
		];
		const stateOut = trimMessagesToBudget(stateMsgs, 1000).messages as any[];
		assert.equal(stateOut.length, 2);
		const notes = stateOut.filter((m) => String(m.content).startsWith("[pi context-retention] retained state"));
		assert.equal(notes.length, 1);
		assert.equal(notes[0].role, "user");
		assert.ok(notes[0].content.includes("- Goal: ship\n- Agreement: keep"));

		const msgs = [
			{ role: "toolResult", isError: true, content: "ERR" },
			{ role: "user", content: "go" },
			{ role: "assistant", content: "DROP".repeat(20) },
		];
		const maxChars = measureParts({ messages: msgs }).messagesChars - 1;
		const trimmed = trimMessagesToBudget(msgs, maxChars).messages as any[];
		assert.equal(trimmed.length, 2);
		assert.ok(JSON.stringify(trimmed).includes("ERR"));
		assert.equal(JSON.stringify(trimmed).includes("DROP"), false);
	});

	test("trimMessagesToBudget protects old and recent stubs, counts them, and keeps summaries intact", () => {
		const oldMsgs = [
			{ role: "assistant", content: "H".repeat(5000) },
			{ role: "toolResult", content: "OLDDATA" },
			{ role: "toolResult", content: "NEWER" },
			{ role: "user", content: "go" },
		];
		const oldStub = { ...oldMsgs[1], content: toolRetrievalReference(oldMsgs[1]) };
		const oldMax = measureParts({ messages: [oldStub, oldMsgs[2], oldMsgs[3]] }).messagesChars - 1;
		const oldTrimmed = trimMessagesToBudget(oldMsgs, oldMax);
		const oldOut = oldTrimmed.messages as any[];
		assert.equal(oldOut.length, 3);
		assert.equal(oldTrimmed.trimmedToolResults, 1);
		assert.ok(String(oldOut[0].content).startsWith(BUDGET_MARKER));

		const recent = [
			{ role: "assistant", content: "H".repeat(5000) },
			{ role: "user", content: "go" },
			{ role: "toolResult", isError: true, content: "ERR" },
			{ role: "toolResult", content: "RECENTNORMAL" },
		];
		const recentStub = { ...recent[3], content: toolRetrievalReference(recent[3]) };
		const recentMax = measureParts({ messages: [recent[1], recent[2], recentStub] }).messagesChars - 1;
		const recentTrimmed = trimMessagesToBudget(recent, recentMax);
		const recentOut = recentTrimmed.messages as any[];
		assert.equal(recentTrimmed.trimmedToolResults, 1);
		assert.equal(recentOut.length, 3);
		assert.ok(String(recentOut[2].content).startsWith(BUDGET_MARKER));

		const summaryText = "S".repeat(500);
		const summaryMsgs = [
			{ role: "compactionSummary", summary: summaryText },
			{ role: "user", content: "U".repeat(80) },
		];
		const summaryOut = trimMessagesToBudget(summaryMsgs, 60, summaryText.length).messages as any[];
		const summaryEntry = summaryOut.find((m) => m.role === "compactionSummary");
		assert.equal(summaryEntry.summary, summaryText);
		assert.equal("content" in summaryEntry, false);
	});

	test("trimMessagesToBudget clips the first of equal longest protected entries and keeps kept-tool identity through repeated clips", () => {
		const huge = { role: "assistant", content: "H".repeat(5000) };
		const toolA = { role: "toolResult", toolName: "a", toolCallId: "1", content: "A".repeat(100) };
		const toolB = { role: "toolResult", toolName: "b", toolCallId: "2", content: "B".repeat(100) };
		const errorTool = { role: "toolResult", isError: true, content: "E" };
		const stubA = { ...toolA, content: toolRetrievalReference(toolA) };
		const stubB = { ...toolB, content: toolRetrievalReference(toolB) };
		const user = { role: "user", content: "go" };
		const tieMax = measureParts({ messages: [stubA, stubB, errorTool, user] }).messagesChars - 5;
		const tieOut = trimMessagesToBudget([huge, toolA, toolB, errorTool, user], tieMax).messages as any[];
		assert.ok(String(tieOut[0].content).includes("message shortened"));
		assert.equal(String(tieOut[1].content).includes("message shortened"), false);

		const kept = [
			{ role: "toolResult", isError: true, content: "E".repeat(200) },
			{ role: "assistant", content: "Goal: ship" },
			{ role: "user", content: "U".repeat(200) },
		];
		const keptOut = trimMessagesToBudget(kept, 20).messages as any[];
		assert.equal(keptOut.length, 3);
		assert.ok(keptOut.some((e) => e.role === "toolResult"));

		const noErrorTool = [
			{ role: "user", content: "u" },
			undefined,
			{ role: "assistant", content: "A".repeat(100) },
		];
		const noErrorOut = trimMessagesToBudget(noErrorTool, 20).messages as any[];
		assert.equal(noErrorOut.length, 1);
		assert.equal(noErrorOut[0].role, "user");
		const nullEntryOut = trimMessagesToBudget(
			[ { role: "assistant", content: "Goal: ship\n" + "A".repeat(5000) }, { role: "user", content: "hi" }, null ],
			100,
		).messages as any[];
		assert.equal(nullEntryOut.some((e) => e === null), false);
	});

	test("fitAstraRequest calibration edges, exact fits boundary and flags/plan branches", () => {
		const summarize = () => null;
		const small = { messages: [{ role: "user", content: "x".repeat(300) }] };
		for (const bad of [undefined, 0, -1, Number.NaN, Number.POSITIVE_INFINITY, "2"]) {
			const r = fitAstraRequest({ parts: small, limitTokens: 1000, calibration: bad as any, summarize });
			assert.equal(r.allowed, true, String(bad));
			assert.equal(r.reason, "fits", String(bad));
		}
		const scaled = fitAstraRequest({ parts: { messages: [{ role: "user", content: "U".repeat(300) }] }, limitTokens: 100, calibration: 2, summarize });
		assert.equal(scaled.allowed, true);
		assert.equal(scaled.reason, "trimmed");
		assert.equal(measureParts({ messages: scaled.messages }).chars <= 200, true);
		const halfCal = fitAstraRequest({ parts: { messages: [{ role: "user", content: "U".repeat(5000) }] }, limitTokens: 100, calibration: 0.5, summarize });
		assert.equal(halfCal.allowed, true);
		assert.equal(halfCal.reason, "trimmed");

		const tools = [tool("read", "x", { pad: "a".repeat(3000) })];
		const toolsChars = measureParts({ tools }).toolsChars;
		const msgOverhead = measureParts({ messages: [{ role: "user", content: "" }] }).messagesChars;
		const contentLen = 4000 - toolsChars - msgOverhead;
		const msgs = [{ role: "user", content: "u".repeat(contentLen) }];
		const exact = fitAstraRequest({ parts: { tools, messages: msgs }, limitTokens: 1000, summarize });
		assert.equal(measureParts({ tools, messages: msgs }).tokens, 1000);
		assert.equal(exact.reason, "fits");
		assert.equal(exact.changedTools, false);
		assert.deepEqual(exact.tools, tools);
		assert.equal(exact.changedMessages, false);

		const msgOnly = fitAstraRequest({ parts: { messages: [{ role: "user", content: "M".repeat(2000) }] }, limitTokens: 100, summarize });
		assert.equal(msgOnly.allowed, true);
		assert.equal(msgOnly.reason, "trimmed");
		assert.equal(msgOnly.changedMessages, true);
		assert.equal(msgOnly.changedTools, false);
		assert.equal(msgOnly.changedSystem, false);
		assert.equal(msgOnly.trimmedToolResults, 0);
		assert.deepEqual(msgOnly.droppedTools, []);

		const blocked = fitAstraRequest({ parts: { system: { blob: "H".repeat(5000) } }, limitTokens: 100, summarize });
		assert.equal(blocked.allowed, false);
		assert.equal(blocked.reason, "request-too-large");
		assert.equal(blocked.changedMessages, false);
		assert.equal(blocked.trimmedMessages, false);
		assert.equal(blocked.changedTools, false);
		assert.equal(blocked.changedSystem, false);
		assert.deepEqual(blocked.droppedTools, []);

		const coreTool = tool("read", "short", { pad: "c".repeat(1600) });
		const nonCore = tool("zeta", "short", { pad: "z".repeat(1600) });
		const reduced = fitAstraRequest({
			parts: { tools: [coreTool, nonCore], messages: [{ role: "user", content: "M".repeat(1500) }] },
			limitTokens: 1000,
			summarize,
		});
		assert.equal(reduced.allowed, true);
		assert.equal(reduced.changedTools, true);
		assert.equal((reduced.tools as any[]).length, 1);
		assert.equal((reduced.tools as any[])[0].name, "read");
		assert.deepEqual(reduced.droppedTools, ["zeta"]);
	});

	test("fitAstraRequest summary fallback, reserve, system cap and condensed branches", () => {
		const summarize = () => null;
		const omit = "s".repeat(1000);
		const parts = { messages: [{ role: "user", content: "U".repeat(3000) }] };
		const reserve = MIN_KEEP_CHARS + omMarker(omit.length).length + 1;
		const withOmit = fitAstraRequest({ parts, omSummary: omit, limitTokens: 200, summarize });
		assert.deepEqual(withOmit.messages, trimMessagesToBudget(parts.messages, 800 - reserve, omit.length).messages);
		const nonString = fitAstraRequest({ parts, omSummary: { not: "a string" }, limitTokens: 200, summarize });
		assert.deepEqual(nonString.messages, trimMessagesToBudget(parts.messages, 800, 0).messages);

		const summaryText = "S".repeat(100);
		const capReserve = MIN_KEEP_CHARS + omMarker(summaryText.length).length + 1;
		const capped = fitAstraRequest({
			parts: { system: "S".repeat(500), tools: "T".repeat(300), messages: [{ role: "compactionSummary", summary: summaryText }] },
			limitTokens: 200,
			summarize,
		});
		assert.equal(capped.allowed, true);
		assert.equal(capped.changedSystem, true);
		assert.equal(String(capped.system).length, Math.max(0, 800 - 300 - capReserve));

		const firstOnly = fitAstraRequest({ parts: { system: "S".repeat(500), messages: [{ role: "user", content: "u" }] }, limitTokens: 100, summarize });
		assert.equal(firstOnly.changedSystem, true);

		const summary = "s".repeat(2000);
		const condensed = fitAstraRequest({
			parts: { messages: [{ role: "compactionSummary", summary }] },
			limitTokens: 200,
			summarize: () => ({ text: "condensed", omittedChars: summary.length - 9 }),
		});
		assert.equal(condensed.allowed, true);
		assert.equal(condensed.changedMessages, true);
		assert.equal((condensed.messages as any[])[0].summary, "condensed");

		const noSummaryMessages = fitAstraRequest({
			parts: { messages: "U".repeat(1000) },
			omSummary: "S".repeat(5000),
			limitTokens: 100,
			summarize: () => ({ text: "x".repeat(100), omittedChars: 4900 }),
		});
		assert.equal(noSummaryMessages.allowed, true);
		assert.equal(noSummaryMessages.changedMessages, false);
		assert.equal(noSummaryMessages.messages, "U".repeat(1000));

		const stillOver = fitAstraRequest({
			parts: { messages: [{ role: "compactionSummary", summary: "s".repeat(5000) }] },
			limitTokens: 500,
			summarize: () => ({ text: "x".repeat(3000), omittedChars: 2000 }),
		});
		assert.equal(stillOver.allowed, false);
		assert.equal(stillOver.changedMessages, false);
		assert.equal((stillOver.messages as any[])[0].summary, "s".repeat(5000));

		const exactSystem = { pad: "x".repeat(192) };
		assert.equal(measureParts({ system: exactSystem }).chars, 202);
		const equalChars = fitAstraRequest({
			parts: { system: exactSystem },
			limitTokens: 101,
			calibration: 2,
			summarize,
		});
		assert.equal(equalChars.allowed, false);
		assert.equal(equalChars.reason, "request-too-large");
	});

	test("contextCalibration and projectedParts tolerate missing or broken host hooks", () => {
		assert.equal(contextCalibration(undefined, 1000), 1);
		assert.equal(contextCalibration(null, 1000), 1);
		assert.equal(contextCalibration({}, 1000), 1);
		assert.deepEqual(router.projectedParts({}, {}), { system: undefined, tools: undefined, messages: undefined });
		const throwing = {
			getSystemPrompt: () => {
				throw new Error("system");
			},
			getAllTools: () => {
				throw new Error("tools");
			},
		};
		assert.deepEqual(router.projectedParts(throwing, throwing), { system: undefined, tools: undefined, messages: undefined });
	});
});

describe("overleg budget repair: provider payload shapes and tool-call pairing", () => {
	const customFormat = { type: "grammar", grammar: { syntax: "lark", definition: "start: /.*/" } };

	test("trimMessagesToBudget keeps assistant tool calls paired with retained tool outputs, including custom calls", () => {
		const big = "tool output ".repeat(600);
		const messages = [
			{ role: "user", content: "old question" },
			{
				role: "assistant",
				content: [
					{ type: "text", text: "calling two tools" },
					{ type: "toolCall", id: "call_read_1", name: "read", arguments: { path: "/repo/a.ts" } },
					{ type: "toolCall", id: "call_custom|item_9", name: "codemode", arguments: { input: "console.log(1)" } },
				],
			},
			{ role: "toolResult", toolName: "read", toolCallId: "call_read_1", content: [{ type: "text", text: big }] },
			{ role: "toolResult", toolName: "codemode", toolCallId: "call_custom|item_9", content: [{ type: "text", text: big }] },
			{ role: "assistant", content: "plain old answer" },
			{ role: "user", content: "latest question" },
		];
		const trimmed = trimMessagesToBudget(messages, 1200);
		assert.equal(trimmed.changed, true);
		const out = trimmed.messages as any[];
		const keptAssistant = out.find((m) => m.role === "assistant");
		assert.ok(keptAssistant, "the assistant message carrying the tool calls survives");
		assert.deepEqual(
			keptAssistant.content.filter((b: any) => b.type === "toolCall").map((b: any) => b.id),
			["call_read_1", "call_custom|item_9"],
		);
		const outputs = out.filter((m) => m.role === "toolResult");
		assert.deepEqual(outputs.map((m) => m.toolCallId), ["call_read_1", "call_custom|item_9"]);
		assert.equal(JSON.stringify(outputs[0]).includes("tool output tool output"), false);
		assert.equal(JSON.stringify(out).includes("plain old answer"), false);
		assert.ok(JSON.stringify(outputs[0].content).includes("retrieval reference"));
	});

	test("trimMessagesToBudget protects a recent assistant tool call when other entries are clipped or dropped", () => {
		const messages = [
			{ role: "assistant", content: "old unrelated answer ".repeat(300) },
			{ role: "user", content: "latest" },
			{
				role: "assistant",
				content: [
					{ type: "text", text: "x".repeat(4000) },
					{ type: "toolCall", id: "call_recent", name: "read", arguments: { path: "/repo/b.ts" } },
				],
			},
			{ role: "toolResult", toolName: "read", toolCallId: "call_recent", content: [{ type: "text", text: "y".repeat(4000) }] },
		];
		const out = trimMessagesToBudget(messages, 500).messages as any[];
		const call = out.find((m) => m.role === "assistant" && Array.isArray(m.content) && m.content.some((b: any) => b.type === "toolCall"));
		assert.ok(call);
		assert.ok(call.content.some((b: any) => b.type === "toolCall" && b.id === "call_recent"));
		const result = out.find((m) => m.role === "toolResult");
		assert.ok(result);
		assert.equal(result.toolCallId, "call_recent");
	});

	test("applyRequestOverrides keeps provider-shaped tools for DeepSeek Completions and Astra Responses", () => {
		const state = createRouterState();
		state.requestTools = [tool("read", "clipped read desc"), tool("codemode", "clipped custom desc")];
		state.requestSystem = "short system";

		const deepseekPayload: any = {
			model: "deepseek-flash",
			messages: [
				{ role: "system", content: "old system" },
				{ role: "user", content: "hi" },
			],
			tools: [
				{ type: "function", function: { name: "read", description: "old", parameters: { type: "object" }, strict: false } },
				{ type: "function", function: { name: "dropme", description: "drop", parameters: { type: "object" } } },
				{ type: "custom", custom: { name: "codemode", description: "old custom", format: customFormat } },
			],
		};
		const deepseek = applyRequestOverrides(deepseekPayload, state);
		assert.equal(deepseek.changed, true);
		const ds = deepseek.payload as any;
		assert.equal(deepseekPayload.tools[0].function.description, "old", "input is not mutated");
		assert.equal(deepseekPayload.messages[0].content, "old system", "input messages are not mutated");
		assert.deepEqual(ds.messages[0], { role: "system", content: "short system" });
		assert.equal(ds.tools.length, 2);
		assert.equal(ds.tools.every((t: any) => typeof t.type === "string"), true);
		const dsRead = ds.tools.find((t: any) => t.function?.name === "read");
		assert.equal(dsRead.type, "function");
		assert.equal(dsRead.function.description, "clipped read desc");
		assert.deepEqual(dsRead.function.parameters, { type: "object" });
		assert.equal(dsRead.function.strict, false);
		const dsCustom = ds.tools.find((t: any) => t.custom?.name === "codemode");
		assert.equal(dsCustom.type, "custom");
		assert.equal(dsCustom.custom.description, "clipped custom desc");
		assert.deepEqual(dsCustom.custom.format, customFormat);
		assert.equal(ds.tools.some((t: any) => t.function?.name === "dropme"), false);

		const astraPayload: any = {
			model: "gpt-6.3-astra",
			input: [
				{ role: "developer", content: "old system" },
				{ role: "user", content: [{ type: "input_text", text: "hi" }] },
			],
			tools: [
				{ type: "function", name: "read", description: "old", parameters: { type: "object" }, strict: false },
				{ type: "function", name: "dropme", description: "drop", parameters: { type: "object" } },
				{ type: "custom", name: "codemode", description: "old custom", format: customFormat },
			],
		};
		const astra = applyRequestOverrides(astraPayload, state);
		assert.equal(astra.changed, true);
		const ar = astra.payload as any;
		assert.deepEqual(ar.input[0], { role: "developer", content: "short system" });
		assert.equal(astraPayload.input[0].content, "old system");
		assert.equal(ar.tools.length, 2);
		assert.equal(ar.tools.every((t: any) => typeof t.type === "string"), true);
		const arRead = ar.tools.find((t: any) => t.name === "read");
		assert.equal(arRead.type, "function");
		assert.equal(arRead.description, "clipped read desc");
		assert.deepEqual(arRead.parameters, { type: "object" });
		assert.equal(arRead.strict, false);
		const arCustom = ar.tools.find((t: any) => t.name === "codemode");
		assert.equal(arCustom.type, "custom");
		assert.equal(arCustom.description, "clipped custom desc");
		assert.deepEqual(arCustom.format, customFormat);
		assert.equal(ar.tools.some((t: any) => t.name === "dropme"), false);
	});
});

describe("mutation edge coverage: malformed shapes, provider branches and system content", () => {
	test("trimMessagesToBudget handles raw/snake ids, tool_use, malformed blocks and canary ids", () => {
		const big = "old tool output ".repeat(500);
		const fnBlock: any = function fnBlock() {};
		fnBlock.type = "toolCall";
		fnBlock.id = "fn_canary";
		const messages = [
			null,
			42,
			"PRIMITIVE_OLD",
			{ role: "user", content: "OLD_USER", toolCallId: "ghost_call" },
			{ role: "user", content: [{ type: "text", text: "USER_ARRAY_OLD" }, { type: "toolCall", id: "camel_1" }] },
			{ role: "assistant", content: "STRING_OLD" },
			{ role: "assistant", content: [{ type: "text", text: "TEXT_ONLY_OLD" }] },
			{ role: "assistant", tag: "EMPTY_ARRAY_OLD", content: [] },
			{
				role: "assistant",
				content: [
					{ type: "text", text: "VALID_CAMEL" },
					null,
					7,
					{ type: "toolCall", id: "camel_1", name: "read", arguments: {} },
				],
			},
			{ role: "assistant", content: [{ type: "text", text: "VALID_SNAKE" }, { type: "tool_use", id: "snake_1", name: "read", arguments: {} }] },
			{ role: "assistant", content: [{ type: "text", text: "SNAKE_FALLBACK" }, { type: "toolCall", id: "snake_fallback", name: "read", arguments: {} }] },
			{ role: "assistant", content: [{ type: "text", text: "NULL_ID_OLD" }, { type: "toolCall", id: null, name: "read", arguments: {} }] },
			{ role: "assistant", content: [{ type: "text", text: "IMG_OLD" }, { type: "image", id: "img_canary" }] },
			{ role: "assistant", content: [{ type: "text", text: "EMPTY_TYPE_OLD" }, { type: "", id: "empty_canary" }] },
			{ role: "assistant", content: [{ type: "text", text: "FN_OLD" }, fnBlock] },
			{
				role: "assistant",
				content: [
					{ type: "text", text: "GHOST_OLD" },
					{ type: "toolCall", id: "ghost_call", name: "read", arguments: {} },
				],
			},
			{ role: "toolResult", toolCallId: "camel_1", content: big },
			{ role: "tool_result", tool_call_id: "snake_1", content: big },
			{ role: "toolResult", toolCallId: null, tool_call_id: "snake_fallback", content: big },
			{ role: "toolResult", content: big },
			{ role: "toolResult", toolCallId: "fn_canary", content: big },
			{ role: "toolResult", toolCallId: "img_canary", content: big },
			{ role: "toolResult", toolCallId: "empty_canary", content: big },
			{ role: "toolResult", toolCallId: "Stryker was here", content: big },
			{ role: "user", content: "latest question" },
		];
		const out = trimMessagesToBudget(messages, 5000).messages as any[];
		const text = JSON.stringify(out, (_key, value) => (typeof value === "function" ? "[fn]" : value));
		for (const marker of ["VALID_CAMEL", "VALID_SNAKE", "SNAKE_FALLBACK"]) {
			assert.ok(text.includes(marker), marker + " should be paired and retained");
		}
		for (const marker of [
			"PRIMITIVE_OLD",
			"OLD_USER",
			"USER_ARRAY_OLD",
			"STRING_OLD",
			"TEXT_ONLY_OLD",
			"EMPTY_ARRAY_OLD",
			"NULL_ID_OLD",
			"IMG_OLD",
			"EMPTY_TYPE_OLD",
			"FN_OLD",
			"GHOST_OLD",
		]) {
			assert.equal(text.includes(marker), false, marker + " should not be retained");
		}
		assert.equal(out.some((entry: any) => entry === null), false);
		assert.equal(out.some((entry: any) => entry === 42), false);
	});

	test("applyRequestOverrides covers flat fallback, malformed tools and both provider branches", () => {
		const customFormat = { type: "grammar", grammar: { syntax: "lark", definition: "start: /.*/" } };
		const state = createRouterState();
		const newParams = { type: "object", properties: { a: { type: "string" } } };
		state.requestTools = [tool("read", "new read desc", newParams)];
		const empty = applyRequestOverrides({ tools: [] }, state);
		assert.deepEqual((empty.payload as any).tools, state.requestTools);

		const badState = createRouterState();
		(badState as any).requestTools = "not-an-array";
		const flat = applyRequestOverrides({ tools: [{ name: "read", description: "flat", parameters: { old: 1 } }] }, badState);
		assert.deepEqual((flat.payload as any).tools, []);

		const mixedState = createRouterState();
		mixedState.requestTools = [
			null,
			5,
			{ name: 123, description: "changed 123" },
			tool("read", "new read desc", newParams),
		];
		const flatTool = { name: "flat-tool", description: "flat old", parameters: { old: 1 } };
		const unnamed = { type: "function", description: "unnamed", parameters: { old: 1 } };
		const nonstringName = { type: "function", name: 123, description: "number name", parameters: { old: 1 } };
		const shapedRead = {
			type: "function",
			function: { name: "read", description: "old", parameters: { old: 1 }, strict: false },
			extra: "keep",
		};
		const mixed = applyRequestOverrides(
			{ tools: [null, "primitive", flatTool, unnamed, nonstringName, {}, shapedRead] },
			mixedState,
		);
		assert.deepEqual((mixed.payload as any).tools, [
			null,
			"primitive",
			flatTool,
			unnamed,
			nonstringName,
			{},
			{
				...shapedRead,
				function: { name: "read", description: "new read desc", parameters: newParams, strict: false },
			},
		]);

		const shapeState = createRouterState();
		shapeState.requestTools = [
			{ name: "keep" },
			{ name: "read", description: "new read desc", parameters: newParams },
			{ name: "codemode", parameters: newParams },
			{ name: "other", description: "new other desc" },
			{ name: "top" },
			{ name: "top2", description: "new top2 desc", parameters: newParams },
		];
		const payload: any = {
			tools: [
				{ type: "function", function: { name: "keep", description: "old keep", parameters: { old: 1 }, strict: true } },
				{ type: "function", function: { name: "read", description: "old read", parameters: { old: 1 }, strict: false } },
				{ type: "custom", custom: null, name: "codemode", description: "old code", format: customFormat },
				{ type: "custom", custom: "bad", name: "other", description: "old other", format: customFormat },
				{ type: "function", function: null, name: "top", description: "old top", parameters: { old: 1 } },
				{ type: "function", function: "bad", name: "top2", description: "old top2", parameters: { old: 1 } },
				{ type: "function", name: "top3", description: "old top3", parameters: { old: 1 } },
			],
		};
		const shapeStateWithTop3 = createRouterState();
		shapeStateWithTop3.requestTools = [...shapeState.requestTools, { name: "top3", description: "new top3 desc", parameters: newParams }];
		const shaped = applyRequestOverrides(payload, shapeStateWithTop3).payload as any;
		assert.deepEqual(shaped.tools[0].function, { name: "keep", description: "old keep", parameters: { old: 1 }, strict: true });
		assert.deepEqual(shaped.tools[1].function, { name: "read", description: "new read desc", parameters: newParams, strict: false });
		assert.equal(shaped.tools[2].custom, null);
		assert.equal(shaped.tools[3].custom, "bad");
		assert.equal(shaped.tools[4].function, null);
		assert.equal(shaped.tools[5].function, "bad");
		assert.deepEqual(shaped.tools[4].parameters, { old: 1 });
		assert.equal(shaped.tools[4].description, "old top");
		assert.deepEqual(shaped.tools[6].parameters, newParams);
		assert.equal(shaped.tools[6].description, "new top3 desc");
		assert.equal("parameters" in shaped.tools[2], false);

		const customState = createRouterState();
		customState.requestTools = [{ name: "codemode" }, { name: "other", description: "new custom", parameters: newParams }];
		const customPayload: any = {
			tools: [
				{ type: "custom", custom: { name: "codemode", description: "old custom", format: customFormat } },
				{ type: "custom", custom: { name: "other", description: "old other", format: customFormat } },
			],
		};
		const customOut = applyRequestOverrides(customPayload, customState).payload as any;
		assert.equal(customOut.tools[0].custom.description, "old custom");
		assert.deepEqual(customOut.tools[0].custom.format, customFormat);
		assert.equal("parameters" in customOut.tools[0], false);
		assert.equal(customOut.tools[1].custom.description, "new custom");
		assert.equal("parameters" in customOut.tools[1], false, "custom grammar tools never gain parameters");
	});

	test("applyRequestOverrides keeps function-only and custom-only provider tools shaped", () => {
		const customFormat = { type: "grammar", grammar: { syntax: "lark", definition: "start: /.*/" } };
		const fnState = createRouterState();
		fnState.requestTools = [tool("read", "new desc", { type: "object" })];
		const fnPayload: any = {
			tools: [{ function: { name: "read", description: "old", parameters: { old: 1 } } }],
		};
		const fnOut = applyRequestOverrides(fnPayload, fnState).payload as any;
		assert.deepEqual(fnOut.tools, [
			{ function: { name: "read", description: "new desc", parameters: { type: "object" } } },
		]);

		const customState = createRouterState();
		customState.requestTools = [{ name: "codemode", description: "new custom" }];
		const customPayload: any = {
			tools: [{ custom: { name: "codemode", description: "old custom", format: customFormat } }],
		};
		const customOut = applyRequestOverrides(customPayload, customState).payload as any;
		assert.deepEqual(customOut.tools, [
			{ custom: { name: "codemode", description: "new custom", format: customFormat } },
		]);
	});

	test("applyRequestOverrides finds only real system/developer messages and edits content arrays safely", () => {
		const fnSystem: any = function fnSystem() {};
		fnSystem.role = "system";
		fnSystem.content = "FN_SYSTEM_OLD";
		const state = createRouterState();
		state.requestSystem = "SHORT_SYS";
		const messagesPayload: any = {
			messages: [
				null,
				5,
				{ role: "user", content: "USER_KEEP" },
				fnSystem,
				{ role: "system" },
				{ role: "system", content: "OLD_SYSTEM", keep: 1 },
				{ role: "developer", content: "OLD_DEVELOPER" },
			],
		};
		const messagesOut = applyRequestOverrides(messagesPayload, state).payload as any;
		assert.deepEqual(messagesOut.messages, [
			null,
			5,
			{ role: "user", content: "USER_KEEP" },
			fnSystem,
			{ role: "system" },
			{ role: "system", content: "SHORT_SYS", keep: 1 },
			{ role: "developer", content: "OLD_DEVELOPER" },
		]);
		assert.equal(messagesPayload.messages[5].content, "OLD_SYSTEM");

		const inputState = createRouterState();
		inputState.requestSystem = "SHORT_SYS";
		const inputPayload: any = {
			messages: [{ role: "user", content: "NO_SYSTEM_HERE" }],
			input: [
				{ role: "user", content: "USER_INPUT" },
				{ role: "developer", content: null, keep: 2 },
			],
		};
		const inputOut = applyRequestOverrides(inputPayload, inputState).payload as any;
		assert.equal(inputOut.messages[0].content, "NO_SYSTEM_HERE");
		assert.deepEqual(inputOut.input[1], { role: "developer", content: "SHORT_SYS", keep: 2 });
		assert.equal(inputPayload.input[1].content, null);

		const textState = createRouterState();
		textState.requestSystem = "NEW_TEXT";
		const textPayload: any = {
			input: [
				{
					role: "developer",
					content: [
						{ type: "text", text: "OLD_TEXT", keep: 1 },
						{ type: "input_text", text: "SECOND_TEXT", keep: 2 },
					],
				},
			],
		};
		const textOut = applyRequestOverrides(textPayload, textState).payload as any;
		assert.deepEqual(textOut.input[0].content, [
			{ type: "text", text: "NEW_TEXT", keep: 1 },
			{ type: "input_text", text: "SECOND_TEXT", keep: 2 },
		]);
		assert.equal(textPayload.input[0].content[0].text, "OLD_TEXT");

		const inputTextState = createRouterState();
		inputTextState.requestSystem = "NEW_INPUT_TEXT";
		const inputTextPayload: any = {
			input: [{ role: "system", content: [{ type: "input_text", text: "OLD_INPUT", keep: 3 }] }],
		};
		const inputTextOut = applyRequestOverrides(inputTextPayload, inputTextState).payload as any;
		assert.deepEqual(inputTextOut.input[0].content, [{ type: "input_text", text: "NEW_INPUT_TEXT", keep: 3 }]);

		const noMatchState = createRouterState();
		noMatchState.requestSystem = "ADDED_TEXT";
		const textFn: any = function textFn() {};
		textFn.type = "text";
		textFn.text = "FN_TEXT";
		const noMatchPayload: any = {
			input: [
				{
					role: "developer",
					content: [
						null,
						5,
						textFn,
						{ type: "image", text: "IMG_TEXT", keep: 4 },
						{ type: "text", text: 123, keep: 5 },
					],
				},
			],
		};
		const noMatchOut = applyRequestOverrides(noMatchPayload, noMatchState).payload as any;
		assert.deepEqual(noMatchOut.input[0].content, [
			{ type: "text", text: "ADDED_TEXT" },
			null,
			5,
			textFn,
			{ type: "image", text: "IMG_TEXT", keep: 4 },
			{ type: "text", text: 123, keep: 5 },
		]);
	});
});
