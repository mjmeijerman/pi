/**
 * om-memory-budget — measure the rendered OM memory map and compress it when it grows past
 * 10,000 OM-estimated tokens.
 *
 * The map pi-observational-memory renders into every compaction block (and the session-start
 * intro) is one line per topic: `- \`.memory/<id>/<topic>.md\` — <summary> (updated …)`. The
 * renderer here is a byte-for-byte port of `renderMemoryMap`/`renderIndexFile`/`listTopics`
 * from `pi-observational-memory` (the installed dependency is untracked and never modified), so
 * the rendered character count is exact. The token count is OM's own `ceil(chars / 4)` estimate,
 * measured like OM measures it — an estimate, never a claim about the real model tokeniser.
 *
 * Over the threshold an explicitly pinned DeepSeek model (`deepseek/deepseek-flash`, never the
 * Boss's or worker's inherited model) merges and compresses the oldest topics. Safety rules:
 *   - automatic scheduling for Boss sessions only: on `session_start` and `agent_settled` while
 *     idle, cancelled on session switch/shutdown, deferred through quiet windows with bounded
 *     retry/backoff, and no model call below the threshold or in a worker/learner session;
 *   - fail closed: no key, an HTTP error, or invalid JSON/schema means no changes at all;
 *   - after the model returns, live session/idle state, `.runs/` activity, the complete source
 *     fingerprint (topics + INDEX + JOURNEY) and collisions are revalidated before anything is
 *     archived or written; a stale result is skipped;
 *   - originals are archived under `<memory-root>/archive/<stamp>-<id>/` (verified byte-for-byte
 *     with a manifest) before any rewrite, and no archive is ever deleted;
 *   - the rewrite is a transaction: every changed/removed topic plus INDEX.md and JOURNEY.md is
 *     snapshotted, each write is atomic (temp + rename), and a mid-write failure rolls every live
 *     file back to its original bytes and mode while the verified archive stays;
 *   - `.runs/` and the OM ledger/session are never touched;
 *   - the pass is skipped while OM worker runs are in flight, while `.runs/` shows recent
 *     activity, while the session is busy (`ctx.isIdle() === false`), or while another pass holds
 *     the lock;
 *   - the replacement map must be strictly smaller and at or under the threshold, which makes a
 *     second run a no-op (idempotent);
 *   - every automatic pass (the idle scheduler and the `/om-memory-budget` command) calls the
 *     verified local Ollama Qwen runtime, one opdracht of at most 16,384 tokens (prompt plus
 *     completion, enforced as `max_tokens` in the request). Offline, a timeout, a missing local
 *     model or a payload above the cap writes a durable deferral row and reports it visibly —
 *     the topics are untouched, nothing is lost and no cloud provider is called (Radar blip 40,
 *     blanket frontier model usage).
 *
 * Radar basis: blip 29, harness quality evaluation — the mechanism is measured on temp
 * fixtures with mocked model calls (threshold boundary, pinned model, archive bytes, index
 * consistency, failure safety, idempotency) instead of being claimed from inspection.
 */
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import {
	LocalDeferError,
	deferLocalQwenJob,
	deferredNotice,
	localChat,
	localEndpoint,
	localModel,
} from "./lib/local-qwen-pin.ts";
import { notABossMarker } from "./lib/not-boss-marker.ts";

/** The rendered memory-map token budget. Above this, one maintenance pass is allowed. */
export const THRESHOLD_TOKENS = 10_000;
/** The only model the maintenance pass may call — explicit provider + id, never inherited. */
export const PINNED_MODEL = Object.freeze({ provider: "deepseek", id: "deepseek-flash" } as const);
export const DEEPSEEK_ENDPOINT = "https://api.deepseek.com/chat/completions";
export const DEEPSEEK_KEY_ENV = "DEEPSEEK_API_KEY";
export const DEEPSEEK_TIMEOUT_MS = 120_000;
/** Temporary approved thinking level for DeepSeek Flash maintenance. */
export const PINNED_THINKING = "low";
/** `.runs/` untouched for this long means no worker or orchestrator commit can be racing us. */
export const QUIET_WINDOW_MS = 120_000;
/** Fail closed above this many characters of topic content sent in one request. */
export const MAX_INPUT_CHARS = 1_000_000;

export const INDEX_FILENAME = "INDEX.md";
export const JOURNEY_FILENAME = "JOURNEY.md";
export const ARCHIVE_DIRNAME = "archive";
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const TOPIC_FILENAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*\.md$/;
const FRONT_MATTER_RE = /^---\n([\s\S]*?)\n---\n?/;

export type Topic = {
	id?: string;
	title?: string;
	summary?: string;
	updated?: string;
	/** Path relative to the project root, e.g. `.memory/<session>/auth.md`. */
	path: string;
	filename: string;
};

export type MaintenanceInput = {
	mapTokens: number;
	thresholdTokens: number;
	topics: { filename: string; content: string }[];
};

export type CleanupOutcome =
	| { status: "below-threshold"; tokens: number }
	| { status: "skipped"; tokens: number; reason: string }
	| { status: "failed"; tokens: number; reason: string }
	| { status: "deferred"; tokens: number; reason: string; kind: string; queuePath: string }
	| {
			status: "cleaned";
			tokensBefore: number;
			tokensAfter: number;
			archiveDir: string;
			topicsBefore: number;
			topicsAfter: number;
	  };

