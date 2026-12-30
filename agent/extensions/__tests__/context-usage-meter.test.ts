/**
 * Covers agent/extensions/context-usage-meter.ts: opt-in, content-free
 * component/cache/cost totals,
 * per-role and per-project rollups, status summary and drift alerts.
 *
 * The pure accounting is tested directly against the same semantics as
 * `bin/context-baseline.mjs` (and one synthetic fixture is run through the CLI
 * to prove parity), and the wiring is tested with mocked events through the
 * shared fake-pi helpers.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createFakeCtx, createFakePi } from "./helpers/fake-pi.ts";

const mod = await import("../context-usage-meter.ts");
const contextUsageMeter = mod.default;
const {
	ALERTS_ENV,
	DEFAULT_COMPONENT_LIMIT,
	DEFAULT_GROWTH_FACTOR,
	DEFAULT_WORKER_COMPONENT_LIMIT,
	DEFAULT_GROWTH_MIN_TOKENS,
	ENABLE_ENV,
	GROWTH_FACTOR_ENV,
	GROWTH_MIN_TOKENS_ENV,
	LIMIT_ENV_PREFIX,
	QUOTA_ENV,
	addUsage,
	createMeterState,
	emptyTotals,
	formatAlert,
	isEnabled,
	messageKey,
	messageUsage,
	observeUsage,
	parseGrowthFactor,
	parseGrowthMinTokens,
	parseLimit,
	parseQuota,
	readConfig,
	defaultComponentLimit,
	readUsage,
	resolveRole,
	statusLine,
	summarize,
	summaryText,
} = mod;

const LEAK_MARKER = "leaky-content-marker-9f3a";

const ROLE_ENV_KEYS = [
	"PI_WORKER",
	"AGENT_SLUG",
	"PI_WORKER_PORT",
	"PI_WORKER_PORTS",
	"PI_SELF_LEARN",
	"PI_SELF_LEARN_SLUG",
	"PI_DELEGATE_SLUG",
] as const;

const METER_ENV_KEYS = [
	ENABLE_ENV,
	ALERTS_ENV,
	QUOTA_ENV,
	GROWTH_FACTOR_ENV,
	GROWTH_MIN_TOKENS_ENV,
	`${LIMIT_ENV_PREFIX}INPUT`,
	`${LIMIT_ENV_PREFIX}CACHEREAD`,
	`${LIMIT_ENV_PREFIX}CACHEWRITE`,
	`${LIMIT_ENV_PREFIX}OUTPUT`,
	`${LIMIT_ENV_PREFIX}TOTAL`,
] as const;

/** Run fn with a clean meter/role environment plus the given overrides (undefined deletes). */
async function withEnv<T>(
	overrides: Record<string, string | undefined>,
	fn: () => T | Promise<T>,
): Promise<T> {
	const keys = new Set<string>([...ROLE_ENV_KEYS, ...METER_ENV_KEYS, ...Object.keys(overrides)]);
	const saved = new Map<string, string | undefined>();
	for (const key of keys) saved.set(key, process.env[key]);
	for (const key of [...ROLE_ENV_KEYS, ...METER_ENV_KEYS]) delete process.env[key];
	for (const [key, value] of Object.entries(overrides)) {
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

function assertUsd(actual: number, expected: number): void {
	assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} != ${expected}`);
}

function usageWith(overrides: Record<string, any> = {}) {
	return {
		input: 100,
		output: 20,
		cacheRead: 50,
		cacheWrite: 10,
		totalTokens: 180,
		cost: { input: 0.1, output: 0.2, cacheRead: 0.01, cacheWrite: 0.02, total: 0.33 },
		...overrides,
	};
}

function fakeSession(branch: any[] = [], extra: Record<string, any> = {}) {
	return {
		getBranch: () => branch,
		getEntries: () => branch,
		getSessionId: () => "sess-test-1",
		getCwd: () => "/proj/alpha",
		...extra,
	};
}

function assistantMessage(overrides: Record<string, any> = {}) {
	return {
		role: "assistant",
		content: [{ type: "text", text: LEAK_MARKER }],
		api: "openai-completions",
		provider: "deepseek",
		model: "deepseek-flash",
		usage: usageWith(),
		stopReason: "stop",
		timestamp: 1_735_689_600_000,
		...overrides,
	};
}

function toolResultMessage(overrides: Record<string, any> = {}) {
	return {
		role: "toolResult",
		toolCallId: "call_1",
		toolName: "bash",
		content: [{ type: "text", text: LEAK_MARKER }],
		isError: false,
		usage: usageWith({ input: 40, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 45 }),
		timestamp: 1_735_689_601_000,
		...overrides,
	};
}

describe("opt-in flag and config", () => {
	test("the public env names are pinned so a typo cannot silently disable them", () => {
		assert.equal(ENABLE_ENV, "PI_CONTEXT_USAGE_METER");
		assert.equal(ALERTS_ENV, "PI_CONTEXT_USAGE_METER_ALERTS");
		assert.equal(QUOTA_ENV, "PI_CONTEXT_USAGE_METER_SUBSCRIPTION_QUOTA");
		assert.equal(LIMIT_ENV_PREFIX, "PI_CONTEXT_USAGE_METER_LIMIT_");
		assert.equal(GROWTH_FACTOR_ENV, "PI_CONTEXT_USAGE_METER_GROWTH_FACTOR");
		assert.equal(GROWTH_MIN_TOKENS_ENV, "PI_CONTEXT_USAGE_METER_GROWTH_MIN_TOKENS");
	});

	test("a worker without PI_CONTEXT_MAX_TOKENS falls back to its 180000 role default", () => {
		assert.equal(DEFAULT_WORKER_COMPONENT_LIMIT, 180_000);
		assert.equal(defaultComponentLimit({ PI_WORKER: "1" }), 180_000);
		assert.equal(defaultComponentLimit({ AGENT_SLUG: "w1" }), 180_000);
		assert.equal(defaultComponentLimit({ PI_WORKER_PORT: "3410" }), 180_000);
		// Worker markers beat an inherited Boss/Overleg role even without AGENT_SLUG.
		assert.equal(defaultComponentLimit({ PI_CONTEXT_ROLE: "boss", PI_SPACE_ROLE: "boss", PI_WORKER: "1" }), 180_000);
		assert.equal(
			defaultComponentLimit({ PI_CONTEXT_ROLE: "overleg", PI_SPACE_ROLE: "overleg", PI_WORKER_PORT: "3410" }),
			180_000,
		);
		assert.equal(defaultComponentLimit({ PI_CONTEXT_ROLE: "overleg", PI_WORKER_PORTS: "3419" }), 180_000);
		assert.equal(defaultComponentLimit({ PI_WORKER: "1", PI_CONTEXT_MAX_TOKENS: "150000" }), 150_000);
		assert.equal(readConfig({ PI_WORKER: "1" }).limits.total, 180_000);
		assert.equal(readConfig({ PI_WORKER: "1" }).limits.input, 180_000);
		assert.equal(readConfig({}).limits.total, DEFAULT_COMPONENT_LIMIT);
		// An unusable env value (zero, negative, fraction) is no value, never a limit.
		assert.equal(defaultComponentLimit({ PI_CONTEXT_MAX_TOKENS: "0" }), DEFAULT_COMPONENT_LIMIT);
		assert.equal(defaultComponentLimit({ PI_CONTEXT_MAX_TOKENS: "-5" }), DEFAULT_COMPONENT_LIMIT);
		assert.equal(defaultComponentLimit({ PI_CONTEXT_MAX_TOKENS: "40000.5" }), DEFAULT_COMPONENT_LIMIT);
		assert.equal(defaultComponentLimit({ PI_WORKER: "1", PI_CONTEXT_MAX_TOKENS: "0" }), 180_000);
		assert.equal(defaultComponentLimit({ PI_WORKER: "1", PI_CONTEXT_MAX_TOKENS: "-5" }), 180_000);
	});

	test("PI_CONTEXT_MAX_TOKENS replaces the unset component-limit fallback only", () => {
		assert.equal(defaultComponentLimit({}), DEFAULT_COMPONENT_LIMIT);
		assert.equal(defaultComponentLimit({ PI_CONTEXT_MAX_TOKENS: "40000" }), 40000);
		assert.equal(defaultComponentLimit({ PI_CONTEXT_MAX_TOKENS: "bogus" }), DEFAULT_COMPONENT_LIMIT);
		assert.equal(readConfig({ PI_CONTEXT_MAX_TOKENS: "40000" }).limits.input, 40000);
		assert.equal(
			readConfig({ PI_CONTEXT_MAX_TOKENS: "40000", [LIMIT_ENV_PREFIX + "INPUT"]: "9000" }).limits.input,
			9000,
		);
		assert.equal(DEFAULT_COMPONENT_LIMIT, 120_000);
	});

	test("disabled unless PI_CONTEXT_USAGE_METER=1", () => {
		assert.equal(isEnabled({}), false);
		assert.equal(isEnabled({ [ENABLE_ENV]: "0" }), false);
		assert.equal(isEnabled({ [ENABLE_ENV]: "true" }), false);
		assert.equal(isEnabled({ [ENABLE_ENV]: "1" }), true);
		assert.equal(readConfig({}).enabled, false);
		assert.equal(readConfig({ [ENABLE_ENV]: "1" }).enabled, true);
	});

	test("default limits are the 120k active context budget, alerts on, quota unknown", () => {
		const cfg = readConfig({});
		assert.deepEqual(cfg.limits, {
			input: DEFAULT_COMPONENT_LIMIT,
			cacheRead: DEFAULT_COMPONENT_LIMIT,
			cacheWrite: DEFAULT_COMPONENT_LIMIT,
			output: DEFAULT_COMPONENT_LIMIT,
			total: DEFAULT_COMPONENT_LIMIT,
		});
		assert.equal(cfg.growthFactor, DEFAULT_GROWTH_FACTOR);
		assert.equal(cfg.growthMinTokens, DEFAULT_GROWTH_MIN_TOKENS);
		assert.equal(cfg.alerts, true);
		assert.equal(cfg.subscriptionQuotaUsd, null);
	});

	test("limit parsing: boundaries, zero, off and junk fallback", () => {
		assert.equal(parseLimit("0"), 0);
		assert.equal(parseLimit("1"), 1);
		assert.equal(parseLimit("120000"), 120_000);
		assert.equal(parseLimit("off"), null);
		assert.equal(parseLimit("NONE"), null);
		assert.equal(parseLimit("false"), null);
		assert.equal(parseLimit(""), DEFAULT_COMPONENT_LIMIT);
		assert.equal(parseLimit("abc"), DEFAULT_COMPONENT_LIMIT);
		assert.equal(parseLimit("-5"), DEFAULT_COMPONENT_LIMIT);
		assert.equal(parseLimit(undefined), DEFAULT_COMPONENT_LIMIT);
		assert.equal(parseLimit("   "), DEFAULT_COMPONENT_LIMIT);
		assert.equal(parseLimit(" OFF "), null);
		assert.equal(parseLimit(" Off "), null);
		const cfg = readConfig({
			[`${LIMIT_ENV_PREFIX}INPUT`]: "5000",
			[`${LIMIT_ENV_PREFIX}CACHEREAD`]: "off",
		});
		assert.equal(cfg.limits.input, 5000);
		assert.equal(cfg.limits.cacheRead, null);
		assert.equal(cfg.limits.output, DEFAULT_COMPONENT_LIMIT);
	});

	test("growth factor, minimum delta and quota parsing fall back on junk", () => {
		assert.equal(parseGrowthFactor("1.5"), 1.5);
		assert.equal(parseGrowthFactor("1"), DEFAULT_GROWTH_FACTOR);
		assert.equal(parseGrowthFactor("0"), DEFAULT_GROWTH_FACTOR);
		assert.equal(parseGrowthFactor("x"), DEFAULT_GROWTH_FACTOR);
		assert.equal(parseGrowthFactor(undefined), DEFAULT_GROWTH_FACTOR);
		assert.equal(parseGrowthMinTokens(undefined), DEFAULT_GROWTH_MIN_TOKENS);
		assert.equal(parseGrowthFactor("   "), DEFAULT_GROWTH_FACTOR);
		assert.equal(parseGrowthMinTokens("   "), DEFAULT_GROWTH_MIN_TOKENS);
		assert.equal(parseQuota("   "), null);
		assert.equal(parseGrowthMinTokens("0"), 0);
		assert.equal(parseGrowthMinTokens("8000"), 8000);
		assert.equal(parseGrowthMinTokens("8.5"), DEFAULT_GROWTH_MIN_TOKENS);
		assert.equal(parseGrowthMinTokens("-1"), DEFAULT_GROWTH_MIN_TOKENS);
		assert.equal(parseQuota("5"), 5);
		assert.equal(parseQuota("0"), 0);
		assert.equal(parseQuota("-1"), null);
		assert.equal(parseQuota("nope"), null);
		assert.equal(parseQuota(undefined), null);
		assert.equal(parseQuota(""), null);
	});

	test("role comes from worker markers, Boss otherwise", () => {
		assert.equal(resolveRole({}), "boss");
		assert.equal(resolveRole({ PI_WORKER: "1" }), "worker");
		assert.equal(resolveRole({ AGENT_SLUG: "some-slug" }), "worker");
		assert.equal(resolveRole({ PI_WORKER_PORT: "3470" }), "worker");
		assert.equal(resolveRole({ PI_SELF_LEARN: "1" }), "worker");
		assert.equal(resolveRole({ PI_SELF_LEARN: "0" }), "boss");
	});
});

describe("component accounting and cache", () => {
	test("components are read exactly once; reasoning and cacheWrite1h are subsets", () => {
		const totals = emptyTotals();
		addUsage(totals, usageWith({ reasoning: 7, cacheWrite1h: 4, totalTokens: 180 }));
		assert.equal(totals.entries, 1);
		assert.equal(totals.input, 100);
		assert.equal(totals.cacheRead, 50);
		assert.equal(totals.cacheWrite, 10, "cacheWrite1h is not added to cacheWrite");
		assert.equal(totals.output, 20, "reasoning is not added to output");
		assert.equal(totals.total, 180);
		assert.equal(totals.costLoggedUsd, 0.33);
		assert.equal(totals.costLoggedEntries, 1);
		assert.equal(totals.unknown.cost, 0);
	});

	test("cache stays separate from new input", () => {
		const totals = emptyTotals();
		addUsage(totals, usageWith({ input: 100, cacheRead: 50, cacheWrite: 10 }));
		assert.equal(totals.input, 100);
		assert.equal(totals.cacheRead, 50);
		assert.equal(totals.cacheWrite, 10);
		// Components are disjoint; total equals their sum and never counts cache as input.
		assert.equal(totals.input + totals.cacheRead + totals.cacheWrite + totals.output, totals.total);
	});

	test("derived total when totalTokens is absent, recorded total otherwise", () => {
		const derived = readUsage(usageWith({ totalTokens: undefined }));
		assert.equal(derived.total, 180);
		assert.equal(derived.totalDerived, true);
		const totals = emptyTotals();
		addUsage(totals, usageWith({ totalTokens: undefined }));
		assert.equal(totals.total, 180);
		assert.equal(totals.unknown.total, 1, "derived total is counted as unknown recorded total");
	});

	test("missing cache is null plus an unknown counter, never zero-invented", () => {
		const reading = readUsage({ input: 100, output: 20, totalTokens: 120 });
		assert.equal(reading.cacheRead, null);
		assert.equal(reading.cacheWrite, null);
		assert.equal(reading.usable, true);
		const totals = emptyTotals();
		addUsage(totals, { input: 100, output: 20, totalTokens: 120 });
		assert.equal(totals.cacheRead, 0);
		assert.equal(totals.unknown.cacheRead, 1);
		assert.equal(totals.unknown.cacheWrite, 1);
		assert.equal(totals.input, 100);
		assert.equal(totals.total, 120);
	});

	test("cost pref: total first, then component sum; missing cost stays unknown", () => {
		assert.equal(readUsage(usageWith()).costLoggedUsd, 0.33);
		const parts = readUsage(
			usageWith({ cost: { input: 0.1, output: 0.2, cacheRead: 0.01, cacheWrite: 0.02 } }),
		);
		assertUsd(parts.costLoggedUsd, 0.33);
		const missing = readUsage(usageWith({ cost: undefined }));
		assert.equal(missing.costLoggedUsd, null);
		assert.equal(readUsage(usageWith({ cost: null })).costLoggedUsd, null);
		assert.equal(readUsage(usageWith({ cost: "free" })).costLoggedUsd, null);
		const totals = emptyTotals();
		addUsage(totals, usageWith({ cost: undefined }));
		assert.equal(totals.costLoggedUsd, 0);
		assert.equal(totals.costLoggedEntries, 0);
		assert.equal(totals.unknown.cost, 1, "no estimate is made for a missing cost");
	});

	test("non-object usage and cost shapes become unknowns, recorded-only total is usable", () => {
		const totals = emptyTotals();
		addUsage(totals, []);
		addUsage(totals, usageWith({ cost: [] }));
		addUsage(totals, usageWith({ cost: {} }));
		addUsage(totals, { input: -5, output: "x" });
		assert.equal(totals.unknown.entries, 2);
		assert.equal(totals.unknown.input, 2);
		assert.equal(totals.unknown.cost, 4);
		for (const single of [
			{ input: 5 },
			{ cacheRead: 5 },
			{ cacheWrite: 5 },
			{ output: 5 },
		]) {
			const only = readUsage(single);
			assert.equal(only.usable, true, "any one component makes the reading usable");
			assert.equal(only.total, 5, "total is the sum of the present components");
			assert.equal(only.totalDerived, true);
		}
		const recordedOnly = readUsage({ totalTokens: 100 });
		assert.equal(recordedOnly.usable, true);
		assert.equal(recordedOnly.total, 100);
		assert.equal(recordedOnly.input, null);
		const zero = readUsage({ input: 5, output: 5, totalTokens: 0 });
		assert.equal(zero.total, 0, "a recorded zero total is kept, not replaced by the sum");
		assert.equal(zero.totalDerived, false);
		const bad = readUsage({
			input: "5",
			output: Infinity,
			cacheRead: NaN,
			cacheWrite: -1,
			totalTokens: 100,
		});
		assert.equal(bad.input, null);
		assert.equal(bad.output, null);
		assert.equal(bad.cacheRead, null);
		assert.equal(bad.cacheWrite, null);
		assert.equal(bad.total, 100);
	});

	test("absent or empty usage becomes unknowns and never NaN", () => {
		const totals = emptyTotals();
		addUsage(totals, undefined);
		addUsage(totals, null);
		addUsage(totals, {});
		assert.equal(totals.entries, 0);
		assert.equal(totals.unknown.entries, 3);
		assert.equal(totals.unknown.input, 3);
		assert.equal(totals.unknown.cost, 3);
		for (const value of Object.values(totals)) {
			if (typeof value === "number") assert.ok(Number.isFinite(value));
		}
		const json = JSON.stringify(summarize(createMeterState(), readConfig({})));
		assert.equal(json.includes("NaN"), false);
	});
});

describe("CLI fixture parity", () => {
	test("the same synthetic session gives the same tokens and logged cost as context-baseline", async (t) => {
		const cliPath = fileURLToPath(new URL("../../../bin/context-baseline.mjs", import.meta.url));
		if (!existsSync(cliPath)) {
			// Stryker's sandbox copies only agent/extensions, so the CLI is not there;
			// the other accounting tests still pin every component and cost rule.
			t.skip("bin/context-baseline.mjs is outside the mutation sandbox");
			return;
		}
		const assistantUsage = usageWith();
		const toolUsage = usageWith({
			input: 40,
			output: 5,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 45,
			cost: { total: 0.01 },
		});
		const usageEntryUsage = {
			input: 0,
			output: 0,
			cacheRead: 500,
			cacheWrite: 0,
			totalTokens: 500,
			cost: { cacheRead: 0.05, total: 0.05 },
		};
		const compactionUsage = usageWith({
			input: 200,
			output: 30,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 230,
			cost: { total: 0.07 },
		});

		const entries = [
			{ type: "session", version: 3, id: "s1", timestamp: "2026-01-01T00:00:00.000Z", cwd: "/proj/alpha" },
			{
				type: "message",
				id: "m1",
				parentId: null,
				timestamp: "2026-01-01T00:00:01.000Z",
				message: assistantMessage({ usage: assistantUsage, content: [{ type: "text", text: "ok" }] }),
			},
			{
				type: "message",
				id: "m2",
				parentId: "m1",
				timestamp: "2026-01-01T00:00:02.000Z",
				message: toolResultMessage({ usage: toolUsage, content: [{ type: "text", text: "ok" }] }),
			},
			{
				type: "usage",
				id: "u1",
				parentId: "m2",
				timestamp: "2026-01-01T00:00:03.000Z",
				kind: "cache_warm",
				provider: "deepseek",
				model: "deepseek-flash",
				usage: usageEntryUsage,
			},
			{
				type: "compaction",
				id: "c1",
				parentId: "u1",
				timestamp: "2026-01-01T00:00:04.000Z",
				summary: "short summary",
				firstKeptEntryId: "m2",
				tokensBefore: 1000,
				usage: compactionUsage,
			},
		];

		const dir = mkdtempSync(join(tmpdir(), "context-usage-meter-"));
		try {
			const file = join(dir, "session.jsonl");
			writeFileSync(file, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
			const out = execFileSync(process.execPath, [cliPath, "--json", file], { encoding: "utf8" });
			const report = JSON.parse(out);

			const fake = createFakePi();
			contextUsageMeter(fake.pi);
			await withEnv({ [ENABLE_ENV]: "1" }, async () => {
				const fctx = createFakeCtx({ cwd: "/proj/alpha", sessionManager: fakeSession(entries) });
				await fake.emit("session_start", { reason: "startup" }, fctx.ctx);

				const state = createMeterState();
				const cfg = readConfig(process.env);
				const meta = { role: "boss" as const, project: "/proj/alpha", sessionId: "sess-test-1" };
				observeUsage(state, assistantUsage, { ...meta, key: "m1" }, cfg);
				observeUsage(state, toolUsage, { ...meta, key: "m2" }, cfg);
				observeUsage(state, usageEntryUsage, { ...meta, key: "u1" }, cfg);
				observeUsage(state, compactionUsage, { ...meta, key: "c1" }, cfg);
				const summary = summarize(state, cfg);

				assert.deepEqual(
					{
						input: summary.components.input,
						cacheRead: summary.components.cacheRead,
						cacheWrite: summary.components.cacheWrite,
						output: summary.components.output,
						total: summary.components.total,
					},
					report.tokens.actual,
					"meter components match bin/context-baseline.mjs",
				);
				assert.equal(summary.components.costLoggedUsd, report.cost.loggedUsd);
				assert.equal(summary.components.entries, 4);

				// The wiring's own session_start seed gives the same totals.
				const cmd = fake.commands.get("context-usage");
				const notices: string[] = [];
				const cmdCtx = createFakeCtx({
					ui: { notify: (m: string) => notices.push(m), setStatus: () => {} },
				});
				await cmd.handler("", cmdCtx.ctx);
				assert.ok(notices[0].includes("input=340"), notices[0]);
				assert.ok(notices[0].includes("cacheRead=550"), notices[0]);
				assert.ok(notices[0].includes("total=955"), notices[0]);
				assert.ok(notices[0].includes("costLoggedUsd=0.460000"), notices[0]);
			});
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("rollups per role and per project", () => {
	test("role and project buckets sum to the overall totals, cost included", () => {
		const state = createMeterState();
		const cfg = readConfig({ [ENABLE_ENV]: "1" });
		observeUsage(
			state,
			usageWith({ input: 100, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 110, cost: { total: 0.1 } }),
			{ role: "boss", project: "/proj/alpha", sessionId: "b1", key: "1" },
			cfg,
		);
		observeUsage(
			state,
			usageWith({ input: 200, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 220, cost: { total: 0.2 } }),
			{ role: "worker", project: "/proj/beta", sessionId: "w1", key: "2" },
			cfg,
		);
		observeUsage(
			state,
			usageWith({ input: 50, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 55, cost: { total: 0.05 } }),
			{ role: "worker", project: "/proj/alpha", sessionId: "w2", key: "3" },
			cfg,
		);
		const summary = summarize(state, cfg);
		assert.equal(summary.byRole.boss.total, 110);
		assert.equal(summary.byRole.worker.total, 275);
		assertUsd(summary.byRole.boss.costLoggedUsd, 0.1);
		assertUsd(summary.byRole.worker.costLoggedUsd, 0.25);
		assert.equal(summary.byProject["/proj/alpha"].total, 165);
		assert.equal(summary.byProject["/proj/beta"].total, 220);
		assertUsd(summary.byProject["/proj/alpha"].costLoggedUsd, 0.15);
		assert.equal(summary.components.total, 385);
		assertUsd(summary.components.costLoggedUsd, 0.35);
		const text = summaryText(summary);
		assert.ok(text.includes("role boss:"));
		assert.ok(text.includes("role worker:"));
		assert.ok(text.includes("project /proj/alpha:"));
		assert.ok(text.includes("project /proj/beta:"));
	});
});

describe("drift alerts at the boundaries", () => {
	const meta = { role: "boss" as const, project: "/proj/alpha", sessionId: "s1" };

	test("component limit: at the limit no alert, one over alerts once", () => {
		const state = createMeterState();
		const cfg = readConfig({ [ENABLE_ENV]: "1", [`${LIMIT_ENV_PREFIX}INPUT`]: "1000" });
		const at = observeUsage(state, { input: 1000, output: 1, totalTokens: 1001 }, { ...meta, key: "a" }, cfg);
		assert.deepEqual(at, []);
		const over = observeUsage(state, { input: 1001, output: 1, totalTokens: 1002 }, { ...meta, key: "b" }, cfg);
		assert.equal(over.length, 1);
		assert.equal(over[0].kind, "limit");
		assert.equal(over[0].component, "input");
		assert.equal(over[0].value, 1001);
		assert.equal(over[0].limit, 1000);
		const again = observeUsage(state, { input: 2000, output: 1, totalTokens: 2001 }, { ...meta, key: "c" }, cfg);
		assert.deepEqual(again, [], "the same drift limit alerts at most once per session");
		assert.equal(state.alerts.length, 1);
	});

	test("each component has its own limit alert", () => {
		const state = createMeterState();
		const cfg = readConfig({
			[ENABLE_ENV]: "1",
			[`${LIMIT_ENV_PREFIX}CACHEREAD`]: "10",
			[`${LIMIT_ENV_PREFIX}TOTAL`]: "10",
		});
		const alerts = observeUsage(
			state,
			{ input: 1, output: 1, cacheRead: 11, cacheWrite: 0, totalTokens: 13 },
			{ ...meta, key: "x" },
			cfg,
		);
		assert.deepEqual(
			alerts.map((a: any) => a.component).sort(),
			["cacheRead", "total"],
		);
	});

	test("growth: exactly 2x is not sudden, 2x plus one is", () => {
		const cfg = readConfig({ [ENABLE_ENV]: "1" });
		const exactState = createMeterState();
		const first = observeUsage(exactState, { input: 1000, output: 0, totalTokens: 1000 }, { ...meta, key: "1" }, cfg);
		assert.deepEqual(first, [], "no previous request means no growth alert");
		// 10000 -> 20000 is exactly 2x with a 10000 delta, so only the factor blocks it.
		observeUsage(exactState, { input: 10000, output: 0, totalTokens: 10000 }, { ...meta, key: "2" }, cfg);
		const exact = observeUsage(exactState, { input: 20000, output: 0, totalTokens: 20000 }, { ...meta, key: "3" }, cfg);
		assert.deepEqual(exact, [], "20000 is not more than 2x 10000");

		const overState = createMeterState();
		observeUsage(overState, { input: 10000, output: 0, totalTokens: 10000 }, { ...meta, key: "4" }, cfg);
		const over = observeUsage(overState, { input: 20001, output: 0, totalTokens: 20001 }, { ...meta, key: "5" }, cfg);
		assert.equal(over.length, 1);
		assert.equal(over[0].kind, "growth");
		assert.equal(over[0].previous, 10000);
		assert.equal(over[0].value, 20001);
		assert.equal(over[0].delta, 10001);
	});

	test("growth needs both the factor and the minimum delta", () => {
		const cfg = readConfig({ [ENABLE_ENV]: "1" });
		// 2.5x but only +1500 tokens: below the 8000 minimum, no alert.
		const smallState = createMeterState();
		observeUsage(smallState, { input: 1000, output: 0, totalTokens: 1000 }, { ...meta, key: "1" }, cfg);
		const small = observeUsage(smallState, { input: 2500, output: 0, totalTokens: 2500 }, { ...meta, key: "2" }, cfg);
		assert.deepEqual(small, []);
		// The measured incident: 12,748 -> 32,107 is 2.52x and +19,359.
		const incidentState = createMeterState();
		observeUsage(incidentState, { input: 12748, output: 0, totalTokens: 12748 }, { ...meta, key: "3" }, cfg);
		const incident = observeUsage(incidentState, { input: 32107, output: 0, totalTokens: 32107 }, { ...meta, key: "4" }, cfg);
		assert.equal(incident.length, 1);
		assert.equal(incident[0].kind, "growth");
		assert.equal(incident[0].delta, 32107 - 12748);
	});

	test("custom factor and minimum delta honours their exact boundaries", () => {
		const cfg = readConfig({
			[ENABLE_ENV]: "1",
			[GROWTH_FACTOR_ENV]: "3",
			[GROWTH_MIN_TOKENS_ENV]: "500",
		});
		// Exactly 3x: no alert.
		const exactState = createMeterState();
		observeUsage(exactState, { input: 1000, output: 0, totalTokens: 1000 }, { ...meta, key: "1" }, cfg);
		const exact = observeUsage(exactState, { input: 3000, output: 0, totalTokens: 3000 }, { ...meta, key: "2" }, cfg);
		assert.deepEqual(exact, [], "exactly 3x no alert");
		// Delta exactly 500 with more than 3x: alerts.
		const deltaState = createMeterState();
		observeUsage(deltaState, { input: 100, output: 0, totalTokens: 100 }, { ...meta, key: "3" }, cfg);
		const atDelta = observeUsage(deltaState, { input: 600, output: 0, totalTokens: 600 }, { ...meta, key: "4" }, cfg);
		assert.equal(atDelta.length, 1, "more than 3x with delta exactly 500 alerts");
		// Delta 499 with more than 3x: no alert.
		const underState = createMeterState();
		observeUsage(underState, { input: 100, output: 0, totalTokens: 100 }, { ...meta, key: "5" }, cfg);
		const under = observeUsage(underState, { input: 599, output: 0, totalTokens: 599 }, { ...meta, key: "6" }, cfg);
		assert.deepEqual(under, [], "delta 499 is under the 500 minimum");
	});

	test("alert text carries measurement and path, never content", () => {
		const text = formatAlert({
			kind: "limit",
			component: "input",
			value: 120001,
			limit: 120000,
			role: "boss",
			project: "/proj/alpha",
			sessionId: "s1",
		});
		assert.ok(text.includes("input 120001 > limit 120000"));
		assert.ok(text.includes("path=/proj/alpha"));
		assert.equal(text.includes(LEAK_MARKER), false);
		const growth = formatAlert({
			kind: "growth",
			value: 32107,
			previous: 12748,
			delta: 19359,
			factor: 2,
			role: "worker",
			project: "/proj/beta",
			sessionId: "s2",
		});
		assert.ok(growth.includes("total 32107 > 2x previous 12748 (+19359)"));
		assert.ok(growth.includes("path=/proj/beta"));
		assert.ok(growth.includes("role=worker"));
	});

	test("all five component limits alert independently", () => {
		const state = createMeterState();
		const cfg = readConfig({
			[ENABLE_ENV]: "1",
			[LIMIT_ENV_PREFIX + "INPUT"]: "10",
			[LIMIT_ENV_PREFIX + "CACHEREAD"]: "10",
			[LIMIT_ENV_PREFIX + "CACHEWRITE"]: "10",
			[LIMIT_ENV_PREFIX + "OUTPUT"]: "10",
			[LIMIT_ENV_PREFIX + "TOTAL"]: "10",
		});
		const alerts = observeUsage(
			state,
			{ input: 11, cacheRead: 12, cacheWrite: 13, output: 14, totalTokens: 50 },
			{ ...meta, key: "all" },
			cfg,
		);
		assert.deepEqual(
			alerts.map((a: any) => a.component).sort(),
			["cacheRead", "cacheWrite", "input", "output", "total"],
		);
	});

	test("a limit set to off never alerts, and a missing value is skipped", () => {
		const state = createMeterState();
		const cfg = readConfig({
			[ENABLE_ENV]: "1",
			[LIMIT_ENV_PREFIX + "CACHEREAD"]: "off",
			[LIMIT_ENV_PREFIX + "CACHEWRITE"]: "5",
		});
		const alerts = observeUsage(
			state,
			{ input: 1, output: 1, cacheRead: 999999, totalTokens: 1 },
			{ ...meta, key: "off" },
			cfg,
		);
		assert.deepEqual(alerts, [], "off means no limit and a null cacheWrite is not a number");
	});

	test("growth is not alerted from a zero previous total and alerts once per session", () => {
		const cfg = readConfig({ [ENABLE_ENV]: "1" });
		const zeroState = createMeterState();
		observeUsage(zeroState, { input: 0, output: 0, totalTokens: 0 }, { ...meta, key: "z1" }, cfg);
		const fromZero = observeUsage(zeroState, { input: 20000, output: 0, totalTokens: 20000 }, { ...meta, key: "z2" }, cfg);
		assert.deepEqual(fromZero, []);
		const state = createMeterState();
		observeUsage(state, { input: 1000, output: 0, totalTokens: 1000 }, { ...meta, key: "1" }, cfg);
		const first = observeUsage(state, { input: 20000, output: 0, totalTokens: 20000 }, { ...meta, key: "2" }, cfg);
		assert.equal(first.length, 1);
		const second = observeUsage(state, { input: 90000, output: 0, totalTokens: 90000 }, { ...meta, key: "3" }, cfg);
		assert.deepEqual(second, [], "growth alerts at most once per session");
	});

	test("a record without a key is never deduplicated", () => {
		const state = createMeterState();
		const cfg = readConfig({ [ENABLE_ENV]: "1" });
		observeUsage(state, { input: 10, output: 0, totalTokens: 10 }, meta, cfg);
		observeUsage(state, { input: 10, output: 0, totalTokens: 10 }, meta, cfg);
		assert.equal(state.totals.entries, 2);
		assert.equal(state.totals.input, 20);
	});

	test("an unusable usage record counts unknowns, and muted alerts still track the previous total", () => {
		const cfgOn = readConfig({ [ENABLE_ENV]: "1" });
		const state = createMeterState();
		observeUsage(state, {}, { ...meta, key: "u1" }, cfgOn);
		assert.equal(state.totals.unknown.entries, 1);
		assert.equal(state.lastTotal, null);
		assert.equal(state.alerts.length, 0);
		const muted = readConfig({ [ENABLE_ENV]: "1", [ALERTS_ENV]: "0" });
		observeUsage(state, { input: 1000, output: 0, totalTokens: 1000 }, { ...meta, key: "m1" }, muted);
		assert.equal(state.lastTotal, 1000);
		const grown = observeUsage(state, { input: 20000, output: 0, totalTokens: 20000 }, { ...meta, key: "g1" }, cfgOn);
		assert.equal(grown.length, 1);
		assert.equal(grown[0].previous, 1000);
	});

	test("alerts can be muted while totals still accumulate", () => {
		const state = createMeterState();
		const cfg = readConfig({
			[ENABLE_ENV]: "1",
			[ALERTS_ENV]: "0",
			[`${LIMIT_ENV_PREFIX}INPUT`]: "1",
		});
		const alerts = observeUsage(state, { input: 5000, output: 0, totalTokens: 5000 }, { ...meta, key: "1" }, cfg);
		assert.deepEqual(alerts, []);
		assert.equal(state.alerts.length, 0);
		assert.equal(state.totals.input, 5000);
	});
});

describe("subscription quota is separate from logged cost", () => {
	test("quota is reported in its own field and never added to cost", () => {
		const state = createMeterState();
		const withoutQuota = readConfig({ [ENABLE_ENV]: "1" });
		const withQuota = readConfig({ [ENABLE_ENV]: "1", [QUOTA_ENV]: "25" });
		const usage = usageWith({ cost: { total: 0.42 } });
		observeUsage(state, usage, { role: "boss", project: "/p", sessionId: "s", key: "1" }, withoutQuota);
		const base = summarize(state, withoutQuota);
		const quoted = summarize(state, withQuota);
		assert.equal(base.subscriptionQuota.configured, false);
		assert.equal(base.subscriptionQuota.usd, null);
		assert.equal(quoted.subscriptionQuota.configured, true);
		assert.equal(quoted.subscriptionQuota.usd, 25);
		assertUsd(quoted.components.costLoggedUsd, base.components.costLoggedUsd);
		assertUsd(quoted.components.costLoggedUsd, 0.42);
		const text = summaryText(quoted);
		assert.ok(text.includes("quota $25.00 (separate field, never added to cost)"));
		assert.ok(text.includes("logged USD 0.420000"));
	});

	test("summarize returns an alerts snapshot, not a live reference", () => {
		const state = createMeterState();
		const cfg = readConfig({ [ENABLE_ENV]: "1", [LIMIT_ENV_PREFIX + "INPUT"]: "5" });
		observeUsage(state, { input: 6, output: 0, totalTokens: 6 }, { role: "boss", project: "/p", sessionId: "s", key: "1" }, cfg);
		const snapshot = summarize(state, cfg);
		assert.equal(snapshot.alerts.length, 1);
		observeUsage(state, { input: 6, output: 0, totalTokens: 6 }, { role: "boss", project: "/p", sessionId: "s", key: "2" }, cfg);
		assert.equal(snapshot.alerts.length, 1, "later alerts do not mutate an earlier summary");
	});

	test("an invalid quota is reported as not configured, not guessed", () => {
		const cfg = readConfig({ [ENABLE_ENV]: "1", [QUOTA_ENV]: "free-plan" });
		assert.equal(cfg.subscriptionQuotaUsd, null);
		const summary = summarize(createMeterState(), cfg);
		assert.deepEqual(summary.subscriptionQuota, { configured: false, usd: null });
	});
});

describe("status line and summary", () => {
	test("status line shows components and logged cost with no content", () => {
		const state = createMeterState();
		const cfg = readConfig({ [ENABLE_ENV]: "1" });
		observeUsage(
			state,
			usageWith({ input: 1200, output: 30, cacheRead: 300, cacheWrite: 0, totalTokens: 1530 }),
			{ role: "boss", project: "/p", sessionId: "s", key: "1" },
			cfg,
		);
		const line = statusLine(summarize(state, cfg));
		assert.ok(line.includes("in 1.2k"));
		assert.ok(line.includes("cache r 300 w 0"));
		assert.ok(line.includes("out 30"));
		assert.ok(line.includes("total 1.5k"));
		assert.ok(line.includes("logged $0.3300"));
		assert.equal(line.includes(LEAK_MARKER), false);
		assert.equal(line.includes("quota"), false, "no quota is shown when none is configured");
		assert.equal(line.includes("unknown"), false, "no unknown counter when nothing is unknown");
	});

	test("status line counts every unknown counter and labels the quota separately", () => {
		const state = createMeterState();
		const cfgOn = readConfig({ [ENABLE_ENV]: "1", [QUOTA_ENV]: "25" });
		observeUsage(state, {}, { role: "boss", project: "/p", sessionId: "s", key: "1" }, cfgOn);
		const line = statusLine(summarize(state, cfgOn));
		assert.ok(line.includes("unknown 7"), line);
		assert.ok(line.includes("logged $0"), line);
		assert.ok(line.includes("quota $25.00"), line);
	});

	test("summary text on an empty meter says none and includes alert lines when present", () => {
		const empty = summarize(createMeterState(), readConfig({ [ENABLE_ENV]: "1" }));
		const emptyText = summaryText(empty);
		assert.ok(emptyText.includes("last usage: none"));
		assert.ok(emptyText.includes("alerts: none"));

		const state = createMeterState();
		const cfg = readConfig({ [ENABLE_ENV]: "1", [LIMIT_ENV_PREFIX + "INPUT"]: "5" });
		observeUsage(state, { input: 6, output: 0, totalTokens: 6 }, { role: "boss", project: "/p", sessionId: "s", key: "1" }, cfg);
		const text = summaryText(summarize(state, cfg));
		assert.ok(text.includes("alerts: 1"), text);
		assert.ok(text.includes("input 6 > limit 5"), text);

		const allUnknown = createMeterState();
		observeUsage(allUnknown, {}, { role: "boss", project: "/p", sessionId: "s", key: "1" }, cfg);
		const unknownText = summaryText(summarize(allUnknown, cfg));
		assert.ok(unknownText.includes("unknown=7"), unknownText);
		assert.ok(
			unknownText.includes(
				"last usage: input=unknown cacheRead=unknown cacheWrite=unknown output=unknown total=unknown cost=unknown",
			),
			unknownText,
		);
	});

	test("summary text marks unknown values instead of printing NaN or zero guesses", () => {
		const state = createMeterState();
		const cfg = readConfig({ [ENABLE_ENV]: "1" });
		observeUsage(
			state,
			{ input: 10, output: 5, totalTokens: 15 },
			{ role: "boss", project: "/p", sessionId: "s", key: "1" },
			cfg,
		);
		const text = summaryText(summarize(state, cfg));
		assert.ok(
			text.includes(
				"last usage: input=10 cacheRead=unknown cacheWrite=unknown output=5 total=15 cost=unknown",
			),
		);
		assert.ok(text.includes("unknown=3"));
		assert.equal(text.includes("NaN"), false);
		assert.equal(text.includes(LEAK_MARKER), false);
	});
});

describe("extension wiring", () => {
	test("without the flag nothing is collected, shown or alerted", async () => {
		await withEnv({}, async () => {
			const fake = createFakePi();
			contextUsageMeter(fake.pi);
			const fctx = createFakeCtx({ sessionManager: fakeSession() });
			await fake.emit("session_start", { reason: "startup" }, fctx.ctx);
			await fake.emit("message_end", { message: assistantMessage() }, fctx.ctx);
			assert.equal(fctx.statuses.get("context-usage"), undefined);
			assert.equal(fctx.notices.length, 0);
			const cmd = fake.commands.get("context-usage");
			await cmd.handler("", fctx.ctx);
			assert.ok(fctx.notices[0].message.includes("context-usage: off"));
			assert.ok(fctx.notices[0].message.includes("no data is collected while off"));
		});
	});

	test("with the flag message_end updates the status bar without message content", async () => {
		await withEnv({ [ENABLE_ENV]: "1" }, async () => {
			const fake = createFakePi();
			contextUsageMeter(fake.pi);
			const fctx = createFakeCtx({ cwd: "/proj/alpha", sessionManager: fakeSession() });
			await fake.emit("session_start", { reason: "startup" }, fctx.ctx);
			await fake.emit("message_end", { message: assistantMessage() }, fctx.ctx);
			const status = fctx.statuses.get("context-usage");
			assert.ok(status, "status bar text is set");
			assert.ok(status.includes("in 100"));
			assert.ok(status.includes("out 20"));
			assert.ok(status.includes("logged $0.3300"));
			assert.equal(status.includes(LEAK_MARKER), false);
			assert.equal(fctx.notices.length, 0, "no alert under the limits");
		});
	});

	test("status falls back to a text notice when setStatus is unavailable or throws", async () => {
		await withEnv({ [ENABLE_ENV]: "1" }, async () => {
			for (const broken of [true, false]) {
				const fake = createFakePi();
				contextUsageMeter(fake.pi);
				const fctx = createFakeCtx({
					cwd: "/proj/alpha",
					sessionManager: fakeSession(),
					ui: broken
						? {
								setStatus: () => {
									throw new Error("no status bar");
								},
							}
						: { setStatus: undefined },
				});
				await fake.emit("message_end", { message: assistantMessage() }, fctx.ctx);
				assert.ok(fctx.notices.some((n: any) => n.message.includes("in 100")));
				assert.ok(fctx.notices.some((n: any) => n.message.includes("logged $0.3300")));
			}
		});
	});

	test("a drift alert notifies with the measurement and path, no content", async () => {
		await withEnv({ [ENABLE_ENV]: "1", [`${LIMIT_ENV_PREFIX}INPUT`]: "50" }, async () => {
			const fake = createFakePi();
			contextUsageMeter(fake.pi);
			const fctx = createFakeCtx({ cwd: "/proj/alpha", sessionManager: fakeSession() });
			await fake.emit("message_end", { message: assistantMessage() }, fctx.ctx);
			const warning = fctx.notices.find((n: any) => n.level === "warning");
			assert.ok(warning, "a warning alert is delivered");
			assert.ok(warning.message.includes("input 100 > limit 50"));
			assert.ok(warning.message.includes("path=/proj/alpha"));
			assert.ok(warning.message.includes("session=sess-test-1"));
			assert.equal(warning.message.includes(LEAK_MARKER), false);
			assert.equal(fctx.statuses.get("context-usage")?.includes(LEAK_MARKER), false);
		});
	});

	test("muted alerts do not notify but the status still updates", async () => {
		await withEnv(
			{ [ENABLE_ENV]: "1", [ALERTS_ENV]: "0", [`${LIMIT_ENV_PREFIX}INPUT`]: "50" },
			async () => {
				const fake = createFakePi();
				contextUsageMeter(fake.pi);
				const fctx = createFakeCtx({ cwd: "/proj/alpha", sessionManager: fakeSession() });
				await fake.emit("message_end", { message: assistantMessage() }, fctx.ctx);
				assert.equal(fctx.notices.filter((n: any) => n.level === "warning").length, 0);
				assert.ok(fctx.statuses.get("context-usage")?.includes("in 100"));
			},
		);
	});

	test("a message observed live and in the session branch is counted once", async () => {
		await withEnv({ [ENABLE_ENV]: "1" }, async () => {
			const message = assistantMessage();
			const branch = [
				{ type: "message", id: "m1", parentId: null, timestamp: "t", message },
				{
					type: "compaction",
					id: "c1",
					parentId: "m1",
					timestamp: "t2",
					summary: "x",
					firstKeptEntryId: "m1",
					tokensBefore: 100,
					usage: usageWith({
						input: 7,
						output: 3,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 10,
						cost: { total: 0.01 },
					}),
				},
			];
			const fake = createFakePi();
			contextUsageMeter(fake.pi);
			const fctx = createFakeCtx({ cwd: "/proj/alpha", sessionManager: fakeSession(branch) });
			await fake.emit("session_start", { reason: "resume" }, fctx.ctx);
			// The same assistant message arrives live, then the branch is synced again.
			await fake.emit("message_end", { message }, fctx.ctx);
			await fake.emit("agent_settled", {}, fctx.ctx);
			const notices: string[] = [];
			const cmd = fake.commands.get("context-usage");
			const cmdCtx = createFakeCtx({
				ui: { notify: (m: string) => notices.push(m), setStatus: () => {} },
			});
			await cmd.handler("", cmdCtx.ctx);
			// 100 input from the assistant message once + 7 from the compaction entry.
			assert.ok(notices[0].includes("input=107"), notices[0]);
			assert.ok(notices[0].includes("costLoggedUsd=0.340000"), notices[0]);
		});
	});

	test("toolResult nested usage counts and carries no content into the summary", async () => {
		await withEnv({ [ENABLE_ENV]: "1" }, async () => {
			const fake = createFakePi();
			contextUsageMeter(fake.pi);
			const fctx = createFakeCtx({ cwd: "/proj/alpha", sessionManager: fakeSession() });
			await fake.emit("message_end", { message: toolResultMessage() }, fctx.ctx);
			const status = fctx.statuses.get("context-usage") ?? "";
			assert.ok(status.includes("in 40"));
			assert.ok(status.includes("out 5"));
			assert.equal(status.includes(LEAK_MARKER), false);
		});
	});

	test("role rollup uses the worker marker from the environment", async () => {
		await withEnv({ [ENABLE_ENV]: "1", PI_WORKER: "1" }, async () => {
			const fake = createFakePi();
			contextUsageMeter(fake.pi);
			const fctx = createFakeCtx({ cwd: "/proj/alpha", sessionManager: fakeSession() });
			await fake.emit("message_end", { message: assistantMessage() }, fctx.ctx);
			const notices: string[] = [];
			const cmd = fake.commands.get("context-usage");
			const cmdCtx = createFakeCtx({
				ui: { notify: (m: string) => notices.push(m), setStatus: () => {} },
			});
			await cmd.handler("", cmdCtx.ctx);
			assert.ok(notices[0].includes("role worker:"), notices[0]);
			assert.ok(notices[0].includes("project /proj/alpha:"));
		});
	});

	test("session_start resets state for a new or resumed session", async () => {
		await withEnv({ [ENABLE_ENV]: "1" }, async () => {
			const fake = createFakePi();
			contextUsageMeter(fake.pi);
			const fctx = createFakeCtx({ cwd: "/proj/alpha", sessionManager: fakeSession() });
			await fake.emit("session_start", { reason: "startup" }, fctx.ctx);
			await fake.emit("message_end", { message: assistantMessage() }, fctx.ctx);
			await fake.emit("session_start", { reason: "new" }, fctx.ctx);
			const notices: string[] = [];
			const cmd = fake.commands.get("context-usage");
			const cmdCtx = createFakeCtx({
				ui: { notify: (m: string) => notices.push(m), setStatus: () => {} },
			});
			await cmd.handler("", cmdCtx.ctx);
			assert.ok(notices[0].includes("input=0"), notices[0]);
			assert.ok(notices[0].includes("alerts: none"), notices[0]);
		});
	});

	test("session_compact and branch_summary usage syncs from the branch once", async () => {
		await withEnv({ [ENABLE_ENV]: "1" }, async () => {
			const branch: any[] = [null, { type: "mystery" }];
			const fake = createFakePi();
			contextUsageMeter(fake.pi);
			const fctx = createFakeCtx({ cwd: "/proj/alpha", sessionManager: fakeSession(branch) });
			await fake.emit("session_start", { reason: "startup" }, fctx.ctx);
			branch.push({
				type: "branch_summary",
				id: "b1",
				parentId: null,
				timestamp: "t",
				fromId: "x",
				summary: "y",
				usage: usageWith({ input: 9, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 10, cost: { total: 0.02 } }),
			});
			branch.push({
				type: "usage",
				timestamp: "t2",
				kind: "cache_warm",
				usage: usageWith({ input: 3, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 3, cost: { total: 0.01 } }),
			});
			await fake.emit("session_compact", {}, fctx.ctx);
			const notices: string[] = [];
			const cmd = fake.commands.get("context-usage");
			const cmdCtx = createFakeCtx({
				ui: { notify: (m: string) => notices.push(m), setStatus: () => {} },
			});
			await cmd.handler("", cmdCtx.ctx);
			assert.ok(notices[0].includes("input=12"), notices[0]);
			assert.ok(notices[0].includes("costLoggedUsd=0.030000"), notices[0]);
		});
	});

	test("a context without cwd or session id reports unknown path and session", async () => {
		await withEnv({ [ENABLE_ENV]: "1", [LIMIT_ENV_PREFIX + "INPUT"]: "50" }, async () => {
			const fake = createFakePi();
			contextUsageMeter(fake.pi);
			const fctx = createFakeCtx({ sessionManager: { getBranch: () => [] } });
			await fake.emit("message_end", { message: assistantMessage() }, fctx.ctx);
			const warning = fctx.notices.find((n: any) => n.level === "warning");
			assert.ok(warning.message.includes("path=unknown"));
			assert.ok(warning.message.includes("session=unknown"));
		});
	});

	test("a failing notify is swallowed and a missing ui does not break the event", async () => {
		await withEnv({ [ENABLE_ENV]: "1", [LIMIT_ENV_PREFIX + "INPUT"]: "50" }, async () => {
			const fake = createFakePi();
			contextUsageMeter(fake.pi);
			const throwing = createFakeCtx({
				cwd: "/proj/alpha",
				sessionManager: fakeSession(),
				ui: {
					setStatus: () => {},
					notify: () => {
						throw new Error("notify failed");
					},
				},
			});
			await fake.emit("message_end", { message: assistantMessage() }, throwing.ctx);
			const bare = createFakeCtx({ cwd: "/proj/alpha", sessionManager: fakeSession(), ui: {} });
			await fake.emit("message_end", { message: assistantMessage({ timestamp: 1_735_689_700_000 }) }, bare.ctx);
			assert.equal(bare.notices.length, 0);
		});
	});

	test("an unchanged status text is not delivered twice in notify fallback mode", async () => {
		await withEnv({ [ENABLE_ENV]: "1" }, async () => {
			const fake = createFakePi();
			contextUsageMeter(fake.pi);
			const fctx = createFakeCtx({ sessionManager: fakeSession(), ui: { setStatus: undefined } });
			await fake.emit("session_start", { reason: "startup" }, fctx.ctx);
			await fake.emit("session_compact", {}, fctx.ctx);
			await fake.emit("agent_settled", {}, fctx.ctx);
			assert.equal(fctx.notices.length, 1);
		});
	});

	test("messageUsage only reads assistant and nested toolResult usage", () => {
		assert.deepEqual(messageUsage({ role: "user" }), { present: false });
		assert.deepEqual(messageUsage({ role: "custom" }), { present: false });
		assert.deepEqual(messageUsage({ role: "toolResult" }), { present: false });
		assert.deepEqual(messageUsage(null), { present: false });
		assert.equal(messageUsage({ role: "assistant" }).present, true);
		assert.equal(messageUsage({ role: "toolResult", usage: { input: 1 } }).present, true);
		assert.deepEqual(messageUsage({ role: "toolResult", usage: null }), { present: false });
	});

	test("the command description names the meter", async () => {
		await withEnv({}, async () => {
			const fake = createFakePi();
			contextUsageMeter(fake.pi);
			const cmd = fake.commands.get("context-usage");
			assert.ok(cmd.description.includes("Context usage meter"));
		});
	});

	test("the command survives a context without ui or notify and reports the info level", async () => {
		await withEnv({}, async () => {
			const fake = createFakePi();
			contextUsageMeter(fake.pi);
			const cmd = fake.commands.get("context-usage");
			await cmd.handler("", undefined);
			await cmd.handler("", {});
			await cmd.handler("", { ui: {} });
			const fctx = createFakeCtx();
			await cmd.handler("", fctx.ctx);
			assert.equal(fctx.notices[0].level, "info");
		});
		await withEnv({ [ENABLE_ENV]: "1" }, async () => {
			const fake = createFakePi();
			contextUsageMeter(fake.pi);
			const cmd = fake.commands.get("context-usage");
			await cmd.handler("", undefined);
			await cmd.handler("", {});
			await cmd.handler("", { ui: {} });
			const fctx = createFakeCtx();
			await cmd.handler("", fctx.ctx);
			assert.equal(fctx.notices[0].level, "info");
		});
	});

	test("events survive a context with no sessionManager or cwd", async () => {
		await withEnv({ [ENABLE_ENV]: "1", [LIMIT_ENV_PREFIX + "INPUT"]: "50" }, async () => {
			const fake = createFakePi();
			contextUsageMeter(fake.pi);
			const fctx = createFakeCtx({ cwd: "/proj/alpha" });
			await fake.emit("session_start", { reason: "startup" }, fctx.ctx);
			await fake.emit("message_end", { message: assistantMessage() }, fctx.ctx);
			await fake.emit("session_compact", {}, fctx.ctx);
			await fake.emit("agent_settled", {}, fctx.ctx);
			const warning = fctx.notices.find((n: any) => n.level === "warning");
			assert.ok(warning.message.includes("session=unknown"));
			assert.ok(fctx.statuses.get("context-usage")?.includes("in 100"));
		});
	});

	test("a user message_end does not touch the meter or status", async () => {
		await withEnv({ [ENABLE_ENV]: "1" }, async () => {
			const fake = createFakePi();
			contextUsageMeter(fake.pi);
			const fctx = createFakeCtx({ cwd: "/proj/alpha", sessionManager: fakeSession() });
			await fake.emit("message_end", { message: { role: "user", content: "hello", timestamp: 7 } }, fctx.ctx);
			assert.equal(fctx.statuses.get("context-usage"), undefined);
			const notices: string[] = [];
			const cmdCtx = createFakeCtx({
				ui: { notify: (m: string) => notices.push(m), setStatus: () => {} },
			});
			await fake.commands.get("context-usage").handler("", cmdCtx.ctx);
			assert.ok(notices[0].includes("input=0"), notices[0]);
		});
	});

	test("agent_settled picks up a usage entry that arrived on the branch later", async () => {
		await withEnv({ [ENABLE_ENV]: "1" }, async () => {
			const branch: any[] = [];
			const fake = createFakePi();
			contextUsageMeter(fake.pi);
			const fctx = createFakeCtx({ cwd: "/proj/alpha", sessionManager: fakeSession(branch) });
			await fake.emit("session_start", { reason: "startup" }, fctx.ctx);
			branch.push({
				type: "usage",
				id: "late",
				kind: "cache_warm",
				usage: usageWith({ input: 11, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 11, cost: { total: 0.01 } }),
			});
			await fake.emit("agent_settled", {}, fctx.ctx);
			assert.ok(fctx.statuses.get("context-usage")?.includes("in 11"));
		});
	});

	test("session_start seeds assistant and tool messages from the branch and re-seeds on the next session", async () => {
		await withEnv({ [ENABLE_ENV]: "1" }, async () => {
			const branch = [
				{ type: "message", id: "m1", parentId: null, timestamp: "t", message: assistantMessage() },
				{ type: "message", id: "m2", parentId: "m1", timestamp: "t2", message: toolResultMessage() },
			];
			const fake = createFakePi();
			contextUsageMeter(fake.pi);
			const fctx = createFakeCtx({ cwd: "/proj/alpha", sessionManager: fakeSession(branch) });
			await fake.emit("session_start", { reason: "resume" }, fctx.ctx);
			const notices: string[] = [];
			const cmdCtx = createFakeCtx({
				ui: { notify: (m: string) => notices.push(m), setStatus: () => {} },
			});
			await fake.commands.get("context-usage").handler("", cmdCtx.ctx);
			assert.ok(notices[0].includes("input=140"), notices[0]);
			assert.ok(notices[0].includes("output=25"), notices[0]);
			// A new session must re-seed the same branch, not skip it as already seen.
			await fake.emit("session_start", { reason: "new" }, fctx.ctx);
			await fake.commands.get("context-usage").handler("", cmdCtx.ctx);
			assert.ok(notices[1].includes("input=140"), notices[1]);
		});
	});

	test("a compaction or branch_summary entry without usage is skipped, not counted unknown", async () => {
		await withEnv({ [ENABLE_ENV]: "1" }, async () => {
			const branch = [
				{ type: "compaction", id: "c1", parentId: null, timestamp: "t", summary: "x", firstKeptEntryId: "c1", tokensBefore: 10 },
				{ type: "branch_summary", id: "b1", parentId: "c1", timestamp: "t2", fromId: "x", summary: "y" },
			];
			const fake = createFakePi();
			contextUsageMeter(fake.pi);
			const fctx = createFakeCtx({ cwd: "/proj/alpha", sessionManager: fakeSession(branch) });
			await fake.emit("session_start", { reason: "resume" }, fctx.ctx);
			const notices: string[] = [];
			const cmdCtx = createFakeCtx({
				ui: { notify: (m: string) => notices.push(m), setStatus: () => {} },
			});
			await fake.commands.get("context-usage").handler("", cmdCtx.ctx);
			assert.ok(notices[0].includes("unknown=0"), notices[0]);
			assert.ok(notices[0].includes("input=0"), notices[0]);
		});
	});

	test("an alert with no ctx at all is kept in the summary and does not throw", async () => {
		await withEnv({ [ENABLE_ENV]: "1", [LIMIT_ENV_PREFIX + "INPUT"]: "50" }, async () => {
			const fake = createFakePi();
			contextUsageMeter(fake.pi);
			await fake.emit("message_end", { message: assistantMessage() }, undefined);
			const notices: string[] = [];
			const cmdCtx = createFakeCtx({
				ui: { notify: (m: string) => notices.push(m), setStatus: () => {} },
			});
			await fake.commands.get("context-usage").handler("", cmdCtx.ctx);
			assert.ok(notices[0].includes("alerts: 1"), notices[0]);
		});
	});

	test("a non-string cwd falls back instead of being reported as a path", async () => {
		await withEnv({ [ENABLE_ENV]: "1", [LIMIT_ENV_PREFIX + "INPUT"]: "50" }, async () => {
			const fake = createFakePi();
			contextUsageMeter(fake.pi);
			const fctx = createFakeCtx({
				sessionManager: fakeSession([], { getCwd: () => 42 }),
			});
			await fake.emit("message_end", { message: assistantMessage() }, fctx.ctx);
			const warning = fctx.notices.find((n: any) => n.level === "warning");
			assert.ok(warning.message.includes("path=unknown"));
		});
	});

	test("messageKey prefers timestamp+id and falls back to the entry id", () => {
		assert.equal(
			messageKey({ role: "assistant", timestamp: 100, responseId: "r1" }),
			"msg:assistant:100:r1",
		);
		assert.equal(
			messageKey({ role: "toolResult", timestamp: 100, toolCallId: "c1" }),
			"msg:toolResult:100:c1",
		);
		assert.equal(messageKey({ role: "assistant" }, "e1"), "entry:e1");
		assert.equal(messageKey({ role: "assistant" }), undefined);
		assert.equal(messageKey({ timestamp: 5 }, "e2"), "msg:unknown:5:");
		assert.equal(messageKey({}), undefined);
		assert.equal(messageKey(null), undefined);
		assert.equal(messageKey(undefined), undefined);
	});
});
