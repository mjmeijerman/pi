/**
 * context-loop-guard — opt-in compaction loop protection on supported Pi hooks.
 *
 * Paths this suite pins: agent/extensions/context-loop-guard.ts (the guard and its command) and
 * the policy constants it shares with bin/context-loop-replay.mjs (compared when the checkout has
 * bin/; mutation testing copies only agent/, so that one comparison is skipped there, never
 * guessed).
 *
 * Every case is a synthetic fixture: no real Pi session, no live settings, no memory tree, no
 * model call, no network. What is pinned:
 *   - opt-in: silent and never cancelling unless PI_CONTEXT_LOOP_GUARD=1 or `/context-loop-guard on`;
 *   - the installed OM trigger order: OM's `turn_end` handler returns a `compaction` draft, this
 *     guard's `turn_end` handler runs after it, sees the draft in event.entries, and removes only
 *     the futile draft while keeping the rest of the proposal — four identical summaries at
 *     0/12/25/37 s commit once and defer three times;
 *   - Pi's own `session_before_compact` path: two identical committed summaries prove the loop,
 *     `{ cancel: true }` inside the cooldown, manual `/compact`, `reason: "overflow"`, `willRetry`,
 *     emergency pressure (`contextWindow - reserveTokens`) and unknown pressure all allowed;
 *   - recovery (cooldown expiry allows one attempt), bounded backoff growth and its cap, meaningful
 *     progress (a different summary) resetting the level;
 *   - per-session disable and session isolation, bounded store (64 sessions, 8 history rows,
 *     128 KiB), the visible reason line and the status command.
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, test } from "node:test";

import { createFakeCtx, createFakePi } from "./helpers/fake-pi.ts";
import contextLoopGuard, {
	BOSS_ROLE,
	COMMAND_NAME,
	CONTINUE_CUSTOM_TYPE,
	CUSTOM_TYPE,
	DEFAULT_OVERLEG_MAX_CONTEXT,
	DEFAULT_WORKER_MAX_CONTEXT,
	ENV_FLAG,
	MAX_CONTEXT_ENV,
	MAX_CONTEXT_KEY,
	OVERLEG_MAX_CONTEXT_KEY,
	OVERLEG_ROLE,
	OVERLEG_SESSION,
	POLICY,
	ROLE_ENV,
	STATUS_KEY,
	allToolResultsPresent,
	committedCompactions,
	createSessionStore,
	decideCompactionGuard,
	describeDefer,
	effectiveThreshold,
	futility,
	getSessionState,
	guardEnabled,
	isOverlegRole,
	isWorkerRole,
	parseContextSettings,
	policyFor,
	policyForSession,
	policyFromEnv,
	readContextSettings,
	recordDecision,
	sessionCwd,
	sessionFileOf,
	sessionRole,
	stateDir,
	storeStateBytes,
	summaryHash,
} from "../context-loop-guard.ts";

const INCIDENT_SUMMARY = `synthetic identical summary of ${"x".repeat(4096)}`;
const OTHER_SUMMARY = "synthetic different summary after meaningful progress";
const INCIDENT_HASH = summaryHash(INCIDENT_SUMMARY);
const OTHER_HASH = summaryHash(OTHER_SUMMARY);
const WINDOW = 120000;

interface Harness {
	fake: ReturnType<typeof createFakePi>;
	ctx: any;
	notices: { message: string; level: string }[];
	statuses: Map<string, string | undefined>;
	appended: any[];
	sent: { message: any; opts: any }[];
	branch: any[];
	tick: number;
	setNow(ms: number): void;
	commit(summary: string, tokensBefore: number, atMs?: number): void;
	setTokens(tokens: number | null): void;
}

/** A state folder with no settings files: the tests never read the machine's own state. */
function emptyStateRoot(): string {
	return join(mkdtempSync(join(tmpdir(), "context-loop-guard-")), "empty");
}

function mount(
	options: {
		env?: NodeJS.ProcessEnv;
		sessionId?: string;
		now?: number;
		contextWindow?: number | null;
		sessionFile?: string;
		cwd?: string;
		policy?: Policy;
		globalSettings?: Record<string, unknown>;
	} = {},
): Harness {
	const appended: any[] = [];
	const sent: { message: any; opts: any }[] = [];
	const fake = createFakePi({
		appendEntry: (customType: string, data: any) => {
			appended.push({ customType, data });
		},
		sendMessage: (message: any, opts: any) => {
			sent.push({ message, opts });
		},
	});
	const session: Harness = {
		fake,
		ctx: null,
		notices: [],
		statuses: new Map(),
		appended,
		sent,
		branch: [],
		tick: options.now ?? 0,
		setNow(ms: number) {
			session.tick = ms;
		},
		commit(summary: string, tokensBefore: number, atMs?: number) {
			session.branch.push({
				type: "compaction",
				id: `c${session.branch.length + 1}`,
				parentId: null,
				timestamp: new Date(atMs ?? session.tick).toISOString(),
				summary,
				firstKeptEntryId: "e9",
				tokensBefore,
			});
		},
		setTokens(tokens: number | null) {
			session.ctx.getContextUsage = () => (tokens === null ? undefined : { tokens });
		},
	};
	let tokens: number | null = 43895;
	const made = createFakeCtx({ mode: "tui", hasUI: true });
	const ctx = made.ctx;
	ctx.sessionManager = {
		getSessionId: () => options.sessionId ?? "session-1",
		getBranch: () => session.branch,
		getEntries: () => session.branch,
		...(options.sessionFile ? { getSessionFile: () => options.sessionFile } : {}),
		...(options.cwd ? { getCwd: () => options.cwd } : {}),
	};
	ctx.model = options.contextWindow === null ? {} : { contextWindow: options.contextWindow ?? WINDOW };
	ctx.getContextUsage = () => (tokens === null ? undefined : { tokens });
	session.ctx = ctx;
	session.notices = made.notices;
	session.statuses = made.statuses;
	const stateRoot = emptyStateRoot();
	if (options.globalSettings) {
		mkdirSync(join(stateRoot, "state"), { recursive: true });
		writeFileSync(join(stateRoot, "state", "context-settings.json"), JSON.stringify(options.globalSettings));
	}
	contextLoopGuard(fake.pi, {
		...options,
		env: { PI_SPACE_ROOT: stateRoot, ...(options.env ?? { [ENV_FLAG]: "1" }) },
		now: () => session.tick,
	});
	return session;
}

/** The installed OM handler, as compaction-trigger.ts returns it on `turn_end`. */
function omTurnEnd(entries: any[], summary: string): any[] {
	return [
		...entries,
		{
			type: "compaction",
			summary,
			firstKeptEntryId: "e9",
			details: { readFiles: [], modifiedFiles: [], source: "om-fixture" },
		},
	];
}

/** Commit a boundary draft the way pi's `_commitBoundaryDrafts` does: no `session_compact` event. */
function commitDraft(h: Harness, draft: any, tokensBefore: number, atMs: number) {
	h.setNow(atMs);
	h.branch.push({
		type: "compaction",
		id: `c${h.branch.length + 1}`,
		parentId: null,
		timestamp: new Date(atMs).toISOString(),
		summary: draft.summary,
		firstKeptEntryId: draft.firstKeptEntryId,
		tokensBefore,
	});
}

/** Stub ctx.compact as Pi calls it back: onComplete by default, onError or a synchronous throw. */
function stubCompact(
	h: Harness,
	outcome: "complete" | "pending" | { error: unknown; syncThrow?: boolean } = "complete",
) {
	const calls: any[] = [];
	h.ctx.compact = (opts: any) => {
		calls.push(opts ?? {});
		if (outcome === "pending") return;
		if (outcome === "complete") {
			opts?.onComplete?.({ summary: "synthetic compaction result", tokensBefore: 43895 });
			return;
		}
		if (outcome.syncThrow) throw outcome.error;
		opts?.onError?.(outcome.error);
	};
	return calls;
}

/** The safe settling moment: Pi reports the run settled and idle. */
function settle(h: Harness, aborted = false) {
	h.ctx.isIdle = () => true;
	h.ctx.hasPendingMessages = () => false;
	return h.fake.emit("agent_settled", { type: "agent_settled", aborted }, h.ctx);
}

/** Pi's pre-settlement boundary report; `canContinue` is the open-work signal. */
function beforeSettle(h: Harness, overrides: Record<string, any> = {}) {
	const { context: contextOverrides, ...rest } = overrides;
	return h.fake.emit(
		"agent_before_settle",
		{
			type: "agent_before_settle",
			entries: [],
			continue: false,
			outcome: "completed",
			...rest,
			context: {
				contextEntries: [],
				contextMessages: [],
				llmMessages: [],
				pendingMessages: [],
				canContinue: false,
				...(contextOverrides ?? {}),
			},
		},
		h.ctx,
	);
}

async function turnEnd(h: Harness, summary: string, tokensBefore = 43895) {
	h.setTokens(tokensBefore);
	const event = { entries: omTurnEnd([], summary), continue: false, outcome: "completed" };
	const results = await h.fake.emit("turn_end", event, h.ctx);
	return results[0];
}

function beforeCompact(h: Harness, overrides: Record<string, any> = {}) {
	const event = {
		type: "session_before_compact",
		preparation: {
			firstKeptEntryId: "e9",
			messagesToSummarize: [],
			turnPrefixMessages: [],
			isSplitTurn: false,
			tokensBefore: 43895,
			settings: { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 },
		},
		branchEntries: h.branch,
		reason: "threshold",
		willRetry: false,
		...overrides,
	};
	return h.fake.emit("session_before_compact", event, h.ctx);
}

describe("context-loop-guard: opt-in and gating", () => {
	test("turn_end arms compaction at the max-context threshold, and the idle settle requests it once per cooldown", async () => {
		const h = mount({ env: { [ENV_FLAG]: "1", PI_CONTEXT_MAX_TOKENS: "40000" } });
		const calls = stubCompact(h);
		h.setTokens(43895);
		const empty = { entries: [], continue: false, outcome: "completed" };
		await h.fake.emit("turn_end", empty, h.ctx);
		assert.equal(calls.length, 0, "turn_end only arms: ctx.compact is never called from an active run");
		await settle(h);
		assert.equal(calls.length, 1);
		await settle(h);
		assert.equal(calls.length, 1, "a second settle without a new threshold crossing does nothing");
		h.setNow(1000);
		await h.fake.emit("turn_end", empty, h.ctx);
		await settle(h);
		assert.equal(calls.length, 1);
		h.setNow(59999);
		await h.fake.emit("turn_end", empty, h.ctx);
		await settle(h);
		assert.equal(calls.length, 1);
		h.setNow(60000);
		await h.fake.emit("turn_end", empty, h.ctx);
		await settle(h);
		assert.equal(calls.length, 2);
		// Exactly at the threshold triggers; an errored turn and a missing outcome are handled.
		const hb = mount({ env: { [ENV_FLAG]: "1", PI_CONTEXT_MAX_TOKENS: "40000" } });
		const callsB = stubCompact(hb);
		hb.setTokens(40000);
		await hb.fake.emit("turn_end", { entries: [], continue: false, outcome: "completed" }, hb.ctx);
		await settle(hb);
		assert.equal(callsB.length, 1, "40000 is exactly at the threshold");
		const hc = mount({ env: { [ENV_FLAG]: "1", PI_CONTEXT_MAX_TOKENS: "40000" } });
		const callsC = stubCompact(hc);
		hc.setTokens(43895);
		await hc.fake.emit("turn_end", { entries: [], continue: false, outcome: "error" }, hc.ctx);
		await settle(hc);
		assert.equal(callsC.length, 0, "an errored turn never arms compaction");
		await hc.fake.emit("turn_end", { entries: [], continue: false }, hc.ctx);
		await settle(hc);
		assert.equal(callsC.length, 1, "a turn with no outcome counts as completed");
		const hd = mount({ env: { [ENV_FLAG]: "1", PI_CONTEXT_MAX_TOKENS: "40000" } });
		hd.setTokens(43895);
		delete hd.ctx.compact;
		await hd.fake.emit("turn_end", { entries: [], continue: false, outcome: "completed" }, hd.ctx);
		await settle(hd);
		// Below the configured threshold (43895 < 120000 default) nothing is requested.
		const h2 = mount();
		const calls2 = stubCompact(h2);
		h2.setTokens(43895);
		await h2.fake.emit("turn_end", empty, h2.ctx);
		await settle(h2);
		assert.equal(calls2.length, 0);
		// A turn with a compaction draft already proposed is not armed and asks nothing.
		const h3 = mount({ env: { [ENV_FLAG]: "1", PI_CONTEXT_MAX_TOKENS: "40000" } });
		const calls3 = stubCompact(h3);
		await turnEnd(h3, OTHER_SUMMARY, 43895);
		await settle(h3);
		assert.equal(calls3.length, 0);
	});

	test("policyFromEnv reads PI_CONTEXT_MAX_TOKENS, invalid or absent keeps 120k", () => {
		assert.equal(policyFromEnv({}), POLICY);
		assert.equal(policyFromEnv({ PI_CONTEXT_MAX_TOKENS: "40000" }).thresholdTokens, 40000);
		assert.equal(policyFromEnv({ PI_CONTEXT_MAX_TOKENS: "120000" }).thresholdTokens, 120000);
		assert.equal(policyFromEnv({ PI_CONTEXT_MAX_TOKENS: "abc" }), POLICY);
		assert.equal(policyFromEnv({ PI_CONTEXT_MAX_TOKENS: "" }), POLICY);
		assert.equal(policyFromEnv({ PI_CONTEXT_MAX_TOKENS: "0" }), POLICY);
		assert.equal(policyFromEnv({ PI_CONTEXT_MAX_TOKENS: "999" }), POLICY);
		assert.equal(policyFromEnv({ PI_CONTEXT_MAX_TOKENS: "40000.5" }), POLICY);
		assert.equal(policyFromEnv({ PI_CONTEXT_MAX_TOKENS: "-40000" }), POLICY);
		assert.equal(policyFromEnv({ PI_CONTEXT_MAX_TOKENS: "1000" }).thresholdTokens, 1000);
		assert.equal(policyFromEnv({}, { ...POLICY, thresholdTokens: 5000 }).thresholdTokens, 5000);
		assert.equal(POLICY.thresholdTokens, 120000);
	});

	test("off by default: nothing cancels and nothing is announced without the env flag", async () => {
		const h = mount({ env: {} });
		h.commit(INCIDENT_SUMMARY, 43895, 0);
		h.commit(INCIDENT_SUMMARY, 42763, 12000);
		h.setNow(25000);
		assert.equal(await turnEnd(h, INCIDENT_SUMMARY), undefined);
		assert.deepEqual(await beforeCompact(h), [undefined]);
		assert.equal(h.notices.length, 0);
		assert.equal(guardEnabled({}), false);
		assert.equal(guardEnabled({ [ENV_FLAG]: "1" }), true);
		assert.equal(guardEnabled({ [ENV_FLAG]: "true" }), true);
		assert.equal(guardEnabled({ [ENV_FLAG]: "" }), false);
		assert.equal(guardEnabled({ [ENV_FLAG]: "0" }), false);
		assert.equal(guardEnabled({ [ENV_FLAG]: "yes" }), false);
	});

	test("summaryHash is a short stable hex identity, and malformed branch entries are skipped", () => {
		assert.match(summaryHash("anything"), /^[0-9a-f]{12}$/);
		assert.equal(summaryHash("a"), summaryHash("a"));
		assert.notEqual(summaryHash("a"), summaryHash("b"));
		assert.deepEqual(committedCompactions(null), []);
		assert.deepEqual(committedCompactions("not-an-array"), []);
		assert.deepEqual(committedCompactions({}), []);
		const parsed = committedCompactions([
			null,
			{ type: "message", summary: "ignored" },
			{ type: "compaction", summary: 42 },
			{ type: "compaction" },
			{ type: "compaction", summary: "s1", timestamp: "not a date", tokensBefore: "big" },
			{ type: "compaction", id: "c2", summary: "s2", timestamp: "2026-01-01T00:00:10.000Z", tokensBefore: 40391 },
		]);
		assert.equal(parsed.length, 2);
		assert.equal(parsed[0].id, "");
		assert.equal(parsed[0].atMs, null);
		assert.equal(parsed[0].tokensBefore, null);
		assert.equal(parsed[1].id, "c2");
		assert.equal(parsed[1].tokensBefore, 40391);
		assert.equal(parsed[1].atMs, Date.parse("2026-01-01T00:00:10.000Z"));
	});

	test("the command turns the guard on and off for one session", async () => {
		const h = mount({ env: {} });
		h.commit(INCIDENT_SUMMARY, 43895, 0);
		h.setNow(12000);
		const command = h.fake.commands.get(COMMAND_NAME);
		assert.ok(command, "the command is registered");

		await command.handler("on", h.ctx);
		const armed = await turnEnd(h, INCIDENT_SUMMARY);
		assert.equal(armed.entries.filter((e: any) => e.type === "compaction").length, 0);
		assert.equal(armed.entries.some((e: any) => e.type === "custom" && e.customType === CUSTOM_TYPE), true);

		await command.handler("off", h.ctx);
		assert.equal(await turnEnd(h, INCIDENT_SUMMARY), undefined);
		assert.deepEqual(await beforeCompact(h), [undefined]);

		await command.handler("status", h.ctx);
		const status = h.notices.at(-1);
		assert.equal(status?.level, "info");
		assert.match(status?.message ?? "", /^context-loop-guard: inactive \(mode off, PI_CONTEXT_LOOP_GUARD=0\)/);
		assert.match(
			status?.message ?? "",
			/committed compactions 1x identical summary [0-9a-f]{12}, cooldown level 1 until 1970-01-01T00:01:00.000Z; allowed 0, deferred 1$/,
		);
	});

	test("the status command on a fresh session says none and names no cooldown end", async () => {
		const h = mount({ env: {} });
		await h.fake.commands.get(COMMAND_NAME).handler("", h.ctx);
		const status = h.notices.at(-1)?.message ?? "";
		assert.match(status, /inactive \(mode env, PI_CONTEXT_LOOP_GUARD=0\)/);
		assert.match(status, /committed compactions 0x identical summary none, cooldown level 0; allowed 0, deferred 0$/);
		assert.equal(status.includes(" until "), false);
	});

	test("the status command names the committed proof and the cooldown end when there is one", async () => {
		const h = mount();
		const command = h.fake.commands.get(COMMAND_NAME);
		h.commit(INCIDENT_SUMMARY, 43895, 0);
		h.commit(INCIDENT_SUMMARY, 42763, 12000);
		h.setNow(25000);
		await turnEnd(h, INCIDENT_SUMMARY);
		await command.handler("status", h.ctx);
		const status = h.notices.at(-1);
		assert.equal(status?.level, "info");
		assert.match(status?.message ?? "", /^context-loop-guard: active \(mode env, PI_CONTEXT_LOOP_GUARD=1\)/);
		assert.match(status?.message ?? "", /committed compactions 2x identical summary [0-9a-f]{12}, cooldown level 2 until 1970-01-01T00:0/);
		assert.match(status?.message ?? "", /allowed 0, deferred 1$/);
	});
});

