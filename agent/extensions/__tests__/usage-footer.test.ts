/**
 * usage-footer: number formatting + usage aggregation / cost-total math.
 *
 * The footer is exercised end-to-end: a fake session branch is rendered and the
 * resulting lines are asserted. calculateCost comes from the real pi-ai package
 * (see stubs/pi-ai.mjs), so the cost expectations below are pi's own math.
 *
 * Also covers agent/extensions/lib/context-limits.ts and its calm footer lines.
 */
import "./helpers/hooks.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { createFakeCtx, createFakePi, tick } from "./helpers/fake-pi.ts";
import { fmtCost, fmtCostPart, fmtTokens, fmtUsageTokens } from "../lib/usage-format.ts";
import {
	latestAssistantTokens,
	parseContextSettings,
	readContextSettings,
	resolveSpaceSlug,
	roleForSession,
	stateDir,
	tokenLimitFor,
} from "../lib/context-limits.ts";

const usageFooter = (await import("../usage-footer.ts")).default;
const piAi = await import("@earendil-works/pi-ai");
const piTui = await import("@earendil-works/pi-tui");

const PLAIN_THEME = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
const MARKED_THEME = {
	fg: (color: string, text: string) => `<${color}>${text}</>`,
	bold: (text: string) => `<b>${text}</>`,
};

function zeroCost() {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
}

function usage(input: number, output: number, cacheRead: number, cacheWrite: number, cost = zeroCost()) {
	return { input, output, cacheRead, cacheWrite, cost };
}

interface RenderOptions {
	branch: any[];
	model?: any;
	theme?: { fg(c: string, s: string): string; bold(s: string): string };
	branchName?: string | null;
	sessionName?: string | null;
	statuses?: [string, string][];
	contextUsage?: any;
	cwd?: string;
	width?: number;
	sessionId?: string | null;
	thinkingLevel?: string | null;
	calm?: boolean;
	omitGetSessionId?: boolean;
	sessionFile?: string;
	env?: Record<string, string | undefined>;
}

