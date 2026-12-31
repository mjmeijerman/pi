/**
 * Boundary compaction helper for context-loop-guard: the small piece needed to return a Pi
 * `compaction` boundary draft at `turn_end` for an active worker.
 *
 * Rules mirror the installed Pi runtime (1.12.0):
 *  - projection (`buildSessionProjection`/`projectContextEntry`) and cut-point selection
 *    (`findProjectedCutPoint`), including recovery omission suffixes, context edits of system
 *    messages and split turns (ongoing turn prefix kept with the recent tail);
 *  - `convertToLlm` + `serializeConversation` (visible Bash output, custom/branch/compaction
 *    summaries, tool-result truncation, thinking omitted);
 *  - previous summary from the newest projected compaction entry.
 * The boundary test pins every helper output against the real runtime modules.
 *
 * Summarization is one async model call through the session's own `ctx.modelRegistry.streamSimple`
 * and `ctx.signal`. The request is bounded against the model's contextWindow before the call using
 * a chars/4 *estimate* (not exact model tokenization) plus an output reserve that is also passed to
 * the provider as `maxTokens`; an oversized request, invalid response, error or abort returns
 * ok:false and commits nothing.
 */

/** Pi 1.12.0 `DEFAULT_COMPACTION_SETTINGS.keepRecentTokens`, kept as an explicit policy. */
export const DEFAULT_KEEP_RECENT_TOKENS = 20000;
/** Explicit name for the same boundary policy: what the guard keeps at the tail (tests pin it). */
export const BOUNDARY_KEEP_RECENT_TOKENS = DEFAULT_KEEP_RECENT_TOKENS;

/** Output headroom reserved when checking that a summary request fits the model window. */
export const SUMMARY_OUTPUT_RESERVE_TOKENS = 4096;

const IMAGE_CHARS = 4800;
const TOOL_RESULT_MAX_CHARS = 2000;
const CUT_ROLES = ["user", "assistant", "bashExecution", "custom", "branchSummary", "compactionSummary"];
const TURN_START_ROLES = ["user", "bashExecution", "custom", "branchSummary", "compactionSummary"];

export const COMPACTION_SUMMARY_PREFIX = `The conversation history before this point was compacted into the following summary:

<summary>
`;
export const COMPACTION_SUMMARY_SUFFIX = `
</summary>`;
export const BRANCH_SUMMARY_PREFIX = `The following is a summary of a branch that this conversation came back from:

<summary>
`;
export const BRANCH_SUMMARY_SUFFIX = `</summary>`;

/** Pi's summarization system prompt (runtime 1.12.0, `compaction/utils.js`). */
export const SUMMARIZATION_SYSTEM_PROMPT =
	"You are a context summarization assistant. Your task is to read a conversation between a user and an AI assistant, then produce a structured summary following the exact format specified.\n\n" +
	"Do NOT continue the conversation. Do NOT respond to any questions in the conversation. ONLY output the structured summary.";

/** The structured format Pi asks its own summarizer for. */
export const BOUNDARY_SUMMARY_PROMPT =
	"Create a checkpoint of the conversation above. Do not continue it. Answer with plain text only, " +
	"using exactly these headings:\n\n" +
	"## Goal\n## Constraints & Preferences\n## Progress\n### Done\n### In Progress\n### Blocked\n" +
	"## Key Decisions\n## Next Steps\n## Critical Context\n\n" +
	"Keep the user's task and agreements, what is done and what is still open, and any file paths, " +
	"commands, identifiers or numbers needed to continue. Do not invent facts.";

/** Unambiguous boundary between older history and the split turn's ongoing prefix. */
export const BOUNDARY_SPLIT_TURN_MARKER = "---\n\n**Turn Context (split turn — ongoing request):**\n\n";
/** Separate instruction that tells the model to preserve the ongoing request independently. */
export const BOUNDARY_SPLIT_TURN_INSTRUCTION =
	"The section after **Turn Context (split turn — ongoing request):** is the beginning of the still ongoing request, not earlier history. " +
	"Preserve the current request, agreements and progress shown there separately in the summary so the work continues.";

export interface ProjectedEntryLike {
	sourceEntry: any;
	messages: any[];
}

export interface BoundaryPlan {
	firstKeptEntryId: string;
	messagesToSummarize: any[];
	turnPrefixMessages: any[];
	isSplitTurn: boolean;
	previousSummary?: string;
}

