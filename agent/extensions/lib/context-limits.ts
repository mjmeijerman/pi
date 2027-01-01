/**
 * Context settings and role-aware token limits for the calm footer.
 *
 * Reads the same JSON files as `bin/context-settings` and the Chat mod:
 *   <state>/context-settings.json                 global
 *   <state>/spaces/<slug>/context-settings.json   per space (wins over global)
 * with defaults max_context_tokens=120000 (Boss) / 180000 (worker) and
 * overleg_max_context_tokens=16000. Overleg sessions use overleg_max_context_tokens; Boss and
 * worker sessions use max_context_tokens. The role/default selection is shared with the guard.
 */
import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { homedir } from "node:os";
import { fmtUsageTokens } from "./usage-format.ts";

export const DEFAULT_MAX_CONTEXT_TOKENS = 120000;
export const DEFAULT_WORKER_MAX_CONTEXT_TOKENS = 180000;
export const DEFAULT_OVERLEG_MAX_CONTEXT_TOKENS = 16000;

export const ROLE_ENV = "PI_CONTEXT_ROLE";
export const OVERLEG_ROLE = "overleg";
export const BOSS_ROLE = "boss";
export const WORKER_ROLE = "worker";
export const OVERLEG_SESSION = "overleg.jsonl";
export const MAX_CONTEXT_KEY = "max_context_tokens";
export const OVERLEG_MAX_CONTEXT_KEY = "overleg_max_context_tokens";

export type ContextRole = "overleg" | "boss" | "worker";

/** The two keys bin/context-settings writes; anything else in the file is ignored here. */
export interface ContextSettings {
	max_context_tokens?: number;
	overleg_max_context_tokens?: number;
}

export interface Threshold {
	tokens: number;
	source: "space" | "global" | "default";
}

function positiveTokens(value: unknown): number | undefined {
	return Number.isInteger(value) && (value as number) > 0 ? (value as number) : undefined;
}

/**
 * Parse one context-settings document, keeping only explicitly present positive integers.
 * A missing key stays absent, so an explicit `120000` is never confused with no setting.
 */
export function parseContextSettingsKeys(raw: unknown): ContextSettings {
	let doc: unknown = raw;
	if (typeof raw === "string") {
		try {
			doc = JSON.parse(raw);
		} catch {
			return {};
		}
	}
	if (!doc || typeof doc !== "object" || Array.isArray(doc)) return {};
	const record = doc as Record<string, unknown>;
	const out: ContextSettings = {};
	for (const key of [MAX_CONTEXT_KEY, OVERLEG_MAX_CONTEXT_KEY] as const) {
		const value = record[key];
		if (typeof value === "number" && Number.isInteger(value) && value > 0) out[key] = value;
	}
	return out;
}

/** Is this the worker role? A worker marker wins over an inherited role. */
export function isWorkerRole(env: NodeJS.ProcessEnv = process.env): boolean {
	const slug = typeof env.AGENT_SLUG === "string" ? env.AGENT_SLUG.trim() : "";
	if (slug) return true;
	if (env.PI_WORKER || env.PI_WORKER_PORT || env.PI_WORKER_PORTS) return true;
	const named = typeof env[ROLE_ENV] === "string" ? env[ROLE_ENV].trim().toLowerCase() : "";
	if (named) return named === WORKER_ROLE;
	const spaceRole = typeof env.PI_SPACE_ROLE === "string" ? env.PI_SPACE_ROLE.trim().toLowerCase() : undefined;
	return spaceRole === WORKER_ROLE;
}

/**
 * Is this the Overleg role? `PI_CONTEXT_ROLE` names it (bin/pi-bare exports it for every
 * launch); a session whose own saved file is `overleg.jsonl` counts too.
 */
export function isOverlegRole(env: NodeJS.ProcessEnv = process.env, sessionFile?: string): boolean {
	const named = typeof env[ROLE_ENV] === "string" ? env[ROLE_ENV].trim().toLowerCase() : "";
	if (named) return named === OVERLEG_ROLE;
	return typeof sessionFile === "string" && basename(sessionFile) === OVERLEG_SESSION;
}

/** The session's role for the max-context threshold: worker wins, then Overleg, then Boss. */
export function sessionRole(env: NodeJS.ProcessEnv = process.env, sessionFile?: string): ContextRole {
	if (isWorkerRole(env)) return WORKER_ROLE;
	if (isOverlegRole(env, sessionFile)) return OVERLEG_ROLE;
	return BOSS_ROLE;
}

/** Normalize a role name to the guard's three roles; anything unknown is Boss. */
function contextRoleOf(role: unknown): ContextRole {
	const named = String(role).trim().toLowerCase();
	if (named === OVERLEG_ROLE) return OVERLEG_ROLE;
	if (named === WORKER_ROLE) return WORKER_ROLE;
	return BOSS_ROLE;
}

/** The role default for the threshold key the role uses (guard reference). */
export function defaultContextThreshold(role: ContextRole): number {
	if (role === OVERLEG_ROLE) return DEFAULT_OVERLEG_MAX_CONTEXT_TOKENS;
	if (role === WORKER_ROLE) return DEFAULT_WORKER_MAX_CONTEXT_TOKENS;
	return DEFAULT_MAX_CONTEXT_TOKENS;
}

/**
 * The effective threshold: the per-space override wins, then the global file, then the role
 * default (16000 for Overleg, 120000 for Boss, 180000 for a worker). The shared
 * max_context_tokens key is the explicit override for Boss and workers alike; only the default
 * differs by role. This is the one role/default decision shared by the guard and the lib.
 */
export function effectiveThreshold(
	role: ContextRole | string,
	global: ContextSettings,
	space: ContextSettings = {},
): Threshold {
	const normalized = contextRoleOf(role);
	const key = normalized === OVERLEG_ROLE ? OVERLEG_MAX_CONTEXT_KEY : MAX_CONTEXT_KEY;
	const fromSpace = space[key];
	if (typeof fromSpace === "number") return { tokens: fromSpace, source: "space" };
	const fromGlobal = global[key];
	if (typeof fromGlobal === "number") return { tokens: fromGlobal, source: "global" };
	return { tokens: defaultContextThreshold(normalized), source: "default" };
}

export interface ContextLimits {
	max_context_tokens: number;
	overleg_max_context_tokens: number;
}

/** Merge global and per-space settings: a valid space key wins over global, then the role default. */
export function parseContextSettings(
	globalSettings?: unknown,
	spaceSettings?: unknown,
	role: ContextRole | string = BOSS_ROLE,
): ContextLimits {
	const g = parseContextSettingsKeys(globalSettings);
	const s = parseContextSettingsKeys(spaceSettings);
	const normalized = contextRoleOf(role);
	return {
		max_context_tokens: effectiveThreshold(normalized === WORKER_ROLE ? WORKER_ROLE : BOSS_ROLE, g, s).tokens,
		overleg_max_context_tokens: effectiveThreshold(OVERLEG_ROLE, g, s).tokens,
	};
}

/** The effective limit for a role, resolved by the shared threshold selector. */
export function tokenLimitFor(limits: ContextLimits, role?: string): number {
	const parsed: ContextSettings = {
		max_context_tokens: positiveTokens(limits?.max_context_tokens),
		overleg_max_context_tokens: positiveTokens(limits?.overleg_max_context_tokens),
	};
	return effectiveThreshold(contextRoleOf(role), parsed).tokens;
}

/** The state folder, resolved like bin/space-lib.sh: SPACE_STATE, PI_SPACE_ROOT/state, PI_HOME/state, ~/.pi/state. */
export function stateDir(env: NodeJS.ProcessEnv = process.env): string {
	if (env.SPACE_STATE) return env.SPACE_STATE;
	if (env.PI_SPACE_ROOT) return join(env.PI_SPACE_ROOT, "state");
	return join(env.PI_HOME || join(homedir(), ".pi"), "state");
}

