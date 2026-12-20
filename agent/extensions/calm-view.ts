/**
 * calm-view: a session transcript that reads like a chat.
 *
 * Tool calls, tool results and extension chatter (om.* entries, packaged custom
 * messages) render as zero lines so the transcript is only the person's messages,
 * worker notices and the assistant's replies.
 *
 * Radar basis: #29 Harness quality evaluation — this lowers the mental load of
 * a long Boss/worker session by measuring the chat against "person + assistant
 * lines only", instead of leaving thousands of tool rows in the transcript.
 */
import { basename } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { CALM_PLACEHOLDER, createCalmEditorFactory, customEditorBase } from "./calm-editor.ts";

/** The four om.* types named in the spec; any other om.* seen is registered dynamically. */
const KNOWN_ENTRY_TYPES = ["om.cost", "om.observations.recorded", "om.enabled", "om.observations.dropped"];
/** Package custom messages hidden by default. om.* messages are matched by prefix. */
const KNOWN_MESSAGE_TYPES = ["web-search-results", "om.memory-intro", "i-have-adhd-rules"];

const ZERO = Object.freeze({ render: () => [] as string[], invalidate() {} });

export function isCalmDefault(): boolean {
	return true;
}

/** Every custom entry whose type is in the om.* namespace is hidden. */
export function isHiddenEntryType(customType: unknown): boolean {
	return typeof customType === "string" && customType.startsWith("om.");
}

/** Text content of a custom message (string or text blocks). */
export function messageText(message: { content?: unknown } | undefined): string {
	const content = message?.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((part: { type?: unknown; text?: unknown }) => part?.type === "text" && typeof part.text === "string")
		.map((part: { text: string }) => part.text)
		.join("");
}

/**
 * Custom messages from extension packages are hidden, except worker notices
 * ("delegate: …") and herdr messages ('hc from="…"'), which stay visible.
 */
export function isHiddenCustomMessage(customType: unknown, text: string): boolean {
	if (text.startsWith("delegate: ") || text.startsWith("hc ")) return false;
	if (typeof customType !== "string") return false;
	if (customType.startsWith("om.")) return true;
	return KNOWN_MESSAGE_TYPES.includes(customType);
}

/** A tool renderer that takes no vertical space, with its own shell so pi adds no box. */
export function createToolRenderer(isCalm: () => boolean) {
	return function toolRenderer(_toolName: string, next: () => unknown) {
		if (!isCalm()) return next();
		return {
			renderShell: "self",
			renderCall: () => ZERO,
			renderResult: () => ZERO,
		};
	};
}

function visibleEntry(entry: { customType?: unknown; data?: unknown } | undefined) {
	const label = `[${String(entry?.customType ?? "")}]`;
	const data = entry?.data;
	return { render: () => [data === undefined ? label : `${label} ${JSON.stringify(data)}`], invalidate() {} };
}

export function createEntryRenderer(isCalm: () => boolean) {
	return function entryRenderer(entry: { customType?: unknown; data?: unknown } | undefined) {
		if (!isCalm()) return visibleEntry(entry);
		return isHiddenEntryType(entry?.customType) ? ZERO : undefined;
	};
}

export function createMessageRenderer(customType: string, isCalm: () => boolean) {
	return function messageRenderer(message: { content?: unknown } | undefined) {
		if (!isCalm()) return undefined;
		return isHiddenCustomMessage(customType, messageText(message)) ? ZERO : undefined;
	};
}

export const CALM_STATES_KEY = Symbol.for("pi.calm-view.states");

/** In-process per-session toggle, so /calm off survives the reload that redraws the chat. */
export function sessionStates(): Map<string, boolean> {
	const globalRecord = globalThis as unknown as Record<symbol, Map<string, boolean> | undefined>;
	let map = globalRecord[CALM_STATES_KEY];
	if (!map) {
		map = new Map<string, boolean>();
		globalRecord[CALM_STATES_KEY] = map;
	}
	return map;
}

export interface CalmUiState {
	workingVisible: boolean;
	thinkingLabel: string | undefined;
	header: string | undefined;
	editor: "calm" | undefined;
}

/** The chrome actions calm view sets on pi: on hides/quietens, off restores defaults. */
export function calmUiState(on: boolean, folder = ""): CalmUiState {
	return {
		workingVisible: !on,
		thinkingLabel: on ? "" : undefined,
		header: on ? folder : undefined,
		editor: on ? "calm" : undefined,
	};
}

