/**
 * tool-context-budget: bounded model-facing tool output, opt-in and
 * non-destructive.
 *
 * The bounding is pure (`boundText`, `boundMessages`), so most of this file
 * needs no fake pi. The rest proves the wiring: silent when the env flag is
 * absent, active when it is "1", and the transcript handed in is not mutated.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createFakeCtx, createFakePi } from "./helpers/fake-pi.ts";

const mod = await import("../tool-context-budget.ts");
const toolContextBudget = mod.default;
const limits = await import("../lib/context-limits.ts");
const { classifyToolOutput, toolCharTarget, effectiveToolCharCap, TOOL_CHAR_TARGETS } = limits;
const {
	DEFAULT_MAX_CHARS,
	ENABLE_ENV,
	MAX_CHARS_ENV,
	MAX_ALLOWED_CHARS,
	boundMessages,
	boundText,
	isEnabled,
	parseMaxChars,
	readBudget,
	truncationMarker,
} = mod;

const HUGE = 46_593;

/** A single-line grep-style output of exactly `chars` characters. */
function oneLongLine(chars: number, ch = "x"): string {
	return ch.repeat(chars);
}

/** A numbered multi-line output of well over `chars` total characters. */
function manyLines(count: number): string {
	let out = "";
	for (let i = 0; i < count; i += 1) out += `line ${i}: ${"payload ".repeat(8)}\n`;
	return out;
}

function toolResult(overrides: Record<string, any> = {}) {
	return {
		role: "toolResult",
		toolCallId: "call_abc123",
		toolName: "bash",
		content: [{ type: "text", text: "short output" }],
		isError: false,
		details: { exitCode: 0, note: "keep-details" },
		timestamp: 1_733_234_403_000,
		...overrides,
	};
}

function loneSurrogate(text: string): boolean {
	for (let i = 0; i < text.length; i += 1) {
		const c = text.charCodeAt(i);
		if (c >= 0xd800 && c <= 0xdbff) {
			const next = text.charCodeAt(i + 1);
			if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
			i += 1;
		} else if (c >= 0xdc00 && c <= 0xdfff) {
			return true;
		}
	}
	return false;
}

describe("opt-in flag and budget", () => {
	test("disabled unless PI_TOOL_CONTEXT_BUDGET=1", () => {
		assert.equal(isEnabled({}), false);
		assert.equal(isEnabled({ [ENABLE_ENV]: "0" }), false);
		assert.equal(isEnabled({ [ENABLE_ENV]: "true" }), false);
		assert.equal(isEnabled({ [ENABLE_ENV]: "1" }), true);
	});

	test("default budget is off; the flag turns it on with the default cap", () => {
		assert.deepEqual(readBudget({}), { enabled: false, maxChars: DEFAULT_MAX_CHARS });
		assert.deepEqual(readBudget({ [ENABLE_ENV]: "1" }), {
			enabled: true,
			maxChars: DEFAULT_MAX_CHARS,
		});
	});

	test("char cap is parsed, clamped and falls back on junk", () => {
		assert.equal(parseMaxChars(undefined), DEFAULT_MAX_CHARS);
		assert.equal(parseMaxChars(""), DEFAULT_MAX_CHARS);
		assert.equal(parseMaxChars("abc"), DEFAULT_MAX_CHARS);
		assert.equal(parseMaxChars("100"), DEFAULT_MAX_CHARS);
		assert.equal(parseMaxChars("12.5"), DEFAULT_MAX_CHARS);
		assert.equal(parseMaxChars("9000"), 9000);
		assert.equal(parseMaxChars("999999999"), MAX_ALLOWED_CHARS);
		assert.deepEqual(readBudget({ [ENABLE_ENV]: "1", [MAX_CHARS_ENV]: "6000" }), {
			enabled: true,
			maxChars: 6000,
		});
	});
});

