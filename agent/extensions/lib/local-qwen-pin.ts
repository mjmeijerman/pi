/**
 * local-qwen-pin: Qwen runs on the verified local Ollama runtime, or it does not run.
 *
 * Radar basis: #30 local coding models and #19 small language models give the cheap local route;
 * #40 blanket frontier model usage (Caution) is the failure this gate prevents. The incident it
 * pins: a session or CLI naming `qwen3.8:27b` while only OpenRouter or another external provider
 * could resolve it would silently take the paid route. The pin is measured by tests that fail
 * closed with zero external requests on every mis-resolution, non-loopback endpoint and offline
 * path, and by the local Ollama route still answering through the verified loopback endpoint.
 *
 * The decision is pure (`qwenBlockReason`, `endpointBlockReason`): the caller passes the resolved
 * model, the asked model/provider and the environment. A non-Qwen model passes through untouched.
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** The one local model this checkout serves. */
export const QWEN_MODEL_ID = "qwen3.8:27b";
/** Env marker self-learn puts on every learner process. */
export const LEARNER_ENV = "PI_SELF_LEARN";
/** The one provider a Qwen request may use; any external provider, alias or retry is blocked. */
export const OLLAMA_PROVIDER = "ollama";
/** Learner sessions run on the explicit DeepSeek Flash low route, never on local Qwen. */
export const LEARNER_PROVIDER = "deepseek";
export const LEARNER_MODEL_ID = "deepseek-flash";
export const LEARNER_THINKING_LEVEL = "low";
/** Default loopback base URL for the local Ollama OpenAI-compatible endpoint. */
export const OLLAMA_DEFAULT_URL = "http://localhost:11434";
/** Status key the footer carries while the Qwen pin has a problem. */
export const STATUS_KEY = "qwen-local-only";
/** Env var that overrides where the durable deferred-job queue is written. */
export const QUEUE_ENV = "PI_LOCAL_QUEUE";
/** Proxy variables that would route a loopback request somewhere else. */
export const PROXY_ENV_KEYS = [
	"HTTP_PROXY",
	"HTTPS_PROXY",
	"ALL_PROXY",
	"http_proxy",
	"https_proxy",
	"all_proxy",
] as const;
/** Hosts accepted as the verified local runtime. */
export const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
/** Process-global record of session ids where a model_select chose a non-Qwen model. */
export const DELIBERATE_SELECTIONS_KEY = Symbol.for("pi.qwen-local-only.deliberate-selections");

const THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

/** Drop a trailing `:<thinking>` suffix; a real model tag such as `:27b` stays part of the id. */
export function stripThinkingSuffix(text: string): string {
	const at = text.lastIndexOf(":");
	if (at <= 0) return text;
	return THINKING_LEVELS.has(text.slice(at + 1).toLowerCase()) ? text.slice(0, at) : text;
}

/**
 * Is this a Qwen id — `qwen3.8:27b` bare, provider-prefixed (`openrouter/qwen/qwen3.8:27b`), with a
 * thinking suffix (`qwen3.8:27b:high`) or aliased (`qwen3.8`, `local-qwen`)? Any Qwen id routed to
 * an external provider is the escape this pin exists to stop.
 */
export function isQwenModelId(value: unknown): boolean {
	if (typeof value !== "string") return false;
	const raw = value.trim().toLowerCase();
	if (!raw) return false;
	const id = stripThinkingSuffix(raw);
	const leaf = id.includes("/") ? id.slice(id.lastIndexOf("/") + 1) : id;
	return /(^|[-_.])qwen(?=$|[-_.:0-9])/.test(leaf);
}

/** A URL is a verified loopback endpoint only with no userinfo and an http(s) scheme. */
export function isLoopbackEndpoint(value: unknown): boolean {
	if (typeof value !== "string") return false;
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		return false;
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") return false;
	if (url.username !== "" || url.password !== "") return false;
	return LOOPBACK_HOSTS.has(url.hostname.toLowerCase());
}

/** Any non-empty proxy variable means a request can leave the loopback interface. */
export function hasExternalProxy(env: Record<string, string | undefined> = process.env): boolean {
	return PROXY_ENV_KEYS.some((key) => typeof env[key] === "string" && (env[key] as string).trim() !== "");
}