function readJsonFile(path: string): unknown {
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(path).toString());
	} catch {
		// Missing or malformed files behave like absent settings.
	}
	return parsed;
}

/** Read global and (when the slug is known) per-space context settings with role defaults. */
export function readContextSettings(
	state: string = stateDir(),
	slug?: string | null,
	env: NodeJS.ProcessEnv = process.env,
): ContextLimits {
	const globalSettings = readJsonFile(join(state, "context-settings.json"));
	const spaceSettings = slug
		? readJsonFile(join(state, "spaces", slug, "context-settings.json"))
		: undefined;
	return parseContextSettings(globalSettings, spaceSettings, sessionRole(env));
}

function canonical(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return resolve(path);
	}
}

function within(cwd: string, project: string): boolean {
	return cwd === project || cwd.startsWith(project.endsWith("/") ? project : `${project}/`);
}

/** The slug of the space whose project contains `cwd`, or null. */
export function resolveSpaceSlug(
	state: string,
	cwd: string,
	env: NodeJS.ProcessEnv = process.env,
): string | null {
	const named = typeof env.PI_SPACE_SLUG === "string" ? env.PI_SPACE_SLUG.trim() : "";
	if (named) return named;
	const spaces = join(state, "spaces");
	const here = canonical(cwd);
	let names: string[];
	try {
		names = [...readdirSync(spaces)].sort((a, b) => b.localeCompare(a));
	} catch {
		return null;
	}
	let best: { name: string; len: number } | null = null;
	for (const name of names) {
		const record = readJsonFile(join(spaces, name, "space.json")) as { project?: unknown } | undefined;
		if (typeof record?.project !== "string") continue;
		const project = record.project;
		if (!project) continue;
		const proj = canonical(project);
		if (!within(here, proj)) continue;
		if (!best || proj.length >= best.len) {
			best = { name, len: proj.length };
		}
	}
	return best ? best.name : null;
}

/** Is this session the Overleg or worker role? Uses the same shared role selection as the guard. */
export function roleForSession(
	sessionFile: string | undefined,
	env: NodeJS.ProcessEnv = process.env,
): ContextRole {
	return sessionRole(env, sessionFile);
}

/** Latest assistant message usage.totalTokens on the branch, if any. */
export function latestAssistantTokens(branch: readonly any[]): number | undefined {
	let latest: number | undefined;
	for (const e of branch ?? []) {
		if (e?.type !== "message") continue;
		const m = e.message;
		if (m?.role !== "assistant") continue;
		const total = m.usage?.totalTokens;
		if (Number.isFinite(total) && total >= 0) latest = total;
	}
	return latest;
}

/** `tokens 66,5k / 120k` — usage and the effective limit. */
export function usageLine(usage: number, limit: number): string {
	return `tokens ${fmtUsageTokens(usage)} / ${fmtUsageTokens(limit)}`;
}

/** `limiet 120k · Overleg 16k` — both configured limits, always visible. */
export function limitsLine(limits: ContextLimits): string {
	return `limiet ${fmtUsageTokens(limits.max_context_tokens)} · Overleg ${fmtUsageTokens(limits.overleg_max_context_tokens)}`;
}

/* -------------------------------------------------------------------------- *
 * Compaction retention: same session and worker, a short relevant tail.
 *
 * Radar blip 29 (harness quality evaluation) — the measured 238-char query that
 * grew usage from 12,748 to 32,107 tokens (first tool output 46,593 chars) and
 * the four compactions in 37 s on an identical 93,895-char summary. After a
 * compaction the session CONTINUES in the same session and worker; only the
 * model-facing tail is shortened to the current task state (intent, agreements,
 * constraints, open work, exact paths/commands, follow-up) and older detail
 * stays in the session ledger / on disk to be fetched on demand.
 *
 * Everything here is pure and deterministic: no disk, no clock, no model call,
 * no randomness. Token figures are OM's ceil(chars/4) heuristic — estimates,
 * not measured model tokens (the character counts are exact).
 * -------------------------------------------------------------------------- */

/** Opt-in flag for the retention ladder and its role-aware tool caps (literal "1"). */
export const RETENTION_ENV = "PI_CONTEXT_RETENTION";

/** The three roles the ladder distinguishes. */
export type RetentionRole = "overleg" | "boss" | "worker";

/**
 * A role named by the launcher environment, or undefined when nothing names one (plain
 * runs and tests): a worker carries `AGENT_SLUG` (bin/delegate), Boss and Overleg carry
 * `PI_CONTEXT_ROLE`/`PI_SPACE_ROLE` (bin/pi-bare). A worker wins over an inherited role:
 * only workers have `AGENT_SLUG`.
 */
function knownRole(value: unknown): RetentionRole | undefined {
	if (typeof value !== "string") return undefined;
	const named = value.trim().toLowerCase();
	if (named === "overleg" || named === "boss" || named === "worker") return named;
	return undefined;
}

export function roleSignal(env: NodeJS.ProcessEnv = process.env): RetentionRole | undefined {
	if (typeof env.AGENT_SLUG === "string" && env.AGENT_SLUG.trim() !== "") return "worker";
	return knownRole(env.PI_CONTEXT_ROLE ?? env.PI_SPACE_ROLE);
}

/** Is this the role's own saved Overleg session file? */
function overlegSessionFile(sessionFile: unknown): boolean {
	return typeof sessionFile === "string" && basename(sessionFile) === "overleg.jsonl";
}

/** The session file a live context carries, or undefined when it has none. */
// Stryker disable BlockStatement: equivalent. An empty catch falls through to `undefined`, the same
// answer the catch's own `return undefined` gives, so the function has one outcome either way.
export function sessionFileOf(ctx: any): string | undefined {
	const manager = ctx?.sessionManager;
	if (!manager) return undefined;
	// Stryker disable next-line ConditionalExpression: equivalent. An absent getSessionFile would
	// throw on the optional call and return undefined from the catch either way.
	if (typeof manager.getSessionFile !== "function") return undefined;
	let file: unknown;
	try {
		file = manager.getSessionFile();
	} catch {
		return undefined;
	}
	return typeof file === "string" && file ? file : undefined;
}
// Stryker restore BlockStatement

/** Role from the environment or the overleg.jsonl session file, defaulting to the Boss. */
export function retentionRole(env: NodeJS.ProcessEnv = process.env, sessionFile?: string): RetentionRole {
	return roleSignal(env) ?? (overlegSessionFile(sessionFile) ? "overleg" : "boss");
}

/**
 * Role for the tool-output caps: `PI_CONTEXT_ROLE`/`PI_SPACE_ROLE`, then the Overleg
 * session file (`overleg.jsonl`), then `AGENT_SLUG` (worker); undefined when nothing names
 * one, so a plain run gets the type maxima without a role ceiling.
 */
export function toolRole(env: NodeJS.ProcessEnv = process.env, ctx?: any): RetentionRole | undefined {
	const named = knownRole(env.PI_SPACE_ROLE ?? env.PI_CONTEXT_ROLE);
	if (named !== undefined) return named;
	const session = ctx === undefined || ctx === null ? undefined : ctx.sessionManager;
	const getSessionFile = session === undefined || session === null ? undefined : session.getSessionFile;
	if (typeof getSessionFile === "function") {
		const sessionFile = getSessionFile.call(session);
		if (typeof sessionFile === "string" && basename(sessionFile) === "overleg.jsonl") return "overleg";
	}
	if (typeof env.AGENT_SLUG === "string" && env.AGENT_SLUG.trim() !== "") return "worker";
	return undefined;
}

/**
 * The retention ladder and the role tool caps are on whenever a launcher named the role
 * (Mark approved them 2026-12-25: workers 32/48/64/80k, Overleg 8/12/16k, tool caps per
 * role). `PI_CONTEXT_RETENTION=1` forces them on without a role signal; `=0`/`false` turns
 * them off everywhere.
 */
