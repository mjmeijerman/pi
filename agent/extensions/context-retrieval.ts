/**
 * context-retrieval — an opt-in, bounded Pi retrieval tool over the existing local
 * FTS5 indexes built by `bin/memory-search` and `bin/project-symbol-index`.
 *
 * Radar basis: blip 29 harness quality evaluation (Assess), blip 5 progressive
 * context disclosure (Adopt). Requirements 11-15 of specs/areas/context-budget.md:
 * local FTS5 indexes exist for OM memory/archives and project symbols/headings,
 * and this tool is the bounded read path — citations, deterministic small
 * results, strict active session/project scope, no whole files, no raw secret
 * material and no cross-project leakage. Before this, retrieving one remembered
 * decision or symbol location meant reading whole files into context; the
 * measured incident is a 238-character query whose first tool result was 46,593
 * characters and whose total usage rose from 12,748 to 32,107 tokens.
 *
 * How it stays safe:
 *   - Opt-in only: nothing is registered unless `PI_CONTEXT_RETRIEVAL=1`. The
 *     tool is never called automatically and no event hook injects results.
 *   - Existing indexes only: it runs `query` and never `index`, `--snippet` or
 *     any file body; only path:line citations and bounded metadata come back.
 *   - Strict scope: the project scope is a hash of the active `ctx.cwd` real
 *     path and every project query passes `--project <that path>`; the memory
 *     scope is a hash of the active session id and every memory query passes
 *     `--session <that id>`. The model cannot name another project, session or
 *     scope, and hits claiming another session or project are dropped.
 *   - No shell interpolation: both CLIs are spawned with `execFile` and an argv
 *     array (`shell: false`); the query is one argument, never a command line.
 *   - No raw secret material: indexers already skip secret-patterned files;
 *     this tool drops any hit whose metadata matches a credential pattern or a
 *     secret filename, and redacts stderr and absolute paths in messages.
 *   - Deterministic and small: results are ordered project-then-memory, one
 *     bounded line per citation, capped at DEFAULT_LIMIT/MAX_LIMIT hits and
 *     MAX_OUTPUT_CHARS characters, with an explicit truncation note.
 *   - Missing or stale indexes fail visibly: exit 4/no index, scope/project
 *     mismatches, corrupt JSON and timed-out queries become warnings or an
 *     error result, never silently empty hits and never a fallback reindex.
 *   - Cancellation: an aborted signal returns "cancelled" without spawning,
 *     and kills in-flight CLI children via their signal.
 *
 * Scope names, so an index can be built for this tool's active scope:
 *   project: `proj-<sha256(realpath(cwd))[0:24]>`
 *   memory:  `sess-<sha256(sessionId)[0:24]>`
 * A missing-index message names the exact `index --scope ...` command.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { retentionEnabled, retentionRole, toolResultChars } from "./lib/context-limits.ts";

/** Opt-in flag: only the literal "1" registers the tool. */
export const ENABLE_ENV = "PI_CONTEXT_RETRIEVAL";

export const TOOL_NAME = "context_retrieval";

/** Small deterministic result set; the CLI allows more, this tool does not. */
export const DEFAULT_LIMIT = 5;
export const MAX_LIMIT = 10;

/** Whole rendered tool text is bounded; the model never pays for more. */
export const MAX_OUTPUT_CHARS = 2400;

/** Query sanity bound and child-process timeout. */
export const MAX_QUERY_CHARS = 500;
export const QUERY_TIMEOUT_MS = 15_000;

const TREE = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

/**
 * Pick the harness checkout that owns both CLIs from the candidate roots. In
 * the installed tree the first candidate is `TREE`; inside stryker's sandbox
 * the extension sits under `agent/.stryker-tmp` while `bin/` stays at the
 * checkout root, so the parent candidates are checked next.
 */
export function pickBinRoot(candidates: string[]): string {
	for (const dir of candidates) {
		if (
			existsSync(join(dir, "bin", "memory-search")) &&
			existsSync(join(dir, "bin", "project-symbol-index"))
		) {
			return dir;
		}
	}
	return candidates[0];
}

const BIN_ROOT = pickBinRoot([TREE, resolve(TREE, "..", "..")]);
const MEMORY_BIN = join(BIN_ROOT, "bin", "memory-search");
const PROJECT_BIN = join(BIN_ROOT, "bin", "project-symbol-index");

