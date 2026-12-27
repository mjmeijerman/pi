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
		const undef = await fakePi.emit("before_provider_request", undefined, bundle.ctx);
		assert.equal(undef.some((x: any) => x !== undefined), false);
		const nullPayload = await fakePi.emit("before_provider_request", { payload: null }, bundle.ctx);
		assert.equal(nullPayload.some((x: any) => x !== undefined), false);
		const stringPayload = await fakePi.emit("before_provider_request", { payload: "x" }, bundle.ctx);
		assert.equal(stringPayload.some((x: any) => x !== undefined), false);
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
