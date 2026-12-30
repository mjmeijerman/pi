/**
 * context-usage-meter — an opt-in, content-free meter of model usage, cost and
 * drift for one Pi session.
 *
 * Radar basis: blip 29 harness quality evaluation (Assess) and blip 26 context
 * profiling (Assess). Requirement 21-25 of specs/areas/context-budget.md: the
 * real per-component token counts (input, cacheRead, cacheWrite, output,
 * total), cache kept apart from new input, logged USD split per role and
 * project and never mixed with a subscription quota, a status summary, and
 * drift alerts. The measured incident this exists to expose: a 238-character
 * query took total usage from 12,748 to 32,107 tokens with a 46,593-character
 * first tool result, and four compactions in 37 seconds repeated one 93,895-
 * character summary.
 *
 * How it stays safe:
 *   - Opt-in only: nothing is registered as active behaviour unless
 *     `PI_CONTEXT_USAGE_METER=1`. No default activation, no config file.
 *   - Metadata only: the meter reads numeric `usage` fields, the role marker
 *     and the project path. Message text, tool output, prompts, summaries and
 *     credentials are never read into state, never logged, never alerted and
 *     never shown in the status bar.
 *   - No network, no model calls, no filesystem writes, no timers.
 *   - Explicit unknowns: an absent or invalid component becomes zero plus a
 *     named `unknown` counter, never NaN and never an invented number. Logged
 *     USD comes from `usage.cost` only; no price table and no estimate.
 *   - Subscription quota is a separate reported field and is never added to
 *     logged cost.
 *   - Same accounting as `bin/context-baseline.mjs`: each usage entry counts
 *     once (deduplicated by message key or session entry id), `reasoning` and
 *     `cacheWrite1h` are subsets and are never added twice, total is recorded
 *     `totalTokens` when present and otherwise the sum of the four components.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { notABossMarker } from "./lib/not-boss-marker.ts";
import { fmtCost, fmtTokens } from "./lib/usage-format.ts";

/** The opt-in flag: only the literal "1" turns the meter on. */
export const ENABLE_ENV = "PI_CONTEXT_USAGE_METER";

/** "0" mutes drift alerts while keeping the totals and status summary. */
export const ALERTS_ENV = "PI_CONTEXT_USAGE_METER_ALERTS";

/** Optional subscription quota in USD. Reported in its own field, never cost. */
export const QUOTA_ENV = "PI_CONTEXT_USAGE_METER_SUBSCRIPTION_QUOTA";

/** Per-component limit env prefix: `..._LIMIT_INPUT`, `_CACHEREAD`, ... */
export const LIMIT_ENV_PREFIX = "PI_CONTEXT_USAGE_METER_LIMIT_";

export const GROWTH_FACTOR_ENV = "PI_CONTEXT_USAGE_METER_GROWTH_FACTOR";
export const GROWTH_MIN_TOKENS_ENV = "PI_CONTEXT_USAGE_METER_GROWTH_MIN_TOKENS";

/**
 * Default agreed component limit: the active 120k Boss context budget
 * fixed in specs/areas/context-budget.md. A worker without the exported
 * max-context value falls back to its own 180k role default (Mark's
 * binding decision 2026-12-29: worker-only compaction threshold 180000).
 * Configurable per component; `off` disables one component's limit.
 */
export const DEFAULT_COMPONENT_LIMIT = 120_000;

/** Worker role fallback when no usable max-context value is in the environment. */
export const DEFAULT_WORKER_COMPONENT_LIMIT = 180_000;

/** Max-context threshold from bin/context-settings; the unset component-limit fallback. */
export const MAX_CONTEXT_ENV = "PI_CONTEXT_MAX_TOKENS";

export function defaultComponentLimit(env: NodeJS.ProcessEnv = process.env): number {
	const raw = env[MAX_CONTEXT_ENV];
	const n = raw === undefined || raw === "" ? NaN : Number(raw);
	if (Number.isInteger(n) && n > 0) return n;
	return resolveRole(env) === "worker" ? DEFAULT_WORKER_COMPONENT_LIMIT : DEFAULT_COMPONENT_LIMIT;
}

/**
 * Sudden-growth default: more than 2x the previous request AND at least 8,000
 * more tokens. The measured 12,748 -> 32,107 jump (2.52x, +19,359) triggers.
 */
