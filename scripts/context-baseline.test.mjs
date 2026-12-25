// Tests for bin/context-audit baseline — the offline, read-only session budget baseline.
//
// Radar basis: blip 29 (Harness quality evaluation) and blip 26 (Context profiling). The CLI
// is the measurement instrument for specs/areas/context-budget.md. A fixture would let the
// shipped aggregation drift, so every case runs the real bin/context-audit baseline over
// synthetic Pi session JSONL and checks the metadata it prints.

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CLI = join(ROOT, "bin/context-audit");
const tmp = mkdtempSync(join(tmpdir(), "context-baseline-"));

let n = 0;

/** writeSession — write JSON lines (objects are stringified, strings are already lines). */
function writeSession(lines) {
	const path = join(tmp, `session-${n++}.jsonl`);
	const body = lines.map((line) => (typeof line === "string" ? line : JSON.stringify(line))).join("\n");
	writeFileSync(path, body ? `${body}\n` : "");
	return path;
}

function run(args) {
	return spawnSync(CLI, ["baseline", ...args], { encoding: "utf8" });
}

function runJson(...paths) {
	const result = run(["--json", ...paths]);
	assert.equal(result.status, 0, `CLI failed: ${result.stderr}`);
	const report = JSON.parse(result.stdout);
	assertNoNaN(report);
	return report;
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

const HEADER = {
	type: "session",
	id: "s-header",
	version: 3,
	timestamp: "2026-12-23T10:00:00.000Z",
	cwd: "/project",
};

function assistant(id, usage, content = [], timestamp = "2026-12-23T10:00:01.000Z") {
	return {
		type: "message",
		id,
		parentId: null,
		timestamp,
		message: {
			role: "assistant",
			content,
			api: "openai-completions",
			provider: "deepseek",
			model: "deepseek-v4-flash",
			usage,
			stopReason: "stop",
			timestamp: Date.parse(timestamp),
		},
	};
}

function toolResult(id, toolName, content, usage, timestamp = "2026-12-23T10:00:02.000Z") {
	return {
		type: "message",
		id,
		parentId: null,
		timestamp,
		message: {
			role: "toolResult",
			toolCallId: "call-1",
			toolName,
			content,
			...(usage === undefined ? {} : { usage }),
			isError: false,
			timestamp: Date.parse(timestamp),
		},
	};
}

describe("context-baseline: actual tokens, sources and no double counting", () => {
	test("counts every usage source once and never adds subsets or totalTokens twice", () => {
		const path = writeSession([
			HEADER,
			{
				type: "message",
				id: "u1",
				timestamp: "2026-12-23T10:00:00.500Z",
				message: { role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 },
			},
			assistant(
				"a1",
				{
					input: 100,
					cacheRead: 20,
					cacheWrite: 5,
					output: 30,
					totalTokens: 155,
					reasoning: 10,
					cacheWrite1h: 2,
					cost: { input: 0.001, output: 0.002, cacheRead: 0.0001, cacheWrite: 0.0002, total: 0.0033 },
				},
				[
					{ type: "text", text: "answer" },
					{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "cat file" } },
				],
			),
			toolResult(
				"tr1",
				"bash",
				[{ type: "text", text: "x".repeat(120) }, { type: "image", data: "y".repeat(40) }],
				{ input: 10, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 12, cost: { total: 0.0004 } },
			),
			{
				type: "usage",
				id: "us1",
				timestamp: "2026-12-23T10:00:03.000Z",
				kind: "cache_warm",
				provider: "deepseek",
				model: "deepseek-v4-flash",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 50,
					cacheWrite: 0,
					totalTokens: 50,
					cost: { input: 0, output: 0, cacheRead: 0.0005, cacheWrite: 0, total: 0.0005 },
				},
			},
			{
				type: "compaction",
				id: "c1",
				timestamp: "2026-12-23T10:00:04.000Z",
				summary: "S".repeat(14),
				firstKeptEntryId: "tr1",
				tokensBefore: 50000,
				usage: { input: 1000, cacheRead: 0, cacheWrite: 0, output: 200, totalTokens: 1200, cost: { total: 0.001 } },
			},
			{
				type: "branch_summary",
				id: "b1",
				timestamp: "2026-12-23T10:00:05.000Z",
				fromId: "c1",
				summary: "branch",
				usage: { input: 7, output: 3, cacheRead: 0, cacheWrite: 0, cost: { total: 0.0002 } },
			},
			{
				type: "custom_message",
				id: "cm1",
				timestamp: "2026-12-23T10:00:06.000Z",
				customType: "ext",
				content: "injected",
				display: false,
			},
		]);

		const report = runJson(path);

		assert.deepEqual(report.tokens.actual, {
			input: 1117,
			cacheRead: 70,
			cacheWrite: 5,
			output: 235,
			total: 1427,
		});
		assert.equal(report.tokens.actual.total, 155 + 12 + 50 + 1200 + 10);
		assert.equal(report.tokens.bySource.assistant.total, 155);
		assert.equal(report.tokens.bySource.assistant.entries, 1);
		assert.equal(report.tokens.bySource.toolResult.total, 12);
		assert.equal(report.tokens.bySource.usage.total, 50);
		assert.equal(report.tokens.bySource.compaction.total, 1200);
		assert.equal(report.tokens.bySource.branchSummary.total, 10);
		assert.equal(report.missing.usageTotalDerived, 1, "branch_summary has no totalTokens and derives 10");
		assert.equal(report.cost.loggedEntries, 5);
		assert.ok(Math.abs(report.cost.loggedUsd - 0.0054) < 1e-9);
		assert.equal(report.cost.unknownEntries, 0);
		assert.equal(report.compactions.reportedTokensBeforeTotal, 50000);
		assert.equal(report.compactions.reportedTokensBeforeEntries, 1);
		assert.equal(report.records.byType.session, 1);
		assert.equal(report.records.messagesByRole.user, 1);
		assert.equal(report.records.messagesByRole.assistant, 1);
		assert.equal(report.records.messagesByRole.toolResult, 1);
	});

	test("a repeated entry id is skipped so usage and cost are not counted twice", () => {
		const entry = assistant("dup1", {
			input: 10,
			cacheRead: 2,
			cacheWrite: 1,
			output: 5,
			totalTokens: 18,
			cost: { total: 0.01 },
		});
		const once = runJson(writeSession([HEADER, entry]));
		const twice = runJson(writeSession([HEADER, entry, entry]));
		assert.equal(twice.tokens.actual.total, 18);
		assert.equal(once.tokens.actual.total, 18);
		assert.equal(twice.tokens.actual.total, once.tokens.actual.total);
		assert.equal(twice.cost.loggedUsd, once.cost.loggedUsd);
		assert.equal(twice.records.duplicatesSkipped, 1);
		assert.equal(once.records.duplicatesSkipped, 0);
	});
});

