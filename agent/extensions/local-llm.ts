/**
 * Local LLM routing — sends narrow, high-frequency text tasks to a local
 * open-weight model instead of the paid provider.
 *
 * Radar basis: #30 local coding models, #19 small language models,
 * #40 blanket frontier model usage (Caution).
 *
 * Exposes one tool, `local_llm`, that talks to an Ollama OpenAI-compatible
 * endpoint. The endpoint is pinned to verified loopback (localhost /
 * 127.0.0.1 / ::1) with no userinfo, no proxy and no redirect follow
 * (agent/extensions/lib/local-qwen-pin.ts); Qwen never escapes to a cloud
 * provider. When the local model is offline or missing, the job is written to
 * a durable local queue and reported visibly instead of falling back.
 *
 * Local execution is an explicit manual opt-in: with `PI_LOCAL_LLM` unset the tool
 * refuses every call before any request or queue write, so no session silently
 * reaches the local GPU. Set `PI_LOCAL_LLM=1` when you deliberately want the
 * local Qwen option; it stays loopback-only and never falls back to cloud.
 *
 * Env:
 *   PI_LOCAL_LLM=1       enable local execution (default off)
 *   PI_OLLAMA_URL        default http://localhost:11434
 *   PI_LOCAL_MODEL       default qwen3.8:27b
 *   PI_LOCAL_TIMEOUT_MS  default 120000
 *   PI_LOCAL_QUEUE       default $PI_HOME/state/local-qwen-queue.jsonl
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import {
	LOCAL_TOKEN_CAP,
	OLLAMA_DEFAULT_URL,
	QWEN_MODEL_ID,
	deferLocalQwenJob,
	deferredNotice,
	endpointBlockReason,
	localTargetBlockReason,
} from "./lib/local-qwen-pin.ts";

export const LOCAL_OPT_IN_ENV = "PI_LOCAL_LLM";
export function localOptIn(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = env[LOCAL_OPT_IN_ENV];
	if (typeof raw !== "string") return false;
	const value = raw.trim().toLowerCase();
	return value === "1" || value === "true" || value === "yes" || value === "on";
}
const TIMEOUT_MS = Number(process.env.PI_LOCAL_TIMEOUT_MS ?? 120_000);
/** Input ceiling in characters: the model's 16k-token opdracht cap minus room for prompts/output. */
const MAX_INPUT_CHARS = LOCAL_TOKEN_CAP * 4 - 8_000;

const TASKS = ["summarize", "classify", "extract", "tidy", "translate"] as const;
type Task = (typeof TASKS)[number];

const SYSTEM: Record<Task, string> = {
	summarize:
		"Summarize the text the user provides. Keep every fact, number and name. Drop repetition and filler. Use short paragraphs or a flat bullet list. Do not add interpretation.",
	classify:
		"Classify the text the user provides. Answer with one line: the label, then an em dash and a one-sentence justification. If the user names the allowed labels, use exactly one of them.",
	extract:
		"Extract the requested fields from the text as compact JSON. Use only values present in the text. Use null for absent fields. Output JSON only, no prose.",
	tidy:
		"Rewrite the text for clarity and concision without changing meaning, facts or technical terms. Keep the original structure and language. Output only the rewritten text.",
	translate:
		"Translate the text as instructed. Preserve technical terms, code identifiers and markdown formatting. Output only the translation.",
};

interface ChatResponse {
	choices?: { message?: { content?: string } }[];
	usage?: { prompt_tokens?: number; completion_tokens?: number };
	error?: { message?: string } | string;
}

/** The endpoint and model this call uses, read from the environment at call time. */
function localConfig(env: NodeJS.ProcessEnv = process.env): { baseUrl: string; model: string } {
	return {
		baseUrl: (env.PI_OLLAMA_URL ?? OLLAMA_DEFAULT_URL).replace(/\/+$/, ""),
		model: env.PI_LOCAL_MODEL ?? QWEN_MODEL_ID,
	};
}

class LocalModelError extends Error {
	status: number | undefined;
	deferred: boolean;
	constructor(message: string, status: number | undefined, deferred: boolean) {
		super(message);
		this.name = "LocalModelError";
		this.status = status;
		this.deferred = deferred;
	}
}

async function chat(
	baseUrl: string,
	model: string,
	body: { messages: { role: string; content: string }[] },
	signal: AbortSignal,
): Promise<ChatResponse> {
	// Fail closed here too: no caller can reach an unverified endpoint through this function.
	const refused = localTargetBlockReason(model, baseUrl);
	if (refused) throw new LocalModelError(refused, undefined, false);
	let res: Response;
	try {
		res = await fetch(`${baseUrl}/v1/chat/completions`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ model, temperature: 0.2, stream: false, ...body }),
			redirect: "manual",
			signal,
		});
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		throw new LocalModelError(`unreachable: ${message}`, undefined, true);
	}
	if (res.status >= 300 && res.status < 400) {
		throw new LocalModelError(`endpoint redirected (HTTP ${res.status})`, res.status, false);
	}
	if (!res.ok) {
		const detail = (await res.text().catch(() => "")).slice(0, 300);
		const missing = res.status === 404 || /not found|try pulling|no such model/i.test(detail);
		throw new LocalModelError(`local model HTTP ${res.status}: ${detail}`, res.status, missing);
	}
	return (await res.json()) as ChatResponse;
}

function textOf(data: ChatResponse): string {
	const content = data.choices?.[0]?.message?.content;
	if (typeof content !== "string" || content.trim() === "") {
		throw new Error("local model returned an empty response");
	}
	return content.trim();
}