export function retentionEnabled(env: NodeJS.ProcessEnv = process.env, sessionFile?: string): boolean {
	const raw = env[RETENTION_ENV];
	if (raw === "0" || raw === "false") return false;
	if (raw === "1" || raw === "true") return true;
	return roleSignal(env) !== undefined || overlegSessionFile(sessionFile);
}

/**
 * The working-context ladder per role, in estimated tokens (OM ceil(chars/4) heuristic).
 * Overleg (8k/12k/16k): up to 8k is normal, 8-12k replaces old tool results, 12-16k
 * compacts the retained tail, above 16k is blocked/deferred. Boss/worker (Mark approved
 * 32/48/64/80k): 0-32k normal, 32-48k shrinks irrelevant old tool results, 48-64k
 * compacts (OM compaction prepared), at 64k the payload pauses, compacts to 10-15k and
 * resumes in the same session, and from 80k no new model call is made before reduction.
 */
export interface RoleLadder {
	normalMaxTokens: number;
	replaceToolsMaxTokens: number;
	/** The first token count at which the pause / compact-and-resume step applies. */
	pauseStartsAtTokens: number;
	/** The first token count at which no new model call may be sent before reduction. */
	blockMaxTokens: number;
}

export const RETENTION_LADDERS: Readonly<Record<RetentionRole, RoleLadder>> = Object.freeze({
	overleg: Object.freeze({
		normalMaxTokens: 8000,
		replaceToolsMaxTokens: 12000,
		pauseStartsAtTokens: 16001,
		blockMaxTokens: 16001,
	}),
	boss: Object.freeze({
		normalMaxTokens: 32000,
		replaceToolsMaxTokens: 48000,
		pauseStartsAtTokens: 64000,
		blockMaxTokens: 80000,
	}),
	worker: Object.freeze({
		normalMaxTokens: 32000,
		replaceToolsMaxTokens: 48000,
		pauseStartsAtTokens: 64000,
		blockMaxTokens: 80000,
	}),
});

export function ladderFor(role: RetentionRole): RoleLadder {
	return RETENTION_LADDERS[role] ?? RETENTION_LADDERS.boss;
}

/** The Overleg ladder, kept as the default ladder name for callers that do not name a role. */
export const RETENTION_LADDER = RETENTION_LADDERS.overleg;

export type RetentionLevel = "normal" | "replace-tools" | "compact" | "pause" | "block";

export function retentionLevelFor(role: RetentionRole, estimatedTokens: number): RetentionLevel {
	const ladder = ladderFor(role);
	if (!Number.isFinite(estimatedTokens) || estimatedTokens <= ladder.normalMaxTokens) return "normal";
	if (estimatedTokens <= ladder.replaceToolsMaxTokens) return "replace-tools";
	if (estimatedTokens < ladder.pauseStartsAtTokens) return "compact";
	if (estimatedTokens < ladder.blockMaxTokens) return "pause";
	return "block";
}

/** The Overleg ladder level, for callers that do not name a role. */
export function retentionLevel(estimatedTokens: number): RetentionLevel {
	return retentionLevelFor("overleg", estimatedTokens);
}

/* -------------------------------------------------------------------------- *
 * Per-kind tool-output target maxima, in characters (Mark approved 2026-12-25).
 * The full result stays in the session history / on disk and is fetched on demand
 * (read with offset/limit, or context_retrieval); the model sees the bounded view.
 * -------------------------------------------------------------------------- */

export const TOOL_CHAR_TARGETS = Object.freeze({
	gitStatus: 500,
	fileList: 1000,
	passingTest: 500,
	failedTest: 3000,
	search: 2000,
	sourceCode: 6000,
	terminal: 3000,
});

export type ToolOutputKind = keyof typeof TOOL_CHAR_TARGETS;

const GIT_STATUS_RE =
	/^\s*(?:On branch |HEAD detached |Changes not staged |Changes to be committed:|Untracked files:|nothing to commit,|modified: |deleted: |new file: |renamed: )/m;