describe("context-baseline: tool sizes", () => {
	test("first result, largest result and per-tool text/image sizes without printing content", () => {
		const marker = "TOOL_CONTENT_MARKER_never_print_me";
		const big = `${marker}${"x".repeat(46593 - marker.length)}`;
		const bashArgs = { command: "echo hi" };
		const readArgs = { path: "a/b.txt", offset: 1 };
		const path = writeSession([
			HEADER,
			assistant(
				"a-tools",
				{ input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0 } },
				[
					{ type: "toolCall", id: "c1", name: "bash", arguments: bashArgs },
					{ type: "toolCall", id: "c2", name: "read", arguments: readArgs },
				],
			),
			toolResult("tr-big", "bash", [{ type: "text", text: big }], undefined, "2026-12-23T10:00:02.000Z"),
			toolResult(
				"tr-mixed",
				"read",
				[
					{ type: "text", text: "hello" },
					{ type: "image", data: "A".repeat(10) },
				],
				undefined,
				"2026-12-23T10:00:03.000Z",
			),
			toolResult("tr-small", "bash", [{ type: "text", text: "tail" }], undefined, "2026-12-23T10:00:04.000Z"),
		]);

		const report = runJson(path);
		const tool = report.tools;
		const bashArgsChars = JSON.stringify(bashArgs).length;
		const readArgsChars = JSON.stringify(readArgs).length;
		assert.equal(tool.calls, 2);
		assert.equal(tool.callArgChars, bashArgsChars + readArgsChars);
		assert.equal(tool.results, 3);
		assert.equal(tool.firstResultChars, 46593);
		assert.equal(tool.maxResultChars, 46593);
		assert.equal(tool.textChars, 46593 + 5 + 4);
		assert.equal(tool.imageChars, 10);
		assert.equal(tool.otherChars, 0);
		assert.equal(tool.totalChars, 46593 + 5 + 10 + 4);
		assert.deepEqual(tool.byName.bash, {
			calls: 1,
			callArgChars: bashArgsChars,
			results: 2,
			textChars: 46593 + 4,
			imageChars: 0,
			otherChars: 0,
			totalChars: 46593 + 4,
		});
		assert.deepEqual(tool.byName.read, {
			calls: 1,
			callArgChars: readArgsChars,
			results: 1,
			textChars: 5,
			imageChars: 10,
			otherChars: 0,
			totalChars: 15,
		});
		const text = run(["--json", path]).stdout + run([path]).stdout;
		assert.ok(!text.includes(marker), "tool content must not be printed");
	});
});