/** Pi's `exitCode`/truncation wording for a visible Bash execution (`core/messages.js`). */
function bashTruncationNote(message: any): string {
	if (message.fullOutputPath) return `Output truncated. Full output: ${message.fullOutputPath}`;
	if (message.fullOutputError) return `Output truncated. Could not save the full output: ${message.fullOutputError}`;
	return "Output truncated";
}

function bashExecutionToText(message: any): string {
	let text = `Ran \`${message.command}\`\n`;
	if (message.output) text += `\`\`\`\n${message.output}\n\`\`\``;
	else text += "(no output)";
	if (message.cancelled) text += "\n\n(command cancelled)";
	else if (message.exitCode !== null && message.exitCode !== undefined && message.exitCode !== 0) {
		text += `\n\nCommand exited with code ${message.exitCode}`;
	}
	if (message.truncated) text += `\n\n[${bashTruncationNote(message)}]`;
	return text;
}

/** Pi's `contentText(content, separator)` (`pi-ai` text utilities). */
function contentText(content: unknown, separator = "\n"): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((block: any) => block?.type === "text")
		.map((block: any) => block.text)
		.join(separator);
}

/** Pi's `convertToLlm` (`core/messages.js`): every supported role to LLM messages. */
export function convertToLlmForSummary(messages: any[]): any[] {
	const out: any[] = [];
	for (const message of messages) {
		if (!message) continue;
		switch (message.role) {
			case "bashExecution":
				if (message.excludeFromContext) break;
				out.push({
					role: "user",
					content: [{ type: "text", text: bashExecutionToText(message) }],
					timestamp: message.timestamp,
				});
				break;
			case "custom": {
				const content = typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content;
				out.push({ role: "user", content, timestamp: message.timestamp });
				break;
			}
			case "branchSummary":
				out.push({
					role: "user",
					content: [{ type: "text", text: BRANCH_SUMMARY_PREFIX + message.summary + BRANCH_SUMMARY_SUFFIX }],
					timestamp: message.timestamp,
				});
				break;
			case "compactionSummary":
				out.push({
					role: "user",
					content: [{ type: "text", text: COMPACTION_SUMMARY_PREFIX + message.summary + COMPACTION_SUMMARY_SUFFIX }],
					timestamp: message.timestamp,
				});
				break;
			case "system":
			case "user":
			case "assistant":
			case "toolResult":
				out.push(message);
				break;
		}
	}
	return out;
}

function estimateTextAndImageContentChars(content: unknown): number {
	if (typeof content === "string") return content.length;
	if (!Array.isArray(content)) return 0;
	let chars = 0;
	for (const block of content as any[]) {
		if (block?.type === "text" && block.text) chars += block.text.length;
		else if (block?.type === "image") chars += IMAGE_CHARS;
	}
	return chars;
}

/** Token estimate per message: Pi's chars/4 heuristic (ceil), exact port of `estimateTokens`. */
export function estimateMessageTokens(message: any): number {
	if (!message) return 0;
	let chars = 0;
	switch (message.role) {
		case "system": {
			chars = estimateTextAndImageContentChars(message.content);
			if (message.sections) {
				for (const section of Object.values(message.sections)) {
					if (section && typeof section === "string") chars += section.length;
				}
			}
			if (message.toolsAdded) chars += JSON.stringify(message.toolsAdded).length;
			return Math.ceil(chars / 4);
		}
		case "user":
		case "custom":
		case "toolResult":
			return Math.ceil(estimateTextAndImageContentChars(message.content) / 4);
		case "assistant": {
			if (Array.isArray(message.content)) {
				for (const block of message.content) {
					if (block.type === "text") chars += block.text.length;
					else if (block.type === "thinking") chars += block.thinking.length;
					else if (block.type === "toolCall") chars += block.name.length + JSON.stringify(block.arguments).length;
				}
			}
			return Math.ceil(chars / 4);
		}
		case "bashExecution":
			if (message.excludeFromContext) return 0;
			chars = (message.command ?? "").length + (message.output ?? "").length;
			return Math.ceil(chars / 4);
		case "branchSummary":
		case "compactionSummary":
			return Math.ceil((message.summary ?? "").length / 4);
		default:
			return 0;
	}
}

export function isCutPointMessage(message: any): boolean {
	return CUT_ROLES.includes(message?.role);
}

export function isTurnStartMessage(message: any): boolean {
	return TURN_START_ROLES.includes(message?.role);
}