describe("boundText", () => {
	test("small output is returned unchanged", () => {
		const small = "ok: 3 files changed\n";
		const result = boundText(small, 4000);
		assert.equal(result.truncated, false);
		assert.equal(result.text, small);
		assert.equal(result.totalChars, small.length);
	});

	test("output at the cap is unchanged", () => {
		const exact = "y".repeat(4000);
		const result = boundText(exact, 4000);
		assert.equal(result.truncated, false);
		assert.equal(result.text, exact);
	});

	test("a 46593-char single grep line is bounded, marked and provenance-stamped", () => {
		const text = oneLongLine(HUGE);
		const result = boundText(text, 4000, { toolName: "bash", toolCallId: "call_abc123" });
		assert.equal(result.truncated, true);
		assert.ok(result.text.length <= 4000, `got ${result.text.length} chars`);
		assert.equal(result.totalChars, HUGE);
		assert.ok(result.text.includes(`original=${HUGE} chars`));
		assert.ok(result.text.includes("tool=bash"));
		assert.ok(result.text.includes("call=call_abc123"));
		assert.ok(result.text.includes("omitted="));
		assert.ok(result.text.includes("Mid-line cut"), "mid-line cut is stated");
		assert.ok(result.text.includes("read"));
		assert.ok(result.text.includes("offset/limit"));
		assert.ok(result.text.includes("grep -n"));
		assert.ok(result.text.includes("session history"));
		// Head and tail of the original are kept, the vast middle is not.
		assert.ok(result.text.startsWith("x"));
		assert.ok(result.text.endsWith("x"));
		assert.ok(result.headChars > 0 && result.tailChars > 0);
		assert.ok(result.headChars + result.tailChars < HUGE);
	});

	test("multi-line output keeps whole lines and reports the omitted range", () => {
		const text = manyLines(200);
		const result = boundText(text, 4000, { toolName: "read", toolCallId: "call_1" });
		assert.equal(result.truncated, true);
		assert.ok(result.text.length <= 4000);
		const markerAt = result.text.indexOf("[pi tool-context-budget]");
		assert.ok(markerAt > 0);
		assert.ok(result.text.slice(0, markerAt).endsWith("\n"), "head ends on a line boundary");
		assert.ok(result.text.includes("original="));
		assert.ok(result.text.includes(`omitted=${text.length - result.headChars - result.tailChars}`));
	});

	test("unicode boundaries never split a surrogate pair", () => {
		// Emoji are two UTF-16 code units each; place the cut on an odd boundary.
		const emoji = "\u{1F600}".repeat(3000); // 6000 code units
		for (const max of [2001, 2501, 4000, 4001]) {
			const result = boundText(emoji, max);
			assert.equal(result.truncated, true);
			assert.ok(result.text.length <= max, `max ${max} gave ${result.text.length}`);
			assert.equal(loneSurrogate(result.text), false, `lone surrogate at max ${max}`);
		}
	});

	test("combining marks and CJK survive and counts stay accurate", () => {
		const text = `${"é".repeat(2500)}${"日本語".repeat(1200)}e\u0301`;
		const result = boundText(text, 3000, { toolName: "bash" });
		assert.equal(result.truncated, true);
		assert.ok(result.text.length <= 3000);
		assert.equal(result.totalChars, text.length);
		assert.equal(loneSurrogate(result.text), false);
	});

	test("marker alone carries no content", () => {
		const hidden = "HIDDEN-MIDDLE-VALUE";
		const text = `head ${"a".repeat(5000)} ${hidden} ${"b".repeat(5000)} tail`;
		const result = boundText(text, 1000, { toolName: "bash", toolCallId: "c1" });
		assert.equal(result.truncated, true);
		assert.equal(
			result.text.includes(hidden),
			false,
			"omitted middle must not be copied into the marker",
		);
		const marker = truncationMarker(10, 4, 4, { toolName: "bash" });
		assert.ok(marker.includes("tool=bash"));
		assert.ok(marker.startsWith("\n[pi tool-context-budget]"));
	});
});