/** Why an endpoint is not a verified local runtime, or undefined when it is one. */
export function endpointBlockReason(
	endpoint: unknown,
	env: Record<string, string | undefined> = process.env,
): string | undefined {
	if (!isLoopbackEndpoint(endpoint)) {
		return `endpoint ${String(endpoint ?? "missing")} is not a verified loopback (localhost/127.0.0.1/::1) address with no userinfo`;
	}
	if (hasExternalProxy(env)) return "a proxy environment variable is set (HTTP_PROXY/HTTPS_PROXY/ALL_PROXY)";
	return undefined;
}

/** The root URL of an Ollama endpoint (`http://localhost:11434/v1` -> `http://localhost:11434`). */
export function ollamaRoot(endpoint: string): string {
	const url = new URL(endpoint);
	return `${url.protocol}//${url.host}`;
}

/** Is this process a self-learn learner session? Learners may only run on local Qwen. */
export function learnerSession(env: Record<string, string | undefined> = process.env): boolean {
	return env[LEARNER_ENV] === "1";
}

/** What the process argv asked for. */
export interface AskedArgs {
	model?: string | undefined;
	provider?: string | undefined;
	inlineApiKey: boolean;
}

/** Read `--model`, `--provider` and `--api-key` from process argv. */
export function readArgv(argv: readonly unknown[]): AskedArgs {
	let model: string | undefined;
	let provider: string | undefined;
	let inlineApiKey = false;
	const value = (i: number): string | undefined => {
		const next = argv[i + 1];
		return typeof next === "string" && !next.startsWith("--") ? next : undefined;
	};
	argv.forEach((arg, i) => {
		if (arg === "--model") model = value(i);
		else if (typeof arg === "string" && arg.startsWith("--model=")) model = arg.slice("--model=".length);
		else if (arg === "--provider") provider = value(i);
		else if (typeof arg === "string" && arg.startsWith("--provider=")) provider = arg.slice("--provider=".length);
		else if (arg === "--api-key" || (typeof arg === "string" && arg.startsWith("--api-key="))) inlineApiKey = true;
	});
	return { model, provider, inlineApiKey };
}

/** Everything the provider pin decides from. */
export interface QwenFacts {
	/** What argv or the caller asked for, so a fallback to another model/provider is caught. */
	askedModel?: string | undefined;
	askedProvider?: string | undefined;
	/** The resolved model with its effective baseUrl. */
	model?: { provider?: unknown; id?: unknown; baseUrl?: unknown } | undefined;
	/** Provider-level baseUrl when the model itself carries none. */
	providerBaseUrl?: string | undefined;
	registryError?: string | undefined;
	env?: Record<string, string | undefined>;
}

function blockMessage(reason: string): string {
	return `qwen-local-only: ${QWEN_MODEL_ID} runs only on the verified local Ollama runtime (${OLLAMA_DEFAULT_URL}) — ${reason}. No request was sent; use --provider ${OLLAMA_PROVIDER} --model ${QWEN_MODEL_ID} or /local.`;
}

/** The verdict for one Qwen selection: undefined allows it, a string blocks before any request. */
export function qwenBlockReason(facts: QwenFacts): string | undefined {
	const env = facts.env ?? process.env;
	const model = facts.model ?? {};
	const asked = facts.askedModel;
	const askedProvider =
		typeof facts.askedProvider === "string" ? facts.askedProvider.trim().toLowerCase() : "";
	const provider = typeof model.provider === "string" ? model.provider.trim().toLowerCase() : "";
	const id = typeof model.id === "string" ? model.id.trim() : "";
	const wanted = isQwenModelId(asked) || isQwenModelId(id);
	if (!wanted) return undefined;
	if (facts.registryError) {
		return blockMessage(`the model registry reported an error (${facts.registryError})`);
	}
	if (askedProvider && askedProvider !== OLLAMA_PROVIDER) {
		return blockMessage(`the requested provider is ${askedProvider}, not ${OLLAMA_PROVIDER}`);
	}
	if (provider !== OLLAMA_PROVIDER) {
		return blockMessage(
			`it resolved to ${provider || "no provider"}/${id || "no model"} instead of ${OLLAMA_PROVIDER}/${QWEN_MODEL_ID}`,
		);
	}
	if (!isQwenModelId(id)) {
		return blockMessage(`it resolved to ${id || "no model"} instead of ${QWEN_MODEL_ID}`);
	}
	const baseUrl =
		typeof model.baseUrl === "string" && model.baseUrl !== ""
			? model.baseUrl
			: (facts.providerBaseUrl ?? "");
	const endpointBad = endpointBlockReason(baseUrl, env);
	if (endpointBad) return blockMessage(endpointBad);
	return undefined;
}