export type Source = "memory" | "project" | "both";
export type SourceName = "memory" | "project";

const SOURCE_VALUES: readonly Source[] = ["memory", "project", "both"];

const SECRET_PATTERNS: readonly RegExp[] = [
	/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
	/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/,
	/\bgh[pousr]_[A-Za-z0-9]{20,}/,
	/\bAKIA[0-9A-Z]{16}\b/,
	/\b(?:api[_-]?key|secret|token|password|passwd|credential)\b\s*[:=]\s*['"]?[A-Za-z0-9/_+=-]{16,}/i,
];

const SECRET_NAME_RE =
	/^(?:\.env.*|credentials.*|secrets?.*|auth\.json|\.npmrc|\.netrc|id_rsa.*|id_ed25519.*|.*\.(?:pem|key|p12|pfx|keystore))$/i;

export interface FilterCounts {
	secret: number;
	foreign: number;
	stale: number;
	invalid: number;
}

export interface Hit {
	source: SourceName;
	citation: string;
	path: string;
	line: number;
	lineEnd: number | null;
	kind?: string;
	name?: string;
	title?: string;
	parent?: string | null;
	score: number | null;
}

export interface RetrieveDetails {
	hits: Hit[];
	warnings: string[];
	filtered: FilterCounts;
	counts: { project: number; memory: number };
	scopes: { project?: string; session?: string };
	truncated: boolean;
	cancelled?: boolean;
	error?: string;
}

export interface RetrieveOutcome {
	content: string;
	details: RetrieveDetails;
	isError: boolean;
}

export interface ExecOutcome {
	stdout: string;
	stderr: string;
	code: number | null;
	aborted: boolean;
	timedOut?: boolean;
	error?: string;
}

export type Runner = (
	file: string,
	args: string[],
	options: { env: NodeJS.ProcessEnv; signal?: AbortSignal; timeoutMs: number },
) => Promise<ExecOutcome>;

	export interface RetrieveOptions {
	query: unknown;
	source?: unknown;
	limit?: unknown;
	cwd?: unknown;
	sessionId?: unknown;
	signal?: AbortSignal;
	env?: NodeJS.ProcessEnv;
	run?: Runner;
	/** Output cap in characters; defaults to MAX_OUTPUT_CHARS, and the role cap with retention on. */
	maxChars?: number;
}

interface SourceOutcome {
	source: SourceName;
	hits: Hit[];
	filtered: FilterCounts;
	warning?: string;
	ok: boolean;
	aborted?: boolean;
}

function emptyFilter(): FilterCounts {
	return { secret: 0, foreign: 0, stale: 0, invalid: 0 };
}

/** Opt-in flag: only the literal "1" registers the tool. */
export function isEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return env[ENABLE_ENV] === "1";
}

/** Deterministic project scope for the active project's real path. */
export function scopeForProject(realProject: string): string {
	return `proj-${createHash("sha256").update(realProject).digest("hex").slice(0, 24)}`;
}

/** Deterministic memory scope for the active session id. */
export function scopeForSession(sessionId: string): string {
	return `sess-${createHash("sha256").update(sessionId).digest("hex").slice(0, 24)}`;
}

export function containsSecret(value: string): boolean {
	return SECRET_PATTERNS.some((pattern) => pattern.test(value));
}

/** True for a credential-looking file name, matching the indexers' skip rule. */
export function isSecretFilename(name: string): boolean {
	return SECRET_NAME_RE.test(name);
}