export const DEFAULT_GROWTH_FACTOR = 2;
export const DEFAULT_GROWTH_MIN_TOKENS = 8_000;

export type Component = "input" | "cacheRead" | "cacheWrite" | "output" | "total";
export type Role = "boss" | "worker";

export const COMPONENTS: readonly Component[] = [
	"input",
	"cacheRead",
	"cacheWrite",
	"output",
	"total",
];

export interface ComponentLimits {
	input: number | null;
	cacheRead: number | null;
	cacheWrite: number | null;
	output: number | null;
	total: number | null;
}

export interface MeterConfig {
	enabled: boolean;
	alerts: boolean;
	limits: ComponentLimits;
	growthFactor: number;
	growthMinTokens: number;
	subscriptionQuotaUsd: number | null;
}

export interface UnknownCounters {
	input: number;
	cacheRead: number;
	cacheWrite: number;
	output: number;
	total: number;
	cost: number;
	/** Usage records with no numeric token field at all. */
	entries: number;
}

export interface UsageTotals {
	entries: number;
	input: number;
	cacheRead: number;
	cacheWrite: number;
	output: number;
	total: number;
	costLoggedUsd: number;
	costLoggedEntries: number;
	unknown: UnknownCounters;
}

/** One usage object read without content: null means the value was absent/invalid. */
export interface UsageReading {
	input: number | null;
	cacheRead: number | null;
	cacheWrite: number | null;
	output: number | null;
	total: number | null;
	/** True when `total` is the derived sum rather than a recorded totalTokens. */
	totalDerived: boolean;
	costLoggedUsd: number | null;
	/** True when at least one numeric token field was present. */
	usable: boolean;
}

export interface DriftAlert {
	kind: "limit" | "growth";
	component?: Component;
	value: number;
	limit?: number;
	previous?: number;
	delta?: number;
	factor?: number;
	role: Role;
	project: string;
	sessionId: string;
}

export interface UsageMeta {
	role: Role;
	project: string;
	sessionId: string;
	/** Dedupe key; a second record with the same key is skipped. */
	key?: string;
}

export interface MeterState {
	totals: UsageTotals;
	byRole: Record<string, UsageTotals>;
	byProject: Record<string, UsageTotals>;
	lastUsage: UsageReading | null;
	lastTotal: number | null;
	alerts: DriftAlert[];
	alerted: Set<string>;
	seen: Set<string>;
}

export interface MeterSummary {
	components: UsageTotals;
	byRole: Record<string, UsageTotals>;
	byProject: Record<string, UsageTotals>;
	lastUsage: UsageReading | null;
	cost: { loggedUsd: number; loggedEntries: number; unknownEntries: number };
	subscriptionQuota: { configured: boolean; usd: number | null };
	alerts: DriftAlert[];
}

function finiteNumber(value: unknown): number | null {
	return Number.isFinite(value) && (value as number) >= 0 ? (value as number) : null;
}

export function isEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return env[ENABLE_ENV] === "1";
}

/** `off`, `none` or `false` disables a limit; a non-negative number sets it. */
export function parseLimit(raw: string | undefined, fallback = DEFAULT_COMPONENT_LIMIT): number | null {
	if (raw === undefined || raw.trim() === "") return fallback;
	const text = raw.trim().toLowerCase();
	if (text === "off" || text === "none" || text === "false") return null;
	const n = Number(text);
	if (!Number.isFinite(n) || n < 0) return fallback;
	return n;
}

export function parseGrowthFactor(
	raw: string | undefined,
	fallback = DEFAULT_GROWTH_FACTOR,
): number {
	// Number("") and Number("  ") are 0, which is <= 1, so blank input already
	// falls back without a separate empty-string guard.
	const n = Number(raw);
	if (!Number.isFinite(n) || n <= 1) return fallback;
	return n;
}

export function parseGrowthMinTokens(
	raw: string | undefined,
	fallback = DEFAULT_GROWTH_MIN_TOKENS,
): number {
	if (raw === undefined || raw.trim() === "") return fallback;
	const n = Number(raw);
	if (!Number.isInteger(n) || n < 0) return fallback;
	return n;
}

/** Absent, empty or invalid quota is `null` (unknown), never a guessed value. */
export function parseQuota(raw: string | undefined): number | null {
	if (raw === undefined || raw.trim() === "") return null;
	const n = Number(raw);
	if (!Number.isFinite(n) || n < 0) return null;
	return n;
}