describe("context-baseline: repeated identical compactions", () => {
	test("groups four identical summaries in 37s and keeps a different one separate", () => {
		const summary = `IDENTICAL_SUMMARY_MARKER_${"s".repeat(500)}`;
		const otherSummary = `OTHER_SUMMARY_MARKER_${"o".repeat(100)}`;
		const start = Date.parse("2026-12-23T10:00:00.000Z");
		const times = [0, 10, 20, 37].map((seconds) => new Date(start + seconds * 1000).toISOString());
		const path = writeSession([
			HEADER,
			...times.map((timestamp, i) => ({
				type: "compaction",
				id: `c-${i}`,
				timestamp,
				summary,
				firstKeptEntryId: "a0",
				tokensBefore: 30000 + i,
			})),
			{
				type: "compaction",
				id: "c-other",
				timestamp: new Date(start + 3600_000).toISOString(),
				summary: otherSummary,
				firstKeptEntryId: "a0",
				tokensBefore: 40000,
			},
		]);

		const report = runJson(path);
		assert.equal(report.compactions.count, 5);
		assert.equal(report.compactions.summaryChars, summary.length * 4 + otherSummary.length);
		assert.equal(report.compactions.repeated.length, 1);
		assert.deepEqual(report.compactions.repeated[0], {
			count: 4,
			summaryChars: summary.length,
			spanSeconds: 37,
		});
		assert.equal(report.compactions.reportedTokensBeforeTotal, 30000 + 30001 + 30002 + 30003 + 40000);
		const output = run(["--json", path]).stdout + run([path]).stdout;
		assert.ok(!output.includes("IDENTICAL_SUMMARY_MARKER"));
		assert.ok(!output.includes("OTHER_SUMMARY_MARKER"));
	});

	test("a missing compaction summary is counted, not crashed on", () => {
		const report = runJson(
			writeSession([
				HEADER,
				{
					type: "compaction",
					id: "c-missing",
					timestamp: "2026-12-23T10:00:00.000Z",
					firstKeptEntryId: "x",
				},
			]),
		);
		assert.equal(report.compactions.count, 1);
		assert.equal(report.missing.compactionWithoutSummary, 1);
		assert.equal(report.missing.compactionWithoutTokensBefore, 1);
		assert.equal(report.compactions.repeated.length, 0);
	});
});