export function redactSecrets(value: string): string {
	let out = value;
	for (const pattern of SECRET_PATTERNS) {
		const flags = pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`;
		out = out.replace(new RegExp(pattern.source, flags), "[redacted]");
	}
	return out;
}

/** Clip a string without splitting a surrogate pair. */
export function clip(value: string, maxChars: number): string {
	if (value.length <= maxChars) return value;
	const end = Math.max(0, maxChars);
	const prev = value.charCodeAt(end - 1);
	const cut = prev >= 0xd800 && prev <= 0xdbff ? end - 1 : end;
	return value.slice(0, cut);
}

function singleLine(value: string): string {
	return value
		.replace(/[\u0000-\u001f\u007f]/g, " ")
		.replace(/\s+/g, " ")
		.trim();
}

/** Redact credentials, absolute paths and control characters from an error line. */
export function sanitizeMessage(message: string, maxChars = 320): string {
	const redacted = redactSecrets(message)
		.replace(/(?<![\w.:])\/[^\s'"),]+/g, "<path>")
		.replace(/\b[A-Za-z]:\\[^\s'"),]+/g, "<path>");
	const line = singleLine(redacted);
	if (line.length <= maxChars) return line;
	const room = Math.max(0, maxChars - 3);
	return `${clip(line, room)}...`;
}

export function safeRelativePath(path: string): boolean {
	if (!path) return false;
	if (path.length > 300) return false;
	if (path.includes("\0")) return false;
	if (isAbsolute(path) || path.startsWith("~") || /^[A-Za-z]:[\\/]/.test(path)) return false;
	return !path.split(/[\\/]/).some((part) => part === "..");
}

function isInside(root: string, child: string): boolean {
	const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
	return child === root || child.startsWith(prefix);
}

function realDirectory(dir: unknown): string | null {
	if (typeof dir !== "string") return null;
	const trimmed = dir.trim();
	if (!trimmed) return null;
	try {
		const real = realpathSync(trimmed);
		return statSync(real).isDirectory() ? real : null;
	} catch {
		return null;
	}
}

function freshRegularFile(abs: string, root: string): boolean {
	try {
		const real = realpathSync(abs);
		if (!isInside(root, real)) return false;
		return statSync(real).isFile();
	} catch {
		return false;
	}
}

/** Project query argv: existing index only, no snippet, active project pinned. */
export function buildProjectArgs(
	query: string,
	limit: number,
	realProject: string,
	scope = scopeForProject(realProject),
): string[] {
	return [
		"query",
		"--scope",
		scope,
		"--query",
		query,
		"--limit",
		String(limit),
		"--project",
		realProject,
		"--json",
	];
}

/** Memory query argv: existing index only, no snippet, active session pinned. */
export function buildMemoryArgs(
	query: string,
	limit: number,
	sessionId: string,
	scope = scopeForSession(sessionId),
): string[] {
	return [
		"query",
		"--scope",
		scope,
		"--query",
		query,
		"--limit",
		String(limit),
		"--session",
		sessionId,
		"--json",
	];
}

/** Default runner: execFile with argv, no shell, bounded buffer and timeout. */
export const execFileRunner: Runner = (file, args, options) =>
	new Promise((resolveOutcome) => {
		try {
			execFile(
				file,
				args,
				{
					env: options.env,
					signal: options.signal,
					timeout: options.timeoutMs,
					maxBuffer: 512 * 1024,
					encoding: "utf8",
					windowsHide: true,
					shell: false,
				},
				(error: any, stdout: any, stderr: any) => {
					if (!error) {
						resolveOutcome({
							stdout: String(stdout ?? ""),
							stderr: String(stderr ?? ""),
							code: 0,
							aborted: false,
						});
						return;
					}
					const aborted = error?.name === "AbortError" || error?.code === "ABORT_ERR";
					const timedOut =
						!aborted && error?.killed === true && error?.signal === "SIGTERM";
					resolveOutcome({
						stdout: String(error?.stdout ?? stdout ?? ""),
						stderr: String(error?.stderr ?? stderr ?? ""),
						code: typeof error?.code === "number" ? error.code : null,
						aborted,
						timedOut,
						error: String(error?.message ?? "exec failed"),
					});
				},
			);
		} catch (error: any) {
			resolveOutcome({
				stdout: "",
				stderr: "",
				code: null,
				aborted: false,
				error: String(error?.message ?? error),
			});
		}
	});

function validateProjectHits(
	rawHits: unknown[],
	realProject: string,
	limit: number,
): { hits: Hit[]; filtered: FilterCounts } {
	const hits: Hit[] = [];
	const filtered = emptyFilter();
	for (const raw of rawHits) {
		if (hits.length >= limit) break;
		if (!raw || typeof raw !== "object") {
			filtered.invalid += 1;
			continue;
		}
		const hit = raw as Record<string, unknown>;
		const path = hit.path;
		const citation = hit.citation;
		const line = hit.line;
		if (
			typeof path !== "string" ||
			!safeRelativePath(path) ||
			typeof citation !== "string" ||
			!citation ||
			!Number.isInteger(line) ||
			(line as number) < 1
		) {
			filtered.invalid += 1;
			continue;
		}
		const fields = [citation, path, hit.kind, hit.name, hit.parent].filter(
			(value): value is string => typeof value === "string",
		);
		if (fields.some((value) => containsSecret(value)) || isSecretFilename(basename(path))) {
			filtered.secret += 1;
			continue;
		}
		const abs = resolve(realProject, path);
		if (!isInside(realProject, abs)) {
			filtered.invalid += 1;
			continue;
		}
		if (!freshRegularFile(abs, realProject)) {
			filtered.stale += 1;
			continue;
		}
		const entry: Hit = {
			source: "project",
			citation: clip(singleLine(citation), 200),
			path,
			line: line as number,
			lineEnd: null,
			score: typeof hit.score === "number" && Number.isFinite(hit.score) ? hit.score : null,
		};
		if (typeof hit.kind === "string" && hit.kind.trim()) {
			entry.kind = clip(singleLine(hit.kind), 24);
		}
		if (typeof hit.name === "string" && hit.name.trim()) {
			entry.name = clip(singleLine(hit.name), 80);
		}
		if (typeof hit.parent === "string" && hit.parent.trim()) {
			entry.parent = clip(singleLine(hit.parent), 80);
		}
		hits.push(entry);
	}
	return { hits, filtered };
}

function validateMemoryHits(
	rawHits: unknown[],
	sessionId: string,
	limit: number,
): { hits: Hit[]; filtered: FilterCounts } {
	const hits: Hit[] = [];
	const filtered = emptyFilter();
	for (const raw of rawHits) {
		if (hits.length >= limit) break;
		if (!raw || typeof raw !== "object") {
			filtered.invalid += 1;
			continue;
		}
		const hit = raw as Record<string, unknown>;
		if (hit.session !== sessionId) {
			filtered.foreign += 1;
			continue;
		}
		const path = hit.path;
		const citation = hit.citation;
		const lineStart = hit.line_start;
		const lineEnd = hit.line_end;
		if (
			typeof path !== "string" ||
			!safeRelativePath(path) ||
			typeof citation !== "string" ||
			!citation ||
			!Number.isInteger(lineStart) ||
			(lineStart as number) < 1
		) {
			filtered.invalid += 1;
			continue;
		}
		const end =
			Number.isInteger(lineEnd) && (lineEnd as number) >= (lineStart as number)
				? (lineEnd as number)
				: null;
		const fields = [citation, path, hit.title].filter(
			(value): value is string => typeof value === "string",
		);
		if (fields.some((value) => containsSecret(value)) || isSecretFilename(basename(path))) {
			filtered.secret += 1;
			continue;
		}
		const entry: Hit = {
			source: "memory",
			citation: clip(singleLine(citation), 200),
			path,
			line: lineStart as number,
			lineEnd: end,
			score: typeof hit.score === "number" && Number.isFinite(hit.score) ? hit.score : null,
		};
		if (typeof hit.title === "string" && hit.title.trim()) {
			entry.title = clip(singleLine(hit.title), 80);
		}
		hits.push(entry);
	}
	return { hits, filtered };
}

async function runProject(
	query: string,
	limit: number,
	cwd: unknown,
	env: NodeJS.ProcessEnv,
	signal: AbortSignal | undefined,
	run: Runner,
): Promise<SourceOutcome> {
	const realProject = realDirectory(cwd);
	if (!realProject) {
		return {
			source: "project",
			hits: [],
			filtered: emptyFilter(),
			ok: false,
			warning: "active project directory is not readable; project retrieval skipped",
		};
	}
	const scope = scopeForProject(realProject);
	const out = await run(PROJECT_BIN, buildProjectArgs(query, limit, realProject, scope), {
		env,
		signal,
		timeoutMs: QUERY_TIMEOUT_MS,
	});
	if (out.aborted) {
		return { source: "project", hits: [], filtered: emptyFilter(), ok: false, aborted: true };
	}
	if (out.code !== 0) {
		const detail = out.timedOut
			? "query timed out"
			: sanitizeMessage(out.stderr || out.error || "");
		return {
			source: "project",
			hits: [],
			filtered: emptyFilter(),
			ok: false,
			warning: `project index query failed (exit ${out.code ?? "?"})${detail ? `: ${detail}` : ""}`,
		};
	}
	let payload: any;
	try {
		payload = JSON.parse(out.stdout);
	} catch {
		return {
			source: "project",
			hits: [],
			filtered: emptyFilter(),
			ok: false,
			warning: "project index returned invalid JSON",
		};
	}
	if (!payload || typeof payload !== "object" || !Array.isArray(payload.hits)) {
		return {
			source: "project",
			hits: [],
			filtered: emptyFilter(),
			ok: false,
			warning: "project index returned an unexpected response",
		};
	}
	if (payload.scope !== scope || (payload.project && payload.project !== realProject)) {
		return {
			source: "project",
			hits: [],
			filtered: emptyFilter(),
			ok: false,
			warning: "project index scope or project does not match the active project",
		};
	}
	const { hits, filtered } = validateProjectHits(payload.hits, realProject, limit);
	return { source: "project", hits, filtered, ok: true };
}

async function runMemory(
	query: string,
	limit: number,
	sessionId: unknown,
	env: NodeJS.ProcessEnv,
	signal: AbortSignal | undefined,
	run: Runner,
): Promise<SourceOutcome> {
	const activeSessionId = typeof sessionId === "string" ? sessionId.trim() : "";
	if (!activeSessionId) {
		return {
			source: "memory",
			hits: [],
			filtered: emptyFilter(),
			ok: false,
			warning: "no active session id; memory retrieval is scoped to the active session",
		};
	}
	const scope = scopeForSession(activeSessionId);
	const out = await run(MEMORY_BIN, buildMemoryArgs(query, limit, activeSessionId, scope), {
		env,
		signal,
		timeoutMs: QUERY_TIMEOUT_MS,
	});
	if (out.aborted) {
		return { source: "memory", hits: [], filtered: emptyFilter(), ok: false, aborted: true };
	}
	if (out.code !== 0) {
		const detail = out.timedOut
			? "query timed out"
			: sanitizeMessage(out.stderr || out.error || "");
		return {
			source: "memory",
			hits: [],
			filtered: emptyFilter(),
			ok: false,
			warning: `memory index query failed (exit ${out.code ?? "?"})${detail ? `: ${detail}` : ""}`,
		};
	}
	let payload: any;
	try {
		payload = JSON.parse(out.stdout);
	} catch {
		return {
			source: "memory",
			hits: [],
			filtered: emptyFilter(),
			ok: false,
			warning: "memory index returned invalid JSON",
		};
	}
	if (!payload || typeof payload !== "object" || !Array.isArray(payload.hits)) {
		return {
			source: "memory",
			hits: [],
			filtered: emptyFilter(),
			ok: false,
			warning: "memory index returned an unexpected response",
		};
	}
	if (payload.scope !== scope) {
		return {
			source: "memory",
			hits: [],
			filtered: emptyFilter(),
			ok: false,
			warning: "memory index scope does not match the active session",
		};
	}
	const { hits, filtered } = validateMemoryHits(payload.hits, activeSessionId, limit);
	return { source: "memory", hits, filtered, ok: true };
}

function scoreText(score: number | null): string {
	return score === null ? "-" : score.toFixed(4);
}

function formatHit(hit: Hit, rank: number): string {
	const score = scoreText(hit.score);
	if (hit.source === "project") {
		const parts = [`project`, `${rank}.`, hit.citation];
		if (hit.kind) parts.push(`kind=${hit.kind}`);
		if (hit.name) parts.push(`name=${hit.name}`);
		if (hit.parent) parts.push(`parent=${hit.parent}`);
		parts.push(`score=${score}`);
		return singleLine(parts.join(" "));
	}
	const title = hit.title ? ` title="${hit.title.replace(/"/g, "'")}"` : "";
	return singleLine(`memory ${rank}. ${hit.citation}${title} score=${score}`);
}

