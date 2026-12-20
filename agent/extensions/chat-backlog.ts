/**
 * chat-backlog: keep the last rounds readable after a compaction.
 *
 * pi's interactive mode rebuilds the transcript from the context projection on
 * compaction, so every turn before the compaction boundary leaves the screen
 * (and the next start too). On `session_compact` — which pi emits after the
 * compaction entry is persisted — this appends a display-only `chat.backlog`
 * custom entry with the last 12 person/assistant lines, and renders it as a
 * quiet, muted "Teruglezen (laatste rondes)" block: newest 8 lines collapsed,
 * all 12 when expanded.
 *
 * Radar basis: #29 Harness quality evaluation — measured by whether the last
 * rounds stay on screen after a compaction, without patching pi.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";

export const BACKLOG_ENTRY_TYPE = "chat.backlog";
/** How many pre-compaction messages the entry keeps. */
export const BACKLOG_SIZE = 12;
/** How many of them the collapsed block shows. */
export const BACKLOG_SHOWN = 8;
/** Longest text kept per message. */
export const BACKLOG_TEXT_LIMIT = 600;

export interface BacklogMessage {
	role: "user" | "assistant";
	speaker: string;
	timestamp: number;
	text: string;
}

export interface BacklogEntryData {
	messages: BacklogMessage[];
}

export interface BacklogRenderOptions {
	expanded?: boolean;
	keyHint?: (keybinding: string, description: string) => string;
}

const DELEGATE_PREFIX = /^delegate:\s*(\S+)/;
const HERDR_PREFIX = /^hc\s+from="([^"]*)"/;

/** One flat line: runs of whitespace (newlines included) become a single space. */
function flatten(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

/** Clip one message's text to `limit` characters, marking the cut with an ellipsis. */
export function clipText(text: string, limit = BACKLOG_TEXT_LIMIT): string {
	const flat = flatten(text);
	if (flat.length <= limit) return flat;
	return `${flat.slice(0, limit - 1)}…`;
}

/** Speaker label: own text, a delegate relay, a herdr relay, or the assistant. */
export function speakerFor(role: unknown, text: string): string {
	if (role === "assistant") return "assistant";
	const delegate = DELEGATE_PREFIX.exec(text);
	if (delegate) return `delegate: ${delegate[1]}`;
	const herdr = HERDR_PREFIX.exec(text);
	if (herdr) return `hc from=${herdr[1]}`;
	return "jij";
}

/** Text blocks of a message's content; thinking, tool calls and images are dropped. */
export function messageText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((part: any) => part?.type === "text" && typeof part.text === "string")
		.map((part: any) => part.text)
		.join("");
}

/** Milliseconds from an ISO string or an epoch number; undefined when unreadable. */
export function toMillis(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value !== "string") return undefined;
	const ms = Date.parse(value);
	return Number.isNaN(ms) ? undefined : ms;
}

interface Candidate {
	role: "user" | "assistant";
	text: string;
	timestamp: number;
}

function messageOf(entry: any): Candidate | undefined {
	if (!entry || typeof entry !== "object" || entry.type !== "message") return undefined;
	const message = entry.message;
	if (!message) return undefined;
	const role = message.role;
	if (role !== "user" && role !== "assistant") return undefined;
	const text = clipText(messageText(message.content));
	if (!text) return undefined;
	const timestamp = toMillis(entry.timestamp ?? message.timestamp);
	if (timestamp === undefined) return undefined;
	return { role, text, timestamp };
}

/** The last `n` person/assistant text messages of a session's entries, oldest first. */
export function buildBacklog(entries: unknown, n = BACKLOG_SIZE): BacklogMessage[] {
	if (!Array.isArray(entries)) return [];
	const messages: BacklogMessage[] = [];
	for (const entry of entries) {
		const candidate = messageOf(entry);
		if (!candidate) continue;
		messages.push({
			role: candidate.role,
			speaker: speakerFor(candidate.role, candidate.text),
			timestamp: candidate.timestamp,
			text: candidate.text,
		});
	}
	return messages.slice(-n);
}

/** HH:MM of a timestamp, in local time. */
export function formatClock(timestamp: number): string {
	const date = new Date(timestamp);
	const hours = String(date.getHours()).padStart(2, "0");
	const minutes = String(date.getMinutes()).padStart(2, "0");
	return `${hours}:${minutes}`;
}

/** The block's lines before width clipping and theming. */
export function backlogLines(
	messages: BacklogMessage[],
	expanded = false,
	keyHint?: BacklogRenderOptions["keyHint"],
): string[] {
	const shown = expanded ? messages : messages.slice(-BACKLOG_SHOWN);
	const lines = ["Teruglezen (laatste rondes)"];
	for (const message of shown) {
		lines.push(`${formatClock(message.timestamp)} ${message.speaker}: ${message.text}`);
	}
	if (!expanded && messages.length > BACKLOG_SHOWN) {
		const more = messages.length - BACKLOG_SHOWN;
		const hint = typeof keyHint === "function" ? ` (${keyHint("app.tools.expand", "to expand")})` : "";
		lines.push(`… +${more} meer${hint}`);
	}
	return lines;
}

function storedMessages(data: unknown): BacklogMessage[] {
	const messages = (data as BacklogEntryData | undefined)?.messages;
	return Array.isArray(messages) ? messages : [];
}

function dim(text: string, theme: any): string {
	return typeof theme?.fg === "function" ? theme.fg("dim", text) : text;
}

/** Entry renderer for `chat.backlog`: a quiet, muted block; nothing when empty. */
export function renderBacklog(entry: any, options: BacklogRenderOptions = {}, theme?: any) {
	const messages = storedMessages(entry?.data);
	if (messages.length === 0) return undefined;
	const expanded = options?.expanded === true;
	const keyHint = options?.keyHint;
	return {
		render(width: number): string[] {
			return backlogLines(messages, expanded, keyHint).map((line) =>
				dim(truncateToWidth(line, width, "…"), theme),
			);
		},
		invalidate() {},
	};
}

export default function chatBacklog(pi: ExtensionAPI): void {
	pi.registerEntryRenderer(BACKLOG_ENTRY_TYPE, renderBacklog as any);

	// pi persists the compaction entry before emitting session_compact (manual,
	// threshold and overflow all append first), so this entry lands right after
	// it in the JSONL and survives buildContextEntries() after the rebuild.
	pi.on("session_compact", (_event: unknown, ctx: any) => {
		const entries = ctx?.sessionManager?.getEntries?.();
		const messages = buildBacklog(entries);
		if (messages.length === 0) return;
		pi.appendEntry<BacklogEntryData>(BACKLOG_ENTRY_TYPE, { messages });
	});
}