export interface CleanupDeps {
	now?: number;
	idle?: boolean | (() => boolean);
	/** Live check that the session this pass belongs to is still the current one. */
	stillLive?: () => boolean;
	quietWindowMs?: number;
	maxInputChars?: number;
	lockRoot?: string;
	callModel?: (input: MaintenanceInput) => Promise<string>;
}

export interface TimerApi {
	setTimer(fn: () => void | Promise<void>, ms: number): unknown;
	clearTimer(handle: unknown): void;
}

export interface ExtensionOptions {
	callModel?: (input: MaintenanceInput) => Promise<string>;
	now?: number;
	quietWindowMs?: number;
	lockRoot?: string;
	env?: NodeJS.ProcessEnv;
	idleDelayMs?: number;
	retryDelaysMs?: readonly number[];
	timers?: TimerApi;
}

function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** The per-session memory root, exactly as pi-observational-memory resolves it. */
export function sessionMemoryRoot(cwd: string, sessionId: string): string {
	if (!SESSION_ID_RE.test(sessionId)) throw new Error("invalid session id");
	return join(cwd, ".memory", sessionId);
}

/** Port of OM's front-matter parser: flat `key: value` fields, optional quotes, body after. */
export function parseFrontMatter(content: string): { front: Omit<Topic, "path" | "filename">; body: string } {
	const match = FRONT_MATTER_RE.exec(content);
	if (!match) return { front: {}, body: content };
	const front: Omit<Topic, "path" | "filename"> = {};
	for (const line of match[1].split("\n")) {
		const idx = line.indexOf(":");
		if (idx === -1) continue;
		const key = line.slice(0, idx).trim();
		let value = line.slice(idx + 1).trim();
		if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
			value = value.slice(1, -1);
		}
		if (key === "id" || key === "title" || key === "summary" || key === "updated") front[key] = value;
	}
	return { front, body: content.slice(match[0].length) };
}

/**
 * Port of OM's listTopics: top-level `*.md` except INDEX/JOURNEY, symlinks skipped, sorted by
 * filename, each path relative to the project root (root/../..). Subdirectories such as the
 * archive are visited by neither OM nor this port, so archived originals never re-enter the map.
 */
export function listTopics(root: string): Topic[] {
	if (!existsSync(root)) return [];
	const cwd = resolve(root, "..", "..");
	const topics: Topic[] = [];
	for (const filename of readdirSync(root)) {
		// The topic pattern already rejects non-.md files, INDEX.md and JOURNEY.md (uppercase).
		if (!TOPIC_FILENAME_RE.test(filename)) continue;
		let content: string;
		try {
			const abs = resolve(root, filename);
			if (lstatSync(abs).isSymbolicLink()) continue;
			content = String(readFileSync(abs));
		} catch {
			continue;
		}
		const { front } = parseFrontMatter(content);
		topics.push({ ...front, path: relative(cwd, join(root, filename)), filename });
	}
	return sortTopicsByName(topics);
}

/** Topic order everywhere: byte/lexicographic filename order (the map and INDEX share it). */
export function sortTopicsByName(topics: Topic[]): Topic[] {
	return [...topics].sort((a, b) => a.filename.localeCompare(b.filename));
}

/** Oldest first: by updated date (missing dates oldest), then filename. */
export function orderOldTopics(topics: Topic[]): Topic[] {
	return [...topics].sort((a, b) => {
		const byUpdated = (a.updated ? a.updated : "").localeCompare(b.updated ? b.updated : "");
		return byUpdated !== 0 ? byUpdated : a.filename.localeCompare(b.filename);
	});
}

function summaryOf(topic: Topic): string {
	const s = (topic.summary ?? "").trim();
	return s.length > 0 ? s : "(no summary)";
}

function titleOf(topic: Topic): string {
	const t = (topic.title ?? "").trim();
	return t.length > 0 ? t : topic.filename;
}

/** Byte-for-byte port of OM's renderMemoryMap — the exact rendered memory-map section. */
export function renderMemoryMap(topics: Topic[]): string | undefined {
	if (topics.length === 0) return undefined;
	const lines: string[] = [
		"## Memory map",
		"Durable long-term notes live in `.memory/`. Read a file when a topic below looks relevant; these summaries are intentionally terse.",
	];
	for (const topic of topics) {
		const updated = topic.updated ? ` (updated ${topic.updated})` : "";
		lines.push(`- \`${topic.path}\` — ${summaryOf(topic)}${updated}`);
	}
	return lines.join("\n");
}

/** Byte-for-byte port of OM's renderIndexFile (master audience). */
export function renderIndexFile(topics: Topic[]): string {
	const parts: string[] = ["# Memory index", ""];
	if (topics.length === 0) {
		parts.push("_No topics yet._");
		return `${parts.join("\n")}\n`;
	}
	parts.push("Durable memory topics for this project. Read a file for its full current state.", "");
	for (const topic of topics) {
		const updated = topic.updated ? ` · updated ${topic.updated}` : "";
		parts.push(`## ${titleOf(topic)}`);
		parts.push(`- \`${topic.path}\`${updated}`);
		parts.push(`- ${summaryOf(topic)}`);
		parts.push("");
	}
	return `${parts.join("\n").trimEnd()}\n`;
}

/**
 * OM's token estimate: ceil(chars / 4). This is OM's own heuristic, not the model's real
 * tokeniser and not exact model tokens — the rendered character count itself is exact.
 */