describe("boundMessages", () => {
	test("when disabled the transcript is returned by reference", () => {
		const messages = [toolResult({ content: [{ type: "text", text: oneLongLine(HUGE) }] })];
		const out = boundMessages(messages, { enabled: false, maxChars: 4000 });
		assert.equal(out.messages, messages);
		assert.equal(out.truncatedBlocks, 0);
	});

	test("small outputs keep the same array and message objects", () => {
		const messages = [toolResult()];
		const out = boundMessages(messages, { enabled: true, maxChars: 4000 });
		assert.equal(out.messages, messages);
		assert.equal(out.truncatedBlocks, 0);
	});

	test("errors are never truncated", () => {
		const err = toolResult({
			isError: true,
			content: [{ type: "text", text: oneLongLine(HUGE) }],
		});
		const out = boundMessages([err], { enabled: true, maxChars: 4000 });
		assert.equal(out.messages[0], err);
		assert.equal(out.truncatedBlocks, 0);
	});

	test("image blocks, tool ids, details and non-tool messages are preserved", () => {
		const image = { type: "image", data: "aGVsbG8=", mimeType: "image/png" };
		const user = { role: "user", content: "please run it", timestamp: 1 };
		const assistant = {
			role: "assistant",
			content: [{ type: "toolCall", id: "call_abc123", name: "bash", arguments: {} }],
			stopReason: "toolUse",
			timestamp: 2,
		};
		const huge = toolResult({
			content: [{ type: "text", text: oneLongLine(HUGE) }, image],
		});
		const small = toolResult({
			toolCallId: "call_small",
			content: [{ type: "text", text: "tiny" }],
		});
		const messages = [user, assistant, huge, small];
		const snapshot = JSON.stringify(messages);
		const out = boundMessages(messages, { enabled: true, maxChars: 4000 });
		assert.equal(out.truncatedBlocks, 1);
		assert.equal(JSON.stringify(messages), snapshot, "input transcript must not be mutated");

		assert.equal(out.messages[0], user);
		assert.equal(out.messages[1], assistant);
		assert.equal(out.messages[3], small);

		const bounded = out.messages[2];
		assert.notEqual(bounded, huge);
		assert.equal(bounded.role, "toolResult");
		assert.equal(bounded.toolCallId, "call_abc123");
		assert.equal(bounded.toolName, "bash");
		assert.equal(bounded.isError, false);
		assert.equal(bounded.timestamp, huge.timestamp);
		assert.deepEqual(bounded.details, { exitCode: 0, note: "keep-details" });
		assert.equal(bounded.content.length, 2);
		assert.equal(bounded.content[1], image, "image block passes through untouched");
		assert.ok(bounded.content[0].text.includes("[pi tool-context-budget]"));
		assert.ok(bounded.content[0].text.length <= 4000);
		// The original message still holds the full text.
		assert.equal(huge.content[0].text.length, HUGE);
	});

	test("multiple huge results are each bounded independently", () => {
		const a = toolResult({
			toolCallId: "call_a",
			content: [{ type: "text", text: oneLongLine(HUGE, "a") }],
		});
		const b = toolResult({
			toolCallId: "call_b",
			content: [{ type: "text", text: manyLines(200) }],
		});
		const out = boundMessages([a, b], { enabled: true, maxChars: 4000 });
		assert.equal(out.truncatedBlocks, 2);
		assert.equal(out.messages.length, 2);
		assert.ok(out.messages[0].content[0].text.includes("call=call_a"));
		assert.ok(out.messages[1].content[0].text.includes("call=call_b"));
		assert.ok(out.messages[0].content[0].text.length <= 4000);
		assert.ok(out.messages[1].content[0].text.length <= 4000);
	});

	test("several text blocks in one result are each bounded", () => {
		const msg = toolResult({
			content: [
				{ type: "text", text: oneLongLine(HUGE, "p") },
				{ type: "text", text: oneLongLine(HUGE, "q") },
			],
		});
		const out = boundMessages([msg], { enabled: true, maxChars: 4000 });
		assert.equal(out.truncatedBlocks, 2);
		for (const block of out.messages[0].content) {
			assert.ok(block.text.length <= 4000);
			assert.ok(block.text.includes("original=46593 chars"));
		}
	});
});