function notifyVisible(ctx: any, message: string): void {
	try {
		if (ctx && typeof ctx.ui?.notify === "function") ctx.ui.notify(message, "warning");
	} catch {
		// A notice that throws must not take the local job with it.
	}
}

export default function localLlm(pi: ExtensionAPI) {
	pi.registerTool({
		name: "local_llm",
		label: "Local LLM",
		description:
			"Manual opt-in local Qwen task (requires PI_LOCAL_LLM=1; default off): summarize, classify, extract, tidy or translate. Never runs automatically and stays loopback-only.",
		promptSnippet: "Narrow text tasks (summarize/classify/extract/tidy/translate) on a local model",
		promptGuidelines: [
			"Use local_llm for text-only chores that need no reasoning about code: summarizing fetched pages or long logs, classifying or extracting fields, tidying notes, translating. It runs locally and costs nothing.",
			"Do not use local_llm when the answer needs codebase knowledge, multi-step reasoning, or a change to files; use the normal tools for those.",
			"If local_llm defers a job because the local model is offline, do not redo it on an external provider: the job is queued locally and waits for Ollama.",
		],
		parameters: Type.Object({
			task: StringEnum(TASKS),
			text: Type.String({ description: "The input text. Long inputs are truncated." }),
			instruction: Type.Optional(
				Type.String({ description: "Extra instruction, e.g. the allowed labels or fields to extract." }),
			),
		}),

		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const { baseUrl, model } = localConfig();
			if (!localOptIn()) {
				const text = `local_llm is disabled by default: local Qwen is a manual opt-in only. Set ${LOCAL_OPT_IN_ENV}=1 for a deliberate local call, or use the active DeepSeek model instead.`;
				notifyVisible(ctx, text);
				return {
					content: [{ type: "text" as const, text }],
					details: { model, task: params.task, disabled: true, deferred: false },
					isError: true,
				};
			}

			// The pin is checked before building or sending anything: a non-loopback endpoint or
			// proxy is refused outright and no request is made.
			const refused = localTargetBlockReason(model, baseUrl);
			if (refused) {
				notifyVisible(ctx, refused);
				return {
					content: [{ type: "text" as const, text: refused }],
					details: { model, task: params.task, error: refused, blocked: true, deferred: false },
					isError: true,
				};
			}

			const input =
				params.text.length > MAX_INPUT_CHARS
					? `${params.text.slice(0, MAX_INPUT_CHARS)}\n\n[truncated at ${MAX_INPUT_CHARS} characters]`
					: params.text;
			const prompt = params.instruction ? `${params.instruction}\n\n---\n\n${input}` : input;
			const timeout = AbortSignal.timeout(TIMEOUT_MS);
			const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;

			try {
				const data = await chat(
					baseUrl,
					model,
					{
						messages: [
							{ role: "system", content: SYSTEM[params.task] },
							{ role: "user", content: prompt },
						],
					},
					combined,
				);
				return {
					content: [{ type: "text" as const, text: textOf(data) }],
					details: {
						model,
						task: params.task,
						promptTokens: data.usage?.prompt_tokens ?? null,
						completionTokens: data.usage?.completion_tokens ?? null,
					},
				};
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				if (error instanceof LocalModelError && error.deferred) {
					const queued = deferLocalQwenJob({
						kind: "local_llm",
						model,
						endpoint: baseUrl,
						reason: message,
						task: params.task,
						prompt,
						instruction: params.instruction ?? "",
					});
					const notice = deferredNotice(queued.path, message);
					notifyVisible(ctx, notice);
					return {
						content: [{ type: "text" as const, text: notice }],
						details: {
							model,
							task: params.task,
							error: message,
							deferred: true,
							queue: queued.path,
						},
						isError: true,
					};
				}
				const text = `local_llm unavailable (${model} at ${baseUrl}): ${message}\nNo cloud request was made; fix the local runtime or retry when it is available.`;
				notifyVisible(ctx, text);
				return {
					content: [{ type: "text" as const, text }],
					details: { model, task: params.task, error: message, deferred: false },
					isError: true,
				};
			}
		},
	});

	pi.registerCommand("local", {
		description: "Check the local model endpoint and list installed models",
		handler: async (_args, ctx) => {
			const { baseUrl, model } = localConfig();
			const refused = endpointBlockReason(baseUrl);
			if (refused) {
				ctx.ui.notify(`local model refused: ${refused}. No request was sent.`, "error");
				return;
			}
			const started = Date.now();
			try {
				const res = await fetch(`${baseUrl}/api/tags`, {
					redirect: "manual",
					signal: AbortSignal.timeout(5000),
				});
				if (res.status >= 300 && res.status < 400) {
					throw new Error(`endpoint redirected (HTTP ${res.status})`);
				}
				if (!res.ok) throw new Error(`HTTP ${res.status}`);
				const data = (await res.json()) as { models?: { name: string }[] };
				const names = (data.models ?? []).map((m) => m.name);
				const present = names.includes(model);
				ctx.ui.notify(
					`${present ? "ready" : "MISSING"} ${model} · ${Date.now() - started}ms · installed: ${names.join(", ") || "none"}`,
					present ? "info" : "warning",
				);
			} catch (error) {
				ctx.ui.notify(
					`local model unreachable at ${baseUrl}: ${error instanceof Error ? error.message : String(error)}`,
					"error",
				);
			}
		},
	});
}