describe("context-baseline: missing data, malformed input and no false costs", () => {
	test("missing header, body, usage, content and cost are counted with zeros and no NaN", () => {
		const path = writeSession([
			{
				type: "message",
				id: "a-no-usage",
				timestamp: "2026-12-23T10:00:01.000Z",
				message: { role: "assistant", content: [], timestamp: 1 },
			},
			{
				type: "message",
				id: "a-derived",
				timestamp: "2026-12-23T10:00:02.000Z",
				message: {
					role: "assistant",
					content: [{ type: "text", text: "derived" }],
					usage: { input: 5, output: 7 },
					timestamp: 1,
				},
			},
			{
				type: "message",
				id: "tr-no-content",
				timestamp: "2026-12-23T10:00:03.000Z",
				message: { role: "toolResult", toolName: "read", isError: false, timestamp: 1 },
			},
			{ type: "message", id: "m-no-body", timestamp: "2026-12-23T10:00:04.000Z" },
			{ type: "usage", id: "u-no-usage", timestamp: "2026-12-23T10:00:05.000Z", kind: "x" },
			{
				type: "usage",
				id: "u-bad-fields",
				timestamp: "2026-12-23T10:00:06.000Z",
				kind: "x",
				usage: { input: "bad", output: null, totalTokens: "no", cost: { input: "bad" } },
			},
			{ id: "no-type", timestamp: "2026-12-23T10:00:07.000Z" },
			{ type: "label", timestamp: "2026-12-23T10:00:08.000Z", label: "checkpoint" },
		]);

		const report = runJson(path);
		assert.equal(report.files.length, 1);
		assert.equal(report.files[0].sessionHeader, false);
		assert.equal(report.missing.missingSessionHeaderFiles, 1);
		assert.equal(report.missing.assistantWithoutUsage, 1);
		assert.equal(report.missing.messagesWithoutBody, 1);
		assert.equal(report.missing.toolResultWithoutContent, 1);
		assert.equal(report.missing.usageEntryWithoutUsage, 1);
		assert.equal(report.missing.usageWithoutNumericTokens, 1);
		assert.equal(report.missing.usageTotalDerived, 1);
		assert.equal(report.missing.usageWithoutCost, 2, "derived assistant usage has no cost; bad usage has no usable cost");
		assert.equal(report.missing.entriesWithoutType, 1);
		assert.equal(report.missing.entriesWithoutId, 1);
		assert.equal(report.records.byType.unknown, 1);
		assert.equal(report.tokens.actual.total, 12);
		assert.equal(report.tokens.actual.input, 5);
		assert.equal(report.tokens.actual.output, 7);
		assert.equal(report.cost.loggedUsd, 0);
		assert.equal(report.cost.loggedEntries, 0);
		assert.equal(report.cost.unknownEntries, 2);
		assert.equal(report.cost.estimatedUsd, null);
		assert.equal(report.cost.estimate, "not computed");
	});

	test("malformed lines are counted and skipped; later valid records still count; content is not echoed", () => {
		const marker = "MALFORMED_PRIVATE_MARKER_never_echo";
		const path = writeSession([
			HEADER,
			`not json ${marker}`,
			`{"type":"message","id":"broken","secret":"${marker}"`,
			"42",
			"[]",
			"null",
			"",
			{
				type: "message",
				id: "u-after",
				timestamp: "2026-12-23T10:00:01.000Z",
				message: { role: "user", content: [{ type: "text", text: marker }], timestamp: 1 },
			},
		]);

		const jsonRun = run(["--json", path]);
		assert.equal(jsonRun.status, 0, jsonRun.stderr);
		const report = JSON.parse(jsonRun.stdout);
		assertNoNaN(report);
		assert.equal(report.records.malformedLines, 5);
		assert.equal(report.files[0].malformedLines, 5);
		assert.equal(report.records.byType.session, 1);
		assert.equal(report.records.messagesByRole.user, 1);
		assert.equal(report.records.total, 2);
		assert.ok(!jsonRun.stdout.includes(marker));
		const textRun = run([path]);
		assert.ok(!textRun.stdout.includes(marker));
		assert.ok(!textRun.stderr.includes(marker));
	});

	test("malformed JSON with a marker in a valid content field never reaches stdout or stderr", () => {
		const marker = "PRIVACY_MARKER_DO_NOT_LEAK_7f3a9c";
		const path = writeSession([
			{ ...HEADER, cwd: `/secret/${marker}` },
			{
				type: "message",
				id: "u",
				timestamp: "2026-12-23T10:00:01.000Z",
				message: { role: "user", content: [{ type: "text", text: marker }], timestamp: 1 },
			},
			{
				type: "message",
				id: "a",
				timestamp: "2026-12-23T10:00:02.000Z",
				message: {
					role: "assistant",
					content: [
						{ type: "text", text: marker },
						{ type: "thinking", thinking: marker },
						{ type: "toolCall", id: "c", name: "bash", arguments: { command: marker } },
					],
					usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0 } },
					stopReason: "stop",
					timestamp: 1,
				},
			},
			toolResult("tr", "bash", [{ type: "text", text: marker }, { type: "image", data: marker }]),
			{
				type: "compaction",
				id: "c",
				timestamp: "2026-12-23T10:00:03.000Z",
				summary: marker,
				firstKeptEntryId: "tr",
				tokensBefore: 100,
			},
			{
				type: "branch_summary",
				id: "b",
				timestamp: "2026-12-23T10:00:04.000Z",
				fromId: "c",
				summary: marker,
			},
			{
				type: "custom_message",
				id: "cm",
				timestamp: "2026-12-23T10:00:05.000Z",
				customType: marker,
				content: marker,
				display: false,
			},
			{
				type: "custom",
				id: "cu",
				timestamp: "2026-12-23T10:00:06.000Z",
				customType: "x",
				data: { secret: marker },
			},
		]);

		for (const args of [["--json", path], [path]]) {
			const result = run(args);
			assert.equal(result.status, 0, result.stderr);
			assert.ok(!result.stdout.includes(marker), "session content leaked to stdout");
			assert.ok(!result.stderr.includes(marker), "session content leaked to stderr");
		}
	});
});