const TEST_FAIL_RE = /^(?:not ok \d+ - |# fail [1-9])|\bFAIL\b|\bAssertionError\b/m;
const TEST_PASS_RE = /^(?:ok \d+ - |# pass [1-9]|# fail 0\b|PASS\b)|\b\d+ passing/m;
const SEARCH_LINE_RE = /^[\w./@+-]+:\d+[:\s]/m;
const LISTING_LINE_RE = /^[\w.@+/-]+\/?$/;

/** Deterministic classification of one tool result's text (no model, no guess). */
export function classifyToolOutput(toolName: string | undefined, text: string): ToolOutputKind {
	const name = typeof toolName === "string" ? toolName.trim().toLowerCase() : String();
	const body = typeof text === "string" ? text : String();
	if (name === "ls" || name === "list" || name === "list_dir" || name === "list_files" || name === "dir") return "fileList";
	if (name === "grep" || name === "rg" || name === "search" || name === "glob" || name === "find" || name === "context_retrieval") {
		return "search";
	}
	if (name === "read" || name === "view" || name === "cat" || name === "open_file") return "sourceCode";
	if (GIT_STATUS_RE.test(body)) return "gitStatus";
	if (TEST_FAIL_RE.test(body)) return "failedTest";
	if (TEST_PASS_RE.test(body)) return "passingTest";
	const lines = body.split("\n").filter((line) => line.trim() !== "");
	if (lines.length >= 5 && lines.every((line) => LISTING_LINE_RE.test(line.trim()))) return "fileList";
	if (SEARCH_LINE_RE.test(body)) return "search";
	return "terminal";
}

/** The per-kind target maximum in characters for a tool output. */
export function toolCharTarget(toolName: string | undefined, text: string): number {
	return TOOL_CHAR_TARGETS[classifyToolOutput(toolName, text)];
}

/**
 * The effective character cap for one tool output: the smaller of the role's tool cap
 * (Overleg 1,500 · Boss 3,000 · worker 6,000) and the per-kind target maximum.
 */
export function effectiveToolCharCap(role: RetentionRole | undefined, toolName: string | undefined, text: string): number {
	const target = toolCharTarget(toolName, text);
	if (role === undefined) return target;
	return Math.min(toolResultChars(role), target);
}

export interface AfterCompactionBudget {
	/** Distilled state lines from older retained messages, in estimated tokens. */
	lines: number;
	/** Tool-result text kept in the tail, in estimated tokens. */
	tools: number;
	/** The OM compaction summary, in estimated tokens. */
	om: number;
	/** The newest messages kept verbatim, in estimated tokens. */
	recent: number;
	/** The dynamic status block at the bottom, in estimated tokens. */
	status: number;
	/** lines + tools + om + recent + status. */
	total: number;
}

/**
 * Post-compaction component budgets in estimated tokens: 7,500 for Overleg (band
 * 6-8k) and 11,000/11,500 for worker/Boss (band 10-15k), same shape for all three.
 * The distilled state (`lines`) is short/structured: ~1-2k tokens for Overleg/Boss
 * (1,500 each) and ~1k for a worker (1,000), so old research detail and finished
 * work leave the model-facing tail while the session history keeps the full text.
 */
export const AFTER_COMPACTION_BUDGETS: Readonly<Record<RetentionRole, AfterCompactionBudget>> = Object.freeze({
	overleg: Object.freeze({ lines: 1500, tools: 1500, om: 1500, recent: 2000, status: 1000, total: 7500 }),
	boss: Object.freeze({ lines: 1500, tools: 2500, om: 2500, recent: 3500, status: 1500, total: 11500 }),
	worker: Object.freeze({ lines: 1000, tools: 2500, om: 2500, recent: 3500, status: 1500, total: 11000 }),
});

export function afterCompactionBudget(role: RetentionRole): AfterCompactionBudget {
	return AFTER_COMPACTION_BUDGETS[role] ?? AFTER_COMPACTION_BUDGETS.boss;
}

export interface RoleLimits {
	/** Tool-output cap in characters: Overleg 1,500 · Boss 3,000 · worker 6,000. */
	toolChars: number;
	/** Trial context trigger; applied only after the cost/cache measurement (32/48/64k). */
	trialMaxTokens: number;
	/** Post-compaction band in estimated tokens. */
	afterCompactionMinTokens: number;
	afterCompactionMaxTokens: number;
}

export const ROLE_LIMITS: Readonly<Record<RetentionRole, RoleLimits>> = Object.freeze({
	overleg: Object.freeze({
		toolChars: 1500,
		trialMaxTokens: 32000,
		afterCompactionMinTokens: 6000,
		afterCompactionMaxTokens: 8000,
	}),
	boss: Object.freeze({
		toolChars: 3000,
		trialMaxTokens: 48000,
		afterCompactionMinTokens: 10000,
		afterCompactionMaxTokens: 15000,
	}),
	worker: Object.freeze({
		toolChars: 6000,
		trialMaxTokens: 64000,
		afterCompactionMinTokens: 10000,
		afterCompactionMaxTokens: 15000,
	}),
});

export function toolResultChars(role: RetentionRole | undefined): number {
	return (ROLE_LIMITS[role] ?? ROLE_LIMITS.boss).toolChars;
}

/** The categories the retained tail must still carry; verified deterministically. */
export const RETENTION_CATEGORIES = Object.freeze([
	"intent",
	"agreements",
	"constraints",
	"open-work",
	"paths",
	"commands",
	"follow-up",
] as const);

export type RetentionCategory = (typeof RETENTION_CATEGORIES)[number];

const INTENT_RE = /^(?:\*\*|__)?(?:mission|intent|doel|opdracht|task|goal|decision needed|beslissing nodig)\b/i;
/**
 * Structural prefix before an explicit state label: an ISO timestamp (OM summary lines), a
 * list/quote marker, or bold/underline emphasis (`- **Decision:** …`).
 */
const STATE_DECL_PREFIX_RE =
	/(?:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?\s+)?(?:(?:[-*+]|\d+[.)]|>)\s+)?(?:\*\*|__|\*|_)?/;

/** The declaration head: what remains once the structural prefix is stripped. */
function stateDeclaration(line: string): string {
	const match = STATE_DECL_PREFIX_RE.exec(line)!;
	return line.slice(match.index + match[0].length);
}

/**
 * Explicit agreements/decisions only, anchored at the start of the declaration: prose that
 * merely mentions "agreement", "decision" or "approved" (`Wait, the injected instruction
 * says …`, `Let me gather the key evidence …`) is assistant thinking, not retained state.
 * `Decision needed:`/`Beslissing nodig:` are escalations (intent), not agreements.
 */
const AGREEMENT_RE =
	/^(?:agreements?|afspra(?:ak|ken)|decisions?(?!\s+needed\b)|beslissing(?:en)?(?!\s+nodig\b)|besluit(?:en)?|goedgekeurd|approved|akkoord|conclusies?|we decided|we agreed|we chose|besloten)\b/i;
/**
 * Explicit constraints only, anchored at the start of the declaration: a rule sentence or a
 * labeled hard rule (`Hard rule: …`). Words like never/always/do not inside a prose line no
 * longer turn thinking into a constraint; `never mind`/`don't worry` are conversational, not rules.
 */
const CONSTRAINT_RE =
	/^(?:hard[- ]rules?|hard[- ]constraints?|constraints?|beperking(?:en)?|regels?|non[- ]negotiable|(?:must|shall|should)\s+not|mustn't|must never|do not(?!\s+worry\b)|don't(?!\s+worry\b)|never(?!\s+mind\b)|always|nooit|altijd|mag niet|verboden|forbidden|prohibited|required)\b/i;
const OPEN_WORK_RE =
	/^(?:\*\*|__)?(?:open|active|remaining)\s+(?:work|tasks?|points?)\b|^(?:\*\*|__)?(?:tasks?|todos?|next steps?|actiepunt(?:en)?|vervolgstap(?:pen)?|spec|specification|acceptance(?:\s*criteria)?|acceptatie(?:\s*criteria)?|meet|definition of done)\b\s*[:\-–—]|^[-*]\s*\[ \]/i;
const FOLLOW_UP_RE = /^(?:\*\*|__)?(?:do|next action|volgende stap|volgende|vervolg|next step)\b\s*[:\-–—]/i;
/** A path-like token: at least one slash, so `bin/delegate` and `/home/mark/.pi/state` both match. */
const PATH_TOKEN_SPLIT_RE = /[\s"'`()[\]{}<>,;:|]/;
const PATH_TOKEN_RE = /^(?:\/)?(?=[\w.@+/-]*[A-Za-z])(?:[\w.@+-]+\/)+[\w.@+-]+$/;
const COMMAND_SPAN_RE = /`([^`\n]{3,200})`/g;
const COMMAND_HEAD_RE =
	/^(?:\.\/)?(?:bin\/[\w.-]+(?:\s|$)|node |make |git |bash |sh |gw |gh |npm |pnpm |npx |python3? |cargo |go |delegate |space |preflight|test-changed|merge-guard|local-run|jev )/;

/**
 * Exact paths mentioned in a text, in order, deduplicated. Linear in the text length:
 * tokens are split on whitespace/delimiters and each is tested once — no regex that can
 * backtrack over a long run of non-path characters (a 9,000-char tool line stays cheap).
 */
const KNOWN_PATH_ROOTS =
	/^(?:bin|agent|script|scripts|doc|docs|lib|src|config|state|pkg|sandbox|git-hooks|app)$/i;

/**
 * A path token that is credibly a filesystem path rather than prose or code contrasting two
 * words (`head/rg`, `user/assistant`, `offset/limit`). Absolute/dot paths, paths with a
 * file extension or a technical segment, short-segment fixtures (`ab/c`), and known project
 * roots are kept; bare `word/word` prose is not.
 */
function isCrediblePath(token: string): boolean {
	if (token.startsWith("/") || token.startsWith("~")) return true;
	if (token.length <= 4) return true; // tiny fixtures: ab/c, x/yy
	const segments = token.split("/");
	if (segments.some((s) => /[._@\d-]/.test(s))) return true;
	return KNOWN_PATH_ROOTS.test(segments[0]);
}

export function extractPaths(text: string): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	for (const raw of text.split(PATH_TOKEN_SPLIT_RE)) {
		const token = raw.replace(/[.:,;]+$/, "");
		if (token.length < 4 || seen.has(token)) continue;
		if (!PATH_TOKEN_RE.test(token)) continue;
		if (!isCrediblePath(token)) continue;
		seen.add(token);
		out.push(token);
	}
	return out;
}

/** Exact commands (backticked invocations) mentioned in a text, in order, deduplicated. */
export function extractCommands(text: string): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	for (const match of text.matchAll(COMMAND_SPAN_RE)) {
		const span = match[1].trim();
		if (!COMMAND_HEAD_RE.test(span) || seen.has(span)) continue;
		seen.add(span);
		out.push(span);
	}
	return out;
}

/** Current branch named in text: git status `On branch X` or an explicit `Branch: X` line. */
const BRANCH_LINE_RE = /^\s*(?:On branch\s+([\w./-]+)|(?:current\s+)?branch\s*[:=]\s*([\w./-]+))/im;

export function extractBranch(text: string): string | undefined {
	const match = BRANCH_LINE_RE.exec(text);
	if (!match) return undefined;
	return match[1] === undefined ? match[2] : match[1];
}

/** One git status long-form line (`modified: x`), a porcelain line, or a diff file header. */
const STATUS_LINE_RE = /^\s*(?:modified|new file|deleted|renamed|copied):(.*)/;
const PORCELAIN_LINE_RE = /^[ MADRCU?!]{2}\s+(\S+)\s*$/;
const DIFF_FILE_RE = /^(?:\+\+\+ b\/|--- a\/)(\S+)\s*$/;
const CHANGED_FILES_LABEL_RE = /^(?:changed|modified) files?\s*:\s*(.*)/i;

/**
 * Files a git status/diff-shaped text reports as changed, or an explicit `Changed files: …`
 * line, in order and deduplicated. `renamed: a -> b` yields both paths; `/dev/null` is skipped.
 */
export function extractChangedFiles(text: string): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	const add = (value: string): void => {
		const file = value.trim().replace(/^["'`]+|[`"']+$/g, "");
		if (!file || file === "/dev/null" || /^\d+$/.test(file) || seen.has(file)) return;
		seen.add(file);
		out.push(file);
	};
	for (const raw of text.split("\n")) {
		const label = CHANGED_FILES_LABEL_RE.exec(raw.trim());
		if (label) {
			for (const path of extractPaths(label[1])) add(path);
			continue;
		}
		let value: string | undefined;
		const status = STATUS_LINE_RE.exec(raw);
		if (status) value = status[1];
		else {
			const porcelain = PORCELAIN_LINE_RE.exec(raw);
			if (porcelain) value = porcelain[1];
			else {
				const diff = DIFF_FILE_RE.exec(raw);
				if (diff) value = diff[1];
			}
		}
		if (value === undefined) continue;
		const arrow = value.indexOf(" -> ");
		if (arrow === -1) add(value);
		else {
			add(value.slice(0, arrow));
			add(value.slice(arrow + 4));
		}
	}
	return out;
}

export interface RetentionState {
	intent: string[];
	agreements: string[];
	constraints: string[];
	"open-work": string[];
	"follow-up": string[];
	paths: string[];
	commands: string[];
}

/** Lines/values a text carries for each retained category; no disk, no guess. */
export function findRetentionState(text: string): RetentionState {
	const state: RetentionState = {
		intent: [],
		agreements: [],
		constraints: [],
		"open-work": [],
		"follow-up": [],
		paths: extractPaths(text),
		commands: extractCommands(text),
	};
	for (const raw of text.split("\n")) {
		const line = raw.trim();
		const decl = stateDeclaration(line);
		if (INTENT_RE.test(line)) state.intent.push(line);
		if (AGREEMENT_RE.test(decl)) state.agreements.push(line);
		if (CONSTRAINT_RE.test(decl)) state.constraints.push(line);
		if (OPEN_WORK_RE.test(line)) state["open-work"].push(line);
		if (FOLLOW_UP_RE.test(line)) state["follow-up"].push(line);
	}
	return state;
}

export interface MissingRetention {
	category: RetentionCategory;
	value: string;
}

/**
 * Deterministic retention check: every intent/agreement/constraint/open-work/follow-up line
 * (compared on its first 80 characters, so a clipped line still counts) and every path or
 * command the retained narrative had must still be present after retention.
 */
export function verifyRetention(before: string, after: string | readonly string[]): { ok: boolean; missing: MissingRetention[] } {
	const had = findRetentionState(before);
	const kept: readonly string[] = Array.isArray(after) ? after : [after as string];
	const missing: MissingRetention[] = [];
	const seen = new Set<string>();
	const check = (category: RetentionCategory, value: string): void => {
		const key = `${category}\u0000${value}`;
		if (seen.has(key)) return;
		seen.add(key);
		if (!kept.some((part) => part.includes(value))) missing.push({ category, value });
	};
	// A clipped footer carries an explicit clip marker; values beyond the clip live in the
	// session history and are not a false "would drop" report. Real missing values still fail.
	const clippedFooter = kept.some((part) => {
		const markerAt = part.indexOf("[clipped by context-retention:");
		if (markerAt === -1) return false;
		const beforeMarker = part.slice(0, markerAt);
		return /(?:^|\n)(?:Paths|Commands):/.test(beforeMarker);
	});
	for (const category of ["intent", "agreements", "constraints", "open-work", "follow-up"] as const) {
		for (const line of had[category]) check(category, stateHead(line, 80));
	}
	if (!clippedFooter) {
		for (const path of had.paths.slice(0, 40)) check("paths", path);
		for (const command of had.commands.slice(0, 40)) check("commands", command);
	}
	return { ok: missing.length === 0, missing };
}

/* -------------------------------------------------------------------------- *
 * The retention transform: pure, deterministic, model-facing only.
 *
 * The session ledger, `event.messages` and every unchanged message object keep
 * their identity; older detail stays in the ledger/on disk and is fetched on
 * demand. Everything before the last compaction summary stays byte-identical
 * (the cache prefix that hit keeps hitting); the distilled state and the dynamic
 * status are appended at the bottom; a state/status message from an earlier pass
 * is stripped so history is never duplicated. Tool call/result pairing stays
 * valid (old results are replaced in place; an assistant tool-call message is
 * only dropped together with its own results) and errors are never truncated.
 * -------------------------------------------------------------------------- */

export const RETENTION_MARKER_PREFIX = "[pi context-retention]";

/** OM's own token estimate: ceil(chars / 4). Character counts are exact. */
export function retentionTokens(chars: number): number {
	return Math.ceil(chars / 4);
}

export interface RetentionOptions {
	enabled: boolean;
	role: RetentionRole;
	budget: AfterCompactionBudget;
	/** Per-tool-result character cap for the role (Overleg 1,500 · Boss 3,000 · worker 6,000). */
	toolChars: number;
}

export function readRetentionOptions(env: NodeJS.ProcessEnv = process.env, sessionFile?: string): RetentionOptions {
	const role = retentionRole(env, sessionFile);
	return {
		enabled: retentionEnabled(env, sessionFile),
		role,
		budget: afterCompactionBudget(role),
		toolChars: toolResultChars(role),
	};
}

/** JSON text of a value; a value JSON cannot serialize (circular, function) becomes a named marker. */
export function safeJson(value: unknown): string {
	try {
		const json = JSON.stringify(value);
		return typeof json === "string" ? json : "[unserializable]";
	} catch {
		return "[unserializable]";
	}
}

/** Model-facing text of one transcript message: content text, thinking, tool-call arguments and summary. */
export function messageText(msg: any): string {
	if (!msg) return String();
	if (typeof msg.summary === "string") return msg.summary;
	const parts: string[] = [];
	const content = msg.content;
	if (typeof content === "string") parts.push(content);
	else if (Array.isArray(content)) {
		for (const block of content) {
			if (!block) continue;
			if (block.type === "text" && typeof block.text === "string") parts.push(block.text);
			else if (block.type === "thinking" && typeof block.thinking === "string") parts.push(block.thinking);
			else if (block.type === "toolCall") {
				if (typeof block.name === "string") parts.push(block.name);
				if (block.arguments !== undefined) parts.push(safeJson(block.arguments));
			}
		}
	}
	if (Array.isArray(msg.toolCalls)) parts.push(safeJson(msg.toolCalls));
	return parts.join("\n");
}

/** Not-mid-surrogate-pair index, so a clip never leaves a lone half of an emoji. */
export function safeCut(text: string, index: number): number {
	const prev = text.charCodeAt(index - 1);
	const next = text.charCodeAt(index);
	return prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff ? index - 1 : index;
}

/** Clip one string to maxChars with an explicit marker; the result never exceeds maxChars. */
export function clipText(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	const marker = ` …[clipped by context-retention: original=${text.length} chars]`;
	const room = Math.max(0, maxChars - marker.length);
	return `${text.slice(0, safeCut(text, room))}${marker}`;
}

export function clipToolText(text: string, maxChars: number, path?: string): string {
	// Only called for text longer than maxChars; the marker carries the provenance and the path.
	const at = path === undefined ? "" : ` path=${path}`;
	const marker = ` …[clipped by context-retention: original=${text.length} chars${at}; full original in session history, re-read with offset/limit or context_retrieval]`;
	const room = Math.max(0, maxChars - marker.length);
	if (room === 0) return marker.slice(0, maxChars);
	return `${text.slice(0, safeCut(text, room))}${marker}`;
}

export function isRetentionStateMessage(msg: any): boolean {
	return typeof msg?.content === "string" && msg.content.startsWith(`${RETENTION_MARKER_PREFIX} retained state`);
}

/** The lines/paths/commands an earlier pass already distilled (carried, never duplicated or lost). */
export function parseStateMessage(text: string): { lines: string[]; paths: string[]; commands: string[] } {
	const lines: string[] = [];
	const paths: string[] = [];
	const commands: string[] = [];
	for (const raw of text.split("\n")) {
		const line = raw.trim();
		if (line.startsWith("- ")) lines.push(line.slice(2));
		else if (line.startsWith("Paths:")) {
			for (const part of line.slice(6).split(",")) {
				const value = part.trim();
				if (value) paths.push(value);
			}
		} else if (line.startsWith("Commands:")) {
			for (const match of line.matchAll(/`([^`]+)`/g)) commands.push(match[1]);
		}
	}
	return { lines, paths, commands };
}

