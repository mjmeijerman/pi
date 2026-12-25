/**
 * Context settings and role-aware token limits for the calm footer.
 *
 * Reads the same JSON files as `bin/context-settings` and the Chat mod:
 *   <state>/context-settings.json                 global
 *   <state>/spaces/<slug>/context-settings.json   per space (wins over global)
 * with defaults max_context_tokens=120000 and overleg_max_context_tokens=16000.
 * Overleg sessions use overleg_max_context_tokens; Boss and worker sessions use
 * max_context_tokens.
 */
import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { homedir } from "node:os";
import { fmtUsageTokens } from "./usage-format.ts";

export const DEFAULT_MAX_CONTEXT_TOKENS = 120000;
export const DEFAULT_OVERLEG_MAX_CONTEXT_TOKENS = 16000;

function settingObject(value: unknown): Record<string, unknown> {
	if (typeof value === "string") {
		try {
			value = JSON.parse(value);
		} catch {
			// Invalid JSON stays a non-object string and is rejected below.
		}
	}
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

function positiveTokens(value: unknown): number | undefined {
	return Number.isInteger(value) && (value as number) > 0 ? (value as number) : undefined;
}

export interface ContextLimits {
	max_context_tokens: number;
	overleg_max_context_tokens: number;
}

/** Merge global and per-space settings: a valid space key wins over global, then default. */
export function parseContextSettings(globalSettings?: unknown, spaceSettings?: unknown): ContextLimits {
	const g = settingObject(globalSettings);
	const s = settingObject(spaceSettings);
	const pick = (key: string, def: number) => positiveTokens(s[key]) ?? positiveTokens(g[key]) ?? def;
	return {
		max_context_tokens: pick("max_context_tokens", DEFAULT_MAX_CONTEXT_TOKENS),
		overleg_max_context_tokens: pick("overleg_max_context_tokens", DEFAULT_OVERLEG_MAX_CONTEXT_TOKENS),
	};
}

/** The effective limit for a role: Overleg uses overleg_max_context_tokens. */
export function tokenLimitFor(limits: ContextLimits, role?: string): number {
	const overleg = String(role).trim().toLowerCase() === "overleg";
	return overleg
		? positiveTokens(limits?.overleg_max_context_tokens) ?? DEFAULT_OVERLEG_MAX_CONTEXT_TOKENS
		: positiveTokens(limits?.max_context_tokens) ?? DEFAULT_MAX_CONTEXT_TOKENS;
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

/** Read global and (when the slug is known) per-space context settings with defaults. */
export function readContextSettings(
	state: string = stateDir(),
	slug?: string | null,
	env: NodeJS.ProcessEnv = process.env,
): ContextLimits {
	const globalSettings = readJsonFile(join(state, "context-settings.json"));
	const spaceSettings = slug
		? readJsonFile(join(state, "spaces", slug, "context-settings.json"))
		: undefined;
	return parseContextSettings(globalSettings, spaceSettings);
}

function canonical(folder: string): string {
	try {
		return realpathSync(folder);
	} catch {
		return resolve(folder);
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

/** Is this session the Overleg role: PI_SPACE_ROLE=overleg or the overleg.jsonl session? */
export function roleForSession(
	sessionFile: string | undefined,
	env: NodeJS.ProcessEnv = process.env,
): "overleg" | "boss" {
	const role = env.PI_SPACE_ROLE;
	if (typeof role === "string" && role.trim().toLowerCase() === "overleg") return "overleg";
	if (typeof sessionFile === "string" && basename(sessionFile) === "overleg.jsonl") return "overleg";
	return "boss";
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