function clipResult(text: string, maxChars: number = MAX_OUTPUT_CHARS): { text: string; truncated: boolean } {
	if (text.length <= maxChars) return { text, truncated: false };
	const marker = "\n[truncated: result exceeds the character bound; narrow the query or lower the limit]";
	const room = Math.max(0, maxChars - marker.length);
	return { text: `${clip(text, room)}${marker}`, truncated: true };
}

function renderResults(
	hits: Hit[],
	warnings: string[],
	counts: { project: number; memory: number },
	scopes: { project?: string; session?: string },
	maxChars: number = MAX_OUTPUT_CHARS,
): { text: string; truncated: boolean } {
	const scopeBits: string[] = [];
	if (scopes.project) scopeBits.push(`project=${scopes.project}`);
	if (scopes.session) scopeBits.push(`session=${scopes.session}`);
	const header =
		`context_retrieval: ${hits.length} hit(s) (project ${counts.project}, memory ${counts.memory})` +
		(scopeBits.length ? ` ${scopeBits.join(" ")}` : "");
	const lines = [header];
	let remaining = maxChars - header.length - 1;
	let shown = 0;
	for (const hit of hits) {
		const line = formatHit(hit, shown + 1);
		if (remaining - (line.length + 1) <= 0) break;
		lines.push(line);
		remaining -= line.length + 1;
		shown += 1;
	}
	let truncated = shown < hits.length;
	if (truncated) {
		const note = `[truncated: ${shown} of ${hits.length} hits shown; lower the limit or narrow the query]`;
		lines.push(note);
		remaining -= note.length + 1;
	}
	for (const warning of warnings) {
		const line = `warning: ${clip(singleLine(warning), 240)}`;
		if (remaining - (line.length + 1) <= 0) {
			truncated = true;
			break;
		}
		lines.push(line);
		remaining -= line.length + 1;
	}
	const bounded = clipResult(lines.join("\n"), maxChars);
	return { text: bounded.text, truncated: truncated || bounded.truncated };
}