export function estimateTokens(text: string): number {
	return Math.ceil(text.length / 4);
}

export function measureMemoryMap(root: string): { root: string; topics: Topic[]; text: string; tokens: number } {
	const topics = listTopics(root);
	const text = renderMemoryMap(topics) ?? "";
	return { root, topics, text, tokens: estimateTokens(text) };
}

/** Atomic write (temp + rename), owner-only mode, the same shape OM uses. */
export function atomicWrite(path: string, content: string): void {
	mkdirSync(dirname(path), { recursive: true });
	const tmp = `${path}.tmp-${randomUUID()}`;
	try {
		writeFileSync(tmp, content, { encoding: "utf8", mode: 0o600 });
		renameSync(tmp, path);
	} finally {
		rmSync(tmp, { force: true });
	}
}

/**
 * Why cleanup must be deferred, or undefined when `.runs/` is quiet: any in-flight run (a
 * request with no result) or any `.runs/` file touched inside the quiet window could still be
 * followed by an orchestrator write to topics, INDEX or JOURNEY.
 */
export function activityReason(root: string, now = Date.now(), quietWindowMs = QUIET_WINDOW_MS): string | undefined {
	const dir = join(root, ".runs");
	let names: string[];
	try {
		names = readdirSync(dir);
	} catch {
		return undefined;
	}
	const present = new Set(names);
	for (const name of names) {
		if (!name.endsWith(".request.json")) continue;
		const id = name.slice(0, -".request.json".length);
		if (!present.has(`${id}.result.json`)) return `OM worker run ${id} is in flight (no result yet)`;
	}
	for (const name of names) {
		const full = join(dir, name);
		if (!existsSync(full)) continue;
		const age = now - statSync(full).mtimeMs;
		if (age < quietWindowMs) {
			const ageText = age < 0 ? "has a future mtime (clock unsettled)" : `is ${Math.round(age / 1000)}s old`;
			return `OM activity ${name} ${ageText} (inside the ${Math.round(quietWindowMs / 1000)}s quiet window)`;
		}
	}
	return undefined;
}

export function lockPath(root: string, lockRoot = tmpdir()): string {
	const digest = createHash("sha256").update(resolve(root)).digest("hex").slice(0, 16);
	return join(lockRoot, `om-memory-budget-${digest}.lock`);
}

/** Exclusive lock so two passes never rewrite one memory root at once; undefined when held. */
export function acquireLock(root: string, lockRoot?: string): (() => void) | undefined {
	const path = lockPath(root, lockRoot);
	mkdirSync(dirname(path), { recursive: true });
	try {
		writeFileSync(path, `${process.pid}\n`, { flag: "wx", mode: 0o600 });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST") return undefined;
		throw error;
	}
	return () => {
		try {
			rmSync(path);
		} catch {
			/* the lock is advisory; a failed release never hides the result */
		}
	};
}

/**
 * The oldest topics whose full content fits in one request, oldest `updated` first. The newest
 * topics stay untouched so the pass compresses history instead of the current working set.
 */
export function selectOldTopics(root: string, topics: Topic[], maxChars = MAX_INPUT_CHARS): Topic[] {
	const ordered = orderOldTopics(topics);
	const selected: Topic[] = [];
	let chars = 0;
	for (const topic of ordered) {
		const size = readFileSync(join(root, topic.filename), "utf8").length;
		if (chars + size > maxChars) {
			if (selected.length === 0) {
				throw new Error(`oldest topic ${topic.filename} is ${size} chars, above the ${maxChars} char input cap`);
			}
			break;
		}
		selected.push(topic);
		chars += size;
	}
	return selected;
}

export const MAINTENANCE_SYSTEM_PROMPT = [
	"You compress the long-term memory topics of a software project so its memory map fits a token budget.",
	"Preserve EVERY fact, name, number, path, date and decision from the input topics. Merge related and old topics, drop repetition only.",
	"Answer with ONLY one JSON object, no prose and no code fence:",
	'{"topics":[{"filename":"kebab-case.md","title":"one line","summary":"one-line map summary","updated":"YYYY-MM-DD","body":"full current-state markdown"}]}',
	"Rules: at least one topic; filenames lowercase kebab-case ending in .md and never INDEX.md or JOURNEY.md;",
	"title, summary and updated are single-line nonempty strings; body is nonempty markdown that keeps every fact.",
	"The summary line is what the memory map renders per topic, so make it terse while keeping the topic recognisable.",
].join("\n");

export function buildMaintenancePrompt(input: MaintenanceInput): string {
	return [
		`The rendered memory map is ${input.mapTokens} tokens; the budget is ${input.thresholdTokens} tokens.`,
		`Compress these ${input.topics.length} old topic(s) so the replacement map is strictly smaller and at or under the budget.`,
		"Input topics (JSON):",
		JSON.stringify({ topics: input.topics }),
	].join("\n");
}

export interface DeepSeekCallerOptions {
	env?: NodeJS.ProcessEnv;
	fetchImpl?: typeof fetch;
	apiKey?: string;
	endpoint?: string;
}

