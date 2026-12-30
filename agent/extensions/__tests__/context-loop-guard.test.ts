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
import { existsSync, mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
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
	contextLoopGuard(fake.pi, {
		...options,
		env: { PI_SPACE_ROOT: emptyStateRoot(), ...(options.env ?? { [ENV_FLAG]: "1" }) },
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