/** Install the footer through the extension and render it once. */
async function renderFooter(options: RenderOptions): Promise<string[]> {
	const {
		branch,
		model = { id: "test-model", reasoning: false, contextWindow: 1_000_000, cost: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 1 } },
		theme = PLAIN_THEME,
		branchName = "main",
		sessionName = "demo-sess",
		statuses = [],
		contextUsage = { contextWindow: 1_000_000, percent: 12.5, tokens: 125_000 },
		cwd = join(homedir(), "project"),
		width = 200,
		sessionId = "session-test",
		thinkingLevel = "off",
		calm = false,
		omitGetSessionId = false,
		sessionFile,
		env,
	} = options;

	const savedEnv = new Map<string, string | undefined>();
	if (env) {
		for (const [k, v] of Object.entries(env)) {
			savedEnv.set(k, process.env[k]);
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	}

	const STATES_KEY = Symbol.for("pi.calm-view.states");
	const globalRecord = globalThis as unknown as Record<symbol, Map<string, boolean> | undefined>;
	const previous = globalRecord[STATES_KEY];
	if (calm) globalRecord[STATES_KEY] = new Map();

	const fake = createFakePi();
	usageFooter(fake.pi);

	const { ctx, setFooterCalls } = createFakeCtx({
		mode: "tui",
		model: model ?? undefined,
		thinkingLevel: thinkingLevel ?? undefined,
		sessionManager: {
			getBranch: () => branch,
			getCwd: () => cwd,
			getSessionName: () => sessionName,
			...(omitGetSessionId ? {} : { getSessionId: () => (sessionId === null ? undefined : sessionId) }),
			...(sessionFile ? { getSessionFile: () => sessionFile } : {}),
		},
		getContextUsage: () => contextUsage,
	});

	await fake.emit("session_start", {}, ctx);
	await tick(); // enableFooter is deferred with setTimeout(0)

	const factory = setFooterCalls.at(-1);
	assert.equal(typeof factory, "function", "footer should be installed on session_start");

	const footer = factory({ requestRender() {} }, theme, {
		onBranchChange: () => () => {},
		getGitBranch: () => branchName,
		getExtensionStatuses: () => new Map(statuses),
	});
	const lines = footer.render(width);
	if (calm) {
		if (previous === undefined) delete globalRecord[STATES_KEY];
		else globalRecord[STATES_KEY] = previous;
	}
	for (const [k, v] of savedEnv) {
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
	return lines;
}

describe("fmtTokens", () => {
	const cases: [number, string][] = [
		[0, "0"],
		[999, "999"],
		[1000, "1.0k"],
		[1500, "1.5k"],
		[9999, "10k"],
		[10_000, "10k"],
		[125_000, "125k"],
		[999_999, "1.0M"],
		[1_000_000, "1.0M"],
		[1_250_000, "1.3M"],
		[9_999_999, "10M"],
		[10_000_000, "10M"],
		[123_456_789, "123M"],
		[999_999_999, "1.0B"],
		[1_000_000_000, "1.0B"],
	];

	for (const [input, expected] of cases) {
		test(`${input} -> ${expected}`, () => assert.equal(fmtTokens(input), expected));
	}

	// The bug class these all share: the precision was chosen from the raw value,
	// so the rounded string filled its unit (1000k, 10.0k) or showed a decimal the
	// next tier does not use.
	// Two rounding steps happen in fmtTokens: the while loop scales the exact
	// count down, the for loop only ever divides a value that has already been
	// rounded to whole units. For counts in the tera range that difference is
	// visible, so these pin the exact-count scaling rather than a re-rounded one.
	test("scales the exact count, not a re-rounded one, for tera counts", () => {
		assert.equal(fmtTokens(1_049_500_000_000), "1.0T", "1.0495T prints as 1.0T");
		assert.equal(fmtTokens(1_150_100_000_000), "1.2T", "1.1501T prints as 1.2T");
	});

	// T is the last unit, so there is nothing to promote to: the truthful output
	// is the whole tera count, never a wrapped index or a dropped precision.
	test("stops at T with the whole tera count instead of wrapping the unit", () => {
		assert.equal(fmtTokens(999_500_000_000_000), "1000T");
		assert.equal(fmtTokens(1_000_000_000_000_000), "1000T");
		assert.equal(fmtTokens(1e18), "1000000T");
	});

	test("no boundary value prints a full unit (1000x) or a trailing .0 below ten", () => {
		for (const n of [999, 9999, 10_000, 999_999, 1_000_000, 9_999_999, 10_000_000, 999_999_999]) {
			const out = fmtTokens(n);
			assert.ok(!out.startsWith("1000"), `${n} -> ${out} should have been promoted`);
			if (/[kMBT]$/.test(out)) {
				assert.ok(!/^10\.0[kMBT]$/.test(out), `${n} -> ${out} should drop the decimal`);
			}
		}
	});
});

describe("fmtUsageTokens", () => {
	test("formats compact token usage and switches from k to m at one million", () => {
		assert.equal(fmtUsageTokens(0), "0");
		assert.equal(fmtUsageTokens(999), "999");
		assert.equal(fmtUsageTokens(66500), "66,5k");
		assert.equal(fmtUsageTokens(120000), "120k");
		assert.equal(fmtUsageTokens(1_000_000), "1m");
		assert.equal(fmtUsageTokens(1_500_000), "1,5m");
		assert.equal(fmtUsageTokens(-5), "0");
		assert.equal(fmtUsageTokens(Number.NaN), "0");
	});
});

describe("fmtCost", () => {
	const cases: [number, string][] = [
		[0, "$0"],
		[-5, "$0"],
		[Number.NaN, "$0"],
		[Number.POSITIVE_INFINITY, "$0"],
		[0.00005, "$0.0001"],
		[0.25, "$0.2500"],
		[0.9999, "$0.9999"],
		[0.99999, "$1.000"],
		[1, "$1.000"],
		[1.2345, "$1.234"],
		[12.3456, "$12.346"],
		[99.999, "$100.00"],
		[100, "$100.00"],
		[999.4, "$999.40"],
		[999.999, "$1000.0"],
		[1234.56, "$1234.6"],
	];

	for (const [input, expected] of cases) {
		test(`${input} -> ${expected}`, () => assert.equal(fmtCost(input), expected));
	}
});

describe("fmtCostPart", () => {
	test("two decimals for positive finite values", () => assert.equal(fmtCostPart(1.234), "1.23"));
	test("boundary values round before formatting", () => {
		assert.equal(fmtCostPart(0.9999), "1.00");
		assert.equal(fmtCostPart(99.999), "100.00");
		assert.equal(fmtCostPart(999.999), "1000.00");
	});
	test("empty string for zero/negative/non-finite", () => {
		assert.equal(fmtCostPart(0), "");
		assert.equal(fmtCostPart(-1), "");
		assert.equal(fmtCostPart(Number.NaN), "");
	});
});

describe("usage aggregation", () => {
	const branch = [
		{ type: "message", message: { role: "user", content: "hi" } },
		{
			type: "message",
			message: { role: "assistant", usage: usage(1_000_000, 500_000, 2_000_000, 1_000_000), timestamp: 0 },
		},
		{ type: "message", message: { role: "toolResult", usage: usage(2_000_000, 0, 0, 0), timestamp: 0 } },
		{ type: "compaction", usage: usage(2_000_000, 0, 2_000_000, 0), timestamp: 0 },
	];

	test("totals tokens, counts and cost the same way pi's footer does", async () => {
		const [line1, line2, line3] = await renderFooter({ branch });

		assert.match(line1, /~\/project \(main\) • demo-sess/);
		assert.match(line1, /test-model$/);

		assert.match(line2, /input 5\.0M/);
		assert.match(line2, /output 500k/);
		assert.match(line2, /cache read 4\.0M/);
		assert.match(line2, /cache write 1\.0M/);
		assert.match(line2, /cache hit 50\.0%/);
		assert.match(line2, /context 12\.5% \(125k\/1\.0M\)/);
		assert.match(line2, /cost \$9\.000/);
		assert.match(line2, /\(input 5\.00 \/ output 1\.00 \/ cache read 2\.00 \/ cache write 1\.00\)/);

		assert.match(line3, /messages 2/);
		assert.match(line3, /tool calls 1/);
		assert.match(line3, /compactions 1/);
	});

	test("cache hit rate is coloured by threshold", async () => {
		const [, line2] = await renderFooter({ branch, theme: MARKED_THEME });
		assert.match(line2, /<warning>50\.0%<\/>/);
	});

	test("extension statuses land on line 3", async () => {
		const [, , line3] = await renderFooter({ branch, statuses: [["dictation", "● REC"]] });
		assert.match(line3, /● REC/);
	});

	test("an empty branch renders no token stats and no counts line", async () => {
		const lines = await renderFooter({ branch: [], statuses: [], sessionName: null });
		assert.equal(lines.length, 2, "no third line without messages or statuses");
		assert.ok(!/input|output|cache read/.test(lines[1]));
		assert.match(lines[1], /cost \$0/);
	});

	test("branch summary usage is counted but not counted as a compaction", async () => {
		const [, line2, line3] = await renderFooter({
			branch: [{ type: "branch_summary", usage: usage(1_000_000, 0, 0, 0), timestamp: 0 }],
		});
		assert.match(line2, /input 1\.0M/);
		assert.match(line2, /cost \$1\.000/);
		assert.ok(!/compactions/.test(line3 ?? ""));
	});
});

describe("cost math", () => {
	const assistant = (u: any, timestamp = 0) => [
		{ type: "message", message: { role: "assistant", usage: u, timestamp } },
	];

	test("trusts a provider-reported cost", async () => {
		const reported = { input: 1, output: 0.5, cacheRead: 0, cacheWrite: 0, total: 1.5 };
		const [, line2] = await renderFooter({ branch: assistant(usage(10, 10, 0, 0, reported)) });
		assert.match(line2, /cost \$1\.500/);
		assert.match(line2, /\(input 1\.00 \/ output 0\.50\)/);
	});

	test("computes cost from static rates when the provider reports zero", async () => {
		const [, line2] = await renderFooter({ branch: assistant(usage(1_000_000, 1_000_000, 0, 0)) });
		// 1M input @ $1/M + 1M output @ $2/M
		assert.match(line2, /cost \$3\.000/);
	});

	test("shows $0 when the model has no pricing and the provider reports none", async () => {
		const [, line2] = await renderFooter({
			branch: assistant(usage(1000, 1000, 0, 0)),
			model: { id: "unpriced", reasoning: false, contextWindow: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
		});
		assert.match(line2, /cost \$0/);
	});

	test("DeepSeek is always recomputed with peak rates at 02:00 UTC", async () => {
		const timestamp = Date.UTC(2026, 0, 15, 2, 0, 0);
		const reported = { input: 99, output: 0, cacheRead: 0, cacheWrite: 0, total: 99 };
		const [, line2] = await renderFooter({
			branch: assistant(usage(1_000_000, 0, 0, 0, reported), timestamp),
			model: { id: "deepseek-v4-flash", reasoning: false, contextWindow: 0, cost: { input: 0.22, output: 0.66, cacheRead: 0.007, cacheWrite: 0.22 } },
		});
		assert.match(line2, /cost \$0\.440/, "peak input rate is $0.44/M");
	});

	test("DeepSeek uses off-peak rates at 12:00 UTC", async () => {
		const timestamp = Date.UTC(2026, 0, 15, 12, 0, 0);
		const [, line2] = await renderFooter({
			branch: assistant(usage(1_000_000, 0, 0, 0), timestamp),
			model: { id: "deepseek-v4-flash", reasoning: false, contextWindow: 0, cost: { input: 0.44, output: 1.32, cacheRead: 0.014, cacheWrite: 0.44 } },
		});
		assert.match(line2, /cost \$0\.220/, "off-peak input rate is $0.22/M");
	});
});

describe("calm view footer", () => {
	const branch = [
		{ type: "message", message: { role: "user", content: "hi" } },
		{ type: "message", message: { role: "assistant", usage: usage(1_000_000, 500_000, 0, 0), timestamp: 0 } },
	];

	test("calm on renders one muted line: model · thinking · sandboxed|bare on the left", async () => {
		const savedMode = process.env.PI_SANDBOX_MODE;
		const savedNet = process.env.PI_SANDBOX_NET;
		try {
			process.env.PI_SANDBOX_MODE = "bwrap";
			delete process.env.PI_SANDBOX_NET;
			const sandboxed = await renderFooter({
				branch,
				calm: true,
				thinkingLevel: "high",
				theme: MARKED_THEME,
				cwd: join(homedir(), "project"),
			});
			assert.equal(sandboxed.length, 1);
			assert.match(sandboxed[0], /<muted>test-model · high · sandboxed · tokens/);
			assert.match(sandboxed[0], /<muted>project<\/>/);
			assert.ok(!/input|output|cost|messages|tool calls/.test(sandboxed[0]));

			delete process.env.PI_SANDBOX_MODE;
			const bare = await renderFooter({ branch, calm: true, thinkingLevel: "high" });
			assert.equal(bare.length, 1);
			assert.match(bare[0], /test-model · high · bare · tokens/);
		} finally {
			if (savedMode === undefined) delete process.env.PI_SANDBOX_MODE;
			else process.env.PI_SANDBOX_MODE = savedMode;
			if (savedNet === undefined) delete process.env.PI_SANDBOX_NET;
			else process.env.PI_SANDBOX_NET = savedNet;
		}
	});

	test("calm off returns the full footer", async () => {
		const lines = await renderFooter({ branch, calm: true, thinkingLevel: "high" });
		// calm=true installs the map with no per-session entry (default on); turn it off for this session.
		assert.equal(lines.length, 1);

		const STATES_KEY = Symbol.for("pi.calm-view.states");
		const globalRecord = globalThis as unknown as Record<symbol, Map<string, boolean> | undefined>;
		globalRecord[STATES_KEY] = new Map([["session-off", false]]);
		try {
			const full = await renderFooter({ branch, calm: false, sessionId: "session-off", thinkingLevel: "high" });
			assert.ok(full.length >= 2, "full footer has at least two lines");
			assert.match(full[0], /test-model/);
			assert.match(full[1], /input 1\.0M/);
		} finally {
			delete globalRecord[STATES_KEY];
		}
	});

	test("calm footer shows no-model / off defaults and tolerates a missing session id", async () => {
		const noModel = await renderFooter({ branch: [], calm: true, model: null, thinkingLevel: null });
		assert.match(noModel[0], /no-model · off/);

		const noId = await renderFooter({ branch: [], calm: true, sessionId: null, thinkingLevel: "high" });
		assert.match(noId[0], /test-model · high/);

		const noGetter = await renderFooter({ branch: [], calm: true, omitGetSessionId: true, thinkingLevel: "high" });
		assert.match(noGetter[0], /test-model · high/);
	});

	test("a calm-view:changed bus event re-renders the footer", async () => {
		const fake = createFakePi();
		usageFooter(fake.pi);
		let renders = 0;
		const { ctx, setFooterCalls } = createFakeCtx({
			mode: "tui",
			model: { id: "m", reasoning: false, contextWindow: 1000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
			thinkingLevel: "high",
			sessionManager: { getBranch: () => [], getCwd: () => "/tmp/x", getSessionName: () => null, getSessionId: () => "s1" },
			getContextUsage: () => null,
		});
		await fake.emit("session_start", {}, ctx);
		await tick();
		const factory = setFooterCalls.at(-1);
		factory({ requestRender: () => renders++ }, PLAIN_THEME, {
			onBranchChange: () => () => {},
			getGitBranch: () => null,
			getExtensionStatuses: () => new Map(),
		});
		fake.emitBus("calm-view:changed");
		assert.equal(renders, 1, "the bus event requests a render");
	});

	test("usage-footer registers without an events bus or without events.on", () => {
		const noBus = createFakePi();
		delete (noBus.pi as any).events;
		assert.doesNotThrow(() => usageFooter(noBus.pi));

		const noOn = createFakePi();
		delete (noOn.pi as any).events.on;
		assert.doesNotThrow(() => usageFooter(noOn.pi));
	});

	test("without the calm map the old full footer is used", async () => {
		const lines = await renderFooter({ branch, calm: false });
		assert.ok(lines.length >= 2);
		assert.match(lines[1], /cost/);
	});
});

describe("calm footer tokens and limits", () => {
	interface TempState {
		root: string;
		state: string;
		project: string;
		cleanup(): void;
	}
	function tempState(): TempState {
		const root = mkdtempSync(join(tmpdir(), "usage-footer-"));
		const state = join(root, "state");
		const project = join(root, "project");
		mkdirSync(state, { recursive: true });
		mkdirSync(project, { recursive: true });
		return {
			root,
			state,
			project,
			cleanup: () => rmSync(root, { recursive: true, force: true }),
		};
	}

	const usageBranch = (totalTokens: number) => [
		{ type: "message", message: { role: "user", content: "hi" } },
		{ type: "message", message: { role: "assistant", usage: { totalTokens }, timestamp: 0 } },
	];

	test("calm Boss footer shows token usage, effective limit and both configured limits", async () => {
		const t = tempState();
		try {
			const lines = await renderFooter({
				branch: usageBranch(66500),
				calm: true,
				cwd: t.project,
				env: { PI_HOME: t.root, PI_SPACE_ROLE: undefined, PI_SPACE_SLUG: undefined },
				thinkingLevel: "high",
			});
			assert.equal(lines.length, 1);
			assert.match(lines[0], /test-model · high ·/);
			assert.match(lines[0], /tokens 66,5k \/ 120k/);
			assert.match(lines[0], /limiet 120k · Overleg 16k/);
			assert.match(lines[0], /project/);
		} finally {
			t.cleanup();
		}
	});

	test("calm worker footer uses max_context_tokens and keeps 120k as 120k", async () => {
		const t = tempState();
		try {
			const lines = await renderFooter({
				branch: usageBranch(120000),
				calm: true,
				cwd: t.project,
				sessionFile: join(t.root, "worker.jsonl"),
				env: { PI_HOME: t.root, PI_WORKER: "1", PI_SPACE_ROLE: undefined, PI_SPACE_SLUG: undefined },
			});
			assert.match(lines[0], /tokens 120k \/ 120k/);
			assert.match(lines[0], /limiet 120k · Overleg 16k/);
		} finally {
			t.cleanup();
		}
	});

	test("space override wins over global for both effective and displayed limits", async () => {
		const t = tempState();
		try {
			writeFileSync(
				join(t.state, "context-settings.json"),
				JSON.stringify({ max_context_tokens: 200000, overleg_max_context_tokens: 20000 }),
			);
			const spaceDir = join(t.state, "spaces", "demo");
			mkdirSync(spaceDir, { recursive: true });
			writeFileSync(join(spaceDir, "space.json"), JSON.stringify({ project: t.project }));
			writeFileSync(
				join(spaceDir, "context-settings.json"),
				JSON.stringify({ max_context_tokens: 100000, overleg_max_context_tokens: 40000 }),
			);
			const lines = await renderFooter({
				branch: usageBranch(50000),
				calm: true,
				cwd: t.project,
				env: { PI_HOME: t.root, PI_SPACE_ROLE: undefined, PI_SPACE_SLUG: undefined },
			});
			assert.match(lines[0], /tokens 50k \/ 100k/);
			assert.match(lines[0], /limiet 100k · Overleg 40k/);
		} finally {
			t.cleanup();
		}
	});

	test("parseContextSettings reads JSON strings and rejects zero, fractions, negatives and strings", () => {
		const parsed = parseContextSettings(
			JSON.stringify({ max_context_tokens: 50000, overleg_max_context_tokens: 12000 }),
			JSON.stringify({ max_context_tokens: 70000 }),
		);
		assert.deepEqual(parsed, { max_context_tokens: 70000, overleg_max_context_tokens: 12000 });
		const rejected = parseContextSettings(
			{ max_context_tokens: 0, overleg_max_context_tokens: 1.5 },
			{ max_context_tokens: -5, overleg_max_context_tokens: "9000" },
		);
		assert.deepEqual(rejected, { max_context_tokens: 120000, overleg_max_context_tokens: 16000 });
		assert.deepEqual(parseContextSettings(null, []), { max_context_tokens: 120000, overleg_max_context_tokens: 16000 });
		const boxed = new String(JSON.stringify({ max_context_tokens: 50000 }));
		const fnSetting = Object.assign(() => {}, { max_context_tokens: 50000 });
		const arrSetting = Object.assign([], { max_context_tokens: 50000 });
		assert.deepEqual(parseContextSettings(boxed, fnSetting), {
			max_context_tokens: 120000,
			overleg_max_context_tokens: 16000,
		});
		assert.deepEqual(parseContextSettings(arrSetting, null), {
			max_context_tokens: 120000,
			overleg_max_context_tokens: 16000,
		});
	});

	test("tokenLimitFor honours configured overleg limits and role whitespace", () => {
		const limits = { max_context_tokens: 200000, overleg_max_context_tokens: 40000 };
		assert.equal(tokenLimitFor(limits, "overleg"), 40000);
		assert.equal(tokenLimitFor(limits, " OVERLEG "), 40000);
		assert.equal(tokenLimitFor(limits, "boss"), 200000);
		assert.equal(tokenLimitFor(limits), 200000);
		assert.equal(tokenLimitFor(null as any, "overleg"), 16000);
		assert.equal(tokenLimitFor(null as any, "boss"), 120000);
	});

	test("readContextSettings reads the global file when no space overrides it", () => {
		const root = mkdtempSync(join(tmpdir(), "context-limits-global-"));
		try {
			writeFileSync(
				join(root, "context-settings.json"),
				JSON.stringify({ max_context_tokens: 200000, overleg_max_context_tokens: 20000 }),
			);
			assert.deepEqual(readContextSettings(root, null, {} as any), {
				max_context_tokens: 200000,
				overleg_max_context_tokens: 20000,
			});
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("resolveSpaceSlug trims the env slug, prefers the longest project and ties alphabetically", () => {
		const root = mkdtempSync(join(tmpdir(), "context-limits-"));
		try {
			const state = join(root, "state");
			const parent = join(root, "parent");
			const child = join(parent, "child");
			for (const name of ["zeta", "alpha", "mid"]) {
				mkdirSync(join(state, "spaces", name), { recursive: true });
				writeFileSync(join(state, "spaces", name, "space.json"), JSON.stringify({ project: parent }));
			}
			mkdirSync(join(state, "spaces", "zzz"), { recursive: true });
			writeFileSync(join(state, "spaces", "zzz", "space.json"), JSON.stringify({ project: child }));
			mkdirSync(join(state, "spaces", "empty"), { recursive: true });
			mkdirSync(join(state, "spaces", "bad"), { recursive: true });
			writeFileSync(join(state, "spaces", "bad", "space.json"), JSON.stringify({ project: 123 }));
			mkdirSync(child, { recursive: true });
			const sibling = join(root, "parent-other");
			mkdirSync(sibling, { recursive: true });
			assert.equal(resolveSpaceSlug(state, parent, {} as any), "alpha");
			assert.equal(resolveSpaceSlug(state, child, {} as any), "zzz");
			assert.equal(resolveSpaceSlug(state, sibling, {} as any), null);
			assert.equal(resolveSpaceSlug(state, child, { PI_SPACE_SLUG: "  demo  " } as any), "demo");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("stateDir prefers SPACE_STATE then PI_SPACE_ROOT then PI_HOME then ~/.pi", () => {
		assert.equal(stateDir({ SPACE_STATE: "/s", PI_SPACE_ROOT: "/r", PI_HOME: "/h" } as any), "/s");
		assert.equal(stateDir({ PI_SPACE_ROOT: "/r", PI_HOME: "/h" } as any), "/r/state");
		assert.equal(stateDir({ PI_HOME: "/h" } as any), "/h/state");
		assert.equal(stateDir({} as any), join(homedir(), ".pi", "state"));
	});

	test("roleForSession trims the env role and treats overleg.jsonl as overleg", () => {
		assert.equal(roleForSession(undefined, { PI_SPACE_ROLE: "  OVERLEG  " } as any), "overleg");
		assert.equal(roleForSession("/tmp/overleg.jsonl", {} as any), "overleg");
		assert.equal(roleForSession("/tmp/boss.jsonl", { PI_SPACE_ROLE: "worker" } as any), "boss");
	});

	test("latestAssistantTokens ignores non-assistant messages and invalid totals", () => {
		const branch = [
			null,
			{ type: "message" },
			{ type: "message", message: null },
			{ type: "message", message: { role: "assistant", usage: { totalTokens: 5000 } } },
			{ type: "message", message: { role: "user", usage: { totalTokens: 99999 } } },
			{ type: "message", message: { role: "assistant", usage: { totalTokens: -1 } } },
			{ type: "message", message: { role: "assistant", usage: { totalTokens: Number.POSITIVE_INFINITY } } },
			{ type: "message", message: { role: "assistant", usage: { totalTokens: "70000" } } },
			{ type: "message", message: { role: "assistant" } },
		];
		assert.equal(latestAssistantTokens(branch), 5000);
	});

	test("SPACE_STATE, quoted JSON settings and trimmed slug drive footer limits", async () => {
		const t = tempState();
		try {
			const otherHome = join(t.root, "other");
			mkdirSync(otherHome, { recursive: true });
			const spaceDir = join(t.state, "spaces", "demo");
			mkdirSync(spaceDir, { recursive: true });
			writeFileSync(
				join(t.state, "context-settings.json"),
				JSON.stringify(JSON.stringify({ max_context_tokens: 200000, overleg_max_context_tokens: 40000 })),
			);
			writeFileSync(
				join(spaceDir, "context-settings.json"),
				JSON.stringify(JSON.stringify({ max_context_tokens: 90000, overleg_max_context_tokens: 30000 })),
			);
			const lines = await renderFooter({
				branch: usageBranch(12000),
				calm: true,
				cwd: t.project,
				env: {
					PI_HOME: otherHome,
					SPACE_STATE: t.state,
					PI_SPACE_SLUG: " demo ",
					PI_SPACE_ROLE: " overleg ",
				},
			});
			assert.match(lines[0], /tokens 12k \/ 30k/);
			assert.match(lines[0], /limiet 90k · Overleg 30k/);
		} finally {
			t.cleanup();
		}
	});

	test("missing and invalid settings fall back to the defaults", async () => {
		const t = tempState();
		try {
			const missing = await renderFooter({
				branch: usageBranch(0),
				calm: true,
				cwd: t.project,
				env: { PI_HOME: t.root, PI_SPACE_ROLE: undefined, PI_SPACE_SLUG: undefined },
			});
			assert.match(missing[0], /tokens 0 \/ 120k/);
			assert.match(missing[0], /limiet 120k · Overleg 16k/);

			writeFileSync(join(t.state, "context-settings.json"), "{not json");
			const spaceDir = join(t.state, "spaces", "demo");
			mkdirSync(spaceDir, { recursive: true });
			writeFileSync(join(spaceDir, "context-settings.json"), JSON.stringify({ max_context_tokens: -5 }));
			const invalid = await renderFooter({
				branch: usageBranch(100),
				calm: true,
				cwd: t.project,
				env: { PI_HOME: t.root, PI_SPACE_SLUG: "demo", PI_SPACE_ROLE: undefined },
			});
			assert.match(invalid[0], /tokens 100 \/ 120k/);
			assert.match(invalid[0], /limiet 120k · Overleg 16k/);
		} finally {
			t.cleanup();
		}
	});

	test("Overleg role uses overleg_max_context_tokens for the effective limit", async () => {
		const t = tempState();
		try {
			const fromFile = await renderFooter({
				branch: usageBranch(66500),
				calm: true,
				cwd: t.project,
				sessionFile: join(t.root, "overleg.jsonl"),
				env: { PI_HOME: t.root, PI_SPACE_ROLE: undefined, PI_SPACE_SLUG: undefined },
			});
			assert.match(fromFile[0], /tokens 66,5k \/ 16k/);
			assert.match(fromFile[0], /limiet 120k · Overleg 16k/);

			const fromEnv = await renderFooter({
				branch: usageBranch(12000),
				calm: true,
				cwd: t.project,
				env: { PI_HOME: t.root, PI_SPACE_ROLE: "overleg", PI_SPACE_SLUG: undefined },
			});
			assert.match(fromEnv[0], /tokens 12k \/ 16k/);
		} finally {
			t.cleanup();
		}
	});

	test("falls back to context usage when no assistant totalTokens exists", async () => {
		const t = tempState();
		try {
			const lines = await renderFooter({
				branch: [
					{ type: "message", message: { role: "assistant", usage: usage(1000, 500, 0, 0), timestamp: 0 } },
				],
				calm: true,
				cwd: t.project,
				contextUsage: { contextWindow: 1000000, percent: 12.5, tokens: 125000 },
				env: { PI_HOME: t.root, PI_SPACE_ROLE: undefined, PI_SPACE_SLUG: undefined },
			});
			assert.match(lines[0], /tokens 125k \/ 120k/);
		} finally {
			t.cleanup();
		}
	});

	test("renders 0 tokens when context usage is unavailable instead of throwing", async () => {
		const t = tempState();
		try {
			const lines = await renderFooter({
				branch: [],
				calm: true,
				cwd: t.project,
				contextUsage: null,
				env: { PI_HOME: t.root, PI_SPACE_ROLE: undefined, PI_SPACE_SLUG: undefined },
			});
			assert.match(lines[0], /tokens 0 \/ 120k/);
		} finally {
			t.cleanup();
		}
	});

	test("non-calm footer is unchanged and still shows the rich usage lines", async () => {
		const t = tempState();
		try {
			const lines = await renderFooter({
				branch: usageBranch(66500),
				calm: false,
				cwd: t.project,
				env: { PI_HOME: t.root },
			});
			assert.ok(lines.length >= 2);
			assert.match(lines[1], /cost/);
			assert.ok(!lines.some((l) => /limiet|Overleg 16k/.test(l)));
		} finally {
			t.cleanup();
		}
	});
});

describe("installation and toggle", () => {
	test("does not install the footer outside TUI mode", async () => {
		const fake = createFakePi();
		usageFooter(fake.pi);
		const { ctx, setFooterCalls } = createFakeCtx({ mode: "rpc" });
		await fake.emit("session_start", {}, ctx);
		await tick();
		assert.equal(setFooterCalls.length, 0);
	});

	test("/usage-footer toggles the custom footer", async () => {
		const fake = createFakePi();
		usageFooter(fake.pi);
		const { ctx, setFooterCalls, notices } = createFakeCtx({ mode: "tui" });
		const command = fake.commands.get("usage-footer");
		assert.ok(command, "the /usage-footer command must be registered");

		await command.handler("", ctx);
		assert.equal(setFooterCalls.length, 1);
		assert.match(notices.at(-1)!.message, /enabled/);

		await command.handler("", ctx);
		assert.equal(setFooterCalls.at(-1), undefined, "disabling passes undefined to setFooter");
		assert.match(notices.at(-1)!.message, /disabled/);
	});
});

describe("stub fidelity", () => {
	// Locally the real packages come from the pnpm store; in CI they are installed
	// into agent/node_modules. When neither is present the suite still runs, with
	// the fallback implementations, and these two checks report a skip.
	const missing = "real @earendil-works package not found (set PI_REAL_PACKAGES_DIR)";
	test("pi-ai calculateCost comes from the real package", { skip: piAi.realLoaded ? false : missing }, () => {
		assert.equal(piAi.realLoaded, true);
	});
	test("pi-tui width helpers come from the real package", { skip: piTui.realLoaded ? false : missing }, () => {
		assert.equal(piTui.realLoaded, true);
	});
});