/** The DeepSeek key: DEEPSEEK_API_KEY, else `<agent dir>/deepseek.key` — the file models.json reads. */
export function resolveDeepSeekKey(env: NodeJS.ProcessEnv = process.env): { key: string } | { error: string } {
	const fromEnv = (env[DEEPSEEK_KEY_ENV] ?? "").trim();
	if (fromEnv) return { key: fromEnv };
	const agentDir = env.PI_CODING_AGENT_DIR || join(env.PI_HOME || join(env.HOME || homedir(), ".pi"), "agent");
	const file = join(agentDir, "deepseek.key");
	let text: string;
	try {
		text = readFileSync(file, "utf8");
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code || "error";
		return { error: `no DeepSeek API key: ${DEEPSEEK_KEY_ENV} is unset and ${file} is unreadable (${code})` };
	}
	const key = text.trim();
	if (!key) return { error: `no DeepSeek API key: ${file} is empty` };
	return { key };
}

/**
 * The real maintenance call: POST to DeepSeek's OpenAI-compatible endpoint with the pinned
 * model id. Provider and model are constants here on purpose — nothing reads the Boss/worker
 * model, `ctx.model`, or any model env var.
 */
/**
 * A maintenance call that could not run on the local runtime: the job is already on the durable
 * queue, the topics are untouched, and the caller reports the deferral instead of a loss.
 */
export class MemoryDeferredError extends Error {
	readonly kind: string;
	readonly queuePath: string;
	constructor(notice: string, kind: string, queuePath: string) {
		super(notice);
		this.name = "MemoryDeferredError";
		this.kind = kind;
		this.queuePath = queuePath;
	}
}

export interface LocalMaintenanceOptions {
	env?: NodeJS.ProcessEnv;
	fetchImpl?: typeof fetch;
	timeoutMs?: number;
	cap?: number;
}

/**
 * The real maintenance call — the verified local Ollama runtime and nothing else, one opdracht
 * of at most 16,384 tokens. `localChat` refuses a non-loopback endpoint, a proxy environment, a
 * redirect and a payload above the cap before or instead of any request; every failure becomes
 * a durable queue row plus a visible notice, and none of them ever becomes a cloud call.
 */
export function localQwenCaller(options: LocalMaintenanceOptions = {}): (input: MaintenanceInput) => Promise<string> {
	const env = options.env ?? process.env;
	const fetchImpl = options.fetchImpl ?? fetch;
	return async (input) => {
		const messages = [
			{ role: "system" as const, content: MAINTENANCE_SYSTEM_PROMPT },
			{ role: "user" as const, content: buildMaintenancePrompt(input) },
		];
		try {
			const result = await localChat(messages, {
				env,
				fetchImpl,
				endpoint: localEndpoint(env),
				model: localModel(env),
				timeoutMs: options.timeoutMs,
				cap: options.cap,
			});
			return result.content;
		} catch (error) {
			if (!(error instanceof LocalDeferError)) throw error;
			const queued = deferLocalQwenJob(
				{
					kind: "om-memory",
					model: localModel(env),
					endpoint: localEndpoint(env),
					reason: `${error.kind}: ${error.message}`,
					task: "om-memory-budget",
				},
				env,
			);
			throw new MemoryDeferredError(deferredNotice(queued.path, `${error.kind}: ${error.message}`), error.kind, queued.path);
		}
	};
}

/**
 * The legacy DeepSeek caller. No automatic pass reaches it — the scheduler and `/om-memory-budget`
 * call `localQwenCaller` — and it stays exported for the manual CLI, whose pre-existing contract
 * and tests pin its endpoint, model and "no DeepSeek API key" failure text.
 */
export function deepSeekCaller(options: DeepSeekCallerOptions = {}): (input: MaintenanceInput) => Promise<string> {
	const env = options.env ?? process.env;
	const fetchImpl = options.fetchImpl ?? fetch;
	const endpoint = options.endpoint ?? DEEPSEEK_ENDPOINT;
	return async (input) => {
		let key = options.apiKey;
		if (!key) {
			const resolved = resolveDeepSeekKey(env);
			if ("error" in resolved) throw new Error(resolved.error);
			key = resolved.key;
		}
		const response = await fetchImpl(endpoint, {
			method: "POST",
			headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
			body: JSON.stringify({
				model: PINNED_MODEL.id,
				stream: false,
				thinking: { type: "enabled" },
				reasoning_effort: PINNED_THINKING,
				messages: [
					{ role: "system", content: MAINTENANCE_SYSTEM_PROMPT },
					{ role: "user", content: buildMaintenancePrompt(input) },
				],
			}),
			signal: AbortSignal.timeout(DEEPSEEK_TIMEOUT_MS),
		});
		if (!response.ok) throw new Error(`DeepSeek HTTP ${response.status}`);
		const data = (await response.json()) as { choices?: { message?: { content?: unknown } }[] };
		const content = data?.choices?.[0]?.message?.content;
		if (typeof content !== "string" || content.trim() === "") throw new Error("DeepSeek returned no content");
		return content;
	};
}

function singleLine(value: unknown, field: string): string {
	if (typeof value !== "string" || value.trim() === "" || /[\r\n]/.test(value)) {
		throw new Error(`each topic needs a nonempty single-line ${field}`);
	}
	return value.trim();
}

export type ParsedReplacement = { topic: Topic; body: string };

