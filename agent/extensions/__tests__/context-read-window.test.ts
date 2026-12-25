/**
 * Covers agent/extensions/context-read-window.ts: opt-in bounded targeted
 * reads on the supported Pi `tool_call` / `tool_result` hooks, integrated
 * with tool-context-budget so a read page is never truncated twice.
 *
 * Pure cases drive the exported helpers with synthetic text. Integration cases
 * run the real built-in Pi read tool (when its package is on this machine)
 * against synthetic temp fixtures only; no test touches ~/.pi sessions,
 * settings, memory, credentials or the network.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { createFakeCtx, createFakePi } from "./helpers/fake-pi.ts";
import { loadRealModule } from "./stubs/real-packages.mjs";

// Load the real Pi read tool before the test stubs map pi-* imports, so its
// internal pi-tui import is the real one rather than the minimal stub.
const realRead = await loadRealModule("pi-coding-agent", "dist/core/tools/read.js");
await import("./helpers/hooks.ts");
const mod = await import("../context-read-window.ts");
const contextReadWindow = mod.default;
const budgetMod = await import("../tool-context-budget.ts");
const toolContextBudget = budgetMod.default;
const {
	CHARS_ENV,
	DEFAULT_WINDOW_CHARS,
	DEFAULT_WINDOW_LINES,
	ENABLE_ENV,
	LINES_ENV,
	MARKER_PREFIX,
	MAX_TRACKED_PLANS,
	MAX_WINDOW_CHARS,
	MAX_WINDOW_LINES,
	MIN_WINDOW_CHARS,
	countLines,
	nextOffsetFor,
	formatWindowMarker,
	isEnabled,
	isFullReadPath,
	parseReadNotice,
	parseWindowChars,
	parseWindowLines,
	readConfig,
	safePrefix,
	shapeReadResult,
	shapeWindowText,
	windowArgs,
} = mod;

const createReadToolDefinition = realRead?.createReadToolDefinition;
const skipReal =
	typeof createReadToolDefinition === "function"
		? false
		: "real @earendil-works/pi-coding-agent read tool not found";

function noLoneSurrogate(text: string): boolean {
	for (let i = 0; i < text.length; i += 1) {
		const c = text.charCodeAt(i);
		if (c >= 0xd800 && c <= 0xdbff) {
			const next = text.charCodeAt(i + 1);
			if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
			i += 1;
		} else if (c >= 0xdc00 && c <= 0xdfff) {
			return false;
		}
	}
	return true;
}

const tempDirs: string[] = [];
function tempFixture(files: Record<string, string>): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-context-read-window-"));
	tempDirs.push(dir);
	for (const [name, content] of Object.entries(files)) {
		writeFileSync(join(dir, name), content, "utf8");
	}
	return dir;
}
after(() => {
	for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function numberedLines(count: number, prefix = "const value = "): string {
	const lines: string[] = [];
	for (let i = 1; i <= count; i += 1) lines.push(`${prefix}${i}; // payload`);
	return lines.join("\n");
}

async function withEnv<T>(vars: Record<string, string | undefined>, fn: () => T | Promise<T>): Promise<T> {
	const saved = new Map<string, string | undefined>();
	for (const key of Object.keys(vars)) {
		saved.set(key, process.env[key]);
		const value = vars[key];
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	try {
		return await fn();
	} finally {
		for (const [key, value] of saved) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

describe("opt-in flag and configuration", () => {
	test("disabled unless PI_CONTEXT_READ_WINDOW=1", () => {
		assert.equal(isEnabled({}), false);
		assert.equal(isEnabled({ [ENABLE_ENV]: "0" }), false);
		assert.equal(isEnabled({ [ENABLE_ENV]: "true" }), false);
		assert.equal(isEnabled({ [ENABLE_ENV]: "1" }), true);
	});

	test("line cap parses, clamps and falls back on junk", () => {
		assert.equal(parseWindowLines(undefined), DEFAULT_WINDOW_LINES);
		assert.equal(parseWindowLines(""), DEFAULT_WINDOW_LINES);
		assert.equal(parseWindowLines("abc"), DEFAULT_WINDOW_LINES);
		assert.equal(parseWindowLines("0"), DEFAULT_WINDOW_LINES);
		assert.equal(parseWindowLines("-3"), DEFAULT_WINDOW_LINES);
		assert.equal(parseWindowLines("1.5"), DEFAULT_WINDOW_LINES);
		assert.equal(parseWindowLines("   "), DEFAULT_WINDOW_LINES);
		assert.equal(parseWindowLines("1"), 1);
		assert.equal(parseWindowLines("25"), 25);
		assert.equal(parseWindowLines(String(MAX_WINDOW_LINES + 100)), MAX_WINDOW_LINES);
	});

	test("char cap parses, clamps and falls back on junk", () => {
		assert.equal(parseWindowChars(undefined), DEFAULT_WINDOW_CHARS);
		assert.equal(parseWindowChars(""), DEFAULT_WINDOW_CHARS);
		assert.equal(parseWindowChars("abc"), DEFAULT_WINDOW_CHARS);
		assert.equal(parseWindowChars(String(MIN_WINDOW_CHARS - 1)), DEFAULT_WINDOW_CHARS);
		assert.equal(parseWindowChars("2.5"), DEFAULT_WINDOW_CHARS);
		assert.equal(parseWindowChars("   "), DEFAULT_WINDOW_CHARS);
		assert.equal(parseWindowChars(String(MIN_WINDOW_CHARS)), MIN_WINDOW_CHARS);
		assert.equal(parseWindowChars("700"), 700);
		assert.equal(parseWindowChars("999999999"), MAX_WINDOW_CHARS);
	});

	test("readConfig is off by default and honours the budget ceiling when both are on", () => {
		assert.deepEqual(readConfig({}), {
			enabled: false,
			lines: DEFAULT_WINDOW_LINES,
			maxChars: DEFAULT_WINDOW_CHARS,
		});
		assert.deepEqual(readConfig({ [ENABLE_ENV]: "1", [LINES_ENV]: "25", [CHARS_ENV]: "1200" }), {
			enabled: true,
			lines: 25,
			maxChars: 1200,
		});
		// Budget flag off: its char env is ignored.
		assert.equal(readConfig({ [ENABLE_ENV]: "1", PI_TOOL_CONTEXT_BUDGET_CHARS: "900" }).maxChars, DEFAULT_WINDOW_CHARS);
		// Budget flag on: the lower of the two bounds wins.
		assert.equal(
			readConfig({ [ENABLE_ENV]: "1", PI_TOOL_CONTEXT_BUDGET: "1", PI_TOOL_CONTEXT_BUDGET_CHARS: "1000" })
				.maxChars,
			1000,
		);
		assert.equal(
			readConfig({ [ENABLE_ENV]: "1", [CHARS_ENV]: "900", PI_TOOL_CONTEXT_BUDGET: "1", PI_TOOL_CONTEXT_BUDGET_CHARS: "5000" })
				.maxChars,
			900,
		);
		assert.equal(
			readConfig({ [ENABLE_ENV]: "1", PI_TOOL_CONTEXT_BUDGET: "1" }).maxChars,
			DEFAULT_WINDOW_CHARS,
		);
	});
});

describe("required full docs and explicit limits", () => {
	test("AGENTS/CLAUDE/SKILL/README and markdown docs or skills are exempt", () => {
		for (const path of [
			"AGENTS.md",
			"agents.md",
			"sub/AGENTS.md",
			"C:\\repo\\AGENTS.md",
			"CLAUDE.md",
			"SKILL.md",
			"README.md",
			"docs/install.md",
			"nested/docs/guide.txt",
			"skills/x.md",
		]) {
			assert.equal(isFullReadPath(path), true, path);
		}
		for (const path of [
			"src/read.ts",
			"package.json",
			"docs/logo.png",
			"docs/a.mdx.bak",
			"skills/x.md.bak",
			"mydocs/guide.md",
			"skills/run.ts",
			"",
		]) {
			assert.equal(isFullReadPath(path), false, path);
		}
		assert.equal(isFullReadPath("docs/guide.mdx"), true);
		assert.equal(isFullReadPath("skills/notes.txt"), true);
	});

	test("windowArgs leaves non-reads, explicit limits, exempt paths and odd offsets alone", () => {
		const on = { enabled: true, lines: 20, maxChars: 4000 };
		const off = { enabled: false, lines: 20, maxChars: 4000 };
		assert.equal(windowArgs({ path: "src/a.ts" }, off), null);
		assert.equal(windowArgs(undefined, on), null);
		assert.equal(windowArgs({}, on), null);
		assert.equal(windowArgs({ path: 42 }, on), null);
		assert.equal(windowArgs({ path: "" }, on), null);
		assert.equal(windowArgs({ path: "src/a.ts", limit: 10 }, on), null);
		assert.equal(windowArgs({ path: "src/a.ts", limit: 0 }, on), null);
		assert.equal(windowArgs({ path: "src/a.ts", offset: 5, limit: 10 }, on), null);
		assert.equal(windowArgs({ path: "AGENTS.md" }, on), null);
		assert.equal(windowArgs({ path: "src/a.ts", offset: 0 }, on), null);
		assert.equal(windowArgs({ path: "src/a.ts", offset: -2 }, on), null);
		assert.equal(windowArgs({ path: "src/a.ts", offset: 1.5 }, on), null);
		assert.equal(windowArgs({ path: "src/a.ts", offset: "3" }, on), null);
	});

	test("windowArgs preserves an explicit offset and injects the bounded limit", () => {
		const on = { enabled: true, lines: 20, maxChars: 3000 };
		const first = windowArgs({ path: "src/a.ts" }, on);
		assert.deepEqual(first, {
			offset: 1,
			limit: 20,
			plan: { startLine: 1, lines: 20, maxChars: 3000 },
		});
		const later = windowArgs({ path: "src/a.ts", offset: 41 }, on);
		assert.deepEqual(later, {
			offset: 41,
			limit: 20,
			plan: { startLine: 41, lines: 20, maxChars: 3000 },
		});
	});
});

describe("read notice parsing", () => {
	test("plain text is kind none with the same body", () => {
		const text = "const a = 1;\nconst b = 2;";
		assert.deepEqual(parseReadNotice(text), { kind: "none", body: text });
	});

	test("remaining-lines notice is stripped and its numbers kept", () => {
		const notice = parseReadNotice(
			"line 1\nline 60\n\n[141 more lines in file. Use offset=61 to continue.]",
		);
		assert.equal(notice.kind, "remaining");
		assert.equal(notice.body, "line 1\nline 60");
		assert.equal(notice.remaining, 141);
		assert.equal(notice.nextOffset, 61);
	});

	test("showing-lines notice parses both plain and byte-limit forms", () => {
		const plain = parseReadNotice(
			"body\n\n[Showing lines 5-8 of 20. Use offset=9 to continue.]",
		);
		assert.equal(plain.kind, "truncated");
		assert.equal(plain.body, "body");
		assert.equal(plain.shownFirst, 5);
		assert.equal(plain.shownLast, 8);
		assert.equal(plain.totalLines, 20);
		assert.equal(plain.nextOffset, 9);
		const bytes = parseReadNotice(
			"body\n\n[Showing lines 5-8 of 20 (50.0KB limit). Use offset=9 to continue.]",
		);
		assert.equal(bytes.kind, "truncated");
		assert.equal(bytes.shownLast, 8);
		assert.equal(bytes.nextOffset, 9);
	});

	test("long-line notice names the line, size, limit, path and byte fallback", () => {
		const notice = parseReadNotice(
			"[Line 7 is 58.6KB, exceeds 50.0KB limit. Use bash: sed -n '7p' src/a.ts | head -c 51200]",
		);
		assert.equal(notice.kind, "long-line");
		assert.equal(notice.body, "");
		assert.deepEqual(notice.longLine, {
			line: 7,
			size: "58.6KB",
			limit: "50.0KB",
			path: "src/a.ts",
			bytes: "51200",
		});
		const twoDigits = parseReadNotice(
			"[Line 12 is 58.6KB, exceeds 50.0KB limit. Use bash: sed -n '12p' many.txt | head -c 51200]",
		);
		assert.equal(twoDigits.kind, "long-line");
		assert.equal(twoDigits.longLine?.line, 12);
		assert.equal(twoDigits.longLine?.path, "many.txt");
	});

	test("notice regexes are anchored at both ends", () => {
		for (const text of [
			"body\n\n[7 more lines in file. Use offset=4 to continue.] trailing",
			"prefix [7 more lines in file. Use offset=4 to continue.]",
			"body\n\n[Showing lines 1-3 of 9. Use offset=4 to continue.] trailing",
			"prefix [Showing lines 1-3 of 9. Use offset=4 to continue.]",
			"prefix [Line 7 is 58.6KB, exceeds 50.0KB limit. Use bash: sed -n '7p' src/a.ts | head -c 51200]",
			"[Line 7 is 58.6KB, exceeds 50.0KB limit. Use bash: sed -n '7p' src/a.ts | head -c 51200] trailing",
		]) {
			assert.equal(parseReadNotice(text).kind, "none", text);
		}
	});
});

describe("line counting and unicode-safe prefixes", () => {
	test("countLines matches Pi's trailing-empty-line model", () => {
		assert.equal(countLines(""), 0);
		assert.equal(countLines("a"), 1);
		assert.equal(countLines("a\nb"), 2);
		assert.equal(countLines("a\nb\n"), 3);
		assert.equal(countLines("\n"), 2);
	});

	test("nextOffsetFor advances below the total and ends at the last line", () => {
		assert.equal(nextOffsetFor(1, 2), 2);
		assert.equal(nextOffsetFor(2, 2), null);
		assert.equal(nextOffsetFor(3, 2), null);
	});

	test("safePrefix never cuts inside a surrogate pair", () => {
		const emoji = "\u{1F600}".repeat(3); // 6 UTF-16 units
		assert.equal(safePrefix(emoji, 0), "");
		assert.equal(safePrefix(emoji, -1), "");
		assert.equal(safePrefix(emoji, 6), emoji);
		assert.equal(safePrefix(emoji, 9), emoji);
		assert.equal(safePrefix(emoji, 1), "");
		assert.equal(safePrefix(emoji, 2), "\u{1F600}");
		assert.equal(safePrefix(emoji, 3), "\u{1F600}");
		assert.equal(safePrefix(emoji, 4), "\u{1F600}\u{1F600}");
		for (let n = 0; n <= 6; n += 1) assert.equal(noLoneSurrogate(safePrefix(emoji, n)), true);

		// Exact surrogate-range boundaries and near-misses kill the condition mutants.
		assert.equal(safePrefix("\uD800\uDC00", 1), "", "lowest pair: prev=0xD800 next=0xDC00");
		assert.equal(safePrefix("\uDBFF\uDFFF", 1), "", "highest pair: prev=0xDBFF next=0xDFFF");
		assert.equal(safePrefix("\uDBFF\uDC00", 1), "", "highest high + lowest low");
		assert.equal(safePrefix("\uD7FF\uDC00", 1), "\uD7FF", "prev just below high range");
		assert.equal(safePrefix("\uDC00\uDC00", 1), "\uDC00", "prev is a low surrogate");
		assert.equal(safePrefix("\uD800a", 1), "\uD800", "next just below low range");
		assert.equal(safePrefix("\uD800\uE000", 1), "\uD800", "next just above low range");
	});
});

describe("window marker", () => {
	test("states shown lines, total, omitted lines, next offset and provenance", () => {
		const marker = formatWindowMarker({
			startLine: 1,
			shownFirst: 1,
			shownLast: 60,
			totalLines: 200,
			omittedLines: 140,
			nextOffset: 61,
		});
		assert.ok(marker.startsWith(MARKER_PREFIX));
		assert.ok(marker.includes("shown lines 1-60 of 200"));
		assert.ok(marker.includes("omitted=140 lines"));
		assert.ok(marker.includes("next read offset=61"));
		assert.ok(marker.includes("original file unchanged"));
	});

	test("says end of file when there is no next offset", () => {
		const marker = formatWindowMarker({
			startLine: 181,
			shownFirst: 181,
			shownLast: 200,
			totalLines: 200,
			omittedLines: 0,
			nextOffset: null,
		});
		assert.ok(marker.includes("shown lines 181-200 of 200"));
		assert.ok(marker.includes("end of file"));
		assert.equal(marker.includes("next read offset"), false);
	});

	test("truthfully says more lines when the total is unknown", () => {
		const marker = formatWindowMarker({
			startLine: 5,
			shownFirst: 5,
			shownLast: 9,
			totalLines: null,
			omittedLines: null,
			nextOffset: 10,
		});
		assert.ok(marker.includes("shown lines 5-9;"));
		assert.ok(marker.includes("omitted=more lines"));
		assert.ok(marker.includes("next read offset=10"));
	});

	test("partial line counts chars and later omitted lines", () => {
		const marker = formatWindowMarker({
			startLine: 1,
			shownFirst: 1,
			shownLast: 1,
			totalLines: 5,
			omittedLines: null,
			nextOffset: 2,
			partial: { line: 1, shownChars: 100, totalChars: 9000 },
		});
		assert.ok(marker.includes("line 1 partially shown (100 of 9000 chars, mid-line cut)"));
		assert.ok(marker.includes("omitted=rest of line 1 + 4 more lines"));
		assert.ok(marker.includes("next read offset=2"));
	});

	test("partial last line reports end of file and no next offset", () => {
		const marker = formatWindowMarker({
			startLine: 5,
			shownFirst: 5,
			shownLast: 5,
			totalLines: 5,
			omittedLines: null,
			nextOffset: null,
			partial: { line: 5, shownChars: 10, totalChars: 90 },
		});
		assert.ok(marker.includes("omitted=rest of line 5;"));
		assert.ok(marker.includes("end of file"));
		assert.equal(marker.includes("next read offset"), false);
	});

	test("long-line marker gives the bash fallback and the next offset", () => {
		const marker = formatWindowMarker({
			startLine: 7,
			shownFirst: 0,
			shownLast: 0,
			totalLines: null,
			omittedLines: null,
			nextOffset: 8,
			longLine: { line: 7, size: "58.6KB", limit: "50.0KB", path: "src/a.ts", bytes: "51200" },
		});
		assert.ok(marker.includes("line 7 omitted (58.6KB, exceeds Pi 50.0KB read limit)"));
		assert.ok(marker.includes("sed -n '7p' src/a.ts | head -c 51200"));
		assert.ok(marker.includes("next read offset=8"));
	});
});

describe("shapeWindowText", () => {
	const planFor = (startLine: number, maxChars: number) => ({ startLine, lines: 60, maxChars });

	test("small or empty plain content is returned unchanged", () => {
		assert.equal(shapeWindowText("const a = 1;\n", planFor(1, 4000)), "const a = 1;\n");
		assert.equal(shapeWindowText("", planFor(1, 4000)), "");
		const noticeOnly = "\n\n[5 more lines in file. Use offset=1 to continue.]";
		assert.equal(shapeWindowText(noticeOnly, planFor(1, 4000)), noticeOnly);
		const exact = "x".repeat(4000);
		assert.equal(shapeWindowText(exact, planFor(1, 4000)), exact);
	});

	test("replaces the built-in remaining notice with one truthful marker", () => {
		const body = "line1\nline2\nline3";
		const original = `${body}\n\n[7 more lines in file. Use offset=4 to continue.]`;
		const shaped = shapeWindowText(original, planFor(1, 4000));
		assert.ok(shaped.startsWith(body));
		assert.equal(shaped.includes("more lines in file. Use offset=4"), false);
		assert.ok(shaped.includes(MARKER_PREFIX));
		assert.ok(shaped.includes("shown lines 1-3 of 10"));
		assert.ok(shaped.includes("omitted=7 lines"));
		assert.ok(shaped.includes("next read offset=4"));
		assert.ok(shaped.length <= 4000);
	});

	test("keeps the notice's shown range when Pi itself truncated inside the window", () => {
		const rows = Array.from({ length: 10 }, (_, i) => `row ${101 + i}`).join("\n");
		const original = `${rows}\n\n[Showing lines 101-110 of 200 (50.0KB limit). Use offset=111 to continue.]`;
		const shaped = shapeWindowText(original, planFor(1, 4000));
		assert.ok(shaped.startsWith(`${rows}\n\n`));
		assert.ok(shaped.includes("shown lines 101-110 of 200"));
		assert.ok(shaped.includes("omitted=90 lines"));
		assert.ok(shaped.includes("next read offset=111"));
	});

	test("strips a showing-lines notice that had no omission left", () => {
		const original = "body\n\n[Showing lines 1-3 of 3. Use offset=4 to continue.]";
		assert.equal(shapeWindowText(original, planFor(1, 4000)), "body");
	});

	test("a full omitted-notice result at the exact bound is kept unclipped", () => {
		const body = "line1\nline2";
		const original = `${body}\n\n[5 more lines in file. Use offset=3 to continue.]`;
		const marker = formatWindowMarker({
			startLine: 1,
			shownFirst: 1,
			shownLast: 2,
			totalLines: 7,
			omittedLines: 5,
			nextOffset: 3,
		});
		const full = `${body}\n\n${marker}`;
		assert.equal(shapeWindowText(original, planFor(1, full.length)), full);
		const tighter = shapeWindowText(original, planFor(1, full.length - 1));
		assert.ok(tighter.length <= full.length - 1);
		assert.notEqual(tighter, full);
	});

	test("trims an oversized plain body line by line and reports exact omission", () => {
		const body = numberedLines(40, "line");
		const shaped = shapeWindowText(body, planFor(1, 600));
		assert.ok(shaped.length <= 600);
		assert.ok(shaped.includes("shown lines 1-"));
		assert.ok(shaped.includes(" of 40;"));
		assert.ok(shaped.includes("omitted="));
		assert.ok(shaped.includes("next read offset="));
		const shownLast = Number(/shown lines 1-(\d+)/.exec(shaped)?.[1]);
		const omitted = Number(/omitted=(\d+) lines/.exec(shaped)?.[1]);
		assert.equal(shownLast + omitted, 40);
		assert.ok(shownLast >= 1 && shownLast < 40);
		assert.ok(shaped.includes(`next read offset=${shownLast + 1}`));
	});

	test("char trimming keeps the total from the built-in notice", () => {
		const body = numberedLines(10, "line");
		const original = `${body}\n\n[40 more lines in file. Use offset=11 to continue.]`;
		const shaped = shapeWindowText(original, planFor(1, 600));
		assert.ok(shaped.length <= 600);
		const shownLast = Number(/shown lines 1-(\d+)/.exec(shaped)?.[1]);
		const omitted = Number(/omitted=(\d+) lines/.exec(shaped)?.[1]);
		assert.equal(shownLast + omitted, 50);
		assert.ok(shaped.includes(`next read offset=${shownLast + 1}`));
	});

	test("exact character boundary is kept, one char less trims", () => {
		const lines: string[] = [];
		for (let i = 1; i <= 20; i += 1) lines.push(`line-${i} payload abcdefghijk`);
		const body = lines.join("\n");
		const kept = 3;
		const keptText = lines.slice(0, kept).join("\n");
		const marker = formatWindowMarker({
			startLine: 1,
			shownFirst: 1,
			shownLast: kept,
			totalLines: 20,
			omittedLines: 17,
			nextOffset: kept + 1,
		});
		const exact = `${keptText}\n\n${marker}`.length;
		assert.ok(body.length > exact);
		assert.equal(shapeWindowText(body, planFor(1, exact)), `${keptText}\n\n${marker}`);
		const tighter = shapeWindowText(body, planFor(1, exact - 1));
		assert.ok(tighter.length <= exact - 1);
		assert.equal(tighter.includes(`shown lines 1-${kept} of 20`), false);
	});

	test("turns an over-50KB long-line notice into a bounded marker with the next offset", () => {
		const original =
			"[Line 7 is 58.6KB, exceeds 50.0KB limit. Use bash: sed -n '7p' src/a.ts | head -c 51200]";
		const shaped = shapeWindowText(original, planFor(1, 4000));
		assert.equal(shaped.startsWith(MARKER_PREFIX), true);
		assert.ok(shaped.includes("line 7 omitted"));
		assert.ok(shaped.includes("next read offset=8"));
		assert.ok(shaped.length <= 4000);

		const exact = shapeWindowText(original, planFor(1, shaped.length));
		assert.equal(exact, shaped);
		const tighter = shapeWindowText(original, planFor(1, shaped.length - 1));
		assert.ok(tighter.length <= shaped.length - 1);
		assert.notEqual(tighter, shaped);
		const tiny = shapeWindowText(original, planFor(1, 40));
		assert.ok(tiny.length <= 40);
		assert.ok(tiny.startsWith(MARKER_PREFIX));
	});

	test("only the first line fits at the exact bound", () => {
		const body = `short line\n${"x".repeat(500)}`;
		const marker = formatWindowMarker({
			startLine: 1,
			shownFirst: 1,
			shownLast: 1,
			totalLines: 2,
			omittedLines: 1,
			nextOffset: 2,
		});
		const exactText = `short line\n\n${marker}`;
		assert.equal(shapeWindowText(body, planFor(1, exactText.length)), exactText);
	});

	test("partial-line binary search respects the exact bound", () => {
		const body = "z".repeat(200);
		const marker = formatWindowMarker({
			startLine: 1,
			shownFirst: 1,
			shownLast: 1,
			totalLines: 1,
			omittedLines: null,
			nextOffset: null,
			partial: { line: 1, shownChars: 20, totalChars: 200 },
		});
		const exactText = `${"z".repeat(20)}\n\n${marker}`;
		assert.equal(shapeWindowText(body, planFor(1, exactText.length)), exactText);
	});

	test("mid-line cuts a long first line and advances the offset, safely for Unicode", () => {
		const emoji = "\u{1F600}".repeat(1500); // 3000 units, one line
		const original = `${emoji}\nsecond\nthird`;
		const shaped = shapeWindowText(original, planFor(1, 500));
		assert.ok(shaped.length <= 500);
		assert.ok(shaped.startsWith("\u{1F600}"));
		assert.ok(shaped.includes("line 1 partially shown"));
		assert.ok(shaped.includes("mid-line cut"));
		assert.ok(shaped.includes("rest of line 1 + 2 more lines"));
		assert.ok(shaped.includes("next read offset=2"));
		assert.equal(noLoneSurrogate(shaped), true);
		assert.equal(shaped.includes("second\nthird"), false);
	});

	test("mid-line cut on the last line says end of file and no next offset", () => {
		const original = "z".repeat(2000);
		const shaped = shapeWindowText(original, planFor(1, 500));
		assert.ok(shaped.length <= 500);
		assert.ok(shaped.startsWith("z"));
		assert.ok(shaped.includes("line 1 partially shown"));
		assert.ok(shaped.includes("omitted=rest of line 1;"));
		assert.ok(shaped.includes("end of file"));
		assert.equal(shaped.includes("next read offset"), false);
	});

	test("omitted content never appears in the marker", () => {
		const hidden = "HIDDEN-OMITTED-VALUE";
		const body = `first line\n${"a".repeat(400)}\n${hidden}\n${"b".repeat(400)}`;
		const shaped = shapeWindowText(body, planFor(1, 500));
		assert.equal(shaped.includes(hidden), false);
		assert.ok(shaped.includes(MARKER_PREFIX));
	});

	test("tiny character bound still returns at most that many chars", () => {
		const shaped = shapeWindowText("abcdefghij".repeat(20), planFor(1, 10));
		assert.ok(shaped.length <= 10);
		assert.ok(shaped.length > 0);
		assert.equal(noLoneSurrogate(shaped), true);
	});

	test("a trailing newline counts as Pi's empty last line when trimming", () => {
		const body = `${numberedLines(40, "line")}\n`;
		const shaped = shapeWindowText(body, planFor(1, 600));
		assert.ok(shaped.length <= 600);
		const total = Number(/shown lines 1-\d+ of (\d+)/.exec(shaped)?.[1]);
		assert.equal(total, 41);
	});
});

describe("shapeReadResult", () => {
	const plan = { startLine: 1, lines: 60, maxChars: 4000 };
	const block = (text: string, extra: Record<string, any> = {}) => ({
		type: "text",
		text,
		...extra,
	});

	test("passes through errors, images, multi-block and malformed results", () => {
		const long = "x".repeat(9000);
		assert.equal(shapeReadResult(null, plan), null);
		assert.equal(shapeReadResult({ isError: true, content: [block(long)] }, plan), null);
		assert.equal(shapeReadResult({ content: "not-an-array" }, plan), null);
		assert.equal(shapeReadResult({ content: [] }, plan), null);
		assert.equal(shapeReadResult({ content: [block(long), { type: "image" }] }, plan), null);
		assert.equal(shapeReadResult({ content: [{ type: "image" }] }, plan), null);
		assert.equal(shapeReadResult({ content: [{ type: "text", text: 42 }] }, plan), null);
		assert.equal(shapeReadResult({ content: [undefined] }, plan), null);
		assert.equal(shapeReadResult({ content: [null] }, plan), null);
		assert.equal(shapeReadResult({ content: [{ type: "image", text: long }] }, plan), null);
		assert.equal(shapeReadResult({ content: [block("Read image file [image/png]")] }, plan), null);
		assert.equal(
			shapeReadResult({ content: [block(`Read image file [image/png]\n${long}`)] }, plan),
			null,
		);
	});

	test("unchanged short reads return null and changed reads return a copied block", () => {
		assert.equal(shapeReadResult({ content: [block("short\n")] }, plan), null);
		const original = block(
			`line1\n\n[99 more lines in file. Use offset=2 to continue.]`,
			{ annotations: { keep: true } },
		);
		const event = { content: [original] };
		const shaped = shapeReadResult(event, plan);
		assert.ok(shaped);
		assert.notEqual(shaped.content[0], original);
		assert.equal(shaped.content[0].annotations?.keep, true);
		assert.equal(shaped.content[0].type, "text");
		assert.ok(shaped.content[0].text.includes(MARKER_PREFIX));
		assert.equal(original.text.includes(MARKER_PREFIX), false, "input event must not be mutated");
	});

	test("uses the plan's own character bound", () => {
		const shaped = shapeReadResult(
			{ content: [block("x".repeat(3000))] },
			{ startLine: 1, lines: 60, maxChars: 600 },
		);
		assert.ok(shaped);
		assert.ok(shaped.text.length <= 600);
	});
});

describe("extension wiring and tool-context-budget integration", () => {
	test("registers tool_call, tool_result and cleanup handlers; silent when off", async () => {
		const fake = createFakePi();
		contextReadWindow(fake.pi);
		assert.equal(fake.handlers.get("tool_call")?.length, 1);
		assert.equal(fake.handlers.get("tool_result")?.length, 1);
		assert.equal(fake.handlers.get("tool_execution_end")?.length, 1);

		const input = { path: "src/a.ts" };
		await withEnv({ [ENABLE_ENV]: undefined }, async () => {
			const results = await fake.emit(
				"tool_call",
				{ toolName: "read", toolCallId: "c1", input },
				createFakeCtx(),
			);
			assert.equal(results[0], undefined);
		});
		assert.deepEqual(input, { path: "src/a.ts" });
	});

	test("bounded call mutates input and result gets the truthful marker", async () => {
		const fake = createFakePi();
		contextReadWindow(fake.pi);
		const input: any = { path: "src/a.ts" };
		await withEnv({ [ENABLE_ENV]: "1", [LINES_ENV]: "5" }, async () => {
			await fake.emit("tool_call", { toolName: "read", toolCallId: "c1", input }, createFakeCtx());
			assert.equal(input.offset, 1);
			assert.equal(input.limit, 5);
			const body = "line1\nline2\nline3\nline4\nline5";
			const raw = `${body}\n\n[20 more lines in file. Use offset=6 to continue.]`;
			const results = await fake.emit(
				"tool_result",
				{ toolName: "read", toolCallId: "c1", content: [{ type: "text", text: raw }], isError: false },
				createFakeCtx(),
			);
			assert.ok(results[0]?.content?.[0]?.text);
			const text = results[0].content[0].text;
			assert.ok(text.startsWith(body));
			assert.ok(text.includes("shown lines 1-5 of 25"));
			assert.ok(text.includes("omitted=20 lines"));
			assert.ok(text.includes("next read offset=6"));
			// Plan is consumed: a second result for the same call is untouched.
			const again = await fake.emit(
				"tool_result",
				{ toolName: "read", toolCallId: "c1", content: [{ type: "text", text: raw }], isError: false },
				createFakeCtx(),
			);
			assert.equal(again[0], undefined);
		});
	});

	test("non-read tools, explicit limits, exempt docs and errors pass through untouched", async () => {
		const fake = createFakePi();
		contextReadWindow(fake.pi);
		await withEnv({ [ENABLE_ENV]: "1" }, async () => {
			const bashInput = { command: "ls" };
			await fake.emit("tool_call", { toolName: "bash", toolCallId: "b1", input: bashInput }, createFakeCtx());
			assert.deepEqual(bashInput, { command: "ls" });
			const writeInput = { path: "src/a.ts", content: "x" };
			await fake.emit(
				"tool_call",
				{ toolName: "write", toolCallId: "w1", input: writeInput },
				createFakeCtx(),
			);
			assert.deepEqual(writeInput, { path: "src/a.ts", content: "x" });

			const explicitInput = { path: "src/a.ts", limit: 500 };
			await fake.emit("tool_call", { toolName: "read", toolCallId: "c2", input: explicitInput }, createFakeCtx());
			assert.deepEqual(explicitInput, { path: "src/a.ts", limit: 500 });
			const explicitResult = await fake.emit(
				"tool_result",
				{ toolName: "read", toolCallId: "c2", content: [{ type: "text", text: "raw" }] },
				createFakeCtx(),
			);
			assert.equal(explicitResult[0], undefined);

			const docInput = { path: "AGENTS.md" };
			await fake.emit("tool_call", { toolName: "read", toolCallId: "c3", input: docInput }, createFakeCtx());
			assert.deepEqual(docInput, { path: "AGENTS.md" });

			const errorInput = { path: "src/a.ts" };
			await fake.emit("tool_call", { toolName: "read", toolCallId: "c4", input: errorInput }, createFakeCtx());
			const errResult = await fake.emit(
				"tool_result",
				{ toolName: "read", toolCallId: "c4", isError: true, content: [{ type: "text", text: "boom" }] },
				createFakeCtx(),
			);
			assert.equal(errResult[0], undefined);
		});
	});

	test("tool_execution_end clears a plan and missing ids are not tracked", async () => {
		const fake = createFakePi();
		contextReadWindow(fake.pi);
		await withEnv({ [ENABLE_ENV]: "1" }, async () => {
			const input: any = { path: "src/a.ts" };
			await fake.emit("tool_call", { toolName: "read", toolCallId: "c9", input }, createFakeCtx());
			await fake.emit("tool_execution_end", { toolCallId: "c9" }, createFakeCtx());
			const notice = "a\n\n[9 more lines in file. Use offset=2 to continue.]";
			const afterEnd = await fake.emit(
				"tool_result",
				{ toolName: "read", toolCallId: "c9", content: [{ type: "text", text: notice }] },
				createFakeCtx(),
			);
			assert.equal(afterEnd[0], undefined);

			const noId: any = { path: "src/b.ts" };
			await fake.emit("tool_call", { toolName: "read", input: noId }, createFakeCtx());
			assert.equal(noId.limit, DEFAULT_WINDOW_LINES);
			const noIdResult = await fake.emit(
				"tool_result",
				{ toolName: "read", content: [{ type: "text", text: notice }] },
				createFakeCtx(),
			);
			assert.equal(noIdResult[0], undefined);

			const emptyId: any = { path: "src/c.ts" };
			await fake.emit("tool_call", { toolName: "read", toolCallId: "", input: emptyId }, createFakeCtx());
			assert.equal(emptyId.limit, DEFAULT_WINDOW_LINES);
			const emptyIdResult = await fake.emit(
				"tool_result",
				{ toolName: "read", toolCallId: "", content: [{ type: "text", text: notice }] },
				createFakeCtx(),
			);
			assert.equal(emptyIdResult[0], undefined);

			assert.equal((await fake.emit("tool_result", undefined, createFakeCtx()))[0], undefined);
			assert.equal((await fake.emit("tool_execution_end", undefined, createFakeCtx()))[0], undefined);
			assert.equal((await fake.emit("tool_execution_end", {}, createFakeCtx()))[0], undefined);
		});
	});

	test("a tool_result for another tool does not consume a read plan", async () => {
		const fake = createFakePi();
		contextReadWindow(fake.pi);
		await withEnv({ [ENABLE_ENV]: "1" }, async () => {
			const input: any = { path: "src/a.ts" };
			await fake.emit("tool_call", { toolName: "read", toolCallId: "cR", input }, createFakeCtx());
			const notice = "a\n\n[9 more lines in file. Use offset=2 to continue.]";
			const bashResult = await fake.emit(
				"tool_result",
				{ toolName: "bash", toolCallId: "cR", content: [{ type: "text", text: notice }] },
				createFakeCtx(),
			);
			assert.equal(bashResult[0], undefined);
			const readResult = await fake.emit(
				"tool_result",
				{ toolName: "read", toolCallId: "cR", content: [{ type: "text", text: notice }] },
				createFakeCtx(),
			);
			assert.ok(readResult[0]?.content?.[0]?.text?.includes(MARKER_PREFIX));
		});
	});

	test("plan map is capped at MAX_TRACKED_PLANS", async () => {
		const fake = createFakePi();
		contextReadWindow(fake.pi);
		await withEnv({ [ENABLE_ENV]: "1" }, async () => {
			for (let i = 0; i < MAX_TRACKED_PLANS + 1; i += 1) {
				await fake.emit(
					"tool_call",
					{ toolName: "read", toolCallId: `c${i}`, input: { path: `src/${i}.ts` } },
					createFakeCtx(),
				);
			}
			const evicted = await fake.emit(
				"tool_result",
				{ toolName: "read", toolCallId: "c0", content: [{ type: "text", text: "a\n\n[9 more lines in file. Use offset=2 to continue.]" }] },
				createFakeCtx(),
			);
			assert.equal(evicted[0], undefined);
			const kept = await fake.emit(
				"tool_result",
				{ toolName: "read", toolCallId: "c1", content: [{ type: "text", text: "a\n\n[9 more lines in file. Use offset=2 to continue.]" }] },
				createFakeCtx(),
			);
			assert.ok(kept[0]?.content?.[0]?.text?.includes(MARKER_PREFIX));
		});
	});

	test("a shaped read page fits the active tool-context-budget and is not truncated twice", async () => {
		const fake = createFakePi();
		contextReadWindow(fake.pi);
		toolContextBudget(fake.pi);
		await withEnv(
			{
				[ENABLE_ENV]: "1",
				PI_TOOL_CONTEXT_BUDGET: "1",
				PI_TOOL_CONTEXT_BUDGET_CHARS: "1000",
			},
			async () => {
				const input: any = { path: "src/a.ts" };
				await fake.emit("tool_call", { toolName: "read", toolCallId: "c7", input }, createFakeCtx());
				const raw = `${numberedLines(80, "line")}\n\n[10 more lines in file. Use offset=81 to continue.]`;
				const results = await fake.emit(
					"tool_result",
					{ toolName: "read", toolCallId: "c7", content: [{ type: "text", text: raw }], isError: false },
					createFakeCtx(),
				);
				const text = results[0].content[0].text;
				assert.ok(text.length <= 1000, `got ${text.length}`);
				assert.ok(text.includes(MARKER_PREFIX));
				assert.equal(text.includes("[pi tool-context-budget]"), false);

				const messages = [
					{
						role: "toolResult",
						toolName: "read",
						toolCallId: "c7",
						content: [{ type: "text", text }],
						isError: false,
					},
				];
				const contextResults = await fake.emit("context", { messages }, createFakeCtx());
				assert.equal(contextResults[contextResults.length - 1], undefined);
				assert.equal(text.length <= 1000, true);
			},
		);
	});
});

function runRealRead(dir: string, input: any) {
	const tool = createReadToolDefinition(dir);
	return tool.execute("call", input, undefined, undefined, { cwd: dir });
}

describe("real Pi read integration (synthetic temp fixtures)", () => {
	test("whole-file read is bounded by the window and paging covers every line in order", { skip: skipReal }, async () => {
		const dir = tempFixture({ "a.ts": `${numberedLines(200)}\n` });
		const fake = createFakePi();
		contextReadWindow(fake.pi);
		const pages: string[] = [];
		const offsets: number[] = [];
		await withEnv({ [ENABLE_ENV]: "1", [LINES_ENV]: "60" }, async () => {
			let args: Record<string, any> = { path: "a.ts" };
			for (let page = 0; page < 20; page += 1) {
				const input: any = { ...args };
				await fake.emit(
					"tool_call",
					{ toolName: "read", toolCallId: `p${page}`, input },
					createFakeCtx(),
				);
				assert.ok(typeof input.limit === "number" && input.limit <= 60);
				const res = await runRealRead(dir, input);
				const out = await fake.emit(
					"tool_result",
					{ toolName: "read", toolCallId: `p${page}`, content: res.content, details: res.details },
					createFakeCtx(),
				);
				const text = out[0]?.content?.[0]?.text ?? res.content[0].text;
				assert.ok(text.length <= DEFAULT_WINDOW_CHARS);
				assert.equal(noLoneSurrogate(text), true);
				pages.push(text);
				offsets.push(Number(input.offset));
				const next = /next read offset=(\d+)/.exec(text);
				if (!next) break;
				args = { path: "a.ts", offset: Number(next[1]) };
			}
		});
		assert.ok(pages.length >= 4 && pages.length <= 6, `pages=${pages.length}`);
		for (let i = 1; i < offsets.length; i += 1) assert.ok(offsets[i] > offsets[i - 1]);
		const joined = pages.join("\n");
		for (let i = 1; i <= 200; i += 1) assert.ok(joined.includes(`const value = ${i}; // payload`));
		for (let i = 1; i <= 200; i += 1) {
			assert.equal(joined.split(`const value = ${i}; // payload`).length - 1, 1, `line ${i} exactly once`);
		}
	});

	test("explicit limit is preserved byte-for-byte and not windowed", { skip: skipReal }, async () => {
		const dir = tempFixture({ "a.ts": `${numberedLines(120)}\n` });
		const fake = createFakePi();
		contextReadWindow(fake.pi);
		await withEnv({ [ENABLE_ENV]: "1", [LINES_ENV]: "10" }, async () => {
			const input: any = { path: "a.ts", offset: 2, limit: 5000 };
			await fake.emit("tool_call", { toolName: "read", toolCallId: "e1", input }, createFakeCtx());
			assert.deepEqual(input, { path: "a.ts", offset: 2, limit: 5000 });
			const res = await runRealRead(dir, input);
			const out = await fake.emit(
				"tool_result",
				{ toolName: "read", toolCallId: "e1", content: res.content },
				createFakeCtx(),
			);
			assert.equal(out[0], undefined);
			assert.ok(res.content[0].text.includes("const value = 119; // payload"));
		});
	});

	test("required full docs are read without a window", { skip: skipReal }, async () => {
		const dir = tempFixture({ "AGENTS.md": `${numberedLines(150)}\n` });
		const fake = createFakePi();
		contextReadWindow(fake.pi);
		await withEnv({ [ENABLE_ENV]: "1", [LINES_ENV]: "10" }, async () => {
			const input: any = { path: "AGENTS.md" };
			await fake.emit("tool_call", { toolName: "read", toolCallId: "d1", input }, createFakeCtx());
			assert.deepEqual(input, { path: "AGENTS.md" });
			const res = await runRealRead(dir, input);
			assert.ok(res.content[0].text.includes("const value = 150; // payload"));
			const out = await fake.emit(
				"tool_result",
				{ toolName: "read", toolCallId: "d1", content: res.content },
				createFakeCtx(),
			);
			assert.equal(out[0], undefined);
		});
	});

	test("over-50KB long line becomes a truthful skip and paging continues", { skip: skipReal }, async () => {
		const dir = tempFixture({ "long.txt": `${"x".repeat(60_000)}\nsecond line\n` });
		const fake = createFakePi();
		contextReadWindow(fake.pi);
		await withEnv({ [ENABLE_ENV]: "1" }, async () => {
			const input: any = { path: "long.txt" };
			await fake.emit("tool_call", { toolName: "read", toolCallId: "l1", input }, createFakeCtx());
			const res = await runRealRead(dir, input);
			const out = await fake.emit(
				"tool_result",
				{ toolName: "read", toolCallId: "l1", content: res.content },
				createFakeCtx(),
			);
			const text = out[0].content[0].text;
			assert.ok(text.includes("line 1 omitted"));
			assert.ok(text.includes("next read offset=2"));
			assert.ok(text.length <= DEFAULT_WINDOW_CHARS);

			const nextInput: any = { path: "long.txt", offset: 2 };
			await fake.emit("tool_call", { toolName: "read", toolCallId: "l2", input: nextInput }, createFakeCtx());
			const res2 = await runRealRead(dir, nextInput);
			const out2 = await fake.emit(
				"tool_result",
				{ toolName: "read", toolCallId: "l2", content: res2.content },
				createFakeCtx(),
			);
			const text2 = out2[0]?.content?.[0]?.text ?? res2.content[0].text;
			assert.equal(text2, "second line\n");
		});
	});

	test("long line under Pi's limit is mid-line cut with a progressing offset", { skip: skipReal }, async () => {
		const dir = tempFixture({ "long.txt": `${"y".repeat(9000)}\nsecond\n` });
		const fake = createFakePi();
		contextReadWindow(fake.pi);
		await withEnv({ [ENABLE_ENV]: "1", [CHARS_ENV]: "600" }, async () => {
			const input: any = { path: "long.txt" };
			await fake.emit("tool_call", { toolName: "read", toolCallId: "m1", input }, createFakeCtx());
			const res = await runRealRead(dir, input);
			const out = await fake.emit(
				"tool_result",
				{ toolName: "read", toolCallId: "m1", content: res.content },
				createFakeCtx(),
			);
			const text = out[0].content[0].text;
			assert.ok(text.length <= 600);
			assert.ok(text.includes("line 1 partially shown"));
			assert.ok(text.includes("next read offset=2"));

			const nextInput: any = { path: "long.txt", offset: 2 };
			await fake.emit("tool_call", { toolName: "read", toolCallId: "m2", input: nextInput }, createFakeCtx());
			const res2 = await runRealRead(dir, nextInput);
			const out2 = await fake.emit(
				"tool_result",
				{ toolName: "read", toolCallId: "m2", content: res2.content },
				createFakeCtx(),
			);
			const text2 = out2[0]?.content?.[0]?.text ?? res2.content[0].text;
			assert.equal(text2, "second\n");
		});
	});

	test("Unicode fixture pages keep every emoji/CJK line and never produce a lone surrogate", { skip: skipReal }, async () => {
		const lines: string[] = [];
		for (let i = 1; i <= 40; i += 1) lines.push(`regel ${i}: \u{1F600} 日本語 café`);
		const dir = tempFixture({ "u.txt": `${lines.join("\n")}\n` });
		const fake = createFakePi();
		contextReadWindow(fake.pi);
		const pages: string[] = [];
		await withEnv({ [ENABLE_ENV]: "1", [LINES_ENV]: "12", [CHARS_ENV]: "600" }, async () => {
			let args: Record<string, any> = { path: "u.txt" };
			for (let page = 0; page < 12; page += 1) {
				const input: any = { ...args };
				await fake.emit("tool_call", { toolName: "read", toolCallId: `u${page}`, input }, createFakeCtx());
				const res = await runRealRead(dir, input);
				const out = await fake.emit(
					"tool_result",
					{ toolName: "read", toolCallId: `u${page}`, content: res.content },
					createFakeCtx(),
				);
				const text = out[0]?.content?.[0]?.text ?? res.content[0].text;
				assert.ok(text.length <= 600, `page ${page} length ${text.length}`);
				assert.equal(noLoneSurrogate(text), true);
				pages.push(text);
				const next = /next read offset=(\d+)/.exec(text);
				if (!next) break;
				args = { path: "u.txt", offset: Number(next[1]) };
			}
		});
		const joined = pages.join("\n");
		for (const line of lines) assert.ok(joined.includes(line), `missing ${line}`);
	});

	test("synthetic code tasks: bounded windows inject fewer bytes than whole-file reads", { skip: skipReal }, async (t) => {
		const dir = tempFixture({
			"service.ts": `${numberedLines(240, "const serviceValue = ")}\n`,
			"unicode.ts": `${Array.from({ length: 120 }, (_, i) => `const s${i + 1} = "\u{1F600} 日本語";`).join("\n")}\n`,
			"long.ts": `${"q".repeat(12_000)}\nconst tail = true;\n`,
		});
		const files = ["service.ts", "unicode.ts", "long.ts"];
		let before = 0;
		let after = 0;
		for (const file of files) {
			const plain = await runRealRead(dir, { path: file });
			before += plain.content[0].text.length;

			const fake = createFakePi();
			contextReadWindow(fake.pi);
			let shapedText = "";
			await withEnv({ [ENABLE_ENV]: "1" }, async () => {
				const input: any = { path: file };
				await fake.emit("tool_call", { toolName: "read", toolCallId: `task-${file}`, input }, createFakeCtx());
				const res = await runRealRead(dir, input);
				const out = await fake.emit(
					"tool_result",
					{ toolName: "read", toolCallId: `task-${file}`, content: res.content },
					createFakeCtx(),
				);
				shapedText = out[0]?.content?.[0]?.text ?? res.content[0].text;
			});
			assert.ok(shapedText.length <= DEFAULT_WINDOW_CHARS, `${file}: ${shapedText.length}`);
			after += shapedText.length;
		}
		t.diagnostic(`synthetic code tasks injected bytes: before=${before} after=${after}`);
		assert.ok(after < before, `before=${before} after=${after}`);
		assert.ok(after * 2 < before, `expected at least half saved: before=${before} after=${after}`);
	});
});

describe("role-aware read window with compaction retention on", () => {
	test("the role tool cap is a ceiling on the read page: overleg 1,500 · boss 3,000 · worker keeps 4,000", () => {
		assert.equal(readConfig({ [ENABLE_ENV]: "1", PI_CONTEXT_RETENTION: "1", PI_SPACE_ROLE: "overleg" }).maxChars, 1500);
		assert.equal(readConfig({ [ENABLE_ENV]: "1", PI_CONTEXT_RETENTION: "1", PI_SPACE_ROLE: "boss" }).maxChars, 3000);
		// The worker cap (6,000) is above the read-window default, so the default of 4,000 stands.
		assert.equal(readConfig({ [ENABLE_ENV]: "1", PI_CONTEXT_RETENTION: "1", PI_SPACE_ROLE: "worker" }).maxChars, 4000);
		assert.equal(readConfig({ [ENABLE_ENV]: "1", PI_CONTEXT_RETENTION: "1" }).maxChars, 3000);
	});

	test("retention off keeps the 4,000 default, and a lower explicit char cap still wins", () => {
		assert.equal(readConfig({ [ENABLE_ENV]: "1" }).maxChars, DEFAULT_WINDOW_CHARS);
		assert.equal(
			readConfig({ [ENABLE_ENV]: "1", PI_CONTEXT_RETENTION: "1", PI_SPACE_ROLE: "worker", [CHARS_ENV]: "800" }).maxChars,
			800,
		);
	});
});