describe("extension wiring", () => {
	test("registers a context handler and stays silent without the flag", async () => {
		const fake = createFakePi();
		toolContextBudget(fake.pi);
		assert.equal(fake.handlers.get("context")?.length, 1);

		const saved = process.env[ENABLE_ENV];
		delete process.env[ENABLE_ENV];
		try {
			const messages = [toolResult({ content: [{ type: "text", text: oneLongLine(HUGE) }] })];
			const results = await fake.emit("context", { messages }, createFakeCtx());
			assert.equal(results[0], undefined);
		} finally {
			if (saved === undefined) delete process.env[ENABLE_ENV];
			else process.env[ENABLE_ENV] = saved;
		}
	});

	test("with the flag it returns bounded messages, leaving the input intact", async () => {
		const fake = createFakePi();
		toolContextBudget(fake.pi);
		const saved = process.env[ENABLE_ENV];
		process.env[ENABLE_ENV] = "1";
		try {
			const messages = [toolResult({ content: [{ type: "text", text: oneLongLine(HUGE) }] })];
			const results = await fake.emit("context", { messages }, createFakeCtx());
			assert.ok(results[0]?.messages);
			assert.equal(results[0].messages.length, 1);
			const text = results[0].messages[0].content[0].text;
			assert.ok(text.length <= DEFAULT_MAX_CHARS);
			assert.ok(text.includes("[pi tool-context-budget]"));
			assert.equal(messages[0].content[0].text.length, HUGE);
		} finally {
			if (saved === undefined) delete process.env[ENABLE_ENV];
			else process.env[ENABLE_ENV] = saved;
		}
	});

	test("with the flag but small outputs it returns undefined (no change)", async () => {
		const fake = createFakePi();
		toolContextBudget(fake.pi);
		const saved = process.env[ENABLE_ENV];
		process.env[ENABLE_ENV] = "1";
		try {
			const results = await fake.emit("context", { messages: [toolResult()] }, createFakeCtx());
			assert.equal(results[0], undefined);
		} finally {
			if (saved === undefined) delete process.env[ENABLE_ENV];
			else process.env[ENABLE_ENV] = saved;
		}
	});
});

describe("role-aware cap with compaction retention on", () => {
	const RETENTION_ON = { PI_CONTEXT_RETENTION: "1" };

	test("overleg 1,500 · boss 3,000 · worker 6,000 chars; off keeps the 4,000 default", () => {
		assert.deepEqual(readBudget({}), { enabled: false, maxChars: DEFAULT_MAX_CHARS });
		assert.equal(readBudget({ [ENABLE_ENV]: "1" }).maxChars, DEFAULT_MAX_CHARS);
		assert.equal(readBudget({ [ENABLE_ENV]: "1", ...RETENTION_ON, PI_SPACE_ROLE: "overleg" }).maxChars, 1500);
		assert.equal(readBudget({ [ENABLE_ENV]: "1", ...RETENTION_ON, PI_SPACE_ROLE: "boss" }).maxChars, 3000);
		assert.equal(readBudget({ [ENABLE_ENV]: "1", ...RETENTION_ON, PI_SPACE_ROLE: "worker" }).maxChars, 6000);
		assert.equal(readBudget({ [ENABLE_ENV]: "1", ...RETENTION_ON, AGENT_SLUG: "w" }).maxChars, 6000);
		assert.equal(readBudget({ [ENABLE_ENV]: "1", ...RETENTION_ON }).maxChars, 3000, "default role is the Boss");
	});

	test("an explicit PI_TOOL_CONTEXT_BUDGET_CHARS still wins over the role cap", () => {
		assert.equal(
			readBudget({ [ENABLE_ENV]: "1", ...RETENTION_ON, PI_SPACE_ROLE: "overleg", [MAX_CHARS_ENV]: "2000" }).maxChars,
			2000,
		);
		assert.equal(
			readBudget({ [ENABLE_ENV]: "1", ...RETENTION_ON, PI_SPACE_ROLE: "worker", [MAX_CHARS_ENV]: "1200" }).maxChars,
			1200,
		);
	});

	test("with retention on the context hook bounds a 46,593-char grep to the Overleg cap", async () => {
		const fake = createFakePi();
		toolContextBudget(fake.pi);
		const prev = { ...process.env };
		Object.assign(process.env, { [ENABLE_ENV]: "1", PI_CONTEXT_RETENTION: "1", PI_SPACE_ROLE: "overleg" });
		try {
			const messages = [toolResult({ content: [{ type: "text", text: oneLongLine(HUGE) }] })];
			const results = await fake.emit("context", { messages }, createFakeCtx().ctx);
			const text = results[0].messages[0].content[0].text;
			assert.ok(text.length <= 1500, `got ${text.length} chars`);
			assert.ok(text.includes("original=46593 chars"));
			assert.ok(text.includes("offset/limit"));
		} finally {
			for (const key of Object.keys(process.env)) if (!(key in prev)) delete process.env[key];
			Object.assign(process.env, prev);
		}
	});
});