/** The verdict for a local tool or CLI target (endpoint used directly, not through pi). */
export function localTargetBlockReason(
	model: unknown,
	endpoint: unknown,
	env: Record<string, string | undefined> = process.env,
): string | undefined {
	const endpointBad = endpointBlockReason(endpoint, env);
	if (endpointBad) return `qwen-local-only: refused local target: ${endpointBad}. No request was sent.`;
	if (typeof model !== "string" || model.trim() === "") {
		return "qwen-local-only: refused local target: no local model is named. No request was sent.";
	}
	return undefined;
}

/** Read the model-registry facts from a live extension context. */
export function factsFromContext(ctx: any, askedModel?: string, askedProvider?: string): QwenFacts {
	const registry = ctx?.modelRegistry;
	const model = ctx?.model;
	const facts: QwenFacts = {
		askedModel,
		askedProvider,
		model: model && typeof model === "object" ? model : undefined,
		registryError: undefined,
		env: process.env,
	};
	const note = (error: unknown, what: string) => {
		if (facts.registryError !== undefined) return;
		facts.registryError = `${what}: ${error instanceof Error ? error.message : String(error)}`;
	};
	try {
		if (typeof registry?.getError === "function") {
			const error = registry.getError();
			if (error) facts.registryError = String(error);
		}
	} catch (error) {
		note(error, "getError failed");
	}
	if (facts.model && (typeof facts.model.baseUrl !== "string" || facts.model.baseUrl === "")) {
		try {
			const provider =
				typeof facts.model.provider === "string" && facts.model.provider
					? facts.model.provider
					: OLLAMA_PROVIDER;
			const registered =
				typeof registry?.getRegisteredProviderConfig === "function"
					? registry.getRegisteredProviderConfig(provider)
					: undefined;
			const native =
				typeof registry?.getProvider === "function" ? registry.getProvider(provider) : undefined;
			const base = registered?.baseUrl ?? native?.baseUrl;
			if (typeof base === "string") facts.providerBaseUrl = base;
		} catch (error) {
			note(error, "provider lookup failed");
		}
	}
	return facts;
}

/** Session ids whose launch question ended with a deliberate non-Qwen model_select in this process. */
export function deliberateSelections(): Set<string> {
	const record = globalThis as unknown as Record<symbol, Set<string> | undefined>;
	let set = record[DELIBERATE_SELECTIONS_KEY];
	if (!set) {
		set = new Set<string>();
		record[DELIBERATE_SELECTIONS_KEY] = set;
	}
	return set;
}

/** The session id a live context carries, or undefined when it cannot name itself. */
export function sessionIdOf(ctx: any): string | undefined {
	if (!ctx) return undefined;
	const manager = ctx.sessionManager;
	let id: unknown;
	try {
		id = manager.getSessionId();
	} catch {
		// Unreadable session id: no evidence, no record.
	}
	return typeof id === "string" && id ? id : undefined;
}

/** How many entries the session branch holds right now, or undefined when unreadable. */
export function branchLength(ctx: any): number | undefined {
	if (!ctx) return undefined;
	const manager = ctx.sessionManager;
	let branch: unknown;
	try {
		branch = manager.getBranch();
	} catch {
		// Unreadable branch: no boundary, the gate stays closed.
	}
	return Array.isArray(branch) ? branch.length : undefined;
}

