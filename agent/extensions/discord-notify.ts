// Discord notification when Pi finishes a task or needs your input.
//
// Radar basis: #23 unattended overnight agentic builds (a build whose stop is invisible is a build
// nobody checks), #95 Herdr (attention states), #17 risk-tiered human oversight.
//
// This extension posts nothing itself and reads no secret: it spawns `bin/notify`, which owns the
// webhook URL, the redaction and the "never fails a caller" behaviour. Keeping the URL out of this
// process is deliberate — the JS context, a crash report and the model's transcript can all be
// read; a child process's argv contains only the title and the body.
//
// The two moments mirror `desktop-notify.ts`, on purpose: one desktop for the machine you are
// looking at, one channel for the phone when you are not.

import { execFile } from "node:child_process";
import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";

/** Never more than one post per gap, whatever the events say. */
const MIN_GAP_MS = 3000;
/** The same body again inside this window is the same news. */
const SAME_BODY_MS = 60_000;

export type Run = (script: string, args: string[]) => unknown;

/**
 * The harness root, resolved the way `self-learn.ts` resolves it: `$PI_HOME` when the installer
 * wrote one, `$HOME/.pi` otherwise. Never a hardcoded path.
 */
export function harnessRoot(): string {
	return process.env.PI_HOME || join(homedir(), ".pi");
}

export function notifyScript(): string {
	return join(harnessRoot(), "bin", "notify");
}

/**
 * `execFile(notify, [title, body], { timeout: 6000 })` as a promise that never rejects: a missing
 * script, a sandbox without the file, or a slow webhook is silence, not a turn that ends in an
 * exception. The callback carries the error, and the timeout is the ceiling.
 *
 * The `exec` argument is the test seam — it is the only way to ask a unit test whether the timeout
 * was really passed, without spending six seconds on a child that has to be killed.
 */
export function spawnRun(
	exec: (script: string, args: string[], options: { timeout: number }, done: () => void) => unknown,
	script: string,
	args: string[],
): Promise<void> {
	return new Promise<void>((resolve) => {
		exec(script, args, { timeout: 6000 }, () => resolve());
	});
}

/** The real run: the script, its two arguments, and a 6 s ceiling. */
export const defaultRun: Run = (script, args) =>
	spawnRun(execFile as Parameters<typeof spawnRun>[0], script, args);

export interface NotifierOptions {
	run?: Run;
	now?: () => number;
	script?: string;
}

export interface Notifier {
	/** Post one line, throttled. Returns true when it was handed to `run`. */
	post(title: string, body: string): boolean;
}

/** The throttle, in-process and in memory: identical body inside 60 s, and one post per 3 s. */
export function createNotifier(options: NotifierOptions = {}): Notifier {
	const run = options.run ?? defaultRun;
	const now = options.now ?? Date.now;
	const script = options.script ?? notifyScript();
	let lastBody: string | null = null;
	let lastBodyAt = Number.NEGATIVE_INFINITY;
	let lastPostAt = Number.NEGATIVE_INFINITY;

	return {
		post(title: string, body: string): boolean {
			const at = now();
			if (body === lastBody && at - lastBodyAt < SAME_BODY_MS) return false;
			if (at - lastPostAt < MIN_GAP_MS) return false;
			lastBody = body;
			lastBodyAt = at;
			lastPostAt = at;
			try {
				void Promise.resolve(run(script, [title, body])).catch(() => {});
			} catch {
				/* a throwing run is the same silence as a failed one */
			}
			return true;
		},
	};
}

function textOf(value: any): string {
	if (typeof value === "string") return value;
	// null and undefined are the only values whose property access throws; a number or a
	// boolean simply has none of the keys below.
	if (value === null || value === undefined) return "";
	for (const key of ["text", "content", "message", "summary"]) {
		if (typeof value[key] === "string") return value[key];
	}
	return "";
}

/** The first non-empty line of the last assistant message, when the event carries one. */
export function lastMessageLine(event: any): string {
	const candidates = [event?.lastAssistantMessage, event?.lastMessage, event?.assistantMessage, event?.message];
	for (const candidate of candidates) {
		for (const line of textOf(candidate).split(/\r?\n/)) {
			const part = line.trim();
			if (part) return part.slice(0, 140);
		}
	}
	return "";
}

/** A fenced block, closed or (when the model was cut off) open to the end of the message. */
const FENCE_RE = /(?:```|~~~)[\s\S]*?(?:```|~~~|$)/g;
/**
 * Inline `code`: the backticks go, the text stays. The text is the fact — `10:00:14Z` and
 * `bin/preflight --ci` are what the sentence is about, and replacing the span with a space left a
 * hole where a value the reader needed used to be.
 */
