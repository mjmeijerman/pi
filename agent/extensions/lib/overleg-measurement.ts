/**
 * overleg-measurement — a content-free per-call trace of an Overleg Astra request.
 *
 * Radar basis: #26 context profiling (Assess) and #40 blanket frontier model usage (Caution).
 * The problem: the Overleg budget warning printed a projection (`ceil(chars / 4)` over raw
 * session entries and registry tool metadata) as a bare "128936 tokens", while the footer's
 * exact figure was 56k — Astra reported 54098 input including cache + 1912 output = 56010, and
 * after `/om:compact` the first Astra input was 38274 tokens with a stored summary of 75,741
 * chars and a 47,581-char tail. Two different measurements were presented as the same kind of
 * number. Measured by the content-free trace here and the tests in
 * `agent/extensions/__tests__/overleg-budget.test.ts`: `bin/test-changed --base main` exits 0.
 *
 * This module records, per call, without logging a single character of prompt or message
 * content:
 *   - the pre-serialization projection estimate (chars and `ceil(chars / 4)` tokens),
 *   - the serialized provider payload estimate (chars and tokens),
 *   - the provider-reported exact usage: input, cache read, cache write, output, prompt and
 *     total, read from the assistant message the provider returned,
 *   - the footer figure, which is the provider's exact `totalTokens` for the latest response.
 *
 * Every estimate is labelled `~N tokens (estimate, ceil(chars/4))` and every provider figure is
 * labelled `(provider exact)`; a reader can always tell which one they are looking at. The
 * difference between the two is explained from the recorded numbers, never guessed.
 */
import { estimateTokens } from "./overleg-budget.ts";
import { fmtEstimateTokens, fmtExactAccounting, fmtExactTokens, fmtTokens } from "./usage-format.ts";

/** Exact token accounting a provider reported for one call. */
export interface ExactUsage {
	kind: "exact";
	input: number;
	cacheRead: number;
	cacheWrite: number;
	output: number;
	/** input + cacheRead + cacheWrite — everything the prompt occupied. */
	promptTokens: number;
	/** promptTokens + output; provider `totalTokens` when it reported one. */
	total: number;
	/** Provider-reported `totalTokens`, when present; this is the footer's figure. */
	recordedTotal: number | null;
}