describe("context-baseline: CLI boundaries and read-only behaviour", () => {
	test("requires an explicit file, rejects directories, and scans no sibling files", () => {
		const noArgs = run([]);
		assert.equal(noArgs.status, 2);
		assert.equal(noArgs.stdout, "");
		assert.match(noArgs.stderr, /needs at least one explicitly supplied/);

		const help = run(["--help"]);
		assert.equal(help.status, 0);
		assert.match(help.stdout, /Usage: bin\/context-audit baseline/);

		const dir = mkdtempSync(join(tmpdir(), "context-baseline-dir-"));
		const wanted = join(dir, "wanted.jsonl");
		const sibling = join(dir, "sibling.jsonl");
		const wantedEntry = assistant("w1", {
			input: 10,
			output: 5,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 15,
			cost: { total: 0 },
		});
		const siblingEntry = assistant("s1", {
			input: 999,
			output: 999,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 1998,
			cost: { total: 9 },
		});
		writeFileSync(wanted, [HEADER, wantedEntry].map((line) => JSON.stringify(line)).join("\n") + "\n");
		writeFileSync(sibling, [HEADER, siblingEntry].map((line) => JSON.stringify(line)).join("\n") + "\n");

		const report = runJson(wanted);
		assert.equal(report.files.length, 1);
		assert.equal(report.files[0].path, wanted);
		assert.equal(report.tokens.actual.total, 15);
		assert.equal(report.cost.loggedUsd, 0);

		const dirRun = run(["--json", dir]);
		assert.equal(dirRun.status, 2);
		assert.equal(dirRun.stdout, "");
		assert.match(dirRun.stderr, /not a regular file/);

		const missingRun = run(["--json", join(dir, "does-not-exist.jsonl")]);
		assert.equal(missingRun.status, 2);
		assert.equal(missingRun.stdout, "");
		assert.match(missingRun.stderr, /cannot read/);
	});

	test("is read-only and leaves the directory and session bytes unchanged", () => {
		const dir = mkdtempSync(join(tmpdir(), "context-baseline-ro-"));
		const path = join(dir, "session.jsonl");
		const body = `${[HEADER, assistant("r1", { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 3, cost: { total: 0 } })].map((line) => JSON.stringify(line)).join("\n")}\n`;
		writeFileSync(path, body);
		const before = { listing: readdirSync(dir), bytes: readFileSync(path, "utf8") };
		const report = runJson(path);
		assert.equal(report.tokens.actual.total, 3);
		assert.deepEqual(readdirSync(dir), before.listing);
		assert.equal(readFileSync(path, "utf8"), before.bytes);
	});

	test("two files aggregate, JSON is deterministic, and duplicates across files are kept per file", () => {
		const a = writeSession([
			HEADER,
			assistant("w1", { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { total: 0.01 } }),
		]);
		const b = writeSession([
			HEADER,
			assistant("w2", { input: 20, output: 7, cacheRead: 3, cacheWrite: 0, totalTokens: 30, cost: { total: 0.02 } }),
		]);
		const first = runJson(a, b);
		const second = runJson(a, b);
		assert.deepEqual(first, second);
		assert.equal(first.files.length, 2);
		assert.equal(first.tokens.actual.total, 45);
		assert.equal(first.tokens.actual.input, 30);
		assert.equal(first.tokens.actual.cacheRead, 3);
		assert.equal(first.tokens.actual.output, 12);
		assert.ok(Math.abs(first.cost.loggedUsd - 0.03) < 1e-9);
		assert.equal(first.cost.loggedEntries, 2);
		assert.equal(first.records.duplicatesSkipped, 0);
	});

	test("logged USD uses cost.total, else cost parts, and never estimates missing cost", () => {
		const report = runJson(
			writeSession([
				HEADER,
				assistant("c1", { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0.5, input: 9 } }),
				assistant("c2", { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0.1, output: 0.2, cacheRead: 0.05, cacheWrite: 0.05 } }),
				assistant("c3", { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 }),
			]),
		);
		assert.ok(Math.abs(report.cost.loggedUsd - 0.9) < 1e-9);
		assert.equal(report.cost.loggedEntries, 2);
		assert.equal(report.cost.unknownEntries, 1);
		assert.equal(report.cost.estimatedUsd, null);
		assert.equal(report.cost.estimate, "not computed");
	});
});