describe("context-loop-guard: four identical summaries in 37 seconds (OM turn_end order)", () => {
	test("the installed ordering allows the first and defers the three repeats", async () => {
		const h = mount();
		const events = [0, 12000, 25000, 37000];
		let committed = 0;
		let deferred = 0;
		for (const atMs of events) {
			h.setNow(atMs);
			// OM's handler ran first and appended its draft to event.entries; this guard's handler
			// returns undefined when it allows, so the draft is still there for pi to commit.
			const result = await turnEnd(h, INCIDENT_SUMMARY, atMs === 0 ? 43895 : 42763 - (atMs % 2));
			const entries = result?.entries ?? omTurnEnd([], INCIDENT_SUMMARY);
			const drafts = entries.filter((e: any) => e.type === "compaction");
			if (drafts.length > 0) {
				commitDraft(h, drafts[0], 40000, atMs);
				committed++;
			} else {
				deferred++;
			}
		}
		assert.equal(committed, 1);
		assert.equal(deferred, 3);

		const compactions = committedCompactions(h.branch);
		assert.equal(compactions.length, 1);
		assert.equal(compactions[0].summaryHash, INCIDENT_HASH);

		// Visible reason, once for the window, naming the hash and the escape hatches.
		assert.equal(h.notices.length, 1);
		assert.equal(h.notices[0].level, "warning");
		assert.match(h.notices[0].message, /context-loop-guard: deferred automatic compaction/);
		assert.match(h.notices[0].message, new RegExp(INCIDENT_HASH));
		assert.match(h.notices[0].message, /60s cooldown/);
		assert.match(h.notices[0].message, /\/context-loop-guard off/);
		assert.match(h.statuses.get("context-loop-guard") ?? "", /deferred 3/);

		// The deferral is recorded as a durable custom entry, and the rest of the proposal is kept.
		const custom = (await turnEnd(h, INCIDENT_SUMMARY, 43895)).entries.at(-1);
		assert.equal(custom.type, "custom");
		assert.equal(custom.customType, CUSTOM_TYPE);
		assert.equal(custom.data.reason, "backoff");
		assert.deepEqual(custom.data.summaryHashes, [INCIDENT_HASH]);
	});

	test("the deferred draft leaves the other boundary entries untouched", async () => {
		const h = mount();
		h.commit(INCIDENT_SUMMARY, 43895, 0);
		h.setNow(12000);
		h.setTokens(43895);
		const keep = [
			{ type: "custom", customType: "other", data: { keep: true } },
			{ type: "compaction", summary: INCIDENT_SUMMARY, firstKeptEntryId: "e9" },
		];
		const [result] = await h.fake.emit("turn_end", { entries: keep, continue: true, outcome: "completed" }, h.ctx);
		assert.equal(result.entries.filter((e: any) => e.type === "compaction").length, 0);
		assert.equal(result.entries[0].customType, "other");
		assert.equal("continue" in result, false, "only entries were replaced");
	});

	test("a fresh summary at the same moment is progress, not a repeat", async () => {
		const h = mount();
		h.commit(INCIDENT_SUMMARY, 43895, 0);
		h.setNow(12000);
		const result = await turnEnd(h, OTHER_SUMMARY);
		assert.equal(result, undefined, "a different summary is allowed through untouched");
		assert.equal(h.notices.length, 0);
	});
});

describe("context-loop-guard: recovery, bounded cooldown and progress", () => {
	test("cooldown expiry allows one attempt, and the next repeat raises the window", async () => {
		const h = mount();
		h.commit(INCIDENT_SUMMARY, 43895, 0);
		// inside the first 60s window: deferred
		h.setNow(37000);
		assert.equal((await turnEnd(h, INCIDENT_SUMMARY)).entries.filter((e: any) => e.type === "compaction").length, 0);
		// after it: recovered, allowed
		h.setNow(60001);
		const allow = await turnEnd(h, INCIDENT_SUMMARY);
		assert.equal(allow, undefined);
		commitDraft(h, { summary: INCIDENT_SUMMARY, firstKeptEntryId: "e9" }, 42763, 60001);
		// same = 2 -> level 2 -> 300s from the last commit -> deferred again at 200s
		h.setNow(260001);
		assert.equal((await turnEnd(h, INCIDENT_SUMMARY)).entries.filter((e: any) => e.type === "compaction").length, 0);
		// level 2 window ends at 360001
		h.setNow(360002);
		assert.equal(await turnEnd(h, INCIDENT_SUMMARY), undefined);
	});

	test("the backoff is bounded by the replay schedule and capped", () => {
		const branch: any[] = [];
		for (let i = 0; i < 12; i++) {
			branch.push({
				type: "compaction",
				id: `c${i}`,
				timestamp: new Date(i * 1000).toISOString(),
				summary: INCIDENT_SUMMARY,
				tokensBefore: 40000,
			});
		}
		const fut = futility(committedCompactions(branch), POLICY);
		assert.equal(fut.same, 12);
		assert.equal(fut.provenRepeat, true);
		assert.equal(fut.backoffLevel, POLICY.backoffSeconds.length);
		assert.equal(fut.cooldownSeconds, 21600);
		assert.equal(fut.cooldownUntilMs, 11000 + 21600 * 1000);
	});

	test("meaningful progress (a different committed summary) resets the level", async () => {
		const h = mount();
		h.commit(INCIDENT_SUMMARY, 43895, 0);
		h.commit(INCIDENT_SUMMARY, 42763, 12000);
		h.setNow(25000);
		assert.deepEqual(await beforeCompact(h), [{ cancel: true }]);
		// A different summary committed resets the trailing run to one.
		h.commit(OTHER_SUMMARY, 40391, 30000);
		h.setNow(31000);
		assert.deepEqual(await beforeCompact(h), [undefined]);
		const fut = futility(committedCompactions(h.branch), POLICY);
		assert.equal(fut.same, 1);
		assert.equal(fut.backoffLevel, 1);
		assert.equal(fut.provenRepeat, false);
	});
});

describe("context-loop-guard: Pi's own session_before_compact path and overflow safety", () => {
	test("two identical committed summaries prove the loop and cancel inside the cooldown", async () => {
		const h = mount();
		h.commit(INCIDENT_SUMMARY, 43895, 0);
		h.commit(INCIDENT_SUMMARY, 42763, 12000);
		h.setNow(25000);
		assert.deepEqual(await beforeCompact(h), [{ cancel: true }]);
		assert.equal(h.notices.length, 1);
		assert.match(h.notices[0].message, /deferred automatic compaction/);
		assert.equal(h.appended.length, 1);
		assert.equal(h.appended[0].customType, CUSTOM_TYPE);
		assert.equal(h.appended[0].data.reason, "backoff");
		assert.equal(h.appended[0].data.summaryHash, INCIDENT_HASH);
	});

	test("a single committed compaction is not proof, so Pi's path is never blocked on a guess", async () => {
		const h = mount();
		h.commit(INCIDENT_SUMMARY, 43895, 0);
		h.setNow(12000);
		assert.deepEqual(await beforeCompact(h), [undefined]);
	});

	test("manual /compact is always allowed and does not reset the proven loop", async () => {
		const h = mount();
		h.commit(INCIDENT_SUMMARY, 43895, 0);
		h.commit(INCIDENT_SUMMARY, 42763, 12000);
		h.setNow(25000);
		const manual = await beforeCompact(h, { reason: "manual" });
		assert.deepEqual(manual, [undefined]);
		assert.equal(futility(committedCompactions(h.branch), POLICY).provenRepeat, true);
		// The loop is still proven for the next automatic attempt.
		assert.deepEqual(await beforeCompact(h), [{ cancel: true }]);
	});

	test("overflow recovery and willRetry are always allowed, even under a proven loop", async () => {
		const h = mount();
		h.commit(INCIDENT_SUMMARY, 43895, 0);
		h.commit(INCIDENT_SUMMARY, 42763, 12000);
		h.setNow(25000);
		assert.deepEqual(await beforeCompact(h, { reason: "overflow" }), [undefined]);
		assert.deepEqual(await beforeCompact(h, { willRetry: true }), [undefined]);
	});

	test("emergency pressure (contextWindow - reserveTokens) is allowed; below the line it cancels", async () => {
		const h = mount();
		h.commit(INCIDENT_SUMMARY, 43895, 0);
		h.commit(INCIDENT_SUMMARY, 42763, 12000);
		h.setNow(25000);
		// 120000 - 16384 = 103616
		const atLine = { preparation: { tokensBefore: 103616, settings: { reserveTokens: 16384 } } };
		assert.deepEqual(await beforeCompact(h, atLine), [undefined]);
		const belowLine = { preparation: { tokensBefore: 103615, settings: { reserveTokens: 16384 } } };
		assert.deepEqual(await beforeCompact(h, belowLine), [{ cancel: true }]);
		// A model-configured reserve moves the line with it.
		const biggerReserve = { preparation: { tokensBefore: 90000, settings: { reserveTokens: 32768 } } };
		assert.deepEqual(await beforeCompact(h, biggerReserve), [undefined]);
	});

	test("unknown context pressure fails open", async () => {
		const h = mount({ contextWindow: null });
		h.commit(INCIDENT_SUMMARY, 43895, 0);
		h.commit(INCIDENT_SUMMARY, 42763, 12000);
		h.setNow(25000);
		assert.deepEqual(await beforeCompact(h), [undefined]);
		const noWindow = mount();
		noWindow.commit(INCIDENT_SUMMARY, 43895, 0);
		noWindow.commit(INCIDENT_SUMMARY, 42763, 12000);
		noWindow.setNow(25000);
		noWindow.setTokens(null);
		noWindow.ctx.model = {};
		assert.deepEqual(await beforeCompact(noWindow), [undefined]);
	});

	test("a turn_end draft at emergency pressure is not deferred", async () => {
		const h = mount();
		h.commit(INCIDENT_SUMMARY, 43895, 0);
		h.setNow(12000);
		const result = await turnEnd(h, INCIDENT_SUMMARY, 103616);
		assert.equal(result, undefined);
	});
});

describe("context-loop-guard: session isolation and bounded state", () => {
	test("one session's proven loop never blocks another session", async () => {
		const a = mount({ sessionId: "session-a" });
		a.commit(INCIDENT_SUMMARY, 43895, 0);
		a.commit(INCIDENT_SUMMARY, 42763, 12000);
		a.setNow(25000);
		assert.deepEqual(await beforeCompact(a), [{ cancel: true }]);

		const b = mount({ sessionId: "session-b" });
		b.setNow(25000);
		assert.deepEqual(await beforeCompact(b), [undefined]);
		assert.equal(await turnEnd(b, INCIDENT_SUMMARY), undefined);
	});

	test("the store is bounded: 64 sessions by LRU, 8 history rows, under 128 KiB", () => {
		const store = createSessionStore(POLICY);
		for (let i = 0; i < 200; i++) {
			const state = getSessionState(store, `session-${i}`);
			for (let row = 0; row < 20; row++) {
				recordDecision(store, state, {
					atMs: row,
					origin: "turn_end",
					decision: row % 2 === 0 ? "allow" : "defer",
					reason: "backoff",
					summaryHash: INCIDENT_HASH,
					backoffLevel: 1,
				});
			}
		}
		assert.equal(store.sessions.size, POLICY.maxSessions);
		assert.equal(store.evictions, 200 - POLICY.maxSessions);
		for (const state of store.sessions.values()) assert.equal(state.history.length, POLICY.maxHistory);
		assert.equal(store.sessions.has("session-0"), false);
		assert.equal(store.sessions.has("session-199"), true);
		assert.ok(storeStateBytes(store) <= POLICY.maxStateBytes, `state bytes ${storeStateBytes(store)}`);
		// Touching an old session keeps it alive (LRU, not FIFO).
		const lru = createSessionStore(POLICY);
		for (let i = 0; i < POLICY.maxSessions; i++) getSessionState(lru, `s-${i}`);
		getSessionState(lru, "s-0");
		getSessionState(lru, "s-new");
		assert.equal(lru.sessions.has("s-0"), true);
		assert.equal(lru.sessions.has("s-1"), false);
	});
});