/** Pi's `sessionEntryToContextMessages` for the raw-entry fallback projection. */
function sessionEntryToContextMessages(entry: any): any[] {
	if (!entry) return [];
	if (entry.type === "message") {
		const message = entry.message;
		if (!message) return [];
		if (message.role === "system" && message.content == null) return [{ ...message, content: "" }];
		if (
			(message.role === "user" || message.role === "assistant" || message.role === "toolResult") &&
			message.content == null
		) {
			return [{ ...message, content: [] }];
		}
		return [message];
	}
	if (entry.type === "custom_message") {
		return [
			{
				role: "custom",
				customType: entry.customType,
				content: entry.content ?? [],
				display: entry.display,
				details: entry.details,
				timestamp: new Date(entry.timestamp).getTime(),
			},
		];
	}
	if (entry.type === "branch_summary" && entry.summary) {
		return [
			{
				role: "branchSummary",
				summary: entry.summary,
				fromId: entry.fromId,
				timestamp: new Date(entry.timestamp).getTime(),
			},
		];
	}
	if (entry.type === "compaction") {
		const summary = {
			role: "compactionSummary",
			summary: entry.summary,
			tokensBefore: entry.tokensBefore,
			timestamp: new Date(entry.timestamp).getTime(),
		};
		return entry.systemMessage ? [entry.systemMessage, summary] : [summary];
	}
	return [];
}

/** Pi's `projectContextEntry`: apply the latest context edit for the target entry. */
function projectContextEntry(entry: any, edit: any): any[] {
	const messages = sessionEntryToContextMessages(entry);
	if (!edit) return messages;
	const replacement = edit.replacement;
	if (replacement === null) return [];
	return messages.map((message: any) => {
		if (
			message.role !== "user" &&
			message.role !== "assistant" &&
			message.role !== "toolResult" &&
			message.role !== "custom"
		) {
			return message;
		}
		const content =
			(message.role === "assistant" || message.role === "toolResult") && typeof replacement.content === "string"
				? [{ type: "text", text: replacement.content }]
				: replacement.content;
		return { ...message, content };
	});
}

/**
 * Projection entries from a raw branch: Pi's `buildSessionProjection` entries (latest compaction
 * first, kept tail, edits applied, older compaction inside the retained range contributes no
 * messages). Used when a session manager (fake ctx) has no `buildSessionProjection`.
 */
export function projectBranchEntries(branchEntries: unknown): ProjectedEntryLike[] {
	if (!Array.isArray(branchEntries)) return [];
	const path = branchEntries as any[];
	let compactionIndex = -1;
	path.forEach((entry, index) => {
		if (entry?.type === "compaction") compactionIndex = index;
	});
	let contextEntries: any[];
	if (compactionIndex === -1) {
		// Stryker disable next-line MethodExpression: equivalent. The projection only reads this
		// list; slice() is defensive copying of the branch array.
		contextEntries = path.slice();
	} else {
		const compaction = path[compactionIndex];
		contextEntries = [compaction];
		let foundFirstKept = false;
		for (let i = 0; i < compactionIndex; i++) {
			const entry = path[i];
			if (entry?.id === compaction.firstKeptEntryId) foundFirstKept = true;
			if (foundFirstKept && entry?.message?.role !== "system") contextEntries.push(entry);
		}
		for (let i = compactionIndex + 1; i < path.length; i++) contextEntries.push(path[i]);
	}
	const edits = new Map<string, any>();
	for (const entry of contextEntries) {
		if (entry?.type === "context_edit") edits.set(entry.targetId, entry);
	}
	return contextEntries.map((sourceEntry, index) => ({
		sourceEntry,
		messages:
			sourceEntry?.type === "compaction" && index > 0
				? []
				: projectContextEntry(sourceEntry, edits.get(sourceEntry?.id)),
	}));
}

/** The session's own projection entries, or the branch projection when a fake ctx has none. */
export function boundaryProjection(ctx: any): ProjectedEntryLike[] {
	const manager = ctx?.sessionManager;
	if (typeof manager?.buildSessionProjection === "function") {
		const entries = manager.buildSessionProjection()?.entries;
		if (Array.isArray(entries)) return entries;
	}
	return projectBranchEntries(manager?.getBranch?.());
}

function isProjectedTurnStart(entry: ProjectedEntryLike): boolean {
	if (entry.sourceEntry?.type === "compaction") return false;
	return entry.messages.some(isTurnStartMessage);
}