describe("per-kind tool-output targets (Mark approved 2026-12-25)", () => {
	test("each kind has its approved character maximum", () => {
		assert.deepEqual(TOOL_CHAR_TARGETS, {
			gitStatus: 500,
			fileList: 1000,
			passingTest: 500,
			failedTest: 3000,
			search: 2000,
			sourceCode: 6000,
			terminal: 3000,
		});
		assert.equal(toolCharTarget("bash", "On branch main\nChanges not staged for commit:\n\tmodified: bin/delegate"), 500);
		assert.equal(toolCharTarget("ls", "bin/\nagent/\nsrc/"), 1000);
		assert.equal(toolCharTarget("bash", "ok 1 - first\n# tests 20\n# pass 20\n# fail 0"), 500);
		assert.equal(toolCharTarget("bash", "not ok 1 - first\n  AssertionError: boom\n# pass 19\n# fail 1"), 3000);
		assert.equal(toolCharTarget("grep", "agent/extensions/x.ts:12: const a = 1;"), 2000);
		assert.equal(toolCharTarget("read", "export function a() { return 1; }"), 6000);
		assert.equal(toolCharTarget("bash", "noise\nmore noise\nstill noise"), 3000);
		assert.equal(classifyToolOutput("ls", "x"), "fileList");
		assert.equal(classifyToolOutput("glob", "anything"), "search");
		assert.equal(classifyToolOutput("read", "anything"), "sourceCode");
	});

	test("the role cap and the kind target are both ceilings", () => {
		const source = "export const x = 1;\n";
		const gitStatus = "On branch main\nChanges not staged for commit:\n\tmodified: x";
		assert.equal(effectiveToolCharCap("worker", "bash", gitStatus), 500);
		assert.equal(effectiveToolCharCap("boss", "bash", gitStatus), 500);
		assert.equal(effectiveToolCharCap("overleg", "bash", gitStatus), 500);
		assert.equal(effectiveToolCharCap("worker", "read", source), 6000);
		assert.equal(effectiveToolCharCap("boss", "read", source), 3000);
		assert.equal(effectiveToolCharCap("overleg", "read", source), 1500);
		assert.equal(effectiveToolCharCap("worker", "bash", "x"), 3000);
		assert.equal(effectiveToolCharCap(undefined, "read", source), 6000, "no role: the kind target alone");
	});

	test("the hook bounds a git status to 500, a passing test to 500, a failed test to 3000 and source to the role cap", async () => {
		const fake = createFakePi();
		toolContextBudget(fake.pi);
		const saved = { ...process.env };
		Object.assign(process.env, { [ENABLE_ENV]: "1", AGENT_SLUG: "chain-worker" });
		delete process.env.PI_CONTEXT_ROLE;
		delete process.env.PI_SPACE_ROLE;
		try {
			const results = await fake.emit(
				"context",
				{
					messages: [
						toolResult({ toolName: "bash", content: [{ type: "text", text: `On branch main\nChanges not staged for commit:\n${"\tmodified: x\n".repeat(400)}` }] }),
						toolResult({ toolName: "bash", content: [{ type: "text", text: `ok 1 - a\n# tests 400\n# pass 400\n# fail 0\n${"detail\n".repeat(500)}` }] }),
						toolResult({ toolName: "bash", content: [{ type: "text", text: `not ok 1 - a\nAssertionError: boom\n${"trace\n".repeat(800)}` }] }),
						toolResult({ toolName: "bash", content: [{ type: "text", text: "noise\n".repeat(3000) }] }),
						toolResult({ toolName: "read", content: [{ type: "text", text: `agent/x.ts:${"l".repeat(9000)}` }] }),
					],
				},
				createFakeCtx(),
			);
			const texts = results[0].messages.map((m: any) => m.content[0].text);
			assert.ok(texts[0].length <= 500, `git status ${texts[0].length}`);
			assert.ok(texts[1].length <= 500, `passing test ${texts[1].length}`);
			assert.ok(texts[2].length <= 3000 && texts[2].length > 2000, `failed test ${texts[2].length}`);
			assert.ok(texts[3].length <= 3000, `terminal ${texts[3].length}`);
			assert.ok(texts[4].length <= 6000, `source ${texts[4].length}`);
			for (const text of texts) assert.ok(text.includes("[pi tool-context-budget]"));
		} finally {
			for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
			Object.assign(process.env, saved);
		}
	});

	test("with a Boss role the source code cap is 3,000 and an explicit char cap still wins", async () => {
		const fake = createFakePi();
		toolContextBudget(fake.pi);
		const saved = { ...process.env };
		Object.assign(process.env, { [ENABLE_ENV]: "1", PI_CONTEXT_ROLE: "boss" });
		delete process.env.AGENT_SLUG;
		delete process.env.PI_SPACE_ROLE;
		try {
			const results = await fake.emit(
				"context",
				{ messages: [toolResult({ toolName: "read", content: [{ type: "text", text: `agent/x.ts:${"l".repeat(9000)}` }] })] },
				createFakeCtx(),
			);
			assert.ok(results[0].messages[0].content[0].text.length <= 3000);
			process.env[ENABLE_ENV + "_CHARS"] = "1200";
			const tight = await fake.emit(
				"context",
				{ messages: [toolResult({ toolName: "read", content: [{ type: "text", text: `agent/x.ts:${"l".repeat(9000)}` }] })] },
				createFakeCtx(),
			);
			assert.ok(tight[0].messages[0].content[0].text.length <= 1200);
		} finally {
			for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
			Object.assign(process.env, saved);
		}
	});
});