function folderName(cwd: unknown): string {
	return typeof cwd === "string" ? basename(cwd) : "";
}

/** Apply the calm look to pi's own chrome: working/thinking, header and the editor box. */
function applyCalmUi(ctx: any, on: boolean): void {
	const state = calmUiState(on, folderName(ctx?.cwd));
	const ui = ctx?.ui;
	if (typeof ui?.setWorkingVisible === "function") ui.setWorkingVisible(state.workingVisible);
	if (typeof ui?.setHiddenThinkingLabel === "function") {
		if (state.thinkingLabel === undefined) ui.setHiddenThinkingLabel();
		else ui.setHiddenThinkingLabel(state.thinkingLabel);
	}
	if (typeof ui?.setHeader === "function") {
		if (state.header === undefined) ui.setHeader(undefined);
		else {
			const name = state.header;
			ui.setHeader((_tui: unknown, theme: any) => ({
				render: () => [theme?.fg ? theme.fg("muted", name) : name],
				invalidate() {},
			}));
		}
	}
	if (typeof ui?.setEditorComponent === "function") {
		if (state.editor === undefined) ui.setEditorComponent(undefined);
		else {
			const theme = ui.theme;
			const muted = (text: string) => (typeof theme?.fg === "function" ? theme.fg("muted", text) : text);
			ui.setEditorComponent(
				createCalmEditorFactory({ Base: customEditorBase(), placeholder: CALM_PLACEHOLDER, muted }),
			);
		}
	}
}

function sessionId(ctx: any): string | undefined {
	const id = ctx?.sessionManager?.getSessionId?.();
	return typeof id === "string" ? id : undefined;
}

export default function calmView(pi: ExtensionAPI): void {
	let enabled = isCalmDefault();

	const isCalm = () => enabled;
	const entryRenderer = createEntryRenderer(isCalm);
	const messageRendererFor = (type: string) => createMessageRenderer(type, isCalm);

	for (const type of KNOWN_ENTRY_TYPES) pi.registerEntryRenderer(type, entryRenderer);
	for (const type of KNOWN_MESSAGE_TYPES) pi.registerMessageRenderer(type, messageRendererFor(type));
	pi.registerToolRenderer(createToolRenderer(isCalm) as any);

	const registerScanned = (ctx: any): void => {
		const entries: any = ctx?.sessionManager?.getEntries?.();
		if (!Array.isArray(entries)) return;
		for (const entry of entries) {
			if (!entry || typeof entry !== "object") continue;
			if (entry.type === "message") {
				const message = entry.message;
				const customType = message?.customType;
				if (typeof customType !== "string") continue;
				if (isHiddenEntryType(customType)) pi.registerEntryRenderer(customType, entryRenderer);
				if (isHiddenCustomMessage(customType, messageText(message))) {
					pi.registerMessageRenderer(customType, messageRendererFor(customType));
				}
				continue;
			}
			if (isHiddenEntryType(entry.customType)) {
				pi.registerEntryRenderer(entry.customType, entryRenderer);
				pi.registerMessageRenderer(entry.customType, messageRendererFor(entry.customType));
			}
		}
	};

	pi.on("session_start", (_event: unknown, ctx: any) => {
		const id = sessionId(ctx);
		if (id) {
			const stored = sessionStates().get(id);
			enabled = stored === undefined ? isCalmDefault() : stored;
		}
		applyCalmUi(ctx, enabled);
		registerScanned(ctx);
	});

	pi.on("session_tree", (_event: unknown, ctx: any) => registerScanned(ctx));

	pi.registerCommand("calm", {
		description: "Calm view: hide tool calls, results and extension entries (/calm [on|off|status])",
		handler: async (args: string, ctx: any) => {
			const arg = String(args ?? "").trim().toLowerCase();
			if (arg === "on" || arg === "off") {
				const next = arg === "on";
				enabled = next;
				const id = sessionId(ctx);
				if (id) sessionStates().set(id, next);
				applyCalmUi(ctx, next);
				(pi.events as any)?.emit?.("calm-view:changed");
				ctx?.ui?.notify?.(`calm: ${arg}`, "info");
				if (typeof ctx?.reload === "function") await ctx.reload();
				return;
			}
			if (arg === "" || arg === "status") {
				ctx?.ui?.notify?.(`calm: ${enabled ? "on" : "off"}`, "info");
				return;
			}
			ctx?.ui?.notify?.(`calm: ${enabled ? "on" : "off"} — usage: /calm [on|off|status]`, "warning");
		},
	});
}