function isRetentionStatusMessage(msg: any): boolean {
	return typeof msg?.content === "string" && msg.content.startsWith(`${RETENTION_MARKER_PREFIX} status`);
}

/** A synthetic state/status message from an earlier pass (stripped, never duplicated). */
export function isRetentionMessage(msg: any): boolean {
	return isRetentionStateMessage(msg) || isRetentionStatusMessage(msg);
}

/** Exact model-facing character count of a payload (what the provider receives, minus prompt/tools). */
export function payloadChars(messages: readonly any[]): number {
	let total = 0;
	for (const msg of messages) total += messageText(msg).length;
	return total;
}

export function payloadTokens(messages: readonly any[]): number {
	return retentionTokens(payloadChars(messages));
}

export interface PayloadComponents {
	/** Estimated tokens per component (exact character counts in `chars`). */
	summary: number;
	tools: number;
	recent: number;
	lines: number;
	status: number;
	other: number;
	total: number;
	chars: { summary: number; tools: number; recent: number; lines: number; status: number; other: number; total: number };
}

/** Exact character counts and estimated tokens per payload component. */
export function payloadComponents(messages: readonly any[]): PayloadComponents {
	const chars = { summary: 0, tools: 0, recent: 0, lines: 0, status: 0, other: 0, total: 0 };
	for (const msg of messages) {
		const n = messageText(msg).length;
		chars.total += n;
		if (msg?.role === "compactionSummary" || msg?.role === "branchSummary") chars.summary += n;
		else if (msg?.role === "toolResult") chars.tools += n;
		else if (isRetentionStateMessage(msg)) chars.lines += n;
		else if (isRetentionStatusMessage(msg)) chars.status += n;
		else if (msg?.role === "user" || msg?.role === "assistant" || msg?.role === "bashExecution" || msg?.role === "custom") {
			chars.recent += n;
		} else chars.other += n;
	}
	return {
		summary: retentionTokens(chars.summary),
		tools: retentionTokens(chars.tools),
		recent: retentionTokens(chars.recent),
		lines: retentionTokens(chars.lines),
		status: retentionTokens(chars.status),
		other: retentionTokens(chars.other),
		total: retentionTokens(chars.total),
		chars,
	};
}