export function readConfig(env: NodeJS.ProcessEnv = process.env): MeterConfig {
	const fallback = defaultComponentLimit(env);
	const limitEnv = (name: string) => parseLimit(env[`${LIMIT_ENV_PREFIX}${name}`], fallback);
	return {
		enabled: isEnabled(env),
		alerts: env[ALERTS_ENV] !== "0",
		limits: {
			input: limitEnv("INPUT"),
			cacheRead: limitEnv("CACHEREAD"),
			cacheWrite: limitEnv("CACHEWRITE"),
			output: limitEnv("OUTPUT"),
			total: limitEnv("TOTAL"),
		},
		growthFactor: parseGrowthFactor(env[GROWTH_FACTOR_ENV]),
		growthMinTokens: parseGrowthMinTokens(env[GROWTH_MIN_TOKENS_ENV]),
		subscriptionQuotaUsd: parseQuota(env[QUOTA_ENV]),
	};
}

/** The role of this process: worker markers win, otherwise Boss. */
export function resolveRole(env: NodeJS.ProcessEnv = process.env): Role {
	if (env.PI_WORKER) return "worker";
	return notABossMarker(env) ? "worker" : "boss";
}

export function emptyUnknown(): UnknownCounters {
	return { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0, cost: 0, entries: 0 };
}

export function emptyTotals(): UsageTotals {
	return {
		entries: 0,
		input: 0,
		cacheRead: 0,
		cacheWrite: 0,
		output: 0,
		total: 0,
		costLoggedUsd: 0,
		costLoggedEntries: 0,
		unknown: emptyUnknown(),
	};
}

/**
 * Read one usage object into explicit numbers or nulls. `reasoning` and
 * `cacheWrite1h` are subsets of `output` and `cacheWrite`; they are ignored
 * here so they can never be counted twice.
 */
export function readUsage(usage: unknown): UsageReading {
	const obj =
		usage !== null && typeof usage === "object" ? (usage as Record<string, unknown>) : null;
	if (!obj) {
		return {
			input: null,
			cacheRead: null,
			cacheWrite: null,
			output: null,
			total: null,
			totalDerived: false,
			costLoggedUsd: null,
			usable: false,
		};
	}
	const input = finiteNumber(obj.input);
	const cacheRead = finiteNumber(obj.cacheRead);
	const cacheWrite = finiteNumber(obj.cacheWrite);
	const output = finiteNumber(obj.output);
	const recordedTotal = finiteNumber(obj.totalTokens);
	const anyComponent = input !== null || cacheRead !== null || cacheWrite !== null || output !== null;
	const usable = anyComponent || recordedTotal !== null;
	let total: number | null = null;
	let totalDerived = false;
	if (recordedTotal !== null) {
		total = recordedTotal;
	} else if (anyComponent) {
		total = (input ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0) + (output ?? 0);
		totalDerived = true;
	}

	let costLoggedUsd: number | null = null;
	const rawCost = obj.cost;
	if (rawCost !== null && typeof rawCost === "object") {
		const cost = rawCost as Record<string, unknown>;
		const totalCost = finiteNumber(cost.total);
		if (totalCost !== null) {
			costLoggedUsd = totalCost;
		} else {
			const parts = [cost.input, cost.output, cost.cacheRead, cost.cacheWrite].map(finiteNumber);
			if (parts.some((part) => part !== null)) {
				costLoggedUsd = parts.reduce<number>((sum, part) => sum + (part ?? 0), 0);
			}
		}
	}

	return { input, cacheRead, cacheWrite, output, total, totalDerived, costLoggedUsd, usable };
}

/** Add one usage object to a totals bucket, with the same rules as the CLI. */
export function addUsage(totals: UsageTotals, usage: unknown): UsageReading {
	const reading = readUsage(usage);
	const unknown = totals.unknown;

	if (!reading.usable) unknown.entries += 1;
	else totals.entries += 1;

	const addComponent = (name: "input" | "cacheRead" | "cacheWrite" | "output", value: number | null) => {
		if (value === null) unknown[name] += 1;
		else totals[name] += value;
	};
	addComponent("input", reading.input);
	addComponent("cacheRead", reading.cacheRead);
	addComponent("cacheWrite", reading.cacheWrite);
	addComponent("output", reading.output);

	if (reading.total === null) unknown.total += 1;
	else {
		totals.total += reading.total;
		if (reading.totalDerived) unknown.total += 1;
	}

	if (reading.costLoggedUsd === null) {
		unknown.cost += 1;
	} else {
		totals.costLoggedUsd += reading.costLoggedUsd;
		totals.costLoggedEntries += 1;
	}

	return reading;
}