function cancelledOutcome(): RetrieveOutcome {
	return {
		content: "context_retrieval: cancelled; no results returned",
		details: {
			hits: [],
			warnings: [],
			filtered: emptyFilter(),
			counts: { project: 0, memory: 0 },
			scopes: {},
			truncated: false,
			cancelled: true,
		},
		isError: false,
	};
}

function errorOutcome(message: string): RetrieveOutcome {
	return {
		content: `context_retrieval: ${message}`,
		details: {
			hits: [],
			warnings: [message],
			filtered: emptyFilter(),
			counts: { project: 0, memory: 0 },
			scopes: {},
			truncated: false,
			error: message,
		},
		isError: true,
	};
}

function normalizeSource(value: unknown): Source | null {
	if (value === undefined || value === null || value === "") return "both";
	return SOURCE_VALUES.includes(value as Source) ? (value as Source) : null;
}

function normalizeLimit(value: unknown): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_LIMIT;
	const rounded = Math.floor(value);
	if (rounded < 1) return 1;
	if (rounded > MAX_LIMIT) return MAX_LIMIT;
	return rounded;
}

/**
 * Run one bounded retrieval for the active project and session. Exported so
 * tests (and the mutation check) can drive it with synthetic indexes or a
 * fake runner without a Pi process.
 */