/** A model_change entry added after boundary: proof that a model was deliberately selected. */
export function selectionAfterBoundary(
	ctx: any,
	boundary: number | undefined,
): { provider: string; modelId: string } | undefined {
	if (typeof boundary !== "number") return undefined;
	if (!ctx) return undefined;
	const manager = ctx.sessionManager;
	let branch: unknown;
	try {
		branch = manager.getBranch();
	} catch {
		// Unreadable transcript is not proof of a deliberate selection.
	}
	if (!Array.isArray(branch)) return undefined;
	let last: { provider: string; modelId: string } | undefined;
	for (const entry of branch.slice(boundary)) {
		if (entry?.type !== "model_change") continue;
		if (typeof entry.modelId !== "string" || !entry.modelId) continue;
		last = { provider: typeof entry.provider === "string" ? entry.provider : "", modelId: entry.modelId };
	}
	return last;
}

/** Path of the durable deferred-job queue. */
export function localQueuePath(env: Record<string, string | undefined> = process.env): string {
	const override = env[QUEUE_ENV];
	if (typeof override === "string" && override.trim() !== "") return override.trim();
	const home =
		typeof env.HOME === "string" && env.HOME.trim() !== "" ? env.HOME.trim() : homedir();
	const root =
		typeof env.PI_HOME === "string" && env.PI_HOME.trim() !== "" ? env.PI_HOME.trim() : join(home, ".pi");
	return join(root, "state", "local-qwen-queue.jsonl");
}

export interface DeferredJobInput {
	kind: "local_llm" | "local-run" | "model-request" | "om-memory";
	model: string;
	endpoint: string;
	reason: string;
	task?: string;
	prompt?: string;
	instruction?: string;
	cwd?: string;
}