function bucket(map: Record<string, UsageTotals>, key: string): UsageTotals {
	if (!map[key]) map[key] = emptyTotals();
	return map[key];
}

export function createMeterState(): MeterState {
	return {
		totals: emptyTotals(),
		byRole: {},
		byProject: {},
		lastUsage: null,
		lastTotal: null,
		alerts: [],
		alerted: new Set<string>(),
		seen: new Set<string>(),
	};
}

/**
 * Record one usage object and evaluate drift. Duplicate keys are skipped so a
 * message observed live and again in the session branch counts once. Returns
 * only the alerts that fired now (each alert kind at most once per session).
 */
export function observeUsage(
	state: MeterState,
	usage: unknown,
	meta: UsageMeta,
	config: MeterConfig = readConfig({}),
): DriftAlert[] {
	if (meta.key !== undefined) {
		if (state.seen.has(meta.key)) return [];
		state.seen.add(meta.key);
	}

	const reading = addUsage(state.totals, usage);
	addUsage(bucket(state.byRole, meta.role), usage);
	addUsage(bucket(state.byProject, meta.project), usage);
	state.lastUsage = reading;

	const fresh: DriftAlert[] = [];
	if (!config.alerts || !reading.usable) {
		if (reading.total !== null) state.lastTotal = reading.total;
		return fresh;
	}
	// A usable reading always has a total: recorded, or the sum of its parts.
	const currentTotal = reading.total as number;

	const fire = (id: string, alert: DriftAlert) => {
		if (state.alerted.has(id)) return;
		state.alerted.add(id);
		state.alerts.push(alert);
		fresh.push(alert);
	};

	for (const component of COMPONENTS) {
		const value = reading[component];
		const limit = config.limits[component];
		if (value !== null && limit !== null && value > limit) {
			fire(`limit:${component}`, {
				kind: "limit",
				component,
				value,
				limit,
				role: meta.role,
				project: meta.project,
				sessionId: meta.sessionId,
			});
		}
	}

	const previous = state.lastTotal;
	if (
		previous !== null &&
		previous > 0 &&
		currentTotal > previous * config.growthFactor &&
		currentTotal - previous >= config.growthMinTokens
	) {
		fire("growth", {
			kind: "growth",
			value: currentTotal,
			previous,
			delta: currentTotal - previous,
			factor: config.growthFactor,
			role: meta.role,
			project: meta.project,
			sessionId: meta.sessionId,
		});
	}

	state.lastTotal = currentTotal;
	return fresh;
}

/** Alert text: measurement and path only, never message content. */
export function formatAlert(alert: DriftAlert): string {
	const head =
		alert.kind === "limit"
			? `[context-usage] ${alert.component} ${alert.value} > limit ${alert.limit}`
			: `[context-usage] total ${alert.value} > ${alert.factor}x previous ${alert.previous} (+${alert.delta})`;
	return `${head} · path=${alert.project} role=${alert.role} session=${alert.sessionId}`;
}

/** A plain, serializable summary; Sets are never exposed. */
export function summarize(state: MeterState, config: MeterConfig = readConfig({})): MeterSummary {
	const sorted = (map: Record<string, UsageTotals>): Record<string, UsageTotals> => {
		const out: Record<string, UsageTotals> = {};
		for (const key of Object.keys(map).sort()) out[key] = map[key];
		return out;
	};
	return {
		components: state.totals,
		byRole: sorted(state.byRole),
		byProject: sorted(state.byProject),
		lastUsage: state.lastUsage,
		cost: {
			loggedUsd: state.totals.costLoggedUsd,
			loggedEntries: state.totals.costLoggedEntries,
			unknownEntries: state.totals.unknown.cost,
		},
		subscriptionQuota: {
			configured: config.subscriptionQuotaUsd !== null,
			usd: config.subscriptionQuotaUsd,
		},
		alerts: state.alerts.slice(),
	};
}