export async function retrieve(options: RetrieveOptions): Promise<RetrieveOutcome> {
	if (options.signal?.aborted) return cancelledOutcome();
	const source = normalizeSource(options.source);
	if (!source) return errorOutcome(`unknown source; expected memory, project or both`);
	const limit = normalizeLimit(options.limit);
	const query = typeof options.query === "string" ? options.query.trim() : "";
	if (!query) return errorOutcome("query is empty");
	if (query.length > MAX_QUERY_CHARS) {
		return errorOutcome(`query is longer than ${MAX_QUERY_CHARS} characters`);
	}
	if (query.includes("\0")) return errorOutcome("query contains a NUL byte");

	const run = options.run ?? execFileRunner;
	const env = options.env ?? process.env;
	// With compaction retention on, the rendered result never exceeds the role's tool cap
	// (Overleg 1,500 · Boss 3,000 · worker 6,000 chars) and never the existing MAX_OUTPUT_CHARS.
	const outputMax = retentionEnabled(env)
		? Math.min(MAX_OUTPUT_CHARS, toolResultChars(retentionRole(env)), options.maxChars ?? MAX_OUTPUT_CHARS)
		: Math.min(MAX_OUTPUT_CHARS, options.maxChars ?? MAX_OUTPUT_CHARS);
	const realProject = source === "memory" ? null : realDirectory(options.cwd);
	const tasks: Promise<SourceOutcome>[] = [];
	if (source === "project" || source === "both") {
		tasks.push(
			runProject(query, limit, options.cwd, env, options.signal, run),
		);
	}
	if (source === "memory" || source === "both") {
		tasks.push(
			runMemory(query, limit, options.sessionId, env, options.signal, run),
		);
	}
	const outcomes = await Promise.all(tasks);
	if (options.signal?.aborted || outcomes.some((outcome) => outcome.aborted)) {
		return cancelledOutcome();
	}

	const hits: Hit[] = [];
	const warnings: string[] = [];
	const filtered = emptyFilter();
	const counts = { project: 0, memory: 0 };
	const scopes: { project?: string; session?: string } = {};
	let anyOk = false;
	for (const outcome of outcomes) {
		anyOk = anyOk || outcome.ok;
		hits.push(...outcome.hits);
		counts[outcome.source] += outcome.hits.length;
		filtered.secret += outcome.filtered.secret;
		filtered.foreign += outcome.filtered.foreign;
		filtered.stale += outcome.filtered.stale;
		filtered.invalid += outcome.filtered.invalid;
		if (outcome.warning) warnings.push(`${outcome.source}: ${outcome.warning}`);
		if (outcome.source === "project" && realProject) {
			scopes.project = scopeForProject(realProject);
		}
		if (outcome.source === "memory") {
			const sessionId = typeof options.sessionId === "string" ? options.sessionId.trim() : "";
			if (sessionId) scopes.session = scopeForSession(sessionId);
		}
	}
	if (!anyOk) return errorOutcome(warnings.join("; ") || "no index could be queried");

	const rendered = renderResults(hits, warnings, counts, scopes, outputMax);
	return {
		content: rendered.text,
		details: {
			hits,
			warnings,
			filtered,
			counts,
			scopes,
			truncated: rendered.truncated,
		},
		isError: false,
	};
}