export function hasToolCalls(msg: any): boolean {
	if (Array.isArray(msg.content) && msg.content.some((block: any) => block?.type === "toolCall")) return true;
	return Array.isArray(msg.toolCalls) && msg.toolCalls.length > 0;
}

export function lineCharsOf(msg: any): number {
	if (!msg || msg.role === "toolResult") return 0;
	if (Array.isArray(msg.content)) {
		let total = 0;
		for (const block of msg.content) {
			if (block?.type === "text" && typeof block.text === "string") total += block.text.length;
			else if (block?.type === "thinking" && typeof block.thinking === "string") total += block.thinking.length;
			else if (block?.type === "toolCall") {
				total += typeof block.name === "string" ? block.name.length : 0;
				if (block.arguments !== undefined) total += safeJson(block.arguments).length;
			}
		}
		if (Array.isArray(msg.toolCalls)) total += safeJson(msg.toolCalls).length;
		return total;
	}
	if (typeof msg.content === "string") return msg.content.length;
	return messageText(msg).length;
}

type UnitKind = "system" | "tool" | "lines";

interface RetentionUnit {
	kind: UnitKind;
	start: number;
	end: number;
	lineChars: number;
	toolChars: number;
}

/** Group the retained tail into units: a plain message, or an assistant tool-call message plus its results. */
export function buildUnits(messages: readonly any[]): RetentionUnit[] {
	const units: RetentionUnit[] = [];
	let i = 0;
	while (i < messages.length) {
		const msg = messages[i];
		const role = msg.role;
		if (role !== "user" && role !== "assistant" && role !== "toolResult") {
			units.push({ kind: "system", start: i, end: i + 1, lineChars: 0, toolChars: 0 });
			i += 1;
			continue;
		}
		if (role === "toolResult") {
			units.push({ kind: "tool", start: i, end: i + 1, lineChars: 0, toolChars: messageText(msg).length });
			i += 1;
			continue;
		}
		if (role === "assistant" && hasToolCalls(msg)) {
			let j = i + 1;
			let toolChars = 0;
			while (j < messages.length && messages[j].role === "toolResult") {
				toolChars += messageText(messages[j]).length;
				j += 1;
			}
			units.push({ kind: "tool", start: i, end: j, lineChars: lineCharsOf(msg), toolChars });
			i = j;
			continue;
		}
		units.push({ kind: "lines", start: i, end: i + 1, lineChars: lineCharsOf(msg), toolChars: 0 });
		i += 1;
	}
	return units;
}

/** The compact stub that replaces an old tool result; names the path when there is one. */
export function toolStubText(msg: any, originalChars: number): string {
	const who = typeof msg?.toolName === "string" ? ` tool=${msg.toolName}` : "";
	const call = typeof msg?.toolCallId === "string" ? ` call=${msg.toolCallId}` : "";
	const path = extractPaths(messageText(msg))[0];
	const at = path === undefined ? "" : ` path=${path}`;
	return (
		`${RETENTION_MARKER_PREFIX} old tool result replaced:${who}${call}${at} original=${originalChars} chars. ` +
		"Full original in session history (same session); re-read with offset/limit or context_retrieval."
	);
}

export function boundToolMessage(msg: any, maxChars: number): any {
	if (!Array.isArray(msg.content)) return msg;
	const path = extractPaths(messageText(msg))[0];
	let touched = false;
	const content = msg.content.map((block: any) => {
		if (!block || block.type !== "text" || typeof block.text !== "string") return block;
		if (block.text.length <= maxChars) return block;
		touched = true;
		return { ...block, text: clipToolText(block.text, maxChars, path) };
	});
	return touched ? { ...msg, content } : msg;
}

/**
 * The newest tail unit that carries a failed/error tool result (a failed test output or an
 * `isError` result). A worker keeps it in the retained tail even when an older unit would be
 * dropped, so the last failure stays visible; the full output also stays in the session history.
 */
function isFailedToolResult(msg: any): boolean {
	if (msg.role !== "toolResult") return false;
	if (msg.isError === true) return true;
	return classifyToolOutput(msg.toolName, messageText(msg)) === "failedTest";
}

function newestFailedToolUnit(units: readonly RetentionUnit[], tail: readonly any[]): number {
	for (let u = units.length - 1; u >= 0; u -= 1) {
		const unit = units[u];
		if (tail.slice(unit.start, unit.end).some(isFailedToolResult)) return u;
	}
	return -1;
}

export function clipMessage(msg: any, maxChars: number): any {
	if (!msg) return msg;
	if (typeof msg.content === "string") return { ...msg, content: clipText(msg.content, maxChars) };
	if (!Array.isArray(msg.content)) return msg;
	let remaining = maxChars;
	const blocks = msg.content.map((block: any) => {
		if (!block || block.type !== "text" || typeof block.text !== "string") return block;
		if (block.text.length <= remaining) {
			remaining -= block.text.length;
			return block;
		}
		const text = clipText(block.text, Math.max(200, remaining));
		remaining = 0;
		return { ...block, text };
	});
	return { ...msg, content: blocks };
}