function totalsLine(prefix: string, t: UsageTotals): string {
	const unknownTotal =
		t.unknown.input +
		t.unknown.cacheRead +
		t.unknown.cacheWrite +
		t.unknown.output +
		t.unknown.total +
		t.unknown.cost +
		t.unknown.entries;
	return (
		`${prefix} input=${t.input} cacheRead=${t.cacheRead} cacheWrite=${t.cacheWrite} ` +
		`output=${t.output} total=${t.total} costLoggedUsd=${t.costLoggedUsd.toFixed(6)} ` +
		`unknown=${unknownTotal}`
	);
}

/** The one-line status bar text: components and logged cost, no content. */
export function statusLine(summary: MeterSummary): string {
	const c = summary.components;
	const parts = [
		`in ${fmtTokens(c.input)}`,
		`cache r ${fmtTokens(c.cacheRead)} w ${fmtTokens(c.cacheWrite)}`,
		`out ${fmtTokens(c.output)}`,
		`total ${fmtTokens(c.total)}`,
		`logged ${fmtCost(c.costLoggedUsd)}`,
	];
	const unknownCount =
		c.unknown.input +
		c.unknown.cacheRead +
		c.unknown.cacheWrite +
		c.unknown.output +
		c.unknown.total +
		c.unknown.cost +
		c.unknown.entries;
	if (unknownCount > 0) parts.push(`unknown ${unknownCount}`);
	if (summary.subscriptionQuota.configured) {
		parts.push(`quota ${fmtCost(summary.subscriptionQuota.usd ?? 0)}`);
	}
	return parts.join(" · ");
}

/** Multi-line text report for the `/context-usage` command. */
export function summaryText(summary: MeterSummary): string {
	const lines: string[] = [];
	lines.push("context-usage (metadata only; no message content)");
	lines.push(totalsLine("components:", summary.components));
	lines.push(
		`cost: logged USD ${summary.cost.loggedUsd.toFixed(6)} (${summary.cost.loggedEntries} entries), ` +
			`unknown ${summary.cost.unknownEntries} entries; quota ` +
			(summary.subscriptionQuota.configured
				? `$${(summary.subscriptionQuota.usd ?? 0).toFixed(2)} (separate field, never added to cost)`
				: "not configured"),
	);
	for (const [role, totals] of Object.entries(summary.byRole)) {
		lines.push(totalsLine(`role ${role}:`, totals));
	}
	for (const [project, totals] of Object.entries(summary.byProject)) {
		lines.push(totalsLine(`project ${project}:`, totals));
	}
	const last = summary.lastUsage;
	if (!last) {
		lines.push("last usage: none");
	} else {
		lines.push(
			`last usage: input=${last.input ?? "unknown"} cacheRead=${last.cacheRead ?? "unknown"} ` +
				`cacheWrite=${last.cacheWrite ?? "unknown"} output=${last.output ?? "unknown"} ` +
				`total=${last.total ?? "unknown"} cost=${last.costLoggedUsd === null ? "unknown" : last.costLoggedUsd.toFixed(6)}`,
		);
	}
	if (summary.alerts.length === 0) {
		lines.push("alerts: none");
	} else {
		lines.push(`alerts: ${summary.alerts.length}`);
		for (const alert of summary.alerts) lines.push(`  ${formatAlert(alert)}`);
	}
	return lines.join("\n");
}

/** Message dedupe key: timestamp plus id when present, entry id otherwise. */
export function messageKey(message: any, entryId?: string): string | undefined {
	const role = typeof message?.role === "string" ? message.role : "unknown";
	const timestamp = finiteNumber(message?.timestamp);
	if (timestamp !== null) {
		const id =
			typeof message?.responseId === "string" && message.responseId
				? message.responseId
				: typeof message?.toolCallId === "string" && message.toolCallId
					? message.toolCallId
					: "";
		return `msg:${role}:${timestamp}:${id}`;
	}
	return entryId ? `entry:${entryId}` : undefined;
}

/** Observe the usage a message carries; user messages and plain results carry none. */
export function messageUsage(message: any): { present: boolean; usage?: unknown } {
	if (!message || typeof message !== "object") return { present: false };
	if (message.role === "assistant") return { present: true, usage: message.usage };
	if (message.role === "toolResult" && message.usage !== undefined && message.usage !== null) {
		return { present: true, usage: message.usage };
	}
	return { present: false };
}

function ctxProject(ctx: any): string {
	const cwd = typeof ctx?.cwd === "string" && ctx.cwd ? ctx.cwd : ctx?.sessionManager?.getCwd?.();
	return typeof cwd === "string" && cwd ? cwd : "unknown";
}