const INLINE_CODE_RE = /`([^`\n]+)`/g;
/** A pull request URL, which the channel renders as a link either way. */
const PULL_URL_RE = /https:\/\/github\.com\/[^\s/]+\/[^\s/]+\/pull\/(\d+)/;
/** `<your-message>…`: the last space at or before the cut, so no word is cut in half. */
const TRAILING_PUNCT_RE = /[\s,;:.!?—-]+$/;

/**
 * One to three sentences of the last assistant message, for the body of `π klaar`: `π klaar` alone
 * says nothing about *what* finished, and the first line alone is usually a heading.
 *
 * Deterministic on purpose — no model call and no network, because this runs on every settled turn.
 * Fenced blocks are dropped (a diff is not a sentence) while inline code keeps its text and loses only
 * its backticks, leading markdown is stripped, whitespace is collapsed, whole sentences are kept while
 * they fit `limit`, and one over-long sentence is cut at a word boundary with `…`. A pull request URL
 * adds ` · #<n>` so the channel links it.
 */
export function lastMessageSummary(text: unknown, limit = 200): string {
	if (typeof text !== "string" || !text) return "";
	const pulled = PULL_URL_RE.exec(text);
	const plain = text
		.replace(FENCE_RE, " ")
		.replace(INLINE_CODE_RE, "$1")
		.split(/\r?\n/)
		.map((line) => line.replace(/^[\s>*#+-]+/, ""))
		.join("\n")
		.replace(/\s+/g, " ")
		.trim();
	if (!plain) return pulled ? `#${pulled[1]}` : "";

	let summary = "";
	// One space, not `\s+`: the collapse above already left nothing else, so the two agree and the
	// narrower pattern has no mutant that a test could tell apart.
	for (const sentence of plain.split(/(?<=[.!?]) /)) {
		const candidate = summary ? `${summary} ${sentence}` : sentence;
		if ([...candidate].length > limit) break;
		summary = candidate;
	}
	if (!summary) {
		// One sentence longer than the whole body: keep a whole-word prefix and say it was cut.
		const head = [...plain].slice(0, Math.max(1, limit - 1)).join("");
		const space = head.lastIndexOf(" ");
		const cut = (space === -1 ? head : head.slice(0, space)).replace(TRAILING_PUNCT_RE, "");
		summary = `${cut}…`;
	}
	return pulled ? `${summary} · #${pulled[1]}` : summary;
}

/** Where a space's own record lives: `<~/.pi>/state`, the same root `bin/space` writes to. */
export function stateDir(): string {
	return join(harnessRoot(), "state");
}

/** One space's `name` and `project`, or `null` when the record is unreadable or malformed. */
function spaceRecord(spaces: string, folder: string): { name: string; project: string } | null {
	try {
		const record = JSON.parse(readFileSync(join(spaces, folder, "space.json"), "utf8"));
		const name = record?.name;
		const project = record?.project;
		if (typeof name !== "string" || !name || typeof project !== "string" || !project) return null;
		return { name, project };
	} catch {
		// A notification never throws: a half-written or corrupt record is one space fewer.
		return null;
	}
}

/**
 * The name of the space whose `project` is this folder, or `""` when no record claims it. Read fresh
 * on every call — the space dir is read once per settled turn and never cached across turns, so a
 * space created mid-session is named on the turn after it exists.
 */
/**
 * A folder as the same identity however it was written: a symlink followed and trailing slashes
 * dropped. `realpathSync` does the resolving; a folder that is gone (a deleted project, a cwd of a
 * process whose directory was removed) cannot be resolved and keeps its literal spelling, so it
 * still compares — and never throws.
 *
 * Nothing here expands `~` or turns an all-slash spelling into `/`: `bin/space` records a real path
 * as its `project` and a cwd never carries a `~`, the shell having expanded it, so both arms were
 * branches real input could not reach — and mutation testing said so, one survivor per arm.
 */
function resolveFolder(folder: string): string {
	try {
		return realpathSync(folder);
	} catch {
		return folder.replace(/\/+$/, "");
	}
}

function spaceForProject(state: string, cwd: string): string {
	const spaces = join(state, "spaces");
	let folders: string[];
	try {
		folders = readdirSync(spaces).sort();
	} catch {
		return "";
	}
	const wanted = resolveFolder(cwd);
	for (const folder of folders) {
		const record = spaceRecord(spaces, folder);
		// Resolved on both sides: a renamed project reached through its old symlink is still the one
		// space, and `/home/mark/projects/vakproef/` is the same folder as its bare spelling.
		if (record && resolveFolder(record.project) === wanted) return record.name;
	}
	return "";
}

/**
 * The space this process belongs to. `PI_SPACE` wins when it is set, and nothing is read then.
 *
 * A Boss tab carries no `PI_SPACE`, so the one word that says *which* space finished was missing: the
 * body said `.pi`, the folder. A space's record under `<state>/spaces/` knows — its `project` is the
 * folder and its `name` is the space — so it is read, and only a folder no record claims falls back
 * to its own basename.
 */
export function spaceName(cwd: string, env: NodeJS.ProcessEnv, state: string = stateDir()): string {
	const slug = env.PI_SPACE;
	if (typeof slug === "string" && slug) return slug;
	return spaceForProject(state, cwd) || basename(cwd) || cwd;
}

/**
 * Join the body's parts with ` · `, dropping an entry equal to the one before it: a Boss with no
 * `PI_SPACE` names its folder once (`.pi`), not twice, while a resolved space name still shows both
 * (`harness · .pi`) — and after this change an unset `PI_SPACE` resolves to the space, so the Boss's
 * own tab shows both parts instead of the folder alone.
 */
function joinParts(parts: string[]): string {
	const kept: string[] = [];
	for (const part of parts) {
		if (kept.length && kept[kept.length - 1] === part) continue;
		kept.push(part);
	}
	return kept.join(" · ");
}

/** The text of a message's own content parts, when it carries an array of them. */
function contentText(message: any): string {
	if (!Array.isArray(message?.content)) return "";
	return message.content
		.filter((part: any) => part && typeof part.text === "string")
		.map((part: any) => part.text as string)
		.join("\n")
		.trim();
}

/**
 * The last assistant text this process has seen, in one string. `agent_settled` carries only
 * `aborted` (docs/extensions.md), so the extension remembers the message itself: the settled body
 * reads `event.lastAssistantMessage`-style fields first and falls back to this. One string, never
 * a list, and no size cap: `lastMessageSummary` is where a long message is cut down.
 */
let rememberedText: string | undefined;

/** Remember one finalized message, when it is the assistant speaking. */
export function rememberMessage(message: any): void {
	if (message?.role !== "assistant") return;
	const text = contentText(message) || textOf(message);
	if (!text) return;
	rememberedText = text;
}

/** The remembered text, or "" when no assistant message was seen in this process. */
export function rememberedAssistantText(): string {
	return rememberedText ?? "";
}

/** Forget it: one string, and a test needs a clean one. */
export function forgetRememberedMessage(): void {
	rememberedText = undefined;
}

/** Every field a settled event may carry the last assistant message in, then the remembered one. */
function summaryTextOf(event: any): string {
	for (const candidate of [event?.lastAssistantMessage, event?.lastMessage, event?.assistantMessage, event?.message]) {
		const text = contentText(candidate) || textOf(candidate);
		if (text) return text;
	}
	return rememberedAssistantText();
}

/** The last line of `text` that starts with `label`, its text after the colon, or `""`. */
function labelledLine(text: string, label: string): string {
	let found = "";
	for (const line of (typeof text === "string" ? text : "").split(/\r?\n/)) {
		// The leading markdown markers go first, so `## Summary:` is the same line as `Summary:`.
		const trimmed = line.replace(/^[\s>*#+-]+/, "");
		if (trimmed.startsWith(`${label}:`)) found = trimmed.slice(label.length + 1).trim();
	}
	return found;
}

/**
 * The message without its trailing `Summary:`/`Do:` lines, so a reply that has a `Do:` line and no
 * `Summary:` line never quotes the action twice: once in the first sentences, once as the action.
 */
function withoutTrailerLines(text: string): string {
	return text
		.split(/\r?\n/)
		.filter((line) => {
			const trimmed = line.replace(/^[\s>*#+-]+/, "");
			return !trimmed.startsWith("Summary:") && !trimmed.startsWith("Do:");
		})
		.join("\n");
}

/**
 * The `Do:` part of a body: the text after the last `Do:` line, backticks gone, everything else kept
 * as the Boss wrote it. Never cut: the spec's 300-character ceiling loses to the rule under it, because
 * a command cut in half (`gh pr merge 3` for `gh pr merge 320`) is a command that does the wrong thing.
 * `Do: nothing` is not an action, so the caller drops it rather than posting the word.
 */
export function actionPart(text: string): string {
	return labelledLine(text, "Do")
		.replace(INLINE_CODE_RE, "$1")
		.replace(/`/g, "")
		.replace(/\s+/g, " ")
		.trim();
}

/**
 * The body for `agent_settled`: where, the space's folder, what the reply said, and what to do about
 * it. `Summary:` and `Do:` are the two lines the Boss ends a reply with, and they are the body when
 * they are there; a reply that carries neither is summarised from its first sentences, byte for byte
 * as before.
 */
export function settledBody(
	event: any,
	options: { cwd?: string; env?: NodeJS.ProcessEnv; stateDir?: string } = {},
): { title: string; body: string } | null {
	if (event?.aborted) return null;
	const env = options.env ?? process.env;
	const cwd = options.cwd ?? process.cwd();
	// No worker slug here: this body is only built by a Boss, and a Boss never carries one.
	const parts = [spaceName(cwd, env, options.stateDir), basename(cwd) || cwd];
	const text = summaryTextOf(event);
	const summary = labelledLine(text, "Summary");
	const action = actionPart(text);
	const said = summary ? lastMessageSummary(summary) : lastMessageSummary(withoutTrailerLines(text));
	if (said) parts.push(said);
	// `Do: nothing` asks for nothing, and "nothing" as an action reads like a missing field.
	if (action && action.toLowerCase() !== "nothing") parts.push(action);
	return { title: "π klaar", body: joinParts(parts) };
}

/** The body for `ui_prompt_start`: where, and what kind of prompt is blocking. */
export function promptBody(
	event: any,
	options: { cwd?: string; env?: NodeJS.ProcessEnv; stateDir?: string } = {},
): { title: string; body: string } {
	const env = options.env ?? process.env;
	const cwd = options.cwd ?? process.cwd();
	const kind = typeof event?.kind === "string" && event.kind ? event.kind : "prompt";
	const space = spaceName(cwd, env, options.stateDir);
	return { title: "π wacht op input", body: joinParts([space, cwd, kind]) };
}

/** Every marker a delegate worker, a learner or a worker tab carries. */
const NOT_A_BOSS_KEYS = [
	"AGENT_SLUG",
	"PI_WORKER_PORT",
	"PI_WORKER_PORTS",
	"PI_SELF_LEARN",
	"PI_SELF_LEARN_SLUG",
	"PI_DELEGATE_SLUG",
] as const;

/** The marker that decided this process is not a Boss, or "" when it is one. */
export function notABossMarker(env: NodeJS.ProcessEnv = process.env): string {
	for (const key of NOT_A_BOSS_KEYS) {
		const value = env[key];
		if (typeof value !== "string" || !value) continue;
		// `PI_SELF_LEARN` is a flag, so only its "1" counts.
		if (key === "PI_SELF_LEARN" && value !== "1") continue;
		return key;
	}
	return "";
}

/**
 * True when this process is a Boss: the only pi that may speak to the channel. A worker's news reaches
 * its Boss (`notify-boss`) and stops there; otherwise one space running three workers posts four
 * messages about one thing.
 */
export function isBoss(env: NodeJS.ProcessEnv = process.env): boolean {
	return notABossMarker(env) === "";
}

/**
 * The `agent_settled` hook body, with its dependencies injected so a test drives it without a
 * child process and without a clock (`self-learn.ts` does the same).
 */
export function settledHook(deps: {
	notifier: Notifier;
	cwd?: string;
	env?: NodeJS.ProcessEnv;
	stateDir?: string;
}) {
	return async (event: any) => {
		if (!isBoss(deps.env ?? process.env)) return null;
		const message = settledBody(event, { cwd: deps.cwd, env: deps.env, stateDir: deps.stateDir });
		if (message) deps.notifier.post(message.title, message.body);
		return null;
	};
}

/** The `message_end` hook body: the only place the assistant's text reaches this extension. */
export function messageHook() {
	return async (event: any) => {
		rememberMessage(event?.message);
		return null;
	};
}

/** The `ui_prompt_start` hook body, the same way. */
export function promptHook(deps: {
	notifier: Notifier;
	cwd?: string;
	env?: NodeJS.ProcessEnv;
	stateDir?: string;
}) {
	return async (event: any) => {
		if (!isBoss(deps.env ?? process.env)) return null;
		const message = promptBody(event, { cwd: deps.cwd, env: deps.env, stateDir: deps.stateDir });
		deps.notifier.post(message.title, message.body);
		return null;
	};
}

export default function (pi: any, notifier: Notifier = createNotifier()) {
	// Run fully settled: no retries, no compaction retry, no queued follow-ups left.
	pi.on("agent_settled", settledHook({ notifier }));

	// The last thing the assistant said, because `agent_settled` carries only `aborted`.
	pi.on("message_end", messageHook());

	// Blocking prompts: confirm/select/input/editor/custom.
	pi.on("ui_prompt_start", promptHook({ notifier }));
}