const PARAMETERS = {
	type: "object",
	properties: {
		query: {
			type: "string",
			description: "Search terms (letters/digits; all terms must match)",
		},
		source: {
			type: "string",
			enum: ["memory", "project", "both"],
			description: "Which existing index to query; default both",
		},
		limit: {
			type: "integer",
			minimum: 1,
			maximum: MAX_LIMIT,
			description: `Max hits per source (1..${MAX_LIMIT}, default ${DEFAULT_LIMIT})`,
		},
	},
	required: ["query"],
};

function activeCwd(ctx: any): string | undefined {
	if (typeof ctx?.cwd === "string" && ctx.cwd.trim()) return ctx.cwd.trim();
	const fromSession = ctx?.sessionManager?.getCwd?.();
	return typeof fromSession === "string" && fromSession.trim() ? fromSession.trim() : undefined;
}

function activeSessionId(ctx: any): string | undefined {
	const id = ctx?.sessionManager?.getSessionId?.();
	return typeof id === "string" && id.trim() ? id.trim() : undefined;
}

export default function contextRetrieval(pi: ExtensionAPI) {
	if (!isEnabled(process.env)) return;
	pi.registerTool({
		name: TOOL_NAME,
		label: "Context Retrieval",
		description:
			"Search the existing local FTS5 indexes built by bin/memory-search and bin/project-symbol-index for the active project and active session. Returns bounded path:line citations only, never whole files, and never builds or refreshes an index.",
		promptSnippet:
			"Search existing local memory/project FTS5 indexes for bounded path:line citations (active project and session only)",
		promptGuidelines: [
			"Use context_retrieval to find where a remembered decision or a project symbol/section lives before reading whole files; it searches existing indexes only, is scoped to the active project and session, and never indexes on its own.",
		],
		parameters: PARAMETERS as any,
		async execute(_toolCallId, params: any, signal: AbortSignal | undefined, _onUpdate: any, ctx: any) {
			const result = await retrieve({
				query: params?.query,
				source: params?.source,
				limit: params?.limit,
				cwd: activeCwd(ctx),
				sessionId: activeSessionId(ctx),
				signal,
				env: process.env,
			});
			return {
				content: [{ type: "text" as const, text: result.content }],
				details: result.details,
				...(result.isError ? { isError: true } : {}),
			};
		},
	});
}