function findProjectedTurnStartIndex(entries: ProjectedEntryLike[], entryIndex: number, startIndex: number): number {
	for (let i = entryIndex; i >= startIndex; i--) {
		if (isProjectedTurnStart(entries[i])) return i;
	}
	return -1;
}

export interface ProjectedCutPoint {
	firstKeptEntryIndex: number;
	turnStartIndex: number;
	isSplitTurn: boolean;
}

/**
 * Pi's `findProjectedCutPoint` (runtime 1.12.0, `core/compaction/compaction.js`): walk backwards
 * to `keepRecentTokens`, pick the closest valid cut point at or after the crossing entry, advance
 * a closed recovery-omission suffix, skip adjacent context-invisible metadata, and classify a
 * split turn (cut inside a turn, with its turn prefix kept as ongoing work).
 */
export function findProjectedCutPoint(
	entries: ProjectedEntryLike[],
	startIndex: number,
	endIndex: number,
	keepRecentTokens: number,
): ProjectedCutPoint {
	const cutPoints: number[] = [];
	for (let i = startIndex; i < endIndex; i++) {
		const entry = entries[i];
		if (entry.sourceEntry?.type !== "compaction" && entry.messages.some(isCutPointMessage)) cutPoints.push(i);
	}
	if (cutPoints.length === 0) {
		return { firstKeptEntryIndex: startIndex, turnStartIndex: -1, isSplitTurn: false };
	}
	let accumulatedTokens = 0;
	let exceededBudget = false;
	let cutIndex = cutPoints[0];
	for (let i = endIndex - 1; i >= startIndex; i--) {
		const messageTokens = entries[i].messages.reduce(
			(sum: number, message: any) => sum + estimateMessageTokens(message),
			0,
		);
		accumulatedTokens += messageTokens;
		if (accumulatedTokens >= keepRecentTokens) {
			exceededBudget = true;
			cutIndex = cutPoints.find((candidate) => candidate >= i) ?? cutPoints[cutPoints.length - 1];
			break;
		}
	}
	const suffix = entries.slice(cutIndex + 1, endIndex);
	const isIntrinsicallyVisible = (entry: ProjectedEntryLike) =>
		sessionEntryToContextMessages(entry.sourceEntry).length > 0;
	const isOmitted = (entry: ProjectedEntryLike) => isIntrinsicallyVisible(entry) && entry.messages.length === 0;
	const omittedSuffixIds = new Set(suffix.filter(isOmitted).map((entry) => entry.sourceEntry.id));
	const hasExternalReplacement = suffix.some(
		(entry) =>
			entry.sourceEntry?.type === "context_edit" &&
			entry.sourceEntry.replacement !== null &&
			!omittedSuffixIds.has(entry.sourceEntry.targetId),
	);
	const isRecoveryOmissionSuffix =
		exceededBudget &&
		!hasExternalReplacement &&
		suffix.some(
			(entry) =>
				entry.sourceEntry?.type === "message" &&
				entry.sourceEntry.message?.role === "assistant" &&
				isOmitted(entry),
		) &&
		suffix.every(
			(entry) =>
				entry.sourceEntry?.type !== "compaction" && (!isIntrinsicallyVisible(entry) || isOmitted(entry)),
		);
	if (isRecoveryOmissionSuffix) cutIndex++;
	while (cutIndex > startIndex) {
		const previous = entries[cutIndex - 1];
		if (previous.sourceEntry?.type === "compaction" || previous.messages.length > 0) break;
		cutIndex--;
	}
	const startsTurn = isProjectedTurnStart(entries[cutIndex]);
	const turnStartIndex = startsTurn ? -1 : findProjectedTurnStartIndex(entries, cutIndex, startIndex);
	return { firstKeptEntryIndex: cutIndex, turnStartIndex, isSplitTurn: !startsTurn && turnStartIndex !== -1 };
}

/** The first kept projected entry index from Pi's projected cut rule, or -1 with no cut point. */
export function findCutIndex(entries: ProjectedEntryLike[], startIndex: number, keepRecentTokens: number): number {
	const hasCutPoint = entries
		.slice(startIndex)
		.some((entry) => entry.sourceEntry?.type !== "compaction" && entry.messages.some(isCutPointMessage));
	if (!hasCutPoint) return -1;
	return findProjectedCutPoint(entries, startIndex, entries.length, keepRecentTokens).firstKeptEntryIndex;
}