function ctxSessionId(ctx: any): string {
	const id = ctx?.sessionManager?.getSessionId?.();
	return typeof id === "string" && id ? id : "unknown";
}

function safeNotify(ctx: any, text: string, level: string): void {
	if (!ctx?.ui?.notify) return;
	try {
		ctx.ui.notify(text, level);
	} catch {
		// an alert that cannot be shown is still in the summary and alerts list
	}
}

function deliverStatus(ctx: any, text: string): "status" | "notify" | "none" {
	const ui = ctx?.ui;
	if (typeof ui?.setStatus === "function") {
		try {
			ui.setStatus("context-usage", text);
			return "status";
		} catch {
			// fall through to the text status
		}
	}
	if (typeof ui?.notify === "function") {
		try {
			ui.notify(text, "info");
			return "notify";
		} catch {
			return "none";
		}
	}
	return "none";
}

export default function (pi: ExtensionAPI) {
	const state = createMeterState();
	let lastStatusText: string | undefined;

	function observe(ctx: any, usage: unknown, key: string | undefined): void {
		const config = readConfig(process.env);
		if (!config.enabled) return;
		const meta: UsageMeta = {
			role: resolveRole(process.env),
			project: ctxProject(ctx),
			sessionId: ctxSessionId(ctx),
			key,
		};
		const fresh = observeUsage(state, usage, meta, config);
		renderStatus(ctx, config);
		for (const alert of fresh) safeNotify(ctx, formatAlert(alert), "warning");
	}

	function renderStatus(ctx: any, config: MeterConfig): void {
		const text = statusLine(summarize(state, config));
		if (text === lastStatusText) return;
		lastStatusText = text;
		deliverStatus(ctx, text);
	}

	/**
	 * Seed from the session branch: entries persist usage for assistant
	 * messages, nested tool results, usage entries, compactions and branch
	 * summaries. Dedupe keys keep live message_end records from counting twice.
	 */
	function syncFromSession(ctx: any): void {
		const config = readConfig(process.env);
		if (!config.enabled) return;
		const branch: any[] = ctx?.sessionManager?.getBranch?.() ?? [];
		for (const entry of branch) {
			if (!entry || typeof entry !== "object") continue;
			const id = typeof entry.id === "string" && entry.id ? entry.id : undefined;
			if (entry.type === "message") {
				const observed = messageUsage(entry.message);
				if (!observed.present) continue;
				observe(ctx, observed.usage, messageKey(entry.message, id));
			} else if (entry.type === "usage") {
				observe(ctx, entry.usage, id ? `usage:${id}` : undefined);
			} else if (entry.type === "compaction" || entry.type === "branch_summary") {
				if (entry.usage === undefined || entry.usage === null) continue;
				observe(ctx, entry.usage, id ? `${entry.type}:${id}` : undefined);
			}
		}
		renderStatus(ctx, config);
	}

	pi.on("session_start", (_event: any, ctx: any) => {
		if (!readConfig(process.env).enabled) return;
		state.totals = emptyTotals();
		state.byRole = {};
		state.byProject = {};
		state.lastUsage = null;
		state.lastTotal = null;
		state.alerts = [];
		state.alerted.clear();
		state.seen.clear();
		lastStatusText = undefined;
		syncFromSession(ctx);
	});

	pi.on("message_end", (event: any, ctx: any) => {
		if (!readConfig(process.env).enabled) return;
		const observed = messageUsage(event?.message);
		if (!observed.present) return;
		observe(ctx, observed.usage, messageKey(event.message));
	});

	// Compaction entries and extension usage entries land on the branch without
	// a message_end; settling and compaction sync catch them, dedupe skips the rest.
	pi.on("session_compact", (_event: any, ctx: any) => syncFromSession(ctx));
	pi.on("agent_settled", (_event: any, ctx: any) => syncFromSession(ctx));

	pi.registerCommand("context-usage", {
		description: "Context usage meter: components, logged cost, rollups and drift alerts",
		handler: async (_args: string, ctx: any) => {
			const config = readConfig(process.env);
			if (!config.enabled) {
				ctx?.ui?.notify?.(
					`context-usage: off (set ${ENABLE_ENV}=1 to enable; no data is collected while off)`,
					"info",
				);
				return;
			}
			ctx?.ui?.notify?.(summaryText(summarize(state, config)), "info");
		},
	});
}