/** Append one durable deferred job; the work stays local and waits for the local model. */
export function deferLocalQwenJob(
	input: DeferredJobInput,
	env: Record<string, string | undefined> = process.env,
): { path: string; entry: Record<string, unknown> } {
	const path = localQueuePath(env);
	mkdirSync(dirname(path), { recursive: true });
	const entry: Record<string, unknown> = {
		id: `local-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
		at: new Date().toISOString(),
		status: "deferred",
		...input,
	};
	appendFileSync(path, `${JSON.stringify(entry)}\n`, "utf8");
	return { path, entry };
}

/** The visible line a person sees when work was deferred locally. */
export function deferredNotice(path: string, reason: string): string {
	return `qwen-local-only: local model unavailable (${reason}) — job deferred to ${path}; no cloud fallback was used and no external request was made.`;
}

/** Hard ceiling for one local Qwen opdracht: the whole request, prompt plus completion. */
export const LOCAL_TOKEN_CAP = 16_384;

/** OM's own token estimate: `ceil(chars / 4)`, the number the memory budget also counts with. */
export function estimateTokens(text: string): number {
	return Math.ceil(text.length / 4);
}

/** Why a local job cannot run now. None of these may ever turn into a cloud call. */
export type LocalDeferKind = "offline" | "timeout" | "too-big" | "missing" | "blocked" | "error";

/** A local job that stays local: queued, reported, retried — never sent to another provider. */
export class LocalDeferError extends Error {
	readonly kind: LocalDeferKind;
	constructor(kind: LocalDeferKind, message: string) {
		super(message);
		this.name = "LocalDeferError";
		this.kind = kind;
	}
}

export interface LocalChatMessage {
	role: "system" | "user" | "assistant";
	content: string;
}

export interface LocalChatOptions {
	/** Loopback Ollama base URL; `PI_OLLAMA_URL` when absent. */
	endpoint?: string | undefined;
	/** Model tag on the local runtime; `PI_LOCAL_MODEL` when absent. */
	model?: string | undefined;
	env?: Record<string, string | undefined> | undefined;
	fetchImpl?: typeof fetch | undefined;
	timeoutMs?: number | undefined;
	/** Ceiling on prompt plus completion tokens; `LOCAL_TOKEN_CAP` when absent. */
	cap?: number | undefined;
};

/** The local Ollama endpoint this process is allowed to talk to. */
export function localEndpoint(env: Record<string, string | undefined> = process.env): string {
	const override = env.PI_OLLAMA_URL;
	return typeof override === "string" && override.trim() !== "" ? override.trim() : OLLAMA_DEFAULT_URL;
}

/** The local model this process is allowed to ask. */
export function localModel(env: Record<string, string | undefined> = process.env): string {
	const override = env.PI_LOCAL_MODEL;
	return typeof override === "string" && override.trim() !== "" ? override.trim() : QWEN_MODEL_ID;
}

/**
 * One chat completion on the verified local runtime, capped at `cap` tokens for the whole
 * opdracht: the request carries `max_tokens = cap - estimateTokens(prompt)` so prompt plus
 * completion cannot exceed the ceiling. Every failure is a `LocalDeferError` — an oversized
 * payload is refused before any request, a redirect is never followed, and no failure here is
 * ever retried on another provider.
 */
export async function localChat(
	messages: LocalChatMessage[],
	options: LocalChatOptions = {},
): Promise<{ content: string; maxTokens: number; promptTokens: number; endpoint: string; model: string }> {
	const env = options.env ?? process.env;
	const endpoint = options.endpoint ?? localEndpoint(env);
	const model = options.model ?? localModel(env);
	const refused = localTargetBlockReason(model, endpoint, env);
	if (refused) throw new LocalDeferError("blocked", refused);
	const cap = options.cap ?? LOCAL_TOKEN_CAP;
	const promptTokens = messages.reduce((sum, entry) => sum + estimateTokens(entry.content), 0);
	const maxTokens = cap - promptTokens;
	if (maxTokens < 1) {
		throw new LocalDeferError(
			"too-big",
			`prompt is about ${promptTokens} tokens, above the ${cap}-token local opdracht cap; nothing was sent`,
		);
	}
	const fetchImpl = options.fetchImpl ?? fetch;
	let res: Response;
	try {
		res = await fetchImpl(`${ollamaRoot(endpoint)}/v1/chat/completions`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ model, messages, stream: false, temperature: 0.2, max_tokens: maxTokens }),
			redirect: "manual",
			signal: AbortSignal.timeout(options.timeoutMs ?? 120_000),
		});
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		const name = error instanceof Error ? error.name : "";
		const timedOut = /timeout|abort/i.test(`${name} ${detail}`);
		throw new LocalDeferError(timedOut ? "timeout" : "offline", `local model unreachable: ${detail}`);
	}
	if (res.status >= 300 && res.status < 400) {
		throw new LocalDeferError("blocked", `endpoint redirected (HTTP ${res.status}); redirects are never followed`);
	}
	if (!res.ok) {
		const detail = (await res.text().catch(() => "")).slice(0, 300);
		const missing = res.status === 404 || /not found|try pulling|no such model/i.test(detail);
		throw new LocalDeferError(missing ? "missing" : "error", `local model HTTP ${res.status}: ${detail}`);
	}
	const data = (await res.json()) as { choices?: { message?: { content?: unknown } }[] };
	const content = data?.choices?.[0]?.message?.content;
	if (typeof content !== "string" || content.trim() === "") {
		throw new LocalDeferError("error", "local model returned no content");
	}
	return { content: content.trim(), maxTokens, promptTokens, endpoint, model };
}

export interface ProbeResult {
	ok: boolean;
	reason?: string;
}

/** Probe the loopback Ollama runtime for the named model without following redirects. */
export async function probeLocalModel(
	endpoint: string,
	model: string,
	opts: {
		fetchImpl?: typeof fetch;
		timeoutMs?: number;
		env?: Record<string, string | undefined>;
	} = {},
): Promise<ProbeResult> {
	const env = opts.env ?? process.env;
	const bad = endpointBlockReason(endpoint, env);
	if (bad) return { ok: false, reason: bad };
	const fetchImpl = opts.fetchImpl ?? fetch;
	const root = ollamaRoot(endpoint);
	try {
		const res = await fetchImpl(`${root}/api/tags`, {
			method: "GET",
			redirect: "manual",
			signal: AbortSignal.timeout(opts.timeoutMs ?? 2000),
		});
		if (res.status >= 300 && res.status < 400) {
			return { ok: false, reason: `endpoint redirected (HTTP ${res.status})` };
		}
		if (!res.ok) return { ok: false, reason: `HTTP ${res.status}` };
		const data = (await res.json()) as { models?: { name?: unknown }[] };
		const names = (data.models ?? []).map((entry) => (typeof entry?.name === "string" ? entry.name : ""));
		if (!names.includes(model)) return { ok: false, reason: `model ${model} is not installed` };
		return { ok: true };
	} catch (error) {
		return { ok: false, reason: error instanceof Error ? error.message : String(error) };
	}
}