function finiteNonNegative(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * Read one provider usage object exactly, keeping cache and new input apart. Returns null when
 * no token figure is present at all. Subsets (`reasoning`, `cacheWrite1h`) are ignored so they
 * can never be counted twice.
 */
export function readExactUsage(raw: unknown): ExactUsage | null {
	const obj = raw !== null && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
	if (!obj) return null;
	const input = finiteNonNegative(obj.input);
	const cacheRead = finiteNonNegative(obj.cacheRead);
	const cacheWrite = finiteNonNegative(obj.cacheWrite);
	const output = finiteNonNegative(obj.output);
	const recordedTotal = finiteNonNegative(obj.totalTokens);
	if (input === null && cacheRead === null && cacheWrite === null && output === null && recordedTotal === null) {
		return null;
	}
	const i = input ?? 0;
	const cr = cacheRead ?? 0;
	const cw = cacheWrite ?? 0;
	const o = output ?? 0;
	const promptTokens = i + cr + cw;
	const total = recordedTotal ?? promptTokens + o;
	return {
		kind: "exact",
		input: i,
		cacheRead: cr,
		cacheWrite: cw,
		output: o,
		promptTokens,
		total,
		recordedTotal,
	};
}

export interface TraceProjection {
	chars: number;
	tokens: number;
	systemChars: number;
	toolsChars: number;
	messagesChars: number;
}

export interface TracePayload {
	chars: number;
	tokens: number;
}

/** One Astra call's content-free measurements. */
export interface CallTrace {
	/** 1-based call number in this router process. */
	call: number;
	limitTokens: number;
	/** True when the request was not sent (deferred visibly). */
	deferred: boolean;
	projection: TraceProjection;
	payload: TracePayload | null;
	usage: ExactUsage | null;
	/** Exact provider totalTokens the footer shows for this call, once reported. */
	footer: number | null;
}

export function createCallTrace(call: number, limitTokens: number, projection: TraceProjection): CallTrace {
	return {
		call,
		limitTokens,
		deferred: false,
		projection: {
			chars: projection.chars,
			tokens: projection.tokens,
			systemChars: projection.systemChars,
			toolsChars: projection.toolsChars,
			messagesChars: projection.messagesChars,
		},
		payload: null,
		usage: null,
		footer: null,
	};
}

/** Record the serialized provider payload's character and token estimate on a trace. */
export function recordPayload(trace: CallTrace | null | undefined, payloadChars: number): void {
	if (!trace) return;
	const chars = Number.isFinite(payloadChars) ? Math.max(0, Math.round(payloadChars)) : 0;
	trace.payload = { chars, tokens: estimateTokens(chars) };
}

/** Record the provider-reported exact usage and the footer's exact figure on a trace. */
export function recordUsage(trace: CallTrace | null | undefined, rawUsage: unknown): boolean {
	if (!trace) return false;
	const usage = readExactUsage(rawUsage);
	if (!usage) return false;
	trace.usage = usage;
	trace.footer = usage.recordedTotal ?? usage.total;
	return true;
}

function ratio(a: number, b: number): string {
	if (!(b > 0)) return "n/a";
	return `${(a / b).toFixed(1)}x`;
}

/**
 * Explain, from the recorded numbers only, why the projection estimate and the provider's
 * exact figure differ: the estimate is `ceil(chars / 4)` over the system prompt,
 * provider-shaped tools and model-visible messages, while the provider counts tokenizer tokens
 * and the footer prints the provider's exact totalTokens. Never mentions content.
 */
export function explainDifference(trace: CallTrace): string {
	const parts: string[] = [];
	if (trace.usage) {
		parts.push(
			`projection ${fmtEstimateTokens(trace.projection.tokens)} vs provider exact ${fmtExactTokens(trace.usage.total)} ` +
				`(${ratio(trace.projection.tokens, trace.usage.total)});`,
		);
	} else {
		parts.push(
			`projection ${fmtEstimateTokens(trace.projection.tokens)} with no provider usage recorded yet;`,
		);
	}
	if (trace.payload) {
		parts.push(
			`serialized payload ${fmtEstimateTokens(trace.payload.tokens)}` +
				(trace.usage ? ` (${ratio(trace.payload.tokens, trace.usage.total)})` : "") +
				";",
		);
	}
	parts.push(
		"the estimate is ceil(chars/4) over the system prompt, provider-shaped tools and model-visible " +
			"messages (raw session entries such as compaction details/systemMessage and registry-only " +
			"tool fields are not sent and not counted); the provider counts tokenizer tokens and the " +
			"footer prints the provider's exact totalTokens.",
	);
	return parts.join(" ");
}

/** Multi-line, content-free rendering of one call trace. */
export function formatCallTrace(trace: CallTrace): string {
	const lines: string[] = [];
	lines.push(
		`overleg-measure call ${trace.call}${trace.deferred ? " (not sent)" : ""} (limit ${trace.limitTokens}, content-free)`,
	);
	lines.push(
		`  projection estimate: ${fmtEstimateTokens(trace.projection.tokens)} — ${trace.projection.chars} chars ` +
			`(system ${trace.projection.systemChars}, tools ${trace.projection.toolsChars}, messages ${trace.projection.messagesChars})`,
	);
	lines.push(
		trace.payload
			? `  payload estimate   : ${fmtEstimateTokens(trace.payload.tokens)} — ${trace.payload.chars} serialized chars`
			: "  payload estimate   : not measured (no serialized payload reached the provider hook)",
	);
	lines.push(
		trace.usage
			? `  provider exact     : ${fmtExactAccounting(trace.usage)}`
			: "  provider exact     : no provider usage recorded",
	);
	lines.push(
		trace.footer !== null
			? `  footer             : ${trace.footer} tokens (provider exact totalTokens, ${fmtTokens(trace.footer)})`
			: "  footer             : no provider usage recorded",
	);
	lines.push(`  difference         : ${explainDifference(trace)}`);
	return lines.join("\n");
}

/** Multi-line report for `/overleg-measure` over the recorded traces (last one first). */
export function formatTraceReport(traces: readonly CallTrace[]): string {
	const header = "overleg-measure (content-free: estimates are ceil(chars/4), provider figures are exact)";
	if (!traces || traces.length === 0) return `${header}\nno Overleg Astra call measured yet`;
	return [header, ...traces.slice().reverse().map(formatCallTrace)].join("\n");
}