describe("context-loop-guard: the pure decision table and the visible reason", () => {
	test("decideCompactionGuard names every allow reason without ever guessing a defer", () => {
		const committed = [
			{ id: "c1", summaryHash: INCIDENT_HASH, tokensBefore: 43895, atMs: 0 },
			{ id: "c2", summaryHash: INCIDENT_HASH, tokensBefore: 42763, atMs: 12000 },
		];
		const base = {
			enabled: true,
			offReason: "opt-in-off" as const,
			manual: false,
			overflow: false,
			tokens: 43895,
			contextWindowTokens: WINDOW,
			reserveTokens: 16384,
			nowMs: 25000,
		};
		assert.equal(decideCompactionGuard(base, committed).reason, "backoff");
		assert.equal(decideCompactionGuard(base, committed).decision, "defer");
		assert.equal(decideCompactionGuard({ ...base, enabled: false }, committed).reason, "opt-in-off");
		assert.equal(decideCompactionGuard({ ...base, enabled: false, offReason: "session-off" }, committed).reason, "session-off");
		assert.equal(decideCompactionGuard({ ...base, manual: true }, committed).reason, "manual-bypass");
		assert.equal(decideCompactionGuard({ ...base, overflow: true }, committed).reason, "overflow-recovery");
		assert.equal(decideCompactionGuard({ ...base, tokens: 103616 }, committed).reason, "emergency-pressure");
		assert.equal(decideCompactionGuard({ ...base, tokens: null }, committed).reason, "unknown-pressure");
		assert.equal(decideCompactionGuard({ ...base, tokens: Number.NaN }, committed).reason, "unknown-pressure");
		assert.equal(decideCompactionGuard({ ...base, tokens: undefined as any }, committed).reason, "unknown-pressure");
		assert.equal(decideCompactionGuard({ ...base, contextWindowTokens: 0 }, committed).reason, "unknown-pressure");
		assert.equal(decideCompactionGuard({ ...base, contextWindowTokens: Number.NaN }, committed).reason, "unknown-pressure");
		assert.equal(decideCompactionGuard({ ...base, contextWindowTokens: null }, committed).reason, "unknown-pressure");
		assert.equal(decideCompactionGuard({ ...base, nowMs: 400000 }, committed).reason, "cooldown-expired");
		assert.equal(decideCompactionGuard({ ...base, draftSummaryHash: OTHER_HASH }, committed).reason, "progress-reset");
		assert.equal(decideCompactionGuard(base, []).reason, "fresh");
		assert.equal(decideCompactionGuard(base, committed.slice(0, 1)).reason, "fresh");
		// A boundary draft is proven a repeat only when its own summary equals the committed one.
		assert.equal(decideCompactionGuard({ ...base, draftSummaryHash: INCIDENT_HASH }, committed).decision, "defer");
		assert.equal(decideCompactionGuard({ ...base, draftSummaryHash: INCIDENT_HASH }, committed.slice(0, 1)).decision, "defer");
	});

	test("the public names are the ones a person types and the ones pi loads", () => {
		assert.equal(ENV_FLAG, "PI_CONTEXT_LOOP_GUARD");
		assert.equal(COMMAND_NAME, "context-loop-guard");
		assert.equal(CUSTOM_TYPE, "context-loop-guard");
		assert.equal(STATUS_KEY, "context-loop-guard");
		assert.deepEqual([...POLICY.backoffSeconds], [60, 300, 900, 3600, 21600]);
		assert.equal(POLICY.thresholdTokens, 120000);
		assert.equal(POLICY.reserveTokens, 16384);
	});

	test("describeDefer gives one actionable line: what, which summary, how long, how out", () => {
		const decision = decideCompactionGuard(
			{
				enabled: true,
				offReason: "opt-in-off",
				manual: false,
				overflow: false,
				tokens: 43895,
				contextWindowTokens: WINDOW,
				reserveTokens: 16384,
				nowMs: 25000,
			},
			[
				{ id: "c1", summaryHash: INCIDENT_HASH, tokensBefore: 43895, atMs: 0 },
				{ id: "c2", summaryHash: INCIDENT_HASH, tokensBefore: 42763, atMs: 12000 },
			],
		);
		const text = describeDefer(decision, [INCIDENT_HASH]);
		assert.match(text, /deferred automatic compaction/);
		assert.match(text, new RegExp(INCIDENT_HASH));
		assert.match(text, /300s cooldown \(level 2/);
		assert.match(text, /Manual \/compact, overflow recovery and emergency pressure are still allowed/);
		assert.match(text, /\/context-loop-guard off disables this session/);
	});
});

describe("context-loop-guard: same policy as bin/context-loop-replay.mjs", () => {
	const repoRoot = (() => {
		let dir = dirname(fileURLToPath(import.meta.url));
		for (let i = 0; i < 6; i++) {
			if (existsSync(join(dir, "bin", "context-loop-replay.mjs"))) return dir;
			dir = dirname(dir);
		}
		return null;
	})();

	test("the effective threshold agrees with bin/context-settings env for Boss, worker and Overleg", () => {
		if (repoRoot === null) return; // mutation sandbox copies only agent/: nothing to compare against
		const root = mkdtempSync(join(tmpdir(), "context-cli-parity-"));
		try {
			const state = join(root, "state");
			const spaceDir = join(state, "spaces", "demo");
			mkdirSync(spaceDir, { recursive: true });
			mkdirSync(join(root, "project"), { recursive: true });
			writeFileSync(join(spaceDir, "space.json"), JSON.stringify({ name: "demo", project: join(root, "project") }));
			const cliThreshold = (role: string, space?: string): number => {
				const args = [join(repoRoot, "bin", "context-settings"), "env", "--role", role];
				if (space) args.push("--space", space);
				const run = spawnSync("bash", args, {
					encoding: "utf8",
					env: { ...process.env, SPACE_STATE: state, SPACES_DIR: join(state, "spaces"), PI_SPACE_ROOT: root, PI_CONTEXT_MAX_TOKENS: "" },
				});
				assert.equal(run.status, 0, run.stderr);
				const match = run.stdout.match(/export PI_CONTEXT_MAX_TOKENS=(\d+)/);
				assert.ok(match, `no threshold in ${JSON.stringify(run.stdout)}`);
				return Number(match[1]);
			};
			const cases: { role: "boss" | "worker" | "overleg"; global?: Record<string, number>; space?: Record<string, number>; useSpace?: boolean; expected: number }[] = [
				{ role: "boss", expected: 120000 },
				{ role: "worker", expected: 180000 },
				{ role: "worker", global: { max_context_tokens: 120000 }, expected: 120000 },
				{ role: "overleg", expected: 16000 },
				{ role: "worker", global: { max_context_tokens: 200000 }, space: { max_context_tokens: 100000 }, useSpace: true, expected: 100000 },
			];
			for (const c of cases) {
				rmSync(join(state, "context-settings.json"), { force: true });
				rmSync(join(spaceDir, "context-settings.json"), { force: true });
				if (c.global) writeFileSync(join(state, "context-settings.json"), JSON.stringify(c.global));
				if (c.space) writeFileSync(join(spaceDir, "context-settings.json"), JSON.stringify(c.space));
				const cli = cliThreshold(c.role, c.useSpace ? "demo" : undefined);
				const guard = effectiveThreshold(c.role, c.global ?? {}, c.space ?? {}).tokens;
				assert.equal(cli, c.expected, `${c.role} CLI`);
				assert.equal(guard, c.expected, `${c.role} guard`);
				assert.equal(cli, guard, `${c.role} CLI and guard agree`);
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("the constants are the replay module's, when the checkout has bin/", async () => {
		if (repoRoot === null) return; // mutation sandbox copies only agent/: nothing to compare against
		const replay = await import(pathToFileURL(join(repoRoot, "bin", "context-loop-replay.mjs")).href);
		assert.deepEqual([...POLICY.backoffSeconds], [...replay.DEFAULT_POLICY.backoffSeconds]);
		assert.equal(POLICY.maxHistory, replay.DEFAULT_POLICY.maxHistory);
		assert.equal(POLICY.maxSessions, replay.DEFAULT_POLICY.maxSessions);
		assert.equal(POLICY.maxStateBytes, replay.DEFAULT_POLICY.maxStateBytes);
		assert.equal(POLICY.thresholdTokens, replay.DEFAULT_POLICY.thresholdTokens);
		assert.equal(POLICY.reserveTokens, replay.DEFAULT_POLICY.reserveTokens);

		// The incident, replayed by the offline simulator with synthetic summary knowledge, allows
		// one and blocks three; this guard's turn_end path (draft summary known) decides the same.
		const replayed = replay.reproduceIncident(replay.THRESHOLD_POLICIES["40k"]);
		assert.equal(replayed.baseline.compactions, 4);
		assert.equal(replayed.guarded.compactions, 1);
		assert.equal(replayed.guarded.blocked, 3);
		const decisions = replayed.guarded.decisions.map((d: any) => d.decision);
		assert.deepEqual(decisions, ["allow", "block", "block", "block"]);

		const h = mount();
		const ours: string[] = [];
		for (const atMs of [0, 12000, 25000, 37000]) {
			h.setNow(atMs);
			const result = await turnEnd(h, INCIDENT_SUMMARY, 43895);
			const allowed = result === undefined || result.entries.some((e: any) => e.type === "compaction");
			ours.push(allowed ? "allow" : "block");
			if (allowed) commitDraft(h, { summary: INCIDENT_SUMMARY, firstKeptEntryId: "e9" }, 43895, atMs);
		}
		assert.deepEqual(ours, decisions);
	});
});

describe("context-loop-guard: the live sixteen-thousand Overleg threshold", () => {
	/** A temp PI_SPACE_ROOT with the settings and space records a case names. */
	function stateRoot(files: Record<string, string> = {}): string {
		const root = mkdtempSync(join(tmpdir(), "context-loop-guard-state-"));
		for (const [rel, text] of Object.entries(files)) {
			const path = rel.startsWith("state/") ? join(root, rel) : join(root, "state", rel);
			mkdirSync(dirname(path), { recursive: true });
			writeFileSync(path, text);
		}
		return root;
	}

	const OVERLEG_ENV = (root: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
		PI_SPACE_ROOT: root,
		[ENV_FLAG]: "1",
		[ROLE_ENV]: "overleg",
		...extra,
	});

	test("parseContextSettings keeps only positive integer values for the two keys", () => {
		assert.deepEqual(parseContextSettings({ max_context_tokens: 64000, overleg_max_context_tokens: 16000, savings: 0 }), {
			max_context_tokens: 64000,
			overleg_max_context_tokens: 16000,
		});
		assert.deepEqual(parseContextSettings('{"overleg_max_context_tokens": 12000}'), { overleg_max_context_tokens: 12000 });
		assert.deepEqual(parseContextSettings("{bad"), {});
		assert.deepEqual(parseContextSettings(null), {});
		assert.deepEqual(parseContextSettings("[]"), {});
		assert.deepEqual(parseContextSettings([1, 2]), {});
		assert.deepEqual(parseContextSettings({ max_context_tokens: -1, overleg_max_context_tokens: "16000" }), {});
		assert.deepEqual(parseContextSettings({ max_context_tokens: 4096.5, overleg_max_context_tokens: 0 }), {});
	});

	test("effectiveThreshold: per-space wins, then global, then the role default", () => {
		const global = { max_context_tokens: 90000, [OVERLEG_MAX_CONTEXT_KEY]: 20000 };
		const space = { max_context_tokens: 55000, [OVERLEG_MAX_CONTEXT_KEY]: 12000 };
		assert.deepEqual(effectiveThreshold("overleg", global, space), { tokens: 12000, source: "space" });
		assert.deepEqual(effectiveThreshold("boss", global, space), { tokens: 55000, source: "space" });
		assert.deepEqual(effectiveThreshold("overleg", global, {}), { tokens: 20000, source: "global" });
		assert.deepEqual(effectiveThreshold("boss", global, {}), { tokens: 90000, source: "global" });
		assert.deepEqual(effectiveThreshold("overleg", {}, {}), { tokens: 16000, source: "default" });
		assert.deepEqual(effectiveThreshold("boss", {}, {}), { tokens: 120000, source: "default" });
		assert.deepEqual(effectiveThreshold("worker", {}, {}), { tokens: 180000, source: "default" });
		// The shared max_context_tokens key is the explicit override for a worker too.
		assert.deepEqual(effectiveThreshold("worker", global, space), { tokens: 55000, source: "space" });
		assert.deepEqual(effectiveThreshold("worker", global, {}), { tokens: 90000, source: "global" });
		assert.deepEqual(effectiveThreshold("worker", { [OVERLEG_MAX_CONTEXT_KEY]: 20000 }, {}), {
			tokens: 180000,
			source: "default",
		});
		// The Overleg key does not set the Boss threshold and the other way round.
		assert.deepEqual(effectiveThreshold("boss", { [OVERLEG_MAX_CONTEXT_KEY]: 20000 }, {}), {
			tokens: 120000,
			source: "default",
		});
		assert.deepEqual(effectiveThreshold("overleg", { [MAX_CONTEXT_KEY]: 90000 }, {}), {
			tokens: 16000,
			source: "default",
		});
		assert.deepEqual(effectiveThreshold("boss", { [MAX_CONTEXT_KEY]: 64000 }, {}), { tokens: 64000, source: "global" });
		assert.deepEqual(effectiveThreshold("overleg", { [OVERLEG_MAX_CONTEXT_KEY]: 16000 }, {}), {
			tokens: 16000,
			source: "global",
		});
	});

	test("isOverlegRole: the role env hook names it, else the session's own overleg.jsonl", () => {
		assert.equal(isOverlegRole({ [ROLE_ENV]: "overleg" }), true);
		assert.equal(isOverlegRole({ [ROLE_ENV]: " OVERLEG " }), true);
		assert.equal(isOverlegRole({ [ROLE_ENV]: "boss" }, "/sessions/overleg.jsonl"), false);
		assert.equal(isOverlegRole({ [ROLE_ENV]: "worker" }, "/sessions/overleg.jsonl"), false);
		assert.equal(isOverlegRole({}, "/sessions/overleg.jsonl"), true);
		assert.equal(isOverlegRole({}, "/sessions/boss.jsonl"), false);
		assert.equal(isOverlegRole({}), false);
		assert.equal(isOverlegRole({ [ROLE_ENV]: "" }, "/sessions/overleg.jsonl"), true);
		assert.equal(isOverlegRole({ [ROLE_ENV]: "" }, "/sessions/other.jsonl"), false);
	});

	test("isWorkerRole/sessionRole: worker markers win over an inherited role, then Overleg, else Boss", () => {
		assert.equal(DEFAULT_WORKER_MAX_CONTEXT, 180000);
		assert.equal(isWorkerRole({ AGENT_SLUG: "w1" }), true);
		assert.equal(isWorkerRole({ AGENT_SLUG: "  " }), false);
		// A worker marker wins over an inherited Overleg/Boss role, as in context-limits' roleSignal.
		assert.equal(isWorkerRole({ AGENT_SLUG: "w1", [ROLE_ENV]: " overleg " }), true);
		assert.equal(isWorkerRole({ [ROLE_ENV]: " worker " }), true);
		assert.equal(isWorkerRole({ [ROLE_ENV]: " WORKER " }), true);
		assert.equal(isWorkerRole({ PI_SPACE_ROLE: "worker" }), true);
		assert.equal(isWorkerRole({ PI_SPACE_ROLE: " WORKER " }), true);
		assert.equal(isWorkerRole({ PI_SPACE_ROLE: " boss " }), false);
		assert.equal(isWorkerRole({ PI_WORKER: "1" }), true);
		assert.equal(isWorkerRole({ PI_WORKER_PORT: "3410" }), true);
		assert.equal(isWorkerRole({ PI_WORKER_PORTS: "3419" }), true);
		// A worker marker beats an inherited Boss/Overleg role even without AGENT_SLUG.
		assert.equal(isWorkerRole({ [ROLE_ENV]: "boss", PI_WORKER: "1" }), true);
		assert.equal(isWorkerRole({ [ROLE_ENV]: OVERLEG_ROLE, PI_WORKER: "1" }), true);
		assert.equal(isWorkerRole({ [ROLE_ENV]: OVERLEG_ROLE, PI_WORKER_PORT: "3410" }), true);
		assert.equal(isWorkerRole({ PI_SPACE_ROLE: OVERLEG_ROLE, PI_WORKER_PORTS: "3419" }), true);
		assert.equal(isWorkerRole({ PI_SPACE_ROLE: BOSS_ROLE, PI_WORKER: "1" }), true);
		// With no worker marker the inherited role is all there is; empty markers are not markers.
		assert.equal(isWorkerRole({ [ROLE_ENV]: OVERLEG_ROLE, PI_WORKER: "" }), false);
		assert.equal(isWorkerRole({ PI_SPACE_ROLE: "boss" }), false);
		assert.equal(isWorkerRole({}), false);
		assert.equal(sessionRole({ AGENT_SLUG: "w1", [ROLE_ENV]: OVERLEG_ROLE }), "worker");
		assert.equal(sessionRole({ [ROLE_ENV]: "worker" }, "/sessions/overleg.jsonl"), "worker");
		assert.equal(sessionRole({ PI_WORKER: "1" }), "worker");
		assert.equal(sessionRole({ [ROLE_ENV]: BOSS_ROLE, PI_WORKER: "1" }), "worker");
		assert.equal(sessionRole({ [ROLE_ENV]: OVERLEG_ROLE, PI_WORKER_PORT: "3410" }), "worker");
		assert.equal(sessionRole({ PI_SPACE_ROLE: OVERLEG_ROLE, PI_WORKER_PORTS: "3419" }), "worker");
		assert.equal(sessionRole({ [ROLE_ENV]: OVERLEG_ROLE }), "overleg");
		assert.equal(sessionRole({}, "/sessions/overleg.jsonl"), "overleg");
		assert.equal(sessionRole({ [ROLE_ENV]: BOSS_ROLE }, "/sessions/overleg.jsonl"), "boss");
		assert.equal(sessionRole({}), "boss");
	});

	test("policyFor: a worker defaults to 180000, follows an explicit settings key and keeps a usable env", () => {
		// No settings value: the worker default is 180000, not the Boss 120000.
		assert.equal(policyFor({ env: {}, role: "worker" }).thresholdTokens, 180000);
		// A stale/invalid env value leaves the worker 180000 default.
		assert.equal(policyFor({ env: { [MAX_CONTEXT_ENV]: "abc" }, role: "worker" }).thresholdTokens, 180000);
		// A usable env value is the value the launcher exported into the worker tab.
		assert.equal(policyFor({ env: { [MAX_CONTEXT_ENV]: "180000" }, role: "worker" }).thresholdTokens, 180000);
		assert.equal(policyFor({ env: { [MAX_CONTEXT_ENV]: "150000" }, role: "worker" }).thresholdTokens, 150000);
		// The shared settings key is the explicit override and beats the env for a worker.
		assert.equal(
			policyFor({ env: { [MAX_CONTEXT_ENV]: "120000" }, role: "worker", global: { [MAX_CONTEXT_KEY]: 150000 } }).thresholdTokens,
			150000,
		);
		assert.equal(
			policyFor({
				env: { [MAX_CONTEXT_ENV]: "120000" },
				role: "worker",
				global: { [MAX_CONTEXT_KEY]: 150000 },
				space: { [MAX_CONTEXT_KEY]: 160000 },
			}).thresholdTokens,
			160000,
		);
		// The Overleg key never sets the worker threshold.
		assert.equal(
			policyFor({ env: {}, role: "worker", global: { [OVERLEG_MAX_CONTEXT_KEY]: 64000 } }).thresholdTokens,
			180000,
		);
	});

	test("policyForSession: a worker child resolves 180000 live and follows an explicit override", () => {
		const ctxOf = (sessionFile: string, cwd: string): any => ({
			cwd,
			sessionManager: { getSessionFile: () => sessionFile, getCwd: () => cwd },
		});
		const harnessOnly = stateRoot({
			"spaces/harness/context-settings.json": JSON.stringify({ retention: 0, overleg_max_context_tokens: 64000 }),
			"spaces/harness/space.json": JSON.stringify({ name: "harness", project: "/tmp/harness" }),
		});
		const workerEnv = { PI_SPACE_ROOT: harnessOnly, AGENT_SLUG: "w1", PI_WORKER: "1" };
		const worker = policyForSession(ctxOf("/tmp/s/worker.jsonl", "/tmp/harness"), workerEnv);
		assert.equal(worker.thresholdTokens, 180000);
		// The worker role default is 180000; a usable PI_CONTEXT_MAX_TOKENS already in the child's
		// env wins over that default, so an env snapshot of 120000 yields 120000 here. The real
		// worker tab gets 180000 because bin/delegate's export replaces the inherited Boss snapshot.
		assert.equal(
			policyForSession(ctxOf("/tmp/s/worker.jsonl", "/tmp/harness"), { ...workerEnv, [MAX_CONTEXT_ENV]: "120000" })
				.thresholdTokens,
			120000,
		);
		// Without AGENT_SLUG, worker markers still beat an inherited Boss/Overleg role, with the
		// worker default 180000 (never the Boss 120000 or harness Overleg 64000).
		const inheritedBoss = { PI_SPACE_ROOT: harnessOnly, [ROLE_ENV]: BOSS_ROLE, PI_SPACE_ROLE: BOSS_ROLE, PI_WORKER: "1" };
		assert.equal(policyForSession(ctxOf("/tmp/s/worker.jsonl", "/tmp/harness"), inheritedBoss).thresholdTokens, 180000);
		const inheritedOverleg = {
			PI_SPACE_ROOT: harnessOnly,
			[ROLE_ENV]: OVERLEG_ROLE,
			PI_SPACE_ROLE: OVERLEG_ROLE,
			PI_WORKER_PORT: "3410",
			PI_WORKER_PORTS: "3419",
		};
		assert.equal(
			policyForSession(ctxOf("/tmp/s/worker.jsonl", "/tmp/harness"), inheritedOverleg).thresholdTokens,
			180000,
		);
		// An explicit settings override reaches the worker live.
		const overridden = stateRoot({
			"spaces/harness/context-settings.json": JSON.stringify({ max_context_tokens: 150000 }),
			"spaces/harness/space.json": JSON.stringify({ name: "harness", project: "/tmp/harness" }),
		});
		const explicit = policyForSession(ctxOf("/tmp/s/worker.jsonl", "/tmp/harness"), {
			PI_SPACE_ROOT: overridden,
			AGENT_SLUG: "w1",
		});
		assert.equal(explicit.thresholdTokens, 150000);
		// Boss in the same space keeps 120000 by default.
		const boss = policyForSession(ctxOf("/tmp/s/boss.jsonl", "/tmp/harness"), {
			PI_SPACE_ROOT: harnessOnly,
			[ROLE_ENV]: BOSS_ROLE,
		});
		assert.equal(boss.thresholdTokens, 120000);
	});

	test("policyFor: a stale 40000 env cannot lift an Overleg session above the settings or the 16000 default", () => {
		const stale = { [MAX_CONTEXT_ENV]: "40000", [ROLE_ENV]: "overleg" };
		// No settings file: the Overleg default wins over the old launch snapshot.
		assert.equal(policyFor({ env: stale, role: "overleg" }).thresholdTokens, 16000);
		assert.equal(policyFor({ env: stale, role: "overleg", global: { [OVERLEG_MAX_CONTEXT_KEY]: 16000 } }).thresholdTokens, 16000);
		// Settings say 12000 or 20000: those beat the env in either direction.
		assert.equal(policyFor({ env: stale, role: "overleg", global: { [OVERLEG_MAX_CONTEXT_KEY]: 12000 } }).thresholdTokens, 12000);
		assert.equal(policyFor({ env: stale, role: "overleg", global: { [OVERLEG_MAX_CONTEXT_KEY]: 20000 } }).thresholdTokens, 20000);
		// Per-space override wins over the global file.
		assert.equal(
			policyFor({
				env: stale,
				role: "overleg",
				global: { [OVERLEG_MAX_CONTEXT_KEY]: 20000 },
				space: { [OVERLEG_MAX_CONTEXT_KEY]: 9000 },
			}).thresholdTokens,
			9000,
		);
		// Boss/worker: a settings value wins over the env snapshot; the env is the fallback.
		assert.equal(policyFor({ env: { [MAX_CONTEXT_ENV]: "40000" }, role: "boss" }).thresholdTokens, 40000);
		assert.equal(policyFor({ env: { [MAX_CONTEXT_ENV]: "abc" }, role: "boss" }).thresholdTokens, 120000);
		assert.equal(
			policyFor({ env: { [MAX_CONTEXT_ENV]: "40000" }, role: "boss", global: { [MAX_CONTEXT_KEY]: 64000 } }).thresholdTokens,
			64000,
		);
		assert.equal(
			policyFor({
				env: { [MAX_CONTEXT_ENV]: "40000" },
				role: "boss",
				global: { [MAX_CONTEXT_KEY]: 64000 },
				space: { [MAX_CONTEXT_KEY]: 55000 },
			}).thresholdTokens,
			55000,
		);
		// The policy's other numbers come from the base unchanged.
		const tweaked = policyFor({ env: stale, role: "overleg", base: { ...POLICY, maxSessions: 3 } });
		assert.equal(tweaked.maxSessions, 3);
		assert.equal(tweaked.reserveTokens, POLICY.reserveTokens);
		assert.equal(DEFAULT_OVERLEG_MAX_CONTEXT, 16000);
	});

	test("policyForSession reads the live settings files: existing Overleg session, new Overleg session, space override", () => {
		const ctxOf = (sessionFile: string, cwd: string): any => ({
			cwd,
			sessionManager: { getSessionFile: () => sessionFile, getCwd: () => cwd },
		});
		// The existing session with the old 40000 in its environment: no settings file yet.
		const empty = stateRoot();
		const existing = policyForSession(
			ctxOf("/tmp/s/overleg.jsonl", "/tmp/project"),
			OVERLEG_ENV(empty, { [MAX_CONTEXT_ENV]: "40000" }),
		);
		assert.equal(existing.thresholdTokens, 16000);
		// The new Overleg session resolves the same 16000 by the role env alone.
		const newSession = policyForSession(ctxOf("/tmp/s/new.jsonl", "/tmp/project"), OVERLEG_ENV(empty));
		assert.equal(newSession.thresholdTokens, 16000);
		// A session saved as overleg.jsonl without the role env is still the Overleg role.
		const byFile = policyForSession(ctxOf("/tmp/s/overleg.jsonl", "/tmp/project"), {
			PI_SPACE_ROOT: empty,
			[ENV_FLAG]: "1",
			[MAX_CONTEXT_ENV]: "40000",
		});
		assert.equal(byFile.thresholdTokens, 16000);

		// Global says 16000 explicitly; the space record overrides it to 24000.
		const root = stateRoot({
			"context-settings.json": JSON.stringify({ overleg_max_context_tokens: 16000, max_context_tokens: 90000 }),
			"spaces/demo/context-settings.json": JSON.stringify({ overleg_max_context_tokens: 24000 }),
			"spaces/demo/space.json": JSON.stringify({ name: "demo", project: "/tmp/project" }),
		});
		const globalOnly = policyForSession(ctxOf("/tmp/s/overleg.jsonl", "/tmp/elsewhere"), OVERLEG_ENV(root));
		assert.equal(globalOnly.thresholdTokens, 16000);
		// The space is found from the session's cwd when PI_SPACE_SLUG names none.
		const byCwd = policyForSession(ctxOf("/tmp/s/overleg.jsonl", "/tmp/project/sub"), OVERLEG_ENV(root));
		assert.equal(byCwd.thresholdTokens, 24000);
		// PI_SPACE_SLUG names the space directly and wins over the cwd lookup.
		const bySlug = policyForSession(
			ctxOf("/tmp/s/overleg.jsonl", "/tmp/elsewhere"),
			OVERLEG_ENV(root, { PI_SPACE_SLUG: "demo" }),
		);
		assert.equal(bySlug.thresholdTokens, 24000);
		// A Boss session in the same space uses max_context_tokens, not the Overleg key.
		const boss = policyForSession(ctxOf("/tmp/s/boss.jsonl", "/tmp/project"), {
			PI_SPACE_ROOT: root,
			[ENV_FLAG]: "1",
			[ROLE_ENV]: "boss",
		});
		assert.equal(boss.thresholdTokens, 90000);
		// Broken JSON in either file is no setting: the role default still applies.
		const broken = stateRoot({
			"context-settings.json": "{bad",
			"spaces/demo/context-settings.json": "[]",
			"spaces/demo/space.json": JSON.stringify({ name: "demo", project: "/tmp/project" }),
		});
		const fallback = policyForSession(ctxOf("/tmp/s/overleg.jsonl", "/tmp/project"), OVERLEG_ENV(broken, { [MAX_CONTEXT_ENV]: "40000" }));
		assert.equal(fallback.thresholdTokens, 16000);
		// The state root honours PI_BOSS_ROOT and PI_HOME like the shell library.
		const viaBoss = stateRoot({ "context-settings.json": JSON.stringify({ overleg_max_context_tokens: 13000 }) });
		assert.equal(
			policyForSession(ctxOf("/tmp/s/overleg.jsonl", "/tmp/p"), { PI_BOSS_ROOT: viaBoss, [ROLE_ENV]: "overleg" }).thresholdTokens,
			13000,
		);
		const viaHome = stateRoot({ "context-settings.json": JSON.stringify({ overleg_max_context_tokens: 14000 }) });
		assert.equal(
			policyForSession(ctxOf("/tmp/s/overleg.jsonl", "/tmp/p"), { PI_HOME: viaHome, [ROLE_ENV]: "overleg" }).thresholdTokens,
			14000,
		);
	});

	test("the existing Overleg session with the old 40000 env compacts at sixteen thousand on a completed turn", async () => {
		const root = stateRoot({ "context-settings.json": JSON.stringify({ overleg_max_context_tokens: 16000 }) });
		const h = mount({
			env: OVERLEG_ENV(root, { [MAX_CONTEXT_ENV]: "40000" }),
			sessionFile: "/tmp/sessions/overleg.jsonl",
			cwd: "/tmp/project",
		});
		const calls = stubCompact(h);
		// 16400 is above the 16000 settings value and far below the stale 40000 env: it compacts.
		h.setTokens(16400);
		await h.fake.emit("turn_end", { entries: [], continue: false, outcome: "completed" }, h.ctx);
		await settle(h);
		assert.equal(calls.length, 1);
		// Just below the 16000 threshold nothing is requested.
		const below = mount({
			env: OVERLEG_ENV(root, { [MAX_CONTEXT_ENV]: "40000" }),
			sessionFile: "/tmp/sessions/overleg.jsonl",
			cwd: "/tmp/project",
		});
		const belowCalls = stubCompact(below);
		below.setTokens(15999);
		await below.fake.emit("turn_end", { entries: [], continue: false, outcome: "completed" }, below.ctx);
		await settle(below);
		assert.equal(belowCalls.length, 0);
		// A per-space override to 24000 wins: 16400 no longer compacts, 24000 does.
		const spaceRoot = stateRoot({
			"context-settings.json": JSON.stringify({ overleg_max_context_tokens: 16000 }),
			"spaces/demo/context-settings.json": JSON.stringify({ overleg_max_context_tokens: 24000 }),
			"spaces/demo/space.json": JSON.stringify({ name: "demo", project: "/tmp/project" }),
		});
		const hSpace = mount({
			env: OVERLEG_ENV(spaceRoot, { [MAX_CONTEXT_ENV]: "40000" }),
			sessionFile: "/tmp/sessions/overleg.jsonl",
			cwd: "/tmp/project",
		});
		const spaceCalls = stubCompact(hSpace);
		hSpace.setTokens(16400);
		await hSpace.fake.emit("turn_end", { entries: [], continue: false, outcome: "completed" }, hSpace.ctx);
		await settle(hSpace);
		assert.equal(spaceCalls.length, 0);
		hSpace.setNow(60000);
		hSpace.setTokens(24000);
		await hSpace.fake.emit("turn_end", { entries: [], continue: false, outcome: "completed" }, hSpace.ctx);
		await settle(hSpace);
		assert.equal(spaceCalls.length, 1);
	});

	test("status names the live Overleg threshold, and a settings change reaches a long-lived process", async () => {
		const root = stateRoot();
		const h = mount({ env: OVERLEG_ENV(root, { [MAX_CONTEXT_ENV]: "40000" }), sessionFile: "/tmp/s/overleg.jsonl" });
		await h.fake.commands.get(COMMAND_NAME).handler("status", h.ctx);
		assert.match(h.notices.at(-1)?.message ?? "", /max-context 16000;/);
		// The person sets the global Overleg threshold while the tab is open: the next turn uses it.
		mkdirSync(join(root, "state"), { recursive: true });
		writeFileSync(join(root, "state", "context-settings.json"), JSON.stringify({ overleg_max_context_tokens: 21000 }));
		const calls = stubCompact(h);
		h.setNow(1);
		h.setTokens(17000);
		await h.fake.emit("turn_end", { entries: [], continue: false, outcome: "completed" }, h.ctx);
		await settle(h);
		assert.equal(calls.length, 0, "17000 is below the new 21000 threshold");
		h.setNow(120000);
		h.setTokens(21000);
		await h.fake.emit("turn_end", { entries: [], continue: false, outcome: "completed" }, h.ctx);
		await settle(h);
		assert.equal(calls.length, 1);
		await h.fake.commands.get(COMMAND_NAME).handler("status", h.ctx);
		assert.match(h.notices.at(-1)?.message ?? "", /max-context 21000;/);
	});

	test("a completed turn measures context before and after compaction and keeps history and open decisions", async () => {
		const root = stateRoot({ "context-settings.json": JSON.stringify({ overleg_max_context_tokens: 16000 }) });
		const sessionFile = join(mkdtempSync(join(tmpdir(), "context-loop-guard-session-")), "overleg.jsonl");
		const history = [
			{ type: "message", id: "m1", timestamp: "2026-12-24T21:00:00.000Z", message: { role: "user", content: "keep me" } },
			{ type: "custom", id: "d1", customType: "decision", data: { text: "open decision: keep the Overleg tab" } },
			{ type: "custom", id: "b1", customType: "chat.backlog", data: { messages: [] } },
		];
		writeFileSync(sessionFile, history.map((e) => JSON.stringify(e)).join("\n") + "\n");
		const h = mount({
			env: OVERLEG_ENV(root, { [MAX_CONTEXT_ENV]: "40000" }),
			sessionFile,
			cwd: "/tmp/project",
		});
		for (const entry of history) h.branch.push(entry);
		let before = 0;
		let after = 0;
		h.ctx.compact = (opts: any) => {
			before = h.ctx.getContextUsage().tokens;
			// What Pi does on a completed compaction: one compaction entry recording tokensBefore,
			// then the context drops and getContextUsage answers null until the next assistant turn.
			h.branch.push({
				type: "compaction",
				id: "c-after",
				parentId: "b1",
				timestamp: "2026-12-24T21:09:00.000Z",
				summary: "synthetic summary of the Overleg conversation",
				firstKeptEntryId: "d1",
				tokensBefore: before,
			});
			after = 6200;
			h.setTokens(after);
			opts?.onComplete?.({ summary: "synthetic summary of the Overleg conversation", tokensBefore: before });
		};
		h.setNow(1000);
		h.setTokens(16400);
		await h.fake.emit("turn_end", { entries: [], continue: false, outcome: "completed" }, h.ctx);
		await settle(h);
		assert.equal(before, 16400, "measured context before the compaction is the value at the 16000 threshold");
		assert.equal(after, 6200, "measured context after the compaction is below 16000");
		assert.ok(before >= 16000 && after < 16000);
		// Nothing in the session's history or its open decisions was removed or rewritten.
		assert.deepEqual(h.branch.slice(0, history.length), history);
		assert.equal(existsSync(sessionFile), true);
		// The next completed turn below the threshold does not compact again.
		const calls = stubCompact(h);
		h.setNow(120000);
		h.setTokens(after);
		await h.fake.emit("turn_end", { entries: [], continue: false, outcome: "completed" }, h.ctx);
		await settle(h);
		assert.equal(calls.length, 0);
		// A resumed session (a fresh process over the same saved session, no reset) reads the same
		// 16000 threshold from the settings and requests compaction again once context grows.
		const resumed = mount({
			env: OVERLEG_ENV(root, { [MAX_CONTEXT_ENV]: "40000" }),
			sessionFile,
			cwd: "/tmp/project",
		});
		for (const entry of h.branch) resumed.branch.push(entry);
		const resumedCalls = stubCompact(resumed);
		resumed.setNow(200000);
		resumed.setTokens(16100);
		await resumed.fake.emit("turn_end", { entries: [], continue: false, outcome: "completed" }, resumed.ctx);
		await settle(resumed);
		assert.equal(resumedCalls.length, 1);
		assert.deepEqual(resumed.branch.slice(0, history.length), history);
	});
});

describe("context-loop-guard: the live-threshold helpers read the right files and folders", () => {
	const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

	test("stateDir resolves like bin/space-lib.sh and falls back to this checkout", () => {
		assert.equal(stateDir({ PI_SPACE_ROOT: "/a/b" }), "/a/b/state");
		assert.equal(stateDir({ PI_BOSS_ROOT: "/boss" }), "/boss/state");
		assert.equal(stateDir({ PI_MASTER_ROOT: "/master" }), "/master/state");
		assert.equal(stateDir({ PI_HOME: "/home-slot" }), "/home-slot/state");
		// The whole precedence chain: the first one set wins.
		assert.equal(
			stateDir({ PI_SPACE_ROOT: "/space", PI_BOSS_ROOT: "/boss", PI_MASTER_ROOT: "/master", PI_HOME: "/home-slot" }),
			"/space/state",
		);
		assert.equal(stateDir({ PI_BOSS_ROOT: "/boss", PI_MASTER_ROOT: "/master", PI_HOME: "/home-slot" }), "/boss/state");
		assert.equal(stateDir({ PI_MASTER_ROOT: "/master", PI_HOME: "/home-slot" }), "/master/state");
		// Nothing set: two levels up from agent/extensions is this checkout.
		assert.equal(stateDir({}), join(REPO_ROOT, "state"));
	});

	test("readContextSettings answers {} for a missing file and the parsed keys for a good one", () => {
		assert.deepEqual(readContextSettings(join(tmpdir(), "context-loop-guard-does-not-exist", "context-settings.json")), {});
		const dir = mkdtempSync(join(tmpdir(), "context-loop-guard-read-"));
		const file = join(dir, "context-settings.json");
		writeFileSync(file, JSON.stringify({ max_context_tokens: 64000, overleg_max_context_tokens: 16000, savings: 0 }));
		assert.deepEqual(readContextSettings(file), { max_context_tokens: 64000, overleg_max_context_tokens: 16000 });
	});

	test("the public role names are the ones bin/pi-bare and bin/context-settings use", () => {
		assert.equal(ROLE_ENV, "PI_CONTEXT_ROLE");
		assert.equal(OVERLEG_ROLE, "overleg");
		assert.equal(BOSS_ROLE, "boss");
		assert.equal(OVERLEG_SESSION, "overleg.jsonl");
		assert.equal(MAX_CONTEXT_KEY, "max_context_tokens");
		assert.equal(OVERLEG_MAX_CONTEXT_KEY, "overleg_max_context_tokens");
	});

	test("sessionFileOf reads a saved session path and refuses anything that is not a non-empty string", () => {
		assert.equal(sessionFileOf(undefined), undefined);
		assert.equal(sessionFileOf({}), undefined);
		assert.equal(sessionFileOf({ sessionManager: {} }), undefined);
		assert.equal(sessionFileOf({ sessionManager: { getSessionFile: () => "" } }), undefined);
		assert.equal(sessionFileOf({ sessionManager: { getSessionFile: () => 42 } }), undefined);
		assert.equal(sessionFileOf({ sessionManager: { getSessionFile: () => null } }), undefined);
		assert.equal(sessionFileOf({ sessionManager: { getSessionFile: () => "/sessions/overleg.jsonl" } }), "/sessions/overleg.jsonl");
		assert.equal(
			sessionFileOf({
				sessionManager: {
					getSessionFile: () => {
						throw new Error("no file yet");
					},
				},
			}),
			undefined,
		);
	});

	test("sessionCwd prefers ctx.cwd, then the session manager, then this process's folder", () => {
		assert.equal(sessionCwd({ cwd: "/from-ctx", sessionManager: { getCwd: () => "/from-manager" } }), "/from-ctx");
		assert.equal(sessionCwd({ cwd: 42, sessionManager: { getCwd: () => "/from-manager" } }), "/from-manager");
		assert.equal(sessionCwd({ cwd: "", sessionManager: { getCwd: () => "/from-manager" } }), "/from-manager");
		assert.equal(sessionCwd({ sessionManager: { getCwd: () => "" } }), process.cwd());
		assert.equal(sessionCwd({}), process.cwd());
		assert.equal(
			sessionCwd({
				sessionManager: {
					getCwd: () => {
						throw new Error("gone");
					},
				},
			}),
			process.cwd(),
		);
	});

	test("a custom policy option bounds the session store it creates", async () => {
		const h = mount({ policy: { ...POLICY, maxSessions: 1 }, env: { [ENV_FLAG]: "1", PI_SPACE_ROOT: emptyStateRoot() } });
		// One deferred decision on session-a, then a second session evicts its state.
		const a = createFakeCtx({ mode: "tui", hasUI: true });
		a.ctx.sessionManager = {
			getSessionId: () => "session-a",
			getBranch: () => h.branch,
			getEntries: () => h.branch,
		};
		a.ctx.model = { contextWindow: WINDOW };
		a.ctx.getContextUsage = () => ({ tokens: 43895 });
		h.commit(INCIDENT_SUMMARY, 43895, 0);
		h.commit(INCIDENT_SUMMARY, 42763, 12000);
		h.setNow(25000);
		const deferEvent = { entries: omTurnEnd([], INCIDENT_SUMMARY), continue: false, outcome: "completed" };
		await h.fake.emit("turn_end", deferEvent, a.ctx);
		// A second session in the same store evicts session-a (maxSessions 1) when it is touched.
		const b = createFakeCtx({ mode: "tui", hasUI: true });
		b.ctx.sessionManager = { getSessionId: () => "session-b", getBranch: () => [], getEntries: () => [] };
		await h.fake.emit("turn_end", deferEvent, b.ctx);
		await h.fake.commands.get(COMMAND_NAME).handler("status", a.ctx);
		assert.match(a.notices.at(-1)?.message ?? "", /allowed 0, deferred 0$/);
	});
});

describe("context-loop-guard: compaction at the safe moment", () => {
	const env = { [ENV_FLAG]: "1", PI_CONTEXT_MAX_TOKENS: "40000" };
	const armed = async (h: Harness) => {
		h.setTokens(43895);
		await h.fake.emit("turn_end", { entries: [], continue: false, outcome: "completed" }, h.ctx);
	};

	test("the threshold request waits for an idle, non-aborted settle — never turn_end", async () => {
		const h = mount({ env });
		const calls = stubCompact(h);
		await armed(h);
		assert.equal(calls.length, 0, "never requests compaction from an active run");
		// A settle while Pi is busy (another run or a manual compaction in flight) is not safe.
		h.ctx.isIdle = () => false;
		await h.fake.emit("agent_settled", { type: "agent_settled", aborted: false }, h.ctx);
		assert.equal(calls.length, 0, "isIdle false: no compaction requested");
		// Queued messages are handled by Pi's own next run; do not compact underneath them.
		h.ctx.isIdle = () => true;
		h.ctx.hasPendingMessages = () => true;
		await h.fake.emit("agent_settled", { type: "agent_settled", aborted: false }, h.ctx);
		assert.equal(calls.length, 0);
		// A context object without isIdle defaults to idle: the settle still compacts.
		const bare = mount({ env });
		const bareCalls = stubCompact(bare);
		await armed(bare);
		delete bare.ctx.isIdle;
		await bare.fake.emit("agent_settled", { type: "agent_settled", aborted: false }, bare.ctx);
		assert.equal(bareCalls.length, 1, "missing isIdle defaults to idle");
		// Idle and unqueued: the safe moment.
		await settle(h);
		assert.equal(calls.length, 1);
		// No double request while one is in flight.
		const pending = mount({ env });
		const pendingCalls = stubCompact(pending, "pending");
		await armed(pending);
		await settle(pending);
		await settle(pending);
		assert.equal(pendingCalls.length, 1);
	});

	test("an unknown token count after arming keeps the request, and a missing ctx never throws", async () => {
		const h = mount({ env });
		const calls = stubCompact(h);
		await armed(h);
		h.setTokens(null);
		await h.fake.emit("turn_end", { entries: [], continue: false, outcome: "completed" }, h.ctx);
		await settle(h);
		assert.equal(calls.length, 1, "unknown pressure keeps the armed request");
		// A settle emitted without a context object does not throw: the armed request stays unactioned.
		const bare = mount({ env });
		delete bare.ctx.sessionManager;
		await armed(bare);
		await bare.fake.emit("agent_settled", { type: "agent_settled", aborted: false });
	});

	test("a cancel message in any spelling counts as a cancel; an unrelated error does not", async () => {
		for (const message of ["Compaction cancel", "Compaction cancelled", "Compaction canceled", "CANCELED by user"]) {
			const h = mount({ env });
			const calls = stubCompact(h, "pending");
			await armed(h);
			await beforeSettle(h, { context: { canContinue: true } });
			await settle(h);
			calls[0].onError?.(new Error(message));
			assert.equal(h.sent.length, 0, `no continuation after '${message}'`);
			assert.match(h.notices.at(-1)?.message ?? "", /cancelled/i);
		}
		const failed = mount({ env });
		const fCalls = stubCompact(failed, "pending");
		await armed(failed);
		await beforeSettle(failed, { context: { canContinue: true } });
		await settle(failed);
		fCalls[0].onError?.(new Error("Compaction failed: summary model unavailable"));
		assert.equal(failed.sent.length, 1, "an unrelated failure still continues open work once");
		assert.match(failed.notices.at(-1)?.message ?? "", /failed \(Compaction failed: summary model unavailable\)/);
	});

	test("a completed turn that drops below the threshold clears the armed request", async () => {
		const h = mount({ env });
		const calls = stubCompact(h, "pending");
		await armed(h);
		h.setTokens(20000);
		await h.fake.emit("turn_end", { entries: [], continue: false, outcome: "completed" }, h.ctx);
		await settle(h);
		assert.equal(calls.length, 0, "below the threshold the armed request is gone");
		// Back over the threshold re-arms it.
		await armed(h);
		await settle(h);
		assert.equal(calls.length, 1, "re-armed when the context crosses the threshold again");
	});

	test("a context without a compact function leaves the armed request silent until one exists", async () => {
		const h = mount({ env });
		const calls = stubCompact(h, "pending");
		const compact = h.ctx.compact;
		await armed(h);
		delete (h.ctx as any).compact;
		await settle(h);
		assert.equal(calls.length, 0, "no compact function: nothing to call and no throw");
		assert.equal(h.notices.length, 0, "no failure notice for a missing compact function");
		// Once Pi supplies compact, the still-armed request runs at the next idle settle.
		h.ctx.compact = compact;
		await settle(h);
		assert.equal(calls.length, 1, "the request stayed armed across the silent settle");
	});

	test("a compaction that committed since the threshold was crossed is not requested again", async () => {
		const h = mount({ env });
		const calls = stubCompact(h);
		await armed(h);
		h.commit(OTHER_SUMMARY, 43895, 100);
		await settle(h);
		assert.equal(calls.length, 0);
	});

	test("open work left at the boundary gets exactly one continuation after the compaction completes", async () => {
		const h = mount({ env });
		const calls = stubCompact(h, "pending");
		await armed(h);
		await beforeSettle(h, { context: { canContinue: true } });
		await settle(h);
		assert.equal(calls.length, 1, "compaction runs at the safe moment");
		assert.equal(h.sent.length, 0, "nothing is continued before the compaction completes");
		calls[0].onComplete?.({ summary: "fresh summary", tokensBefore: 43895 });
		assert.equal(h.notices.length, 0, "a successful compaction raises no warning");
		assert.equal(h.sent.length, 1, "exactly one continuation");
		assert.equal(h.sent[0].opts?.triggerTurn, true);
		assert.equal(h.sent[0].message?.display, false);
		assert.equal(h.sent[0].message?.customType, CONTINUE_CUSTOM_TYPE);
		assert.match(String(h.sent[0].message?.content), /continue the open work/i);
		// A repeated completion callback does not send a second continuation.
		calls[0].onComplete?.({ summary: "fresh summary", tokensBefore: 43895 });
		await settle(h);
		assert.equal(h.sent.length, 1, "no second continuation");
	});

	test("no continuation when the run finished or Pi is already continuing on its own", async () => {
		// Finished run: no open work at the boundary.
		const done = mount({ env });
		const doneCalls = stubCompact(done, "pending");
		await armed(done);
		await beforeSettle(done, { context: { canContinue: false } });
		await settle(done);
		doneCalls[0].onComplete?.({});
		assert.equal(done.sent.length, 0);
		// Pi continues on its own (continue requested at the boundary): no double action.
		const own = mount({ env });
		const ownCalls = stubCompact(own, "pending");
		await armed(own);
		await beforeSettle(own, { continue: true, context: { canContinue: true } });
		await settle(own);
		ownCalls[0].onComplete?.({});
		assert.equal(own.sent.length, 0);
		// A queued message by the time the compaction completes wins: no guard continuation.
		const queued = mount({ env });
		const queuedCalls = stubCompact(queued, "pending");
		await armed(queued);
		await beforeSettle(queued, { context: { canContinue: true } });
		await settle(queued);
		queued.ctx.hasPendingMessages = () => true;
		queuedCalls[0].onComplete?.({});
		assert.equal(queued.sent.length, 0);
	});

	test("a manual cancel settles without compaction, retry or restart", async () => {
		const h = mount({ env });
		const calls = stubCompact(h, "pending");
		await armed(h);
		await beforeSettle(h, { context: { canContinue: true } });
		await settle(h, true);
		assert.equal(calls.length, 0, "an aborted settle never compacts");
		assert.equal(h.sent.length, 0, "a manual cancel is never restarted");
		// The armed request was cleared: the next settle without a new threshold crossing does nothing.
		await settle(h);
		assert.equal(calls.length, 0);
		// A compaction cancelled while in flight (Escape) also never restarts the work.
		const c = mount({ env });
		const cCalls = stubCompact(c, "pending");
		await armed(c);
		await beforeSettle(c, { context: { canContinue: true } });
		await settle(c);
		assert.equal(cCalls.length, 1);
		cCalls[0].onError?.(new Error("Compaction cancelled"));
		assert.equal(c.sent.length, 0, "no restart after the person cancelled the compaction");
		assert.match(c.notices.at(-1)?.message ?? "", /cancelled/i);
		// An AbortError (the abort signal behind a manual cancel) is treated as a cancel too.
		const a = mount({ env });
		const aCalls = stubCompact(a, "pending");
		await armed(a);
		await beforeSettle(a, { context: { canContinue: true } });
		await settle(a);
		const abortError = new Error("aborted");
		abortError.name = "AbortError";
		aCalls[0].onError?.(abortError);
		assert.equal(a.sent.length, 0, "AbortError never restarts the work");
		assert.match(a.notices.at(-1)?.message ?? "", /cancelled/i);
		// Not stuck: the in-flight flag cleared, so a new threshold crossing requests compaction again.
		c.setNow(60000);
		await armed(c);
		await settle(c);
		assert.equal(cCalls.length, 2);
	});

	test("the compaction error path keeps the session usable: notice, one continuation, retry later", async () => {
		const h = mount({ env });
		const calls = stubCompact(h, { error: new Error("summary model failed") });
		await armed(h);
		await beforeSettle(h, { context: { canContinue: true } });
		await settle(h);
		assert.equal(calls.length, 1);
		assert.equal(h.sent.length, 1, "open work continues once even when compaction failed");
		assert.match(h.notices.at(-1)?.message ?? "", /compaction failed \(summary model failed\)/i);
		// Not stuck: a later completed turn over the threshold can request compaction again.
		h.setNow(60000);
		await armed(h);
		await settle(h);
		assert.equal(calls.length, 2);
		// A synchronous throw from ctx.compact is handled the same way, never escaping the hook.
		const sync = mount({ env });
		const syncCalls = stubCompact(sync, { error: new Error("compact unavailable"), syncThrow: true });
		await armed(sync);
		await beforeSettle(sync, { context: { canContinue: true } });
		await settle(sync);
		assert.equal(syncCalls.length, 1);
		assert.equal(sync.sent.length, 1);
		assert.match(sync.notices.at(-1)?.message ?? "", /compact unavailable/);
		// With no open work, a failure is only reported: nothing is restarted.
		const none = mount({ env });
		const noneCalls = stubCompact(none, { error: new Error("nothing to compact") });
		await armed(none);
		await settle(none);
		assert.equal(noneCalls.length, 1);
		assert.equal(none.sent.length, 0);
	});
});

describe("context-loop-guard: active worker boundary compaction", () => {
	const workerEnv = { [ENV_FLAG]: "1", AGENT_SLUG: "boundary-worker" };
	const workerMount = (options: any = {}) => mount({ contextWindow: 1_000_000, ...options });

	/** A worker session with one summarized span (22k tool result) and its current kept turn. */
	async function projectionOf(h: Harness) {
		const helper = await import("../lib/compaction-boundary.ts");
		return helper.boundaryProjection(h.ctx);
	}

	function seedWorkerBranch(h: Harness) {
		h.branch.push(
			{
				type: "message",
				id: "u1",
				message: { role: "user", content: [{ type: "text", text: "TASK: finish the job" }] },
			},
			{
				type: "message",
				id: "a0",
				message: {
					role: "assistant",
					content: [
						{ type: "text", text: "reading" },
						{ type: "toolCall", id: "t0", name: "read", arguments: { path: "old.txt" } },
					],
				},
			},
			{
				type: "message",
				id: "r0",
				message: {
					role: "toolResult",
					toolCallId: "t0",
					content: [{ type: "text", text: "x".repeat(90000) }],
				},
			},
			{
				type: "message",
				id: "a1",
				message: {
					role: "assistant",
					content: [{ type: "toolCall", id: "t1", name: "read", arguments: { path: "new.txt" } }],
				},
			},
			{
				type: "message",
				id: "r1",
				message: { role: "toolResult", toolCallId: "t1", content: [{ type: "text", text: "recent result" }] },
			},
		);
	}

	function boundaryTurnEvent(overrides: Record<string, any> = {}) {
		return {
			entries: [],
			continue: false,
			outcome: "completed",
			messageEntryId: "a1",
			message: {
				role: "assistant",
				content: [{ type: "toolCall", id: "t1", name: "read", arguments: { path: "new.txt" } }],
			},
			toolResults: [{ role: "toolResult", toolCallId: "t1", content: [{ type: "text", text: "recent result" }] }],
			...overrides,
		};
	}

	function stubSummary(
		h: Harness,
		response: any = {
			stopReason: "stop",
			content: [{ type: "text", text: "S1: task and recent result kept" }],
		},
	): any[] {
		const calls: any[] = [];
		h.ctx.modelRegistry = {
			streamSimple(model: any, request: any, options: any) {
				calls.push({ model, request, options });
				if (response instanceof Error) throw response;
				return {
					result: async () => {
						if (response && typeof response.then === "function") return response;
						return response;
					},
				};
			},
		};
		return calls;
	}

	async function boundary(h: Harness, event: Record<string, any> = {}) {
		const results = await h.fake.emit("turn_end", boundaryTurnEvent(event), h.ctx);
		return results[0];
	}

	test("worker default 180000: 179999 does not trigger, exactly 180000 returns one draft", async () => {
		const low = workerMount({ env: workerEnv });
		seedWorkerBranch(low);
		const lowCalls = stubSummary(low);
		low.setTokens(179999);
		const none = await boundary(low);
		assert.equal(none, undefined, "179999 is below the worker threshold");
		assert.equal(lowCalls.length, 0, "no summary call below the threshold");

		const exact = workerMount({ env: workerEnv });
		seedWorkerBranch(exact);
		const calls = stubSummary(exact);
		exact.setTokens(180000);
		const result = await boundary(exact);
		assert.deepEqual(result, {
			entries: [
				{
					type: "compaction",
					summary: "S1: task and recent result kept",
					firstKeptEntryId: "a1",
				},
			],
		});
		assert.equal(calls.length, 1);
		assert.equal(calls[0].options.signal, exact.ctx.signal, "ctx.signal is passed to the summary call");
		// The summary request carries the older span, not the kept recent tool result.
		const text = calls[0].request.messages[0].content[0].text;
		assert.match(text, /old\.txt/);
		assert.doesNotMatch(text, /recent result/);
	});

	test("an explicit override (env or settings) replaces the worker default", async () => {
		const envOverride = workerMount({ env: { ...workerEnv, PI_CONTEXT_MAX_TOKENS: "50000" } });
		seedWorkerBranch(envOverride);
		const calls = stubSummary(envOverride);
		envOverride.setTokens(50000);
		assert.ok(await boundary(envOverride), "50000 triggers when the env override names it");
		assert.equal(calls.length, 1);

		const below = workerMount({ env: { ...workerEnv, PI_CONTEXT_MAX_TOKENS: "50000" } });
		seedWorkerBranch(below);
		stubSummary(below);
		below.setTokens(49999);
		assert.equal(await boundary(below), undefined);
	});

	test("only the worker role takes the boundary path; Boss and Overleg keep their own threshold and settle path", async () => {
		const bossEnv = { [ENV_FLAG]: "1", PI_CONTEXT_MAX_TOKENS: "40000" };
		const boss = workerMount({ env: bossEnv });
		seedWorkerBranch(boss);
		const bossCalls = stubSummary(boss);
		const fixedCalls = stubCompact(boss);
		boss.setTokens(43895);
		assert.equal(await boundary(boss), undefined, "Boss never returns a boundary draft");
		assert.equal(bossCalls.length, 0, "Boss makes no boundary summary call");
		await settle(boss);
		assert.equal(fixedCalls.length, 1, "Boss keeps the existing settle-time ctx.compact path");

		const overleg = workerMount({ env: { [ENV_FLAG]: "1", PI_CONTEXT_ROLE: "overleg" } });
		seedWorkerBranch(overleg);
		const overlegCalls = stubSummary(overleg);
		const overlegCompact = stubCompact(overleg);
		overleg.setTokens(17000);
		assert.equal(await boundary(overleg), undefined, "Overleg never returns a boundary draft");
		assert.equal(overlegCalls.length, 0);
		overleg.setTokens(16000);
		assert.equal(await boundary(overleg), undefined);
		await settle(overleg);
		assert.equal(overlegCompact.length, 1, "Overleg keeps its existing 16000 default threshold and settle path");

		// The 64000 acceptance value is the explicit Overleg override (overleg_max_context_tokens),
		// resolved through the existing settings contract without changing the default.
		assert.equal(DEFAULT_OVERLEG_MAX_CONTEXT, 16000, "the existing Overleg default is unchanged");
		const overlegPolicy = policyFor({
			env: {},
			role: OVERLEG_ROLE,
			global: { [OVERLEG_MAX_CONTEXT_KEY]: 64000 },
		});
		assert.equal(overlegPolicy.thresholdTokens, 64000);
		const overleg64 = workerMount({
			env: { [ENV_FLAG]: "1", PI_CONTEXT_ROLE: "overleg" },
			globalSettings: { [OVERLEG_MAX_CONTEXT_KEY]: 64000 },
		});
		seedWorkerBranch(overleg64);
		const overleg64Calls = stubSummary(overleg64);
		overleg64.setTokens(64000);
		assert.equal(await boundary(overleg64), undefined, "Overleg still never takes the worker boundary path");
		assert.equal(overleg64Calls.length, 0);
	});

	test("a completed turn after all tool results only: aborted, error, open tool call and an OM draft never trigger", async () => {
		for (const outcome of ["aborted", "error"]) {
			const h = workerMount({ env: workerEnv });
			seedWorkerBranch(h);
			const calls = stubSummary(h);
			h.setTokens(185000);
			assert.equal(await boundary(h, { outcome }), undefined, `${outcome} never triggers`);
			assert.equal(calls.length, 0);
		}
		const open = workerMount({ env: workerEnv });
		seedWorkerBranch(open);
		const openCalls = stubSummary(open);
		const openCompact = stubCompact(open);
		open.setTokens(185000);
		const event = boundaryTurnEvent({ toolResults: [] });
		assert.equal(await open.fake.emit("turn_end", event, open.ctx).then((r) => r[0]), undefined);
		assert.equal(openCalls.length, 0, "a tool call without its result is an open tool call");
		await beforeSettle(open, { context: { canContinue: true } });
		await settle(open);
		assert.equal(openCompact.length, 0, "the open tool call refusal does not arm the idle fallback");

		const om = workerMount({ env: workerEnv });
		seedWorkerBranch(om);
		const omCalls = stubSummary(om);
		om.setTokens(185000);
		const result = await om.fake.emit(
			"turn_end",
			boundaryTurnEvent({ entries: omTurnEnd([], "OM summary") }),
			om.ctx,
		);
		assert.equal(result[0], undefined, "an already-proposed compaction draft is left alone");
		assert.equal(omCalls.length, 0, "no second boundary summary call");
	});

	test("failed, aborted or invalid summaries commit no draft, leave the branch untouched and start no continuation", async () => {
		const cases: { name: string; response: any }[] = [
			{ name: "error stop", response: { stopReason: "error", content: [] } },
			{ name: "aborted stop", response: { stopReason: "aborted", content: [] } },
			{ name: "length stop", response: { stopReason: "length", content: [{ type: "text", text: "half" }] } },
			{ name: "tool call response", response: { stopReason: "stop", content: [{ type: "toolCall" }] } },
			{ name: "empty text", response: { stopReason: "stop", content: [{ type: "text", text: "  " }] } },
			{ name: "missing text", response: { stopReason: "stop", content: [{ type: "text" }] } },
			{ name: "null text", response: { stopReason: "stop", content: [{ type: "text", text: null }] } },
			{ name: "numeric text", response: { stopReason: "stop", content: [{ type: "text", text: 7 }] } },
			{ name: "object text", response: { stopReason: "stop", content: [{ type: "text", text: { a: 1 } }] } },
			{ name: "thrown error", response: new Error("provider down") },
		];
		for (const { name, response } of cases) {
			const h = workerMount({ env: workerEnv });
			seedWorkerBranch(h);
			const before = JSON.stringify(h.branch);
			stubSummary(h, response);
			const calls = stubCompact(h);
			h.setTokens(185000);
			assert.equal(await boundary(h), undefined, `${name}: no draft`);
			assert.equal(JSON.stringify(h.branch), before, `${name}: the branch is untouched`);
			assert.equal(h.sent.length, 0, `${name}: no continuation or triggerTurn message`);
			// The full open-work lifecycle after a failed boundary attempt: the idle settle path
			// neither requests a second compaction nor sends a continuation.
			await beforeSettle(h, { context: { canContinue: true } });
			await settle(h);
			assert.equal(calls.length, 0, `${name}: no idle compaction fallback after a failed boundary attempt`);
			assert.equal(h.sent.length, 0, `${name}: the settle path starts no continuation either`);
			assert.equal(JSON.stringify(h.branch), before, `${name}: still untouched after settle`);
		}

		// No model or registry: no draft, reported, nothing committed.
		const noModel = workerMount({ env: workerEnv });
		seedWorkerBranch(noModel);
		noModel.setTokens(185000);
		assert.equal(await boundary(noModel), undefined);
		assert.match(noModel.notices.at(-1)?.message ?? "", /boundary compaction skipped \(no-model\)/);

		// ctx.signal aborted after the await: no draft, quiet.
		const aborted = workerMount({ env: workerEnv });
		seedWorkerBranch(aborted);
		const controller = new AbortController();
		aborted.ctx.signal = controller.signal;
		stubSummary(aborted, {
			stopReason: "stop",
			content: [{ type: "text", text: "late summary" }],
			then: undefined,
		});
		const originalStream = aborted.ctx.modelRegistry.streamSimple;
		aborted.ctx.modelRegistry.streamSimple = (model: any, request: any, options: any) => {
			controller.abort();
			return originalStream(model, request, options);
		};
		aborted.setTokens(185000);
		const noticesBefore = aborted.notices.length;
		assert.equal(await boundary(aborted), undefined);
		assert.equal(aborted.notices.length, noticesBefore, "an abort is not reported as an error");
	});

	test("any branch change during the await (compaction, append, context_edit, branch switch) commits no draft", async () => {
		const mutations: { name: string; mutate: (h: Harness) => void }[] = [
			{ name: "compaction", mutate: (h) => h.commit("other compaction", 185000) },
			{
				name: "message append",
				mutate: (h) =>
					h.branch.push({
						type: "message",
						id: "appended",
						message: { role: "assistant", content: [{ type: "text", text: "new work" }] },
					}),
			},
			{
				name: "context_edit",
				mutate: (h) =>
					h.branch.push({
						type: "context_edit",
						id: "edit-1",
						targetId: "r0",
						replacement: null,
					}),
			},
			{
				name: "same-count branch switch",
				mutate: (h) => {
					h.commit("existing", 100000, 0);
					const before = h.branch.length;
					h.branch.splice(0, h.branch.length, ...h.branch.slice(0, before - 1), {
						type: "message",
						id: "other-branch-leaf",
						message: { role: "assistant", content: [{ type: "text", text: "other branch" }] },
					});
				},
			},
			{
				name: "same-length leaf swap",
				mutate: (h) => {
					h.branch[h.branch.length - 1] = {
						type: "message",
						id: "swapped-leaf",
						message: { role: "toolResult", toolCallId: "t1", content: [{ type: "text", text: "recent result" }] },
					};
				},
			},
			{
				name: "session switch",
				mutate: (h) => {
					h.ctx.sessionManager.getSessionId = () => "other-session";
				},
			},
		];
		for (const { name, mutate } of mutations) {
			const h = workerMount({ env: workerEnv });
			seedWorkerBranch(h);
			const calls = stubSummary(h);
			const originalResult = h.ctx.modelRegistry.streamSimple;
			let streamCalls = 0;
			h.ctx.modelRegistry.streamSimple = (model: any, request: any, options: any) => {
				streamCalls++;
				mutate(h);
				return originalResult(model, request, options);
			};
			const compactCalls = stubCompact(h);
			h.setTokens(185000);
			assert.equal(await boundary(h), undefined, `${name}: stale summary is not returned as a draft`);
			assert.equal(streamCalls, 1, `${name}: one summary attempt`);
			assert.equal(calls.length, 1);
			await beforeSettle(h, { context: { canContinue: true } });
			await settle(h);
			assert.equal(compactCalls.length, 0, `${name}: no idle compaction fallback`);
		}
	});

	test("changed summary input with the same cut and branch ids commits no draft", async () => {
		const h = workerMount({ env: workerEnv });
		seedWorkerBranch(h);
		const beforeEntries = await projectionOf(h);
		let projectionForCall = beforeEntries;
		h.ctx.sessionManager.buildSessionProjection = () => ({ entries: projectionForCall });
		const calls = stubSummary(h);
		const original = h.ctx.modelRegistry.streamSimple;
		h.ctx.modelRegistry.streamSimple = (model: any, request: any, options: any) => {
			projectionForCall = beforeEntries.map((e: any) =>
				e.sourceEntry?.id === "u1"
					? { ...e, messages: [{ role: "user", content: [{ type: "text", text: "CHANGED TASK TEXT" }] }] }
					: e,
			);
			return original(model, request, options);
		};
		const compactCalls = stubCompact(h);
		h.setTokens(185000);
		assert.equal(await boundary(h), undefined, "changed summary content at the same cut is refused");
		assert.equal(calls.length, 1, "one summary attempt");
		await beforeSettle(h, { context: { canContinue: true } });
		await settle(h);
		assert.equal(compactCalls.length, 0, "no idle fallback after refused changed content");
	});

	test("earlier context_edit proposals are planned from the canonical preview, or refused without idle fallback", async () => {
		const h = workerMount({ env: workerEnv });
		seedWorkerBranch(h);
		const calls = stubSummary(h);
		h.setTokens(185000);
		const preview = await projectionOf(h);
		const editedPreview = preview.map((e: any) =>
			e.sourceEntry?.id === "u1" ? { ...e, messages: [] } : e,
		);
		const proposal = { type: "context_edit", targetId: "u1", replacement: null };
		const event = boundaryTurnEvent({
			entries: [proposal],
			context: {
				contextEntries: editedPreview,
				contextMessages: [],
				llmMessages: [],
				pendingMessages: [],
				canContinue: false,
			},
		});
		const [draft] = await h.fake.emit("turn_end", event, h.ctx);
		assert.ok(draft, "a proposal with a canonical preview returns the proposal plus the boundary draft");
		assert.deepEqual(draft.entries[0], proposal, "the earlier proposal is kept in order");
		assert.equal(draft.entries[1].type, "compaction");
		assert.equal(draft.entries[1].firstKeptEntryId, "a1");
		const summaryPrompt = calls[0].request.messages[0].content[0].text;
		assert.doesNotMatch(summaryPrompt, /TASK: finish the job/, "the text removed by the proposed edit is not summarized");

		// Without a canonical preview a context-changing proposal is refused safely (no fallback).
		const refused = workerMount({ env: workerEnv });
		seedWorkerBranch(refused);
		const refusedCalls = stubSummary(refused);
		const refusedCompact = stubCompact(refused);
		refused.setTokens(185000);
		const refusedEvent = boundaryTurnEvent({
			entries: [proposal],
			context: {
				contextEntries: undefined as any,
				contextMessages: [],
				llmMessages: [],
				pendingMessages: [],
				canContinue: false,
			},
		});
		assert.equal((await refused.fake.emit("turn_end", refusedEvent, refused.ctx))[0], undefined);
		assert.equal(refusedCalls.length, 0, "no summary call without a preview");
		await beforeSettle(refused, { context: { canContinue: true } });
		await settle(refused);
		assert.equal(refusedCompact.length, 0, "a refused conflicting proposal does not arm the idle fallback");
		assert.equal(refused.sent.length, 0, "a refused conflicting proposal sends no continuation");

		// No context object at all: still refused safely without throwing.
		const noContext = workerMount({ env: workerEnv });
		seedWorkerBranch(noContext);
		const noContextCalls = stubSummary(noContext);
		const noContextCompact = stubCompact(noContext);
		noContext.setTokens(185000);
		assert.equal(
			(await noContext.fake.emit("turn_end", boundaryTurnEvent({ entries: [proposal] }), noContext.ctx))[0],
			undefined,
		);
		assert.equal(noContextCalls.length, 0);
		await settle(noContext);
		assert.equal(noContextCompact.length, 0);

		// A custom_message proposal also plans from the preview, not the unmodified branch.
		const customMessage = workerMount({ env: workerEnv });
		seedWorkerBranch(customMessage);
		const customCalls = stubSummary(customMessage);
		customMessage.setTokens(185000);
		const customPreview = await projectionOf(customMessage);
		const customEdited = customPreview.map((e: any) =>
			e.sourceEntry?.id === "u1" ? { ...e, messages: [] } : e,
		);
		const customProposal = { type: "custom_message", customType: "note", content: "hello", display: false };
		const customEvent = boundaryTurnEvent({
			entries: [customProposal],
			context: {
				contextEntries: customEdited,
				contextMessages: [],
				llmMessages: [],
				pendingMessages: [],
				canContinue: false,
			},
		});
		const [customDraft] = await customMessage.fake.emit("turn_end", customEvent, customMessage.ctx);
		assert.ok(customDraft);
		assert.deepEqual(customDraft.entries[0], customProposal);
		assert.doesNotMatch(customCalls[0].request.messages[0].content[0].text, /TASK: finish the job/);

		// Preview disappearing during the await is refused too.
		const vanished = workerMount({ env: workerEnv });
		seedWorkerBranch(vanished);
		const vanishedCalls = stubSummary(vanished);
		vanished.setTokens(185000);
		const vanishedPreview = await projectionOf(vanished);
		const vanishedEvent = boundaryTurnEvent({
			entries: [proposal],
			context: {
				contextEntries: vanishedPreview.map((e: any) => (e.sourceEntry?.id === "u1" ? { ...e, messages: [] } : e)),
				contextMessages: [],
				llmMessages: [],
				pendingMessages: [],
				canContinue: false,
			},
		});
		const vanishedOriginal = vanished.ctx.modelRegistry.streamSimple;
		vanished.ctx.modelRegistry.streamSimple = (model: any, request: any, options: any) => {
			vanishedEvent.context.contextEntries = undefined as any;
			return vanishedOriginal(model, request, options);
		};
		assert.equal((await vanished.fake.emit("turn_end", vanishedEvent, vanished.ctx))[0], undefined);
		assert.equal(vanishedCalls.length, 1);
	});

	test("planless turn after a boundary commit clears the same-run idle fallback while a pre-boundary planless turn still falls back once", async () => {
		const tiny = workerMount({ env: workerEnv });
		tiny.branch.push({ type: "message", id: "tiny-u", message: { role: "user", content: "tiny" } });
		const tinySummary = stubSummary(tiny);
		const tinyCompact = stubCompact(tiny);
		tiny.setTokens(185000);
		assert.equal(await boundary(tiny, { messageEntryId: "tiny-turn" }), undefined);
		assert.equal(tinySummary.length, 0);
		await beforeSettle(tiny, { context: { canContinue: true } });
		await settle(tiny);
		assert.equal(tinyCompact.length, 1, "pre-boundary planless turn keeps exactly one idle compaction");
		assert.equal(tiny.sent.length, 1, "pre-boundary planless turn keeps exactly one continuation");
		assert.equal(tiny.sent[0].message.customType, "context-loop-guard-continue");

		const h = workerMount({ env: workerEnv });
		seedWorkerBranch(h);
		const calls = stubSummary(h);
		h.setTokens(185000);
		const first = await boundary(h, { messageEntryId: "a1" });
		assert.equal(first?.entries?.length, 1, "first turn commits a boundary draft");
		h.branch.push({ type: "custom", id: "g-boundary", customType: CUSTOM_TYPE, data: h.appended.at(-1)?.data });
		h.branch.push({
			type: "compaction",
			id: "c-boundary",
			summary: first.entries[0].summary,
			firstKeptEntryId: first.entries[0].firstKeptEntryId,
			tokensBefore: 185000,
			timestamp: new Date(h.tick).toISOString(),
		});
		h.branch.push({ type: "message", id: "a2", message: { role: "assistant", content: [{ type: "text", text: "next answer" }] } });
		const compactCalls = stubCompact(h);
		h.setTokens(185000);
		assert.equal(
			await boundary(h, {
				messageEntryId: "a2",
				message: { role: "assistant", content: [{ type: "text", text: "next answer" }] },
				toolResults: [],
				toolResultEntryIds: [],
			}),
			undefined,
			"planless turn after the boundary commit returns no new draft",
		);
		assert.equal(calls.length, 1, "no second summary call on the planless turn after the boundary commit");
		// Drop the compaction entry after the refusal to expose whether pendingCompact stayed clear:
		// with the same compaction count as when armed, a stale true would let settle compact.
		const committedIndex = h.branch.findIndex((e: any) => e.id === "c-boundary");
		h.branch.splice(committedIndex, 1);
		await beforeSettle(h, { context: { canContinue: true } });
		await settle(h);
		assert.equal(compactCalls.length, 0, "same-run idle fallback is disarmed after the boundary commit");
		assert.equal(h.sent.length, 0, "no continuation in the same run after the boundary commit");
	});

	test("persisted boundary rows disarm the idle fallback strictly, stopping at an older compaction and matching every row field", async () => {
		const boundaryRow = (data: any = {}) => ({
			type: "custom",
			id: "g-boundary",
			customType: CUSTOM_TYPE,
			data: {
				origin: "turn_end-boundary",
				decision: "allow",
				firstKeptEntryId: "a1",
				...data,
			},
		});
		const compaction = (id = "c-boundary", firstKeptEntryId = "a1", summary = "S1") => ({
			type: "compaction",
			id,
			summary,
			firstKeptEntryId,
			tokensBefore: 185000,
			timestamp: new Date(0).toISOString(),
		});
		const after = { type: "message", id: "a2", message: { role: "assistant", content: [{ type: "text", text: "after" }] } };
		const runPlanless = async (label: string, branch: any[], expectFallback: boolean) => {
			const h = workerMount({ env: workerEnv });
			h.branch.push(...branch);
			const calls = stubSummary(h);
			const compactCalls = stubCompact(h);
			h.setTokens(185000);
			assert.equal(
				await boundary(h, {
					messageEntryId: "a2",
					message: after.message,
					toolResults: [],
					toolResultEntryIds: [],
				}),
				undefined,
				`${label}: planless turn returns no draft`,
			);
			assert.equal(calls.length, 0, `${label}: no summary call`);
			await beforeSettle(h, { context: { canContinue: true } });
			await settle(h);
			assert.equal(compactCalls.length, expectFallback ? 1 : 0, `${label}: idle fallback ${expectFallback ? "armed" : "disarmed"}`);
			assert.equal(h.sent.length, expectFallback ? 1 : 0, `${label}: continuation ${expectFallback ? "sent" : "not sent"}`);
		};
		// Good row at index 0 (tests loop including i=0), with an undefined entry before the
		// compaction so optional chaining is required while scanning for the latest compaction.
		await runPlanless("persisted boundary allow", [boundaryRow(), undefined as any, compaction(), after], false);
		// Bad rows never count as boundary allow rows.
		await runPlanless("wrong customType", [{ ...boundaryRow(), customType: "other" }, compaction(), after], true);
		await runPlanless("wrong origin", [boundaryRow({ origin: "turn_end" }), compaction(), after], true);
		await runPlanless("deferred decision", [boundaryRow({ decision: "defer" }), compaction(), after], true);
		await runPlanless("wrong firstKeptEntryId", [boundaryRow({ firstKeptEntryId: "other" }), compaction(), after], true);
		await runPlanless("missing data", [{ type: "custom", id: "g-boundary", customType: CUSTOM_TYPE, data: undefined }, compaction(), after], true);
		await runPlanless("non-custom row", [{ ...boundaryRow(), type: "message" }, compaction(), after], true);
		// A boundary row before an OLDER compaction does not mark a later non-boundary compaction.
		await runPlanless("older boundary row", [boundaryRow(), compaction("c-old", "a1", "old"), compaction("c-new", "a1", "new"), after], true);
		// No compaction at all cannot be a boundary compaction (even when a later non-compaction
		// entry happens to carry a matching firstKeptEntryId field).
		await runPlanless("no compaction", [boundaryRow(), { ...after, firstKeptEntryId: "a1" }], true);
	});

	test("one in-flight boundary compaction per session, and a committed boundary draft stops the idle path", async () => {
		const h = workerMount({ env: workerEnv });
		seedWorkerBranch(h);
		let release: (() => void) | undefined;
		const calls: any[] = [];
		h.ctx.modelRegistry = {
			streamSimple(model: any) {
				calls.push(model);
				return {
					result: () =>
						new Promise((resolve) => {
							release = () => resolve({ stopReason: "stop", content: [{ type: "text", text: "S1" }] });
						}),
				};
			},
		};
		h.setTokens(185000);
		const first = h.fake.emit("turn_end", boundaryTurnEvent(), h.ctx);
		const second = h.fake.emit("turn_end", boundaryTurnEvent(), h.ctx);
		await new Promise((resolve) => setTimeout(resolve, 0));
		assert.equal(calls.length, 1, "the concurrent duplicate trigger starts no second summary");
		assert.equal((await second)[0], undefined);
		release?.();
		const result = await first;
		assert.deepEqual(result[0], {
			entries: [{ type: "compaction", summary: "S1", firstKeptEntryId: "a1" }],
		});
		// Pi commits the draft after the handler returns; the settle path must not compact again.
		h.commit("S1", 185000, h.tick);
		const compactCalls = stubCompact(h);
		await settle(h);
		assert.equal(compactCalls.length, 0, "no second compaction from the idle path after a committed boundary draft");
		assert.equal(calls.length, 1, "no second summary call");
		// A branch that already ends in a compaction entry never triggers a duplicate boundary draft.
		const ended = workerMount({ env: workerEnv });
		seedWorkerBranch(ended);
		ended.commit("previous", 185000, 0);
		const endedCalls = stubSummary(ended);
		ended.setTokens(185000);
		assert.equal(await boundary(ended), undefined);
		assert.equal(endedCalls.length, 0);

		// A restarted guard (fresh in-memory state) sees the committed compaction in the branch.
		const restarted = workerMount({ env: workerEnv });
		seedWorkerBranch(restarted);
		restarted.commit("S1", 185000, 0);
		const restartCalls = stubSummary(restarted);
		restarted.setTokens(185000);
		assert.equal(await boundary(restarted), undefined);
		assert.equal(restartCalls.length, 0);
	});

	test("worker boundary requires strict outcome completed; a missing outcome keeps only the existing settle compatibility", async () => {
		const h = workerMount({ env: workerEnv });
		seedWorkerBranch(h);
		const calls = stubSummary(h);
		const compactCalls = stubCompact(h);
		h.setTokens(185000);
		const eventWithoutOutcome = boundaryTurnEvent();
		delete (eventWithoutOutcome as any).outcome;
		assert.equal((await h.fake.emit("turn_end", eventWithoutOutcome, h.ctx))[0], undefined, "no boundary draft without outcome");
		assert.equal(calls.length, 0, "no boundary summary attempt without outcome");
		await settle(h);
		assert.equal(compactCalls.length, 1, "existing settle compatibility for a legacy event is unchanged");
	});

	test("sequential duplicate before commit and duplicate after commit/restart start no second summary or compaction", async () => {
		const h = workerMount({ env: workerEnv });
		seedWorkerBranch(h);
		const calls = stubSummary(h);
		h.setTokens(185000);
		const first = (await h.fake.emit("turn_end", boundaryTurnEvent(), h.ctx))[0];
		assert.equal(first?.entries?.length, 1, "first trigger returns one draft");
		const second = (await h.fake.emit("turn_end", boundaryTurnEvent(), h.ctx))[0];
		assert.equal(second, undefined, "sequential duplicate before commit returns no draft");
		assert.equal(calls.length, 1, "sequential duplicate before commit starts no second summary");
		const compactCalls = stubCompact(h);
		// Pi commits the draft after the handler returns (the guard already recorded the turn).
		h.branch.push({
			type: "custom",
			id: "g-boundary",
			customType: CUSTOM_TYPE,
			data: h.appended.at(-1)?.data,
		});
		h.branch.push({
			type: "compaction",
			id: "c-boundary",
			summary: first.entries[0].summary,
			firstKeptEntryId: first.entries[0].firstKeptEntryId,
			tokensBefore: 185000,
			timestamp: new Date(h.tick).toISOString(),
		});
		await beforeSettle(h, { context: { canContinue: true } });
		await settle(h);
		assert.equal(compactCalls.length, 0, "no idle compaction after the duplicate commit");
		assert.equal(h.sent.length, 0, "no continuation after the duplicate commit");
		// Restart: fresh in-memory state over the same persisted branch.
		const restarted = workerMount({ env: workerEnv });
		for (const row of h.branch) restarted.branch.push(row);
		const restartCalls = stubSummary(restarted);
		const restartCompact = stubCompact(restarted);
		restarted.setTokens(185000);
		assert.equal(await boundary(restarted, { messageEntryId: "a1" }), undefined, "restart duplicate returns no draft");
		assert.equal(restartCalls.length, 0);
		await beforeSettle(restarted, { context: { canContinue: true } });
		await settle(restarted);
		assert.equal(restartCompact.length, 0);
		assert.equal(restarted.sent.length, 0);
	});

	test("near-miss persisted rows, missing turn ids, in-flight turns, moved cuts and non-string branch entries are handled", async () => {
		// Near-miss custom rows in the branch never dedup the real turn.
		const nearMiss = workerMount({ env: workerEnv });
		seedWorkerBranch(nearMiss);
		nearMiss.branch.push(
			{ type: "custom", id: "g1", customType: "other", data: { origin: "turn_end-boundary", turnEntryId: "a1" } },
			{ type: "custom", id: "g2", customType: CUSTOM_TYPE, data: { origin: "other", turnEntryId: "a1" } },
			{ type: "custom", id: "g3", customType: CUSTOM_TYPE, data: { origin: "turn_end-boundary", turnEntryId: "other" } },
			{ type: "custom", id: "g4", customType: CUSTOM_TYPE },
			{ type: "custom", id: "g5", customType: CUSTOM_TYPE, data: { origin: "turn_end-boundary" } },
			{ type: "custom", id: "g6", customType: CUSTOM_TYPE, data: { origin: "turn_end-boundary", turnEntryId: null } },
			undefined as any,
		);
		const nearMissCalls = stubSummary(nearMiss);
		nearMiss.setTokens(185000);
		assert.ok(await boundary(nearMiss, { messageEntryId: "a1" }), "near-miss rows do not count as a processed turn");
		assert.equal(nearMissCalls.length, 1);
		// A missing turn id never matches the g6 null row.
		const nearMissNoId = workerMount({ env: workerEnv });
		seedWorkerBranch(nearMissNoId);
		nearMissNoId.branch.push(
			{ type: "custom", id: "g6", customType: CUSTOM_TYPE, data: { origin: "turn_end-boundary", turnEntryId: null } },
		);
		const noIdCalls = stubSummary(nearMissNoId);
		nearMissNoId.setTokens(185000);
		assert.ok(await boundary(nearMissNoId, { messageEntryId: undefined }), "missing turn id does not match a null persisted row");
		assert.equal(noIdCalls.length, 1);

		// Missing or empty messageEntryId: no dedup identity, each completed turn may attempt once.
		for (const id of ["", undefined]) {
			const h = workerMount({ env: workerEnv });
			seedWorkerBranch(h);
			const calls = stubSummary(h);
			h.setTokens(185000);
			const event = boundaryTurnEvent(id === undefined ? { messageEntryId: undefined } : { messageEntryId: id });
			assert.ok(await h.fake.emit("turn_end", event, h.ctx).then((r) => r[0]), `id=${String(id)} first attempt returns a draft`);
			assert.ok(await h.fake.emit("turn_end", event, h.ctx).then((r) => r[0]), `id=${String(id)} second attempt is not deduplicated`);
			assert.equal(calls.length, 2);
		}

		// A concurrent turn event with a different assistant entry is blocked by the in-flight flag.
		const inFlight = workerMount({ env: workerEnv });
		seedWorkerBranch(inFlight);
		let release: (() => void) | undefined;
		const inFlightCalls: any[] = [];
		inFlight.ctx.modelRegistry = {
			streamSimple(model: any) {
				inFlightCalls.push(model);
				return {
					result: () =>
						new Promise((resolve) => {
							release = () => resolve({ stopReason: "stop", content: [{ type: "text", text: "S1" }] });
						}),
				};
			},
		};
		const inFlightCompact = stubCompact(inFlight);
		inFlight.setTokens(185000);
		const first = inFlight.fake.emit("turn_end", boundaryTurnEvent({ messageEntryId: "a1" }), inFlight.ctx);
		await new Promise((resolve) => setTimeout(resolve, 0));
		const other = await inFlight.fake.emit("turn_end", boundaryTurnEvent({ messageEntryId: "a-other" }), inFlight.ctx);
		assert.equal(other[0], undefined, "a second turn while one summary is in flight gets no draft");
		assert.equal(inFlightCalls.length, 1, "a second turn while one summary is in flight starts no summary");
		await beforeSettle(inFlight, { context: { canContinue: true } });
		await settle(inFlight);
		assert.equal(inFlightCompact.length, 0, "the in-flight refusal does not arm the idle fallback");
		release?.();
		assert.ok((await first)[0], "the first turn still returns its draft");
		assert.equal(inFlightCalls.length, 1);

		// Branch identity stays comparable across entries without an id/type, and a changed branch
		// with a moved cut is refused.
		const moved = workerMount({ env: workerEnv });
		seedWorkerBranch(moved);
		const movedCalls = stubSummary(moved);
		const original = moved.ctx.modelRegistry.streamSimple;
		const beforeEntries = await projectionOf(moved);
		let projectionForCall = beforeEntries;
		moved.ctx.sessionManager.buildSessionProjection = () => ({ entries: projectionForCall });
		moved.ctx.modelRegistry.streamSimple = (model: any, request: any, options: any) => {
			// Same branch ids/types, different projected cut: shrink the big tool result so the
			// plan is still valid but firstKeptEntryId moves from a1 to u1.
			projectionForCall = beforeEntries.map((e: any) => {
				if (e.sourceEntry?.id === "r0") {
					return { ...e, messages: [{ role: "toolResult", toolCallId: "t0", content: [{ type: "text", text: "small" }] }] };
				}
				if (e.sourceEntry?.id === "a0") {
					return { ...e, messages: [{ role: "assistant", content: [{ type: "text", text: "x".repeat(90000) }] }] };
				}
				return e;
			});
			return original(model, request, options);
		};
		moved.setTokens(185000);
		assert.equal(await boundary(moved), undefined, "a moved cut after the await commits no draft");
		assert.equal(movedCalls.length, 1);

		const oddBranch = workerMount({ env: workerEnv });
		seedWorkerBranch(oddBranch);
		const oddProjection = await projectionOf(oddBranch);
		oddBranch.ctx.sessionManager.buildSessionProjection = () => ({ entries: oddProjection });
		const oddCalls = stubSummary(oddBranch);
		const oddOriginal = oddBranch.ctx.modelRegistry.streamSimple;
		oddBranch.ctx.modelRegistry.streamSimple = (model: any, request: any, options: any) => {
			oddBranch.branch.push(undefined as any);
			return oddOriginal(model, request, options);
		};
		oddBranch.setTokens(185000);
		assert.equal(await boundary(oddBranch), undefined, "a branch with a malformed entry changed during await is refused");
		assert.equal(oddCalls.length, 1);

		// Fresh session state starts with no remembered boundary turns.
		const freshStore = createSessionStore();
		const freshState = getSessionState(freshStore, "fresh-session");
		assert.deepEqual(freshState.boundaryTurns, []);
	});

	test("boundary dedup caps at 16, clears idle arming on every refusal, and accepts an undefined event", async () => {
		// Seventeen distinct turns are remembered; the oldest falls off the 16-entry cap.
		const capped = workerMount({ env: workerEnv });
		seedWorkerBranch(capped);
		const cappedCalls = stubSummary(capped);
		capped.setTokens(185000);
		for (let i = 0; i < 17; i++) {
			assert.ok(
				await capped.fake.emit("turn_end", boundaryTurnEvent({ messageEntryId: `turn-${i}` }), capped.ctx).then((r) => r[0]),
				`turn ${i} returns a draft`,
			);
		}
		assert.equal(cappedCalls.length, 17);
		assert.equal(
			await capped.fake.emit("turn_end", boundaryTurnEvent({ messageEntryId: "turn-1" }), capped.ctx).then((r) => r[0]),
			undefined,
			"turn-1 is still remembered after 17 pushes",
		);
		assert.equal(cappedCalls.length, 17);
		assert.ok(
			await capped.fake.emit("turn_end", boundaryTurnEvent({ messageEntryId: "turn-0" }), capped.ctx).then((r) => r[0]),
			"turn-0 fell off the 16-entry cap and may be attempted again",
		);
		assert.equal(cappedCalls.length, 18);

		// An undefined turn_end event falls back without throwing, keeping settle compatibility.
		const undef = workerMount({ env: workerEnv });
		seedWorkerBranch(undef);
		const undefSummary = stubSummary(undef);
		const undefCompact = stubCompact(undef);
		undef.setTokens(185000);
		assert.equal(await undef.fake.emit("turn_end", undefined as any, undef.ctx).then((r) => r[0]), undefined);
		assert.equal(undefSummary.length, 0);
		await settle(undef);
		assert.equal(undefCompact.length, 1, "legacy settle compatibility remains for an event without outcome");

		// Pre-armed idle request (matching compactionsAtArm) is cleared by a branch that ends in a
		// compaction entry: no idle compaction fires afterwards.
		const prearmed = workerMount({ env: workerEnv });
		prearmed.branch.push(
			{ type: "compaction", id: "c0", summary: "prior", firstKeptEntryId: "e9", tokensBefore: 1000 },
			{ type: "message", id: "uT", message: { role: "user", content: "tiny" } },
		);
		const prearmedSummary = stubSummary(prearmed);
		const prearmedCompact = stubCompact(prearmed);
		prearmed.setTokens(185000);
		assert.equal(await boundary(prearmed, { messageEntryId: "planless" }), undefined);
		assert.equal(prearmedSummary.length, 0, "plan-less turn falls through to the existing arm");
		prearmed.branch.splice(1, 1); // now [compaction]: committed count matches compactionsAtArm
		assert.equal(await boundary(prearmed, { messageEntryId: "after-branch-end" }), undefined);
		await settle(prearmed);
		assert.equal(prearmedCompact.length, 0, "branch ending in compaction clears the armed idle request");

		// In-flight refusal of a second event clears pendingCompact; when the first attempt fails,
		// the settle path still does not compact.
		const inFlightFail = workerMount({ env: workerEnv });
		seedWorkerBranch(inFlightFail);
		let release: (() => void) | undefined;
		const inFlightFailCalls: any[] = [];
		inFlightFail.ctx.modelRegistry = {
			streamSimple(model: any) {
				inFlightFailCalls.push(model);
				return {
					result: () =>
						new Promise((resolve) => {
							release = () => resolve({ stopReason: "error", content: [] });
						}),
				};
			},
		};
		const inFlightFailCompact = stubCompact(inFlightFail);
		inFlightFail.setTokens(185000);
		const pending = inFlightFail.fake.emit("turn_end", boundaryTurnEvent({ messageEntryId: "first-fail" }), inFlightFail.ctx);
		await new Promise((resolve) => setTimeout(resolve, 0));
		assert.equal(
			await inFlightFail.fake.emit("turn_end", boundaryTurnEvent({ messageEntryId: "second-while-busy" }), inFlightFail.ctx).then((r) => r[0]),
			undefined,
		);
		release?.();
		await pending;
		await beforeSettle(inFlightFail, { context: { canContinue: true } });
		await settle(inFlightFail);
		assert.equal(inFlightFailCompact.length, 0, "the in-flight refusal leaves no armed idle fallback after a failed attempt");
		assert.equal(inFlightFailCalls.length, 1);
	});

	test("a missing turn id never consumes the 16-entry dedup cap", async () => {
		const h = workerMount({ env: workerEnv });
		seedWorkerBranch(h);
		const calls = stubSummary(h);
		h.setTokens(185000);
		for (let i = 0; i < 16; i++) {
			assert.ok(await h.fake.emit("turn_end", boundaryTurnEvent({ messageEntryId: `cap-${i}` }), h.ctx).then((r) => r[0]));
		}
		assert.equal(calls.length, 16);
		// A missing-id event has no dedup identity and must not push the oldest real turn out.
		assert.ok(await h.fake.emit("turn_end", boundaryTurnEvent({ messageEntryId: undefined }), h.ctx).then((r) => r[0]));
		assert.equal(calls.length, 17);
		assert.equal(
			await h.fake.emit("turn_end", boundaryTurnEvent({ messageEntryId: "cap-0" }), h.ctx).then((r) => r[0]),
			undefined,
			"cap-0 is still remembered after a missing-id turn",
		);
		assert.equal(calls.length, 17);
	});

	test("a summary request larger than the model context window is refused without draft, compaction or continuation", async () => {
		const smallWindow = workerMount({ env: workerEnv, contextWindow: 400 });
		seedWorkerBranch(smallWindow);
		const calls = stubSummary(smallWindow);
		const compactCalls = stubCompact(smallWindow);
		smallWindow.setTokens(185000);
		assert.equal(await boundary(smallWindow), undefined, "oversized summary request commits no draft");
		assert.equal(calls.length, 0, "the model is not called for a request that cannot fit");
		assert.match(smallWindow.notices.at(-1)?.message ?? "", /boundary compaction skipped \(too-large\)/);
		await beforeSettle(smallWindow, { context: { canContinue: true } });
		await settle(smallWindow);
		assert.equal(compactCalls.length, 0, "no idle compaction fallback after a refused oversized request");
		assert.equal(smallWindow.sent.length, 0, "no continuation after a refused oversized request");

		// A model without a usable contextWindow is refused the same way.
		const noWindow = workerMount({ env: workerEnv, contextWindow: null });
		seedWorkerBranch(noWindow);
		const noWindowCalls = stubSummary(noWindow);
		noWindow.setTokens(185000);
		assert.equal(await boundary(noWindow), undefined);
		assert.equal(noWindowCalls.length, 0);
	});

	test("allToolResultsPresent requires a result for every tool call of the turn", () => {
		// No content or no tool calls: nothing open.
		assert.equal(allToolResultsPresent(undefined), true);
		assert.equal(allToolResultsPresent({}), true);
		assert.equal(allToolResultsPresent({ message: { content: "text" } }), true);
		assert.equal(allToolResultsPresent({ message: { content: [{ type: "text", text: "hi" }] } }), true);
		// A tool call is open until its id shows up in toolResults.
		const call = { role: "assistant", content: [{ type: "toolCall", id: "t1" }] };
		assert.equal(allToolResultsPresent({ message: call }), false, "no toolResults at all");
		assert.equal(allToolResultsPresent({ message: call, toolResults: [{ toolCallId: "other" }] }), false);
		assert.equal(allToolResultsPresent({ message: call, toolResults: [{}] }), false);
		// A call without an id and without toolResults is still an open call; empty and missing ids
		// never match.
		assert.equal(allToolResultsPresent({ message: { content: [{ type: "toolCall" }] } }), false);
		assert.equal(allToolResultsPresent({ message: { content: [{ type: "toolCall", id: "" }] }, toolResults: [{ toolCallId: "" }] }), false);
		assert.equal(allToolResultsPresent({ message: { content: [null, { type: "toolCall", id: "t1" }] }, toolResults: [{ toolCallId: "t1" }] }), true, "non-tool blocks are ignored");
		assert.equal(allToolResultsPresent({ message: call, toolResults: [{ toolCallId: "t1" }] }), true);
		assert.equal(allToolResultsPresent({ message: call, toolResults: [{ toolCallId: "t1" }, { toolCallId: "t1" }] }), false, "extra/duplicate result");
		assert.equal(allToolResultsPresent({ message: { content: [{ type: "text", text: "hi" }] }, toolResults: [{ toolCallId: "t1" }] }), false, "result without a call");
		assert.equal(allToolResultsPresent({ message: { content: [{ type: "text", text: "hi" }] }, toolResults: [] }), true);
		assert.equal(
			allToolResultsPresent({ message: { content: [{ type: "toolCall", id: "t1" }, { type: "toolCall", id: "t1" }] }, toolResults: [{ toolCallId: "t1" }, { toolCallId: "t1" }] }),
			false,
			"duplicate call ids are refused",
		);
		assert.equal(
			allToolResultsPresent({ message: { content: [{ type: "toolCall", id: "" }, { type: "toolCall", id: "a" }] }, toolResults: [{ toolCallId: "" }, { toolCallId: "a" }] }),
			false,
			"mixed valid and empty call ids are refused",
		);
		// Two calls: every one needs its own unique, string-typed result.
		const twoCalls = { role: "assistant", content: [{ type: "toolCall", id: "a" }, { type: "toolCall", id: "b" }] };
		assert.equal(allToolResultsPresent({ message: twoCalls, toolResults: [{ toolCallId: "a" }] }), false);
		assert.equal(
			allToolResultsPresent({ message: twoCalls, toolResults: [{ toolCallId: "a" }, { toolCallId: "a" }] }),
			false,
			"one result cannot cover both calls",
		);
		assert.equal(
			allToolResultsPresent({ message: twoCalls, toolResults: [{ toolCallId: "a" }, { toolCallId: "b" }] }),
			true,
		);
		assert.equal(
			allToolResultsPresent({ message: twoCalls, toolResults: [{ toolCallId: "b" }, { toolCallId: "a" }] }),
			true,
			"order does not matter",
		);
		assert.equal(
			allToolResultsPresent({ message: twoCalls, toolResults: [{ toolCallId: "a" }, { toolCallId: "c" }] }),
			false,
			"unmatched result ids are refused",
		);
		assert.equal(
			allToolResultsPresent({ message: twoCalls, toolResults: [{ toolCallId: "a" }, { toolCallId: "" }] }),
			false,
			"an empty result id is refused",
		);
		assert.equal(
			allToolResultsPresent({ message: twoCalls, toolResults: [{ toolCallId: "a" }, { toolCallId: 42 }] }),
			false,
			"a numeric result id is refused",
		);
		assert.equal(
			allToolResultsPresent({ message: twoCalls, toolResults: [{ toolCallId: "a" }, null] }),
			false,
			"a null result is refused",
		);
		assert.equal(
			allToolResultsPresent({ message: { content: [{ type: "toolCall", id: "a" }] }, toolResults: [{ toolCallId: "a" }, { toolCallId: "b" }] }),
			false,
			"an extra distinct result is refused",
		);
		assert.equal(
			allToolResultsPresent({ message: { content: [{ type: "toolCall" }, { type: "toolCall", id: "a" }] }, toolResults: [{ toolCallId: "x" }, { toolCallId: "a" }] }),
			false,
			"a missing call id is refused even with a matching result count",
		);
		assert.equal(
			allToolResultsPresent({ message: { content: [{ type: "toolCall", id: 42 }] }, toolResults: [{ toolCallId: "x" }] }),
			false,
			"a numeric call id is refused",
		);
		assert.equal(
			allToolResultsPresent({ message: { content: [{ type: "toolCall", id: "a" }, { type: "toolCall", id: "a" }] }, toolResults: [{ toolCallId: "a" }, { toolCallId: "b" }] }),
			false,
			"duplicate call ids are refused even with distinct results",
		);
	});

	test("tokens null, missing entries, null proposals and a plan-less turn stay quiet", async () => {
		// Unknown token pressure: no boundary attempt and no summary call.
		const unknown = workerMount({ env: workerEnv });
		seedWorkerBranch(unknown);
		const unknownCalls = stubSummary(unknown);
		unknown.setTokens(null);
		assert.equal(await boundary(unknown), undefined);
		assert.equal(unknownCalls.length, 0);

		// No `entries` property at all: proposals default to an empty list.
		const noEntries = workerMount({ env: workerEnv });
		seedWorkerBranch(noEntries);
		stubSummary(noEntries);
		noEntries.setTokens(185000);
		const eventWithoutEntries = boundaryTurnEvent();
		delete (eventWithoutEntries as any).entries;
		const result = (await noEntries.fake.emit("turn_end", eventWithoutEntries, noEntries.ctx))[0];
		assert.deepEqual(result, {
			entries: [{ type: "compaction", summary: "S1: task and recent result kept", firstKeptEntryId: "a1" }],
		});

		// A null proposal in event.entries is kept and not mistaken for a compaction draft.
		const nullProposal = workerMount({ env: workerEnv });
		seedWorkerBranch(nullProposal);
		stubSummary(nullProposal);
		nullProposal.setTokens(185000);
		const withNull = (await nullProposal.fake.emit("turn_end", boundaryTurnEvent({ entries: [null] }), nullProposal.ctx))[0];
		assert.equal(withNull.entries.length, 2);
		assert.equal(withNull.entries[0], null);
		assert.equal(withNull.entries[1].type, "compaction");

		// A branch whose projection has no plan (short session): nothing attempted, no summary call.
		const noPlan = workerMount({ env: workerEnv });
		noPlan.branch.push({
			type: "message",
			id: "u1",
			message: { role: "user", content: [{ type: "text", text: "tiny" }] },
		});
		const noPlanCalls = stubSummary(noPlan);
		noPlan.setTokens(185000);
		assert.equal(await boundary(noPlan), undefined);
		assert.equal(noPlanCalls.length, 0);
	});

	test("a branch already ending in a compaction entry never plans a second draft for the same span", async () => {
		const h = workerMount({ env: workerEnv });
		seedWorkerBranch(h);
		// A real kept tail behind a trailing compaction entry (the projection has a usable cut).
		h.branch.push({ type: "compaction", id: "c1", summary: "prev", firstKeptEntryId: "u1", tokensBefore: 1 });
		const calls = stubSummary(h);
		h.setTokens(185000);
		assert.equal(await boundary(h), undefined);
		assert.equal(calls.length, 0, "no summary call on a branch that just compacted");
	});

	test("a failed summary reports the reason and suppresses idle fallback; the allow and defer rows are recorded", async () => {
		const failed = workerMount({ env: workerEnv });
		seedWorkerBranch(failed);
		stubSummary(failed, new Error("provider down"));
		const failedCompact = stubCompact(failed);
		failed.setTokens(185000);
		assert.equal(await boundary(failed), undefined);
		assert.deepEqual(failed.notices.at(-1), {
			message:
				"context-loop-guard: boundary compaction skipped (error: provider down) — the next completed turn over the threshold retries",
			level: "warning",
		});
		await beforeSettle(failed, { context: { canContinue: true } });
		await settle(failed);
		assert.equal(failedCompact.length, 0, "open work does not trigger a second compaction after a failed boundary summary");
		assert.equal(failed.sent.length, 0, "open work does not trigger a continuation after a failed boundary summary");

		const allowed = workerMount({ env: workerEnv });
		seedWorkerBranch(allowed);
		stubSummary(allowed);
		allowed.setTokens(185000);
		const result = await boundary(allowed);
		assert.equal(result.entries.length, 1);
		const allowRow = allowed.appended.at(-1)?.data;
		assert.equal(allowRow.origin, "turn_end-boundary");
		assert.equal(allowRow.decision, "allow");
		assert.equal(allowRow.firstKeptEntryId, "a1");
		assert.equal("same" in allowRow, false);
		assert.equal("cooldownUntilMs" in allowRow, false);
		await allowed.fake.commands.get(COMMAND_NAME).handler("status", allowed.ctx);
		assert.match(allowed.notices.at(-1)?.message ?? "", /allowed 1, deferred 0/);

		// Allow row persists the processed turn identity for restart deduplication.
		assert.equal(allowRow.turnEntryId, "a1");
		const customRow = { type: "custom", id: "g1", customType: CUSTOM_TYPE, data: allowRow };

		// Duplicate/restart after commit: the branch contains the persisted boundary decision for
		// this turn; a fresh guard (no in-memory state) must neither re-summarize nor arm the idle
		// settle path.
		const restarted = workerMount({ env: workerEnv });
		seedWorkerBranch(restarted);
		restarted.branch.push(customRow, {
			type: "message",
			id: "later",
			message: { role: "assistant", content: [{ type: "text", text: "already handled" }] },
		});
		const restartCalls = stubSummary(restarted);
		const restartCompact = stubCompact(restarted);
		restarted.setTokens(185000);
		assert.equal(await boundary(restarted), undefined, "a restarted guard skips the already-processed turn");
		assert.equal(restartCalls.length, 0, "no second summary call after restart");
		await beforeSettle(restarted, { context: { canContinue: true } });
		await settle(restarted);
		assert.equal(restartCompact.length, 0, "the idle settle path stays disarmed for the processed turn");
		assert.equal(restarted.sent.length, 0, "no continuation after restart duplicate");

		// A branch that already ends in a compaction entry likewise never arms the idle path.
		const ended = workerMount({ env: workerEnv });
		seedWorkerBranch(ended);
		ended.commit("S1", 185000, 0);
		const endedCalls = stubSummary(ended);
		const endedCompact = stubCompact(ended);
		ended.setTokens(185000);
		assert.equal(await boundary(ended), undefined, "a branch ending in a compaction plans nothing");
		await settle(ended);
		assert.equal(endedCalls.length, 0);
		assert.equal(endedCompact.length, 0, "a committed boundary compaction stops the idle path");

		// Plan-less turn (no cut point: tiny session) keeps the existing settle fallback.
		const tiny = workerMount({ env: workerEnv });
		tiny.branch.push({ type: "message", id: "tiny-u", message: { role: "user", content: "tiny" } });
		const tinySummary = stubSummary(tiny);
		const tinyCompact = stubCompact(tiny);
		tiny.setTokens(185000);
		assert.equal(await boundary(tiny), undefined);
		assert.equal(tinySummary.length, 0);
		await settle(tiny);
		assert.equal(tinyCompact.length, 1, "no boundary plan available keeps the existing idle fallback");
	});

	test("a deferred identical summary announce names the summary hash and records the defer row", async () => {
		const h = workerMount({ env: workerEnv, now: 1000 });
		seedWorkerBranch(h);
		h.commit("S1: task and recent result kept", 185000, 1000);
		// New work after the committed compaction, with a 22k tool result before the current turn.
		h.branch.push(
			{ type: "message", id: "u2", message: { role: "user", content: [{ type: "text", text: "next task" }] } },
			{ type: "message", id: "a2", message: { role: "assistant", content: [{ type: "text", text: "reading" }] } },
			{
				type: "message",
				id: "r2",
				message: { role: "toolResult", toolCallId: "t2", content: [{ type: "text", text: "y".repeat(90000) }] },
			},
			{
				type: "message",
				id: "a3",
				message: { role: "assistant", content: [{ type: "toolCall", id: "t3", name: "read", arguments: { path: "next.txt" } }] },
			},
			{ type: "message", id: "r3", message: { role: "toolResult", toolCallId: "t3", content: [{ type: "text", text: "ok" }] } },
		);
		const calls = stubSummary(h, {
			stopReason: "stop",
			content: [{ type: "text", text: "S1: task and recent result kept" }],
		});
		h.setTokens(185000);
		const event = boundaryTurnEvent({
			messageEntryId: "a3",
			message: { role: "assistant", content: [{ type: "toolCall", id: "t3", name: "read", arguments: { path: "next.txt" } }] },
			toolResults: [{ role: "toolResult", toolCallId: "t3", content: [{ type: "text", text: "ok" }] }],
		});
		const result = (await h.fake.emit("turn_end", event, h.ctx))[0];
		assert.equal(calls.length, 1, "the summary was generated once");
		assert.equal(result, undefined, "a futile identical boundary summary is not returned as a draft");
		assert.match(h.notices.at(-1)?.message ?? "", /deferred automatic compaction/i);
		assert.ok(
			(h.notices.at(-1)?.message ?? "").includes(summaryHash("S1: task and recent result kept")),
			"the notice names the repeated summary hash",
		);
		const row = h.appended.at(-1)?.data;
		assert.equal(row.origin, "turn_end-boundary");
		assert.equal(row.decision, "defer");
		assert.equal(row.same, 1);
		assert.equal(row.cooldownUntilMs, 61000);
		assert.equal("firstKeptEntryId" in row, false);
		await h.fake.commands.get(COMMAND_NAME).handler("status", h.ctx);
		assert.match(h.notices.at(-1)?.message ?? "", /allowed 0, deferred 1/);
	});
});