export interface RetentionResult {
	messages: any[];
	changed: boolean;
	level: RetentionLevel;
	role: RetentionRole;
	/** Estimated tokens before and after (OM ceil(chars/4)); chars are exact. */
	tokensBefore: number;
	tokensAfter: number;
	after: PayloadComponents;
	keptUnits: number;
	droppedUnits: number;
	stubbedToolResults: number;
	verification: { ok: boolean; missing: MissingRetention[] };
	blocked: boolean;
	reason?: string;
}

/**
 * Shorten the model-facing retained tail to the current task state. Pure and deterministic: the
 * same input always yields byte-identical output. Returns the original array unchanged when
 * retention is off, when there is nothing to do, or when the deterministic retention check would
 * lose intent/agreement/constraint/open-work/path/command/follow-up (fail open, named reason).
 */
export function retainTail(messages: any[], options: RetentionOptions): RetentionResult {
	const input = Array.isArray(messages) ? messages : [];
	const carried = input.filter(isRetentionStateMessage).map((msg) => String(msg.content)).join("\n");
	const source = input.filter((msg) => !isRetentionMessage(msg));
	const stripped = source.length !== input.length;
	const tokensBefore = payloadTokens(source);
	const ladder = ladderFor(options.role);
	const level = retentionLevelFor(options.role, tokensBefore);
	let lastSummary = -1;
	source.forEach((msg, i) => {
		if (msg.role === "compactionSummary") lastSummary = i;
	});
	const hasSummary = lastSummary >= 0;
	const full = hasSummary || level === "compact" || level === "pause" || level === "block";

	const plain = (changedStripped: boolean, reason?: string): RetentionResult => {
		const out = changedStripped ? source : input;
		const after = payloadComponents(out);
		return {
			messages: out,
			changed: changedStripped,
			level,
			role: options.role,
			tokensBefore,
			tokensAfter: after.total,
			after,
			keptUnits: 0,
			droppedUnits: 0,
			stubbedToolResults: 0,
			verification: { ok: true, missing: [] },
			blocked: after.total >= ladder.blockMaxTokens,
			...(reason === undefined ? {} : { reason }),
		};
	};

	if (!options.enabled) return plain(stripped);
	if (!full && level === "normal") return plain(stripped);

	// Everything up to and including the last compaction summary stays byte-identical: the cache
	// prefix that already hit keeps hitting.
	const prefix = source.slice(0, lastSummary + 1);
	const tail = source.slice(lastSummary + 1);
	const units = buildUnits(tail);

	const recentMax = options.budget.recent * 4;
	const toolsMax = options.budget.tools * 4;
	const linesMax = options.budget.lines * 4;
	const statusMax = options.budget.status * 4;

	// 1. Select units newest-first. The newest turn and the newest user message (the task) are
	//    always kept, even when a single message alone is over budget (it is clipped later); older
	//    units follow the budgets: with full budgets they are dropped and distilled into the state
	//    lines; at replace-tools they stay and only old tool results are stubbed. During a long
	//    uninterrupted tool chain there is one user message at the start, so the chain itself is
	//    budgeted and only its newest turn stays verbatim.
	const newestUnit = units.findLastIndex((unit) => unit.kind !== "system");
	const newestUserUnit = units.findLastIndex((unit) => tail[unit.start].role === "user");
	const failedUnit = options.role === "worker" ? newestFailedToolUnit(units, tail) : -1;
	const forced = (u: number): boolean =>
		units[u].kind === "system" || u === newestUnit || u === newestUserUnit || u === failedUnit;
	const keep = new Set<number>();
	let droppedUnits = 0;
	let linesUsed = 0;
	let toolsUsed = 0;
	for (let u = units.length - 1; u >= 0; u -= 1) {
		const unit = units[u];
		if (!full) {
			keep.add(u);
			continue;
		}
		if (forced(u)) {
			keep.add(u);
			linesUsed += unit.lineChars;
			toolsUsed += unit.toolChars;
			continue;
		}
		const fits = linesUsed + unit.lineChars <= recentMax && toolsUsed + unit.toolChars <= toolsMax;
		if (!fits) {
			droppedUnits += 1;
			continue;
		}
		keep.add(u);
		linesUsed += unit.lineChars;
		toolsUsed += unit.toolChars;
	}
	const keptOrder = [...keep].sort((a, b) => a - b);

	// 2. Kept tool results: the newest ones stay (bounded to the role cap); older ones are replaced
	//    in place by a compact stub so the tool call/result pairing stays valid.
	const keptToolIndexes: number[] = [];
	for (const u of keptOrder) {
		const unit = units[u];
		for (let k = unit.start; k < unit.end; k += 1) {
			if (tail[k].role === "toolResult") keptToolIndexes.push(k);
		}
	}
	const toolKeep = new Map<number, boolean>();
	const failedToolIndexes = new Set<number>();
	if (failedUnit >= 0) {
		const unit = units[failedUnit];
		for (let k = unit.start; k < unit.end; k += 1) failedToolIndexes.add(k);
	}
	let toolCharsUsed = 0;
	for (const idx of [...keptToolIndexes].reverse()) {
		const msg = tail[idx];
		const original = messageText(msg).length;
		const bounded = msg.isError === true ? original : Math.min(original, options.toolChars);
		const fitsTools = failedToolIndexes.has(idx) || toolCharsUsed + bounded <= toolsMax;
		toolKeep.set(idx, fitsTools);
		if (fitsTools) toolCharsUsed += bounded;
	}

	// 3. Emit the kept messages, in order; the recent (lines) budget is allocated newest-first so
	//    the newest turn is what survives when a single message alone is over budget.
	const realKept = keptOrder.filter((u) => units[u].kind !== "system");
	const entries: { msg: any }[] = [];
	let stubbedToolResults = 0;
	for (const u of keptOrder) {
		const unit = units[u];
		for (let k = unit.start; k < unit.end; k += 1) {
			const msg = tail[k];
			if (msg.role === "toolResult") {
				if (msg.isError === true) {
					entries.push({ msg });
					continue;
				}
				if (toolKeep.get(k) === true) {
					entries.push({ msg: boundToolMessage(msg, options.toolChars) });
				} else {
					stubbedToolResults += 1;
					entries.push({
						msg: { ...msg, content: [{ type: "text", text: toolStubText(msg, messageText(msg).length) }] },
					});
				}
				continue;
			}
			entries.push({ msg });
		}
	}
	let remainingRecent = recentMax;
	const clippedEntries = new Map<number, any>();
	for (let i = entries.length - 1; i >= 0; i -= 1) {
		const msg = entries[i].msg;
		if (msg.role !== "user" && msg.role !== "assistant") continue;
		const len = lineCharsOf(msg);
		if (len <= remainingRecent) {
			remainingRecent -= len;
			continue;
		}
		clippedEntries.set(i, clipMessage(msg, Math.max(200, remainingRecent)));
		remainingRecent = 0;
	}
	const keptMessages: any[] = entries.map((entry, i) => clippedEntries.get(i) ?? entry.msg);

	// 4. Distil the dropped messages into the retained-state lines (intent, agreements, constraints,
	//    open work, exact paths/commands, follow-up) — never a silent drop.
	const narrativeBefore = tail
		.filter((m) => m.role !== "toolResult")
		.map(messageText);
	let stateText = "";
	if (droppedUnits > 0 || carried.length > 0) {
		let droppedNarrative = "";
		let droppedToolsText = "";
		for (const [u, unit] of units.entries()) {
			if (keep.has(u)) continue;
			for (let k = unit.start; k < unit.end; k += 1) {
				if (tail[k].role === "toolResult") droppedToolsText += messageText(tail[k]) + "\n";
				else droppedNarrative += messageText(tail[k]) + "\n";
			}
		}
		const droppedState = findRetentionState(droppedNarrative);
		const before = parseStateMessage(carried);
		const matched = new Set<string>();
		for (const category of ["intent", "agreements", "constraints", "open-work", "follow-up"] as const) {
			for (const line of droppedState[category]) matched.add(line);
		}
		const stateLines: string[] = [];
		const seenState = new Set<string>();
		// Duplicate chronology is removed: a state line or pointer the OM summary already carries
		// (the prefix above) is not repeated in the distilled state.
		const summaryText = messageText(source[lastSummary]);
		const addStateLine = (line: string, clip: boolean): void => {
			const key = line.slice(0, 80);
			if (seenState.has(key) || summaryText.includes(key)) return;
			seenState.add(key);
			stateLines.push(clip ? clipText(line, 400) : line);
		};
		const hasFreshFollowUp =
			droppedState["follow-up"].length > 0 ||
			keptMessages.some(
				(m) =>
					(m.role === "user" || m.role === "assistant") &&
					messageText(m).split("\n").some((raw) => FOLLOW_UP_RE.test(stateDeclaration(raw.trim()))),
			);
		for (const line of before.lines) {
			// A newer follow-up/Do line in this pass supersedes an old retained one; carrying it
			// forward forever would keep a completed instruction in the active state.
			if (hasFreshFollowUp && FOLLOW_UP_RE.test(stateDeclaration(line.trim()))) continue;
			addStateLine(line, false);
		}
		// A worker keeps its operational state: current branch and changed files (from the
		// dropped narrative and the dropped tool outputs, e.g. git status/diff). Overleg and the
		// Boss keep only explicit task state (agreements, decisions, constraints, open work, next
		// action), so old research detail does not sit in their tail.
		if (options.role === "worker") {
			const scan = `${droppedNarrative}\n${droppedToolsText}`;
			const branch = extractBranch(scan);
			if (branch !== undefined) addStateLine(`Branch: ${branch}`, true);
			const changed = extractChangedFiles(scan);
			if (changed.length > 0) addStateLine(`Changed files: ${changed.join(", ")}`, true);
		}
		for (const raw of droppedNarrative.split("\n")) {
			const line = raw.trim();
			if (!line || !matched.has(line)) continue;
			addStateLine(line, true);
		}
		const paths: string[] = [];
		const commands: string[] = [];
		for (const value of [...droppedState.paths, ...before.paths]) {
			if (!isCrediblePath(value) || paths.includes(value) || summaryText.includes(value)) continue;
			paths.push(value);
		}
		for (const value of [...droppedState.commands, ...before.commands]) {
			if (commands.includes(value) || summaryText.includes(value)) continue;
			commands.push(value);
		}
		const header =
			`${RETENTION_MARKER_PREFIX} retained state: distilled from ${droppedUnits} dropped message(s) of this same ` +
			"session; full text stays in the session history (fetch on demand with read offset/limit or context_retrieval).";
		const footerParts: string[] = [];
		if (paths.length > 0) footerParts.push(`Paths: ${paths.join(", ")}`);
		if (commands.length > 0) {
			footerParts.push(`Commands: ${commands.map((c) => `\`${c}\``).join(", ")}`);
		}
		const footer = footerParts.join("\n");
		const reserve = footer.length > 0 ? footer.length + 1 : 0;
		const lines: string[] = [header];
		let used = header.length + 1;
		let included = 0;
		for (const line of stateLines) {
			const cost = 2 + line.length + 1;
			if (used + cost + reserve > linesMax) break;
			lines.push(`- ${line}`);
			used += cost;
			included += 1;
		}
		if (stateLines.length > included) {
			lines.push(
				`[... ${stateLines.length - included} state line(s) omitted by context-retention; the session history keeps them]`,
			);
		}
		if (footer.length > 0) {
			const room = Math.max(0, linesMax - used - 1);
			lines.push(clipText(footer, room));
		}
		stateText = clipText(lines.join("\n"), linesMax);
	}

	// 5. Deterministic retention check: when a category would be lost, leave the tail as it was.
	const provisional = [...prefix, ...keptMessages];
	if (stateText !== "") provisional.push({ role: "user", content: stateText });
	const verification = verifyRetention(narrativeBefore.join("\n"), provisional.map(messageText));
	if (!verification.ok) {
		const sample = verification.missing
			.slice(0, 3)
			.map((m) => `${m.category}: ${m.value}`)
			.join("; ");
		return {
			...plain(stripped, `context-retention would drop ${verification.missing.length} retained state item(s): ${sample}`),
			verification,
		};
	}

	// 6. The dynamic status goes at the very bottom, so the prefix above stays cache-stable.
	const keptUnits = realKept.length;
	const ladderMax = ladder.blockMaxTokens > ladder.pauseStartsAtTokens ? ladder.pauseStartsAtTokens : ladder.blockMaxTokens - 1;
	const buildStatus = (tokensAfterValue: number, blockReason?: string): string => {
		const lines = [
			`${RETENTION_MARKER_PREFIX} status: level=${level} role=${options.role} session=same ` +
				`est.tokens=${tokensBefore}->${tokensAfterValue} target<=${options.budget.total} after compaction ` +
				`(ladder ${ladder.normalMaxTokens}/${ladder.replaceToolsMaxTokens}/${ladderMax})`,
			`kept units=${keptUnits} messages=${keptMessages.length} dropped=${droppedUnits} tool results stubbed=${stubbedToolResults} ` +
				"verification=ok",
		];
		if (
			ladder.blockMaxTokens > ladder.pauseStartsAtTokens &&
			tokensBefore >= ladder.pauseStartsAtTokens &&
			tokensAfterValue < ladder.blockMaxTokens
		) {
			lines.push(
				`PAUSED/COMPACTED: the payload was ${tokensBefore} est. tokens (at or above ${ladder.pauseStartsAtTokens}); ` +
					`compacted to ${tokensAfterValue} and resumes automatically in this same session — no abort, no work lost, ` +
					"no cloud fallback; originals stay in the session history.",
			);
		}
		if (blockReason !== undefined) {
			lines.push(
				`BLOCKED/DEFERRED: ${blockReason} — same session and worker; ` +
					"no new model call before reduction; continue after compaction or a smaller step; originals stay in the session history.",
			);
		}
		return clipText(lines.join("\n"), statusMax);
	};
	let statusText = buildStatus(retentionTokens(payloadChars(provisional)));
	let out = [...provisional, { role: "user", content: statusText }];
	let tokensAfter = payloadTokens(out);
	let blocked = tokensAfter >= ladder.blockMaxTokens;
	let reason: string | undefined;
	if (blocked) {
		reason = `payload is still ${tokensAfter} est. tokens >= ${ladder.blockMaxTokens} after retention`;
		statusText = buildStatus(tokensAfter, reason);
		out = [...provisional, { role: "user", content: statusText }];
		tokensAfter = payloadTokens(out);
	}

	return {
		messages: out,
		changed: true,
		level,
		role: options.role,
		tokensBefore,
		tokensAfter,
		after: payloadComponents(out),
		keptUnits,
		droppedUnits,
		stubbedToolResults,
		verification,
		blocked,
		...(reason === undefined ? {} : { reason }),
	};
}

/** A line key: leading timestamp stripped, trimmed, first max chars (default 60). */
export function stateHead(line: string, max = 60): string {
	return String(line ?? "")
		.replace(/^\s*\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?\s/, "")
		.trim()
		.slice(0, max);
}

/** Narrative text of the newest turn (from the newest user message on), which retention always keeps. */
export function currentTurnText(messages: readonly any[]): string {
	let from = 0;
	messages.forEach((msg, i) => {
		if (msg.role === "compactionSummary") from = i + 1;
	});
	const lastUser = messages.findLastIndex((msg) => msg.role === "user");
	from = Math.max(from, lastUser);
	const parts: string[] = [];
	for (let i = from; i < messages.length; i += 1) {
		const msg = messages[i];
		if (msg.role === "toolResult") continue;
		parts.push(messageText(msg));
	}
	return parts.join("\n");
}