describe("role key, role caps and toolName in the marker", () => {
	test("readBudget carries role only when a role is named, and the named role sets the fallback cap", () => {
		const overleg = readBudget({ [ENABLE_ENV]: "1", PI_CONTEXT_ROLE: "overleg" });
		assert.deepEqual(overleg, { enabled: true, maxChars: 1500, role: "overleg" });
		assert.equal("role" in readBudget({}), false, "no role named: no role key");
		assert.equal("role" in readBudget({ [ENABLE_ENV]: "1" }), false);
		assert.deepEqual(readBudget({ [ENABLE_ENV]: "1", AGENT_SLUG: "w" }), { enabled: true, maxChars: 6000, role: "worker" });
		assert.deepEqual(readBudget({}, "boss"), { enabled: false, maxChars: 3000, role: "boss" });
	});

	test("boundMessages: an explicit budget caps the kind target (min, not max) and a role cap is a second ceiling", () => {
		const text = "l".repeat(5000);
		const noRole = boundMessages([toolResult({ toolName: "read", content: [{ type: "text", text }] })], { enabled: true, maxChars: 4000 });
		assert.ok(noRole.messages[0].content[0].text.length <= 4000, `budget 4000 must cap a 6000 kind target, got ${noRole.messages[0].content[0].text.length}`);
		assert.ok(noRole.messages[0].content[0].text.includes("[pi tool-context-budget]"));
		const withRole = boundMessages([toolResult({ toolName: "read", content: [{ type: "text", text }] })], { enabled: true, maxChars: 4000, role: "overleg" });
		assert.ok(withRole.messages[0].content[0].text.length <= 1500, `overleg caps at 1500, got ${withRole.messages[0].content[0].text.length}`);
		const worker = boundMessages([toolResult({ toolName: "read", content: [{ type: "text", text }] })], { enabled: true, maxChars: 60000, role: "worker" });
		assert.equal(worker.messages[0].content[0].text, text, "under the worker cap of 6000 nothing is clipped");
	});

	test("the marker names a string toolName and omits a non-string one", () => {
		const text = "x".repeat(9000);
		const named = boundMessages([toolResult({ toolName: "read", content: [{ type: "text", text }] })], { enabled: true, maxChars: 1000 });
		assert.ok(named.messages[0].content[0].text.includes("tool=read"), named.messages[0].content[0].text.slice(0, 200));
		const numbered = boundMessages([toolResult({ toolName: 42, content: [{ type: "text", text }] })], { enabled: true, maxChars: 1000 });
		const out = numbered.messages[0].content[0].text;
		assert.ok(out.length <= 1000 + 20);
		assert.equal(out.includes("tool="), false, "a non-string toolName is not printed");
	});

	test("with the flag off the hook returns undefined and leaves a long tool result untouched", async () => {
		const fake = createFakePi();
		toolContextBudget(fake.pi);
		const saved = { ...process.env };
		Object.assign(process.env, { AGENT_SLUG: "w" });
		delete process.env[ENABLE_ENV];
		delete process.env.PI_CONTEXT_ROLE;
		delete process.env.PI_SPACE_ROLE;
		try {
			const text = "y".repeat(20000);
			const result = await fake.emit("context", { messages: [toolResult({ content: [{ type: "text", text }] })] }, createFakeCtx());
			assert.equal(result[0], undefined, "disabled: the context hook changes nothing");
		} finally {
			for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
			Object.assign(process.env, saved);
		}
	});
});