/** Validate the model's JSON strictly; anything off throws so the pass fails closed. */
export function parseMaintenanceOutput(output: string, root: string): ParsedReplacement[] {
	let parsed: unknown;
	try {
		parsed = JSON.parse(output);
	} catch {
		throw new Error("response is not valid JSON");
	}
	const list = (parsed as { topics?: unknown } | null)?.topics;
	if (!Array.isArray(list) || list.length === 0) throw new Error("response needs a nonempty topics array");
	const projectCwd = resolve(root, "..", "..");
	const seen = new Set<string>();
	const replacements: ParsedReplacement[] = [];
	for (const raw of list) {
		if (!raw || typeof raw !== "object") throw new Error("each topic must be an object");
		const item = raw as Record<string, unknown>;
		const filename = item.filename;
		if (typeof filename !== "string" || !TOPIC_FILENAME_RE.test(filename)) {
			throw new Error("each topic needs a lowercase kebab-case .md filename");
		}
		if (seen.has(filename)) throw new Error(`duplicate topic filename: ${filename}`);
		seen.add(filename);
		const title = singleLine(item.title, "title");
		const summary = singleLine(item.summary, "summary");
		const updated = singleLine(item.updated, "updated");
		if (typeof item.body !== "string" || item.body.trim() === "") throw new Error("each topic needs a nonempty body");
		replacements.push({
			topic: {
				id: filename.slice(0, -3),
				title,
				summary,
				updated,
				path: relative(projectCwd, join(root, filename)),
				filename,
			},
			body: item.body,
		});
	}
	return replacements;
}

function writeTopic(root: string, topic: Topic, body: string): void {
	const content = `---\nid: ${topic.id}\ntitle: ${topic.title}\nsummary: ${topic.summary}\nupdated: ${topic.updated}\n---\n\n${body.trim()}\n`;
	const path = join(root, topic.filename);
	const current = existsSync(path) ? readFileSync(path, "utf8") : undefined;
	if (current !== content) atomicWrite(path, content);
}

/** Byte-for-byte check of an archive copy; a mismatch throws before any rewrite runs. */
export function verifyArchived(name: string, copy: string, original: string): void {
	if (copy !== original) throw new Error(`archive verification failed for ${name}`);
}

/**
 * Copy the originals that are about to be rewritten or replaced into a non-map archive
 * directory (subdirectories are never topics) and verify every byte before any rewrite.
 */
export function archiveOriginals(root: string, selected: Topic[], tokensBefore: number, now: number): string {
	const stamp = new Date(now).toISOString().replace(/[:.]/g, "-");
	const archiveDir = join(root, ARCHIVE_DIRNAME, `${stamp}-${randomUUID().slice(0, 8)}`);
	mkdirSync(archiveDir, { recursive: true, mode: 0o700 });
	const names = [...new Set([...selected.map((t) => t.filename), INDEX_FILENAME, JOURNEY_FILENAME])];
	const files: { name: string; bytes: number; sha256: string }[] = [];
	for (const name of names) {
		const src = join(root, name);
		if (!existsSync(src)) continue;
		const raw = readFileSync(src, "utf8");
		writeFileSync(join(archiveDir, name), raw, { encoding: "utf8", mode: 0o600 });
		verifyArchived(name, readFileSync(join(archiveDir, name), "utf8"), raw);
		files.push({ name, bytes: Buffer.byteLength(raw), sha256: createHash("sha256").update(raw).digest("hex") });
	}
	atomicWrite(
		join(archiveDir, "manifest.json"),
		JSON.stringify({ createdAt: new Date(now).toISOString(), tokensBefore, files }, null, 2) + "\n",
	);
	return archiveDir;
}

type SavedEntry = {
	path: string;
	kind: "missing" | "file" | "other";
	content?: string;
	mode?: number;
};

/** The live state of every path a rewrite may touch, so a mid-write failure can be rolled back. */
export function snapshotForRollback(paths: string[]): SavedEntry[] {
	const seen = new Set<string>();
	const saved: SavedEntry[] = [];
	for (const path of paths) {
		if (seen.has(path)) continue;
		seen.add(path);
		let stat: ReturnType<typeof statSync> | undefined;
		try {
			stat = statSync(path);
		} catch {
			stat = undefined;
		}
		if (!stat) saved.push({ path, kind: "missing" });
		else if (stat.isFile()) {
			saved.push({ path, kind: "file", content: readFileSync(path, "utf8"), mode: stat.mode & 0o777 });
		} else saved.push({ path, kind: "other" });
	}
	return saved;
}

/** Restore every snapshotted path: original bytes and mode back, newly created files removed. */
export function rollbackFiles(saved: SavedEntry[]): void {
	for (const entry of saved) {
		try {
			if (entry.kind === "file") {
				atomicWrite(entry.path, entry.content!);
				chmodSync(entry.path, entry.mode!);
			} else if (entry.kind === "missing" && existsSync(entry.path)) {
				rmSync(entry.path);
			}
		} catch {
			/* best-effort: the caller still reports the original failure and the archive stays */
		}
	}
}