/** Pi's `getMessagesFromProjectedEntryForCompaction`: drop compaction sources and system prompt state. */
function messagesForCompaction(entry: ProjectedEntryLike): any[] {
	if (entry.sourceEntry?.type === "compaction") return [];
	return entry.messages.filter((message: any) => message?.role !== "system");
}

/**
 * Plan one boundary compaction from projection entries, matching Pi's `prepareCompaction`:
 * null when the branch already ends in a compaction entry, there is no valid cut point, or no
 * history/turn-prefix message sits before the cut.
 */
export function planBoundaryCompaction(
	entries: ProjectedEntryLike[],
	keepRecentTokens: number = BOUNDARY_KEEP_RECENT_TOKENS,
): BoundaryPlan | null {
	if (entries.length === 0) return null;
	if (entries[entries.length - 1].sourceEntry?.type === "compaction") return null;
	const prevCompactionIndex = entries.findIndex(
		(entry) => entry.sourceEntry?.type === "compaction" && entry.messages.length > 0,
	);
	let previousSummary: string | undefined;
	let boundaryStart = 0;
	if (prevCompactionIndex >= 0) {
		previousSummary = entries[prevCompactionIndex].sourceEntry.summary;
		boundaryStart = prevCompactionIndex + 1;
	}
	const boundaryEnd = entries.length;
	const cutPoint = findProjectedCutPoint(entries, boundaryStart, boundaryEnd, keepRecentTokens);
	const firstKeptEntry = entries[cutPoint.firstKeptEntryIndex].sourceEntry;
	if (!firstKeptEntry?.id) return null;
	const historyEnd = cutPoint.isSplitTurn ? cutPoint.turnStartIndex : cutPoint.firstKeptEntryIndex;
	const messagesToSummarize = entries
		.slice(boundaryStart, historyEnd)
		.flatMap((entry) => messagesForCompaction(entry));
	const turnPrefixMessages = cutPoint.isSplitTurn
		? entries
				.slice(cutPoint.turnStartIndex, cutPoint.firstKeptEntryIndex)
				.flatMap((entry) => messagesForCompaction(entry))
		: [];
	if (messagesToSummarize.length === 0 && turnPrefixMessages.length === 0) return null;
	return {
		firstKeptEntryId: firstKeptEntry.id,
		messagesToSummarize,
		turnPrefixMessages,
		isSplitTurn: cutPoint.isSplitTurn,
		...(previousSummary === undefined ? {} : { previousSummary }),
	};
}

/** Pi's `sliceHead`: at most maxUnits UTF-16 units without splitting a surrogate pair. */
function sliceHead(text: string, maxUnits: number): string {
	const end = Math.max(0, maxUnits);
	const high = text.charCodeAt(end - 1);
	const low = text.charCodeAt(end);
	if (high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff) return text.slice(0, end - 1);
	return text.slice(0, end);
}

function truncateForSummary(text: string): string {
	if (text.length <= TOOL_RESULT_MAX_CHARS) return text;
	const truncatedChars = text.length - TOOL_RESULT_MAX_CHARS;
	return `${sliceHead(text, TOOL_RESULT_MAX_CHARS)}\n\n[... ${truncatedChars} more characters truncated]`;
}

/** Pi's `serializeConversation(convertToLlm(messages))` for the summarizer transcript. */
export function serializeConversationForSummary(messages: any[]): string {
	const parts: string[] = [];
	for (const message of convertToLlmForSummary(messages)) {
		if (message.role === "user") {
			const text = contentText(message.content, "");
			if (text) parts.push(`[User]: ${text}`);
		} else if (message.role === "assistant") {
			if (Array.isArray(message.content)) {
				const calls: string[] = [];
				for (const block of message.content) {
					if (block.type === "toolCall") {
						const args = Object.entries(block.arguments ?? {})
							.map(([key, value]) => `${key}=${JSON.stringify(value)}`)
							.join(", ");
						calls.push(`${block.name}(${args})`);
					}
				}
				if (message.content.some((block: any) => block.type === "text")) {
					parts.push(`[Assistant]: ${contentText(message.content)}`);
				}
				if (calls.length > 0) parts.push(`[Assistant tool calls]: ${calls.join("; ")}`);
			}
		} else if (message.role === "toolResult") {
			const text = contentText(message.content, "");
			if (text) parts.push(`[Tool result]: ${truncateForSummary(text)}`);
		}
	}
	return parts.join("\n\n");
}

