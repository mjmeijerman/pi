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
/** Inline `code`, which is a name rather than a sentence. */
const INLINE_CODE_RE = /`[^`\n]*`/g;
/** A pull request URL, which the channel renders as a link either way. */
const PULL_URL_RE = /https:\/\/github\.com\/[^\s/]+\/[^\s/]+\/pull\/(\d+)/;
/** `<your-message>…`: the last space at or before the cut, so no word is cut in half. */
const TRAILING_PUNCT_RE = /[\s,;:.!?—-]+$/;

/**
 * One to three sentences of the last assistant message, for the body of `π klaar`: `π klaar` alone
 * says nothing about *what* finished, and the first line alone is usually a heading.
 *
 * Deterministic on purpose — no model call and no network, because this runs on every settled turn.
 * Fenced blocks and inline code are dropped (a diff or a path is not a sentence), leading markdown is
 * stripped, whitespace is collapsed, whole sentences are kept while they fit `limit`, and one
 * over-long sentence is cut at a word boundary with `…`. A pull request URL adds ` · #<n>` so the
 * channel links it.
 */
export function lastMessageSummary(text: unknown, limit = 200): string {
	if (typeof text !== "string" || !text) return "";
	const pulled = PULL_URL_RE.exec(text);
	const plain = text
		.replace(FENCE_RE, " ")
		.replace(INLINE_CODE_RE, " ")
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

function spaceName(cwd: string, env: NodeJS.ProcessEnv): string {
	const slug = env.PI_SPACE;
	return typeof slug === "string" && slug ? slug : basename(cwd) || cwd;
}

/**
 * Join the body's parts with ` · `, dropping an entry equal to the one before it: a Boss with no
 * `PI_SPACE` names its folder once (`.pi`), not twice, while a real space name still shows both
 * (`harness · .pi`).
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

/** The body for `agent_settled`: where, who, and what it last said. */
export function settledBody(
	event: any,
	options: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): { title: string; body: string } | null {
	if (event?.aborted) return null;
	const env = options.env ?? process.env;
	const cwd = options.cwd ?? process.cwd();
	// No worker slug here: this body is only built by a Boss, and a Boss never carries one.
	const parts = [spaceName(cwd, env), basename(cwd) || cwd];
	const summary = lastMessageSummary(summaryTextOf(event));
	if (summary) parts.push(summary);
	return { title: "π klaar", body: joinParts(parts) };
}

/** The body for `ui_prompt_start`: where, and what kind of prompt is blocking. */
export function promptBody(
	event: any,
	options: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): { title: string; body: string } {
	const env = options.env ?? process.env;
	const cwd = options.cwd ?? process.cwd();
	const kind = typeof event?.kind === "string" && event.kind ? event.kind : "prompt";
	return { title: "π wacht op input", body: joinParts([spaceName(cwd, env), cwd, kind]) };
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
export function settledHook(deps: { notifier: Notifier; cwd?: string; env?: NodeJS.ProcessEnv }) {
	return async (event: any) => {
		if (!isBoss(deps.env ?? process.env)) return null;
		const message = settledBody(event, { cwd: deps.cwd, env: deps.env });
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
export function promptHook(deps: { notifier: Notifier; cwd?: string; env?: NodeJS.ProcessEnv }) {
	return async (event: any) => {
		if (!isBoss(deps.env ?? process.env)) return null;
		const message = promptBody(event, { cwd: deps.cwd, env: deps.env });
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