describe("context-audit baseline: cache, context after compaction and re-retrieval", () => {
	test("reports cache use, post-compaction context and repeated tool fetches without content", () => {
		const marker = "ARG_MARKER_SECRET_8f3a";
		const path = writeSession([
			HEADER,
			assistant(
				"a1",
				{ input: 100, cacheRead: 300, cacheWrite: 50, output: 20, totalTokens: 470, cost: { total: 0.002 } },
				[{ type: "toolCall", id: "call-1", name: "read", arguments: { file: `/${marker}/a.txt` } }],
			),
			toolResult("tr1", "read", [{ type: "text", text: "content" }], undefined),
			{
				type: "compaction",
				id: "c1",
				timestamp: "2026-12-23T10:00:03.000Z",
				summary: "s",
				firstKeptEntryId: "a1",
				tokensBefore: 50000,
			},
			assistant(
				"a2",
				{ input: 40, cacheRead: 160, cacheWrite: 0, output: 10, totalTokens: 210, cost: { total: 0.001 } },
				[
					{ type: "toolCall", id: "call-2", name: "read", arguments: { file: `/${marker}/a.txt` } },
					{ type: "toolCall", id: "call-3", name: "bash", arguments: { command: "ls" } },
					{ type: "toolCall", id: "call-4", name: "bash", arguments: { command: "ls" } },
				],
			),
		]);
		const report = runJson(path);
		assert.equal(report.tools.calls, 4);
		assert.deepEqual(report.cache, {
			readTokens: 460,
			writeTokens: 50,
			promptTokens: 650,
			readShare: 0.707692,
			writeShare: 0.076923,
		});
		assert.deepEqual(report.compactions.contextAfter, {
			samples: 1,
			totalTokens: 200,
			maxTokens: 200,
			lastTokens: 200,
			meanTokens: 200,
		});
		assert.deepEqual(report.retrieval, {
			toolCalls: 4,
			duplicateCalls: 2,
			reRetrievedAfterCompaction: 1,
			reRetrievedShare: 0.25,
		});
		const text = run([path]).stdout;
		assert.ok(text.includes("cache: readTokens=460 writeTokens=50 promptTokens=650 readShare=0.707692 writeShare=0.076923"));
		assert.ok(text.includes("compaction context after: samples=1 meanTokens=200 maxTokens=200 lastTokens=200"));
		assert.ok(text.includes("retrieval: toolCalls=4 duplicateCalls=2 reRetrievedAfterCompaction=1 reRetrievedShare=0.25"));
		assert.equal(text.includes(marker), false);
	});

	test("a compaction with no following usage counts as missing context-after, not a crash", () => {
		const report = runJson(
			writeSession([
				HEADER,
				{
					type: "compaction",
					id: "c-only",
					timestamp: "2026-12-23T10:00:01.000Z",
					summary: "s",
					firstKeptEntryId: "x",
					tokensBefore: 100,
				},
			]),
		);
		assert.equal(report.compactions.contextAfter.samples, 0);
		assert.equal(report.compactions.contextAfter.meanTokens, null);
		assert.equal(report.missing.compactionWithoutAfterContext, 1);
	});
});