/** The standalone summary request: system prompt and one user turn with the transcript. */
export function buildBoundarySummaryRequest(
	transcript: string,
	previousSummary?: string,
	isSplitTurn = false,
): { systemPrompt: string; messages: any[] } {
	let prompt = `<conversation>\n${transcript}\n</conversation>\n\n`;
	if (previousSummary) prompt += `<previous-summary>\n${previousSummary}\n</previous-summary>\n\n`;
	prompt += BOUNDARY_SUMMARY_PROMPT;
	if (isSplitTurn) prompt += `\n\n${BOUNDARY_SPLIT_TURN_INSTRUCTION}`;
	return {
		systemPrompt: SUMMARIZATION_SYSTEM_PROMPT,
		messages: [{ role: "user", content: [{ type: "text", text: prompt }], timestamp: Date.now() }],
	};
}

/** Estimated total request tokens (system prompt + user turns) against the model window. */
export function estimateSummaryRequestTokens(request: { systemPrompt: string; messages: any[] }): number {
	let tokens = estimateMessageTokens({ role: "system", content: request.systemPrompt });
	for (const message of request.messages) tokens += estimateMessageTokens(message);
	return tokens;
}

/** Output headroom from the same reserve estimate; also passed to the provider as maxTokens. */
export function summaryOutputReserveTokens(model: any): number {
	const window = model?.contextWindow;
	if (!Number.isFinite(window) || window < 4) return 0;
	return Math.min(SUMMARY_OUTPUT_RESERVE_TOKENS, Math.floor(window / 4));
}

/** Does the estimated summary request plus output headroom fit the model's context window? */
export function summaryRequestFitsModel(model: any, request: { systemPrompt: string; messages: any[] }): boolean {
	const window = model?.contextWindow;
	if (!Number.isFinite(window) || window <= 0) return false;
	return estimateSummaryRequestTokens(request) + summaryOutputReserveTokens(model) <= window;
}

/** Only a completed, plain-text, non-empty answer with string text blocks is a usable summary. */
export function parseBoundarySummary(response: any): string | null {
	if (response?.stopReason !== "stop") return null;
	if (!Array.isArray(response.content)) return null;
	const content: any[] = response.content;
	const texts: string[] = [];
	for (const block of content) {
		if (!block || typeof block !== "object") return null;
		if (block.type !== "text") return null;
		if (typeof block.text !== "string") return null;
		texts.push(block.text);
	}
	const text = texts.join("").trim();
	return text || null;
}

export type BoundarySummaryOutcome =
	| { ok: true; summary: string }
	| { ok: false; reason: "no-model" | "aborted" | "empty" | "invalid" | "too-large" | "error"; detail?: string };

/**
 * Run the one async summarization call through the session's own model registry and `ctx.signal`.
 * Never throws; failure, abort, an empty transcript, an oversized request or an invalid response
 * returns ok:false.
 */
export async function summarizeBoundary(ctx: any, plan: BoundaryPlan): Promise<BoundarySummaryOutcome> {
	const signal: AbortSignal | undefined = ctx?.signal;
	if (!ctx?.model || typeof ctx.modelRegistry?.streamSimple !== "function") return { ok: false, reason: "no-model" };
	if (signal?.aborted) return { ok: false, reason: "aborted" };
	const history = serializeConversationForSummary(plan.messagesToSummarize);
	const prefix = serializeConversationForSummary(plan.turnPrefixMessages);
	const splitTurn = plan.isSplitTurn === true && prefix.length > 0;
	const transcript = splitTurn
		? [history, `${BOUNDARY_SPLIT_TURN_MARKER}${prefix}`].filter(Boolean).join("\n\n")
		: [history, prefix].filter(Boolean).join("\n\n");
	if (!transcript) return { ok: false, reason: "empty" };
	const request = buildBoundarySummaryRequest(transcript, plan.previousSummary, splitTurn);
	if (!summaryRequestFitsModel(ctx.model, request)) return { ok: false, reason: "too-large" };
	try {
		const stream = ctx.modelRegistry.streamSimple(ctx.model, request, {
			signal,
			maxTokens: summaryOutputReserveTokens(ctx.model),
		});
		const response = await stream.result();
		if (signal?.aborted) return { ok: false, reason: "aborted" };
		const summary = parseBoundarySummary(response);
		return summary === null ? { ok: false, reason: "invalid" } : { ok: true, summary };
	} catch (error) {
		if (signal?.aborted) return { ok: false, reason: "aborted" };
		return { ok: false, reason: "error", detail: error instanceof Error ? error.message : String(error) };
	}
}