/** sha256 of a file, or undefined when it does not exist. */
export function fileFingerprint(path: string): string | undefined {
	if (!existsSync(path)) return undefined;
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/** Complete source fingerprint: every top-level topic plus INDEX.md and JOURNEY.md. */
export function sourceFingerprint(root: string): string {
	const payload = {
		topics: readdirSync(root, { withFileTypes: true })
			.filter((entry) => entry.isFile() && TOPIC_FILENAME_RE.test(entry.name))
			.map((entry) => [entry.name, fileFingerprint(join(root, entry.name))]),
		index: fileFingerprint(join(root, INDEX_FILENAME)),
		journey: fileFingerprint(join(root, JOURNEY_FILENAME)),
	};
	return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

function isIdleNow(deps: CleanupDeps): boolean {
	const idle = deps.idle;
	return typeof idle === "function" ? idle() : idle !== false;
}

/**
 * Revalidation immediately before any archive/write: the live session must still be current and
 * idle, .runs must still be quiet, no live kept topic may collide with a replacement filename,
 * and the complete source (topics + INDEX + JOURNEY) must be byte-identical to what the model
 * saw. Anything else is a stale result and is skipped with no changes.
 */
function staleReason(
	root: string,
	deps: CleanupDeps,
	now: number,
	quietWindowMs: number,
	fingerprint: string,
	selectedNames: Set<string>,
	replacements: ParsedReplacement[],
): string | undefined {
	if (deps.stillLive && !deps.stillLive()) return "session ended or switched";
	if (!isIdleNow(deps)) return "session is busy";
	const racing = activityReason(root, now, quietWindowMs);
	if (racing) return racing;
	const liveKept = listTopics(root);
	for (const { topic } of replacements) {
		if (!selectedNames.has(topic.filename) && liveKept.some((k) => k.filename === topic.filename)) {
			return `${topic.filename} collides with a topic that was not compressed`;
		}
	}
	if (sourceFingerprint(root) !== fingerprint) return "memory source changed while the model ran";
	return undefined;
}

/**
 * The transactional rewrite: snapshot every touched path (replacement topics, removed topics,
 * INDEX.md, JOURNEY.md), apply each atomic write/removal, and on any failure restore the snapshot
 * so no live file is left half-changed. The archive created before this call is kept.
 */
export function applyReplacement(
	root: string,
	selected: Topic[],
	replacements: ParsedReplacement[],
	nextTopics: Topic[],
	archiveDir: string,
	tokensBefore: number,
	tokensAfter: number,
	now: number,
): void {
	const replacementNames = new Set(replacements.map((r) => r.topic.filename));
	const removed = selected.filter((old) => !replacementNames.has(old.filename));
	const journeyPath = join(root, JOURNEY_FILENAME);
	const journey = existsSync(journeyPath) ? readFileSync(journeyPath, "utf8") : "";
	const archiveRel = relative(root, archiveDir);
	const note = `Maintenance ${new Date(now).toISOString()}: compressed the memory map from ${tokensBefore} to ${tokensAfter} tokens (OM estimate); originals archived in ${archiveRel}.`;
	const head = journey.trimEnd();
	const journeyContent = head ? `${head}\n\n${note}\n` : `${note}\n`;
	const saved = snapshotForRollback([
		...replacements.map((r) => join(root, r.topic.filename)),
		...removed.map((old) => join(root, old.filename)),
		join(root, INDEX_FILENAME),
		journeyPath,
	]);
	try {
		for (const { topic, body } of replacements) writeTopic(root, topic, body);
		for (const old of removed) rmSync(join(root, old.filename));
		atomicWrite(join(root, INDEX_FILENAME), renderIndexFile(nextTopics));
		atomicWrite(journeyPath, journeyContent);
	} catch (error) {
		rollbackFiles(saved);
		throw error;
	}
}

/**
 * The whole pass. Order matters: threshold, busy/race guards, lock, fingerprint, model call,
 * strict validation, strictly-smaller check, live revalidation (skip stale), archive + verify,
 * then the transactional rewrite. Every failure before the archive writes nothing.
 */
export async function runCleanup(root: string, deps: CleanupDeps = {}): Promise<CleanupOutcome> {
	const now = deps.now ?? Date.now();
	const quietWindowMs = deps.quietWindowMs ?? QUIET_WINDOW_MS;
	const before = measureMemoryMap(root);
	if (before.tokens <= THRESHOLD_TOKENS) return { status: "below-threshold", tokens: before.tokens };
	if (!isIdleNow(deps)) return { status: "skipped", tokens: before.tokens, reason: "session is busy" };
	if (deps.stillLive && !deps.stillLive()) return { status: "skipped", tokens: before.tokens, reason: "session ended or switched" };
	const racing = activityReason(root, now, quietWindowMs);
	if (racing) return { status: "skipped", tokens: before.tokens, reason: racing };
	let release: (() => void) | undefined;
	try {
		release = acquireLock(root, deps.lockRoot);
	} catch (error) {
		return { status: "failed", tokens: before.tokens, reason: `lock unavailable: ${message(error)}` };
	}
	if (!release) return { status: "skipped", tokens: before.tokens, reason: "another maintenance pass holds the lock" };
	try {
		let selected: Topic[];
		try {
			selected = selectOldTopics(root, before.topics, deps.maxInputChars);
		} catch (error) {
			return { status: "failed", tokens: before.tokens, reason: message(error) };
		}
		const fingerprint = sourceFingerprint(root);
		const input: MaintenanceInput = {
			mapTokens: before.tokens,
			thresholdTokens: THRESHOLD_TOKENS,
			topics: selected.map((t) => ({ filename: t.filename, content: readFileSync(join(root, t.filename), "utf8") })),
		};
		let output: string;
		try {
			output = await (deps.callModel ?? deepSeekCaller())(input);
		} catch (error) {
			if (error instanceof MemoryDeferredError) {
				return { status: "deferred", tokens: before.tokens, reason: error.message, kind: error.kind, queuePath: error.queuePath };
			}
			return { status: "failed", tokens: before.tokens, reason: `DeepSeek unavailable: ${message(error)}` };
		}
		let replacements: ParsedReplacement[];
		try {
			replacements = parseMaintenanceOutput(output, root);
		} catch (error) {
			return { status: "failed", tokens: before.tokens, reason: `invalid output: ${message(error)}` };
		}
		const selectedNames = new Set(selected.map((t) => t.filename));
		const kept = before.topics.filter((t) => !selectedNames.has(t.filename));
		for (const { topic } of replacements) {
			if (!selectedNames.has(topic.filename) && kept.some((k) => k.filename === topic.filename)) {
				return { status: "failed", tokens: before.tokens, reason: `invalid output: ${topic.filename} collides with a topic that was not compressed` };
			}
		}
		const nextTopics = sortTopicsByName([...kept, ...replacements.map((r) => r.topic)]);
		const nextTokens = estimateTokens(renderMemoryMap(nextTopics)!);
		if (nextTokens >= before.tokens) {
			return { status: "failed", tokens: before.tokens, reason: `output does not shrink the map (${before.tokens} -> ${nextTokens} tokens)` };
		}
		if (nextTokens > THRESHOLD_TOKENS) {
			return { status: "failed", tokens: before.tokens, reason: `output leaves the map over ${THRESHOLD_TOKENS} tokens (${nextTokens})` };
		}
		const stale = staleReason(root, deps, now, quietWindowMs, fingerprint, selectedNames, replacements);
		if (stale) return { status: "skipped", tokens: before.tokens, reason: `stale result: ${stale}` };
		let archiveDir: string;
		try {
			archiveDir = archiveOriginals(root, selected, before.tokens, now);
		} catch (error) {
			return { status: "failed", tokens: before.tokens, reason: `archive failed: ${message(error)}` };
		}
		try {
			applyReplacement(root, selected, replacements, nextTopics, archiveDir, before.tokens, nextTokens, now);
		} catch (error) {
			return { status: "failed", tokens: before.tokens, reason: `rewrite failed (rolled back): ${message(error)}` };
		}
		const after = measureMemoryMap(root);
		return {
			status: "cleaned",
			tokensBefore: before.tokens,
			tokensAfter: after.tokens,
			archiveDir,
			topicsBefore: before.topics.length,
			topicsAfter: after.topics.length,
		};
	} finally {
		release();
	}
}

/** Every `.memory/<session-id>/` directory under a project, sorted. */
export function listSessionRoots(projectCwd: string): string[] {
	const base = join(projectCwd, ".memory");
	let entries;
	try {
		entries = readdirSync(base, { withFileTypes: true });
	} catch {
		return [];
	}
	return entries
		.filter((entry) => entry.isDirectory() && SESSION_ID_RE.test(entry.name))
		.map((entry) => join(base, entry.name));
}

/** Idle wait before the automatic check runs after a session starts or settles. */
export const IDLE_DELAY_MS = 5_000;
/** Bounded retry/backoff for deferred passes (quiet window, busy session, lock, stale result). */
export const RETRY_DELAYS_MS: readonly number[] = [30_000, 120_000, 300_000];

/** Why this process must not run automatic maintenance, or "" when it is a Boss. */
export function notBossMarker(env: NodeJS.ProcessEnv = process.env): string {
	if (env.PI_WORKER) return "PI_WORKER";
	return notABossMarker(env);
}

type SchedulerContext = { ctx: any; root: string; sessionId: string };

export interface IdleScheduler {
	onSessionStart(ctx: any): void;
	onSettled(ctx: any): void;
	cancel(): void;
}

/**
 * The automatic Boss-only idle scheduler. It arms one timer per session wake-up, cancels it on
 * session switch/shutdown, skips workers entirely, makes no model call below the threshold, and
 * retries a deferred pass on a bounded backoff schedule. A run whose session is replaced while
 * the model call is in flight becomes a stale result and writes nothing.
 */
export function createIdleScheduler(options: ExtensionOptions = {}): IdleScheduler {
	const env = options.env ?? process.env;
	const idleDelayMs = options.idleDelayMs ?? IDLE_DELAY_MS;
	const retryDelays = options.retryDelaysMs ?? RETRY_DELAYS_MS;
	const timers: TimerApi = options.timers ?? {
		setTimer: (fn, ms) =>
			setTimeout(() => {
				void fn();
			}, ms),
		clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
	};
	let generation = 0;
	let timer: { handle: unknown } | undefined;
	let active: SchedulerContext | undefined;
	let attempt = 0;

	function clearTimer(): void {
		if (!timer) return;
		timers.clearTimer(timer.handle);
		timer = undefined;
	}
	function ctxIsIdle(ctx: any): boolean {
		return typeof ctx.isIdle === "function" ? ctx.isIdle() : true;
	}
	function armTick(gen: number, current: SchedulerContext, delay: number): void {
		clearTimer();
		const handle = timers.setTimer(async () => {
			await tick(gen, current);
		}, delay);
		timer = { handle };
	}
	function retry(gen: number, current: SchedulerContext): void {
		if (attempt >= retryDelays.length) return;
		const delay = retryDelays[attempt];
		attempt++;
		armTick(gen, current, delay);
	}
	async function tick(gen: number, current: SchedulerContext): Promise<void> {
		if (gen !== generation || active !== current) return;
		if (notBossMarker(env)) return;
		if (!ctxIsIdle(current.ctx)) {
			retry(gen, current);
			return;
		}
		if (measureMemoryMap(current.root).tokens <= THRESHOLD_TOKENS) return;
		const outcome = await runCleanup(current.root, {
			idle: () => ctxIsIdle(current.ctx),
			stillLive: () =>
				gen === generation && active === current && current.ctx.sessionManager.getSessionId() === current.sessionId,
			now: options.now,
			quietWindowMs: options.quietWindowMs,
			lockRoot: options.lockRoot,
			callModel: automaticCallModel(options),
		});
		if (gen !== generation || active !== current) return;
		if (outcome.status === "skipped") {
			if (current.ctx.sessionManager.getSessionId() !== current.sessionId) return;
			retry(gen, current);
			return;
		}
		if (outcome.status === "cleaned") {
			current.ctx.ui.notify(
				`memory map compressed ${outcome.tokensBefore} → ${outcome.tokensAfter} tokens (OM estimate); originals in ${outcome.archiveDir}`,
				"info",
			);
		} else if (outcome.status === "failed") {
			current.ctx.ui.notify(`memory map ${outcome.tokens} tokens (OM estimate) — failed (no changes): ${outcome.reason}`, "error");
		} else if (outcome.status === "deferred") {
			current.ctx.ui.notify(`memory map ${outcome.tokens} tokens (OM estimate) — ${outcome.reason}`, "warning");
			retry(gen, current);
		}
	}
	function schedule(ctx: any, delay: number): void {
		clearTimer();
		attempt = 0;
		if (notBossMarker(env)) {
			active = undefined;
			return;
		}
		let sessionId: string;
		let root: string;
		try {
			sessionId = ctx.sessionManager.getSessionId();
			root = sessionMemoryRoot(ctx.cwd, sessionId);
		} catch {
			active = undefined;
			return;
		}
		const current: SchedulerContext = { ctx, root, sessionId };
		active = current;
		armTick(generation, current, delay);
	}
	function cancel(): void {
		generation++;
		clearTimer();
		active = undefined;
	}
	return {
		onSessionStart(ctx: any): void {
			schedule(ctx, idleDelayMs);
		},
		onSettled(ctx: any): void {
			schedule(ctx, idleDelayMs);
		},
		cancel,
	};
}

/**
 * The automatic maintenance call: explicit DeepSeek Flash at thinking low, unless a caller
 * injected its own `callModel`. Every automatic pass (the idle scheduler and
 * `/om-memory-budget`) resolves through here; local Qwen is manual opt-in only and is never
 * an automatic memory-maintenance route.
 */
function automaticCallModel(options: ExtensionOptions): (input: MaintenanceInput) => Promise<string> {
	return options.callModel ?? deepSeekCaller({ env: options.env ?? process.env });
}

/**
 * Extension entry: the automatic Boss-only idle scheduler plus the `/om-memory-budget` command.
 * Both measure this session's memory map and, over the threshold, run one local-Qwen
 * compression pass (at most 16k tokens per opdracht) while the session is idle. The session, its
 * ledger and the Boss's model are never touched.
 */
export default function omMemoryBudget(pi: ExtensionAPI, options: ExtensionOptions = {}) {
	const scheduler = createIdleScheduler(options);
	pi.on("session_start", (_event, ctx) => {
		scheduler.onSessionStart(ctx);
	});
	pi.on("agent_settled", (_event, ctx) => {
		scheduler.onSettled(ctx);
	});
	pi.on("session_shutdown", () => {
		scheduler.cancel();
	});
	pi.registerCommand("om-memory-budget", {
		description: "Measure the rendered OM memory map (OM's ceil(chars/4) estimate) and compress it explicitly with DeepSeek Flash at thinking low above 10,000 estimated tokens",
		handler: async (_args, ctx) => {
			let root: string;
			let sessionId: string;
			try {
				sessionId = ctx.sessionManager.getSessionId();
				root = sessionMemoryRoot(ctx.cwd, sessionId);
			} catch (error) {
				ctx.ui.notify(`om-memory-budget: ${message(error)}`, "error");
				return;
			}
			const outcome = await runCleanup(root, {
				idle: () => (typeof ctx.isIdle === "function" ? ctx.isIdle() : true),
				stillLive: () => ctx.sessionManager.getSessionId() === sessionId,
				now: options.now,
				quietWindowMs: options.quietWindowMs,
				lockRoot: options.lockRoot,
				callModel: automaticCallModel(options),
			});
			if (outcome.status === "below-threshold") {
				ctx.ui.notify(`memory map ${outcome.tokens} tokens (OM estimate, ≤ ${THRESHOLD_TOKENS}) — nothing to do`, "info");
			} else if (outcome.status === "cleaned") {
				ctx.ui.notify(
					`memory map compressed ${outcome.tokensBefore} → ${outcome.tokensAfter} tokens (OM estimate); originals in ${outcome.archiveDir}`,
					"info",
				);
			} else if (outcome.status === "skipped") {
				ctx.ui.notify(`memory map ${outcome.tokens} tokens (OM estimate) — skipped: ${outcome.reason}`, "warning");
			} else if (outcome.status === "deferred") {
				ctx.ui.notify(`memory map ${outcome.tokens} tokens (OM estimate) — ${outcome.reason}`, "warning");
			} else {
				ctx.ui.notify(`memory map ${outcome.tokens} tokens (OM estimate) — failed (no changes): ${outcome.reason}`, "error");
			}
			return outcome;
		},
	});
}
