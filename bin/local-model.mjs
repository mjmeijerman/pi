/**
 * The one place that names the local model bin/local-run talks to: qwen on ollama.
 *
 * It used to share this file with bin/jev.mjs. It cannot any more: jev is a remote decision model
 * now, and local-run is still a local chat model that needs no network. Two transports, two
 * homes, and the names stay separate so an override for one can never move the other.
 *
 * Qwen is pinned to the verified local ollama runtime: LOCAL_ENDPOINT/PI_OLLAMA_URL must be
 * loopback (localhost, 127.0.0.1 or ::1) with no userinfo, no external proxy variable and no
 * redirect follow; an external or provider-prefixed qwen target is refused before any request.
 *
 * LOCAL_* rather than JEV_*: JEV_ENDPOINT now means the TypeSafe endpoint, and a script that set
 * it to an ollama address would be pointing the decision model at a chat model.
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import process from "node:process";

export const MODEL = process.env.LOCAL_MODEL || "qwen3.8:27b";
export const ENDPOINT = process.env.LOCAL_ENDPOINT || "http://localhost:11434/api/chat";
export const TIMEOUT = Number(process.env.LOCAL_TIMEOUT || 180000);
// How long ollama keeps the model loaded after a call. Ollama's default is 5 minutes, so a local
// task more than 5 minutes after the last one pays the model load again. 30m covers a session.
export const KEEP_ALIVE = process.env.LOCAL_KEEP_ALIVE || "30m";

export const QWEN_MODEL_ID = "qwen3.8:27b";
export const OLLAMA_PROVIDER = "ollama";
export const QUEUE_ENV = "PI_LOCAL_QUEUE";
export const PROXY_ENV_KEYS = [
	"HTTP_PROXY",
	"HTTPS_PROXY",
	"ALL_PROXY",
	"http_proxy",
	"https_proxy",
	"all_proxy",
];
export const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

const THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

/** Drop a trailing `:<thinking>` suffix; a real tag such as `:27b` stays part of the id. */
export function stripThinkingSuffix(text) {
	const at = text.lastIndexOf(":");
	if (at <= 0) return text;
	return THINKING_LEVELS.has(text.slice(at + 1).toLowerCase()) ? text.slice(0, at) : text;
}

/** Is this a Qwen id, bare, provider-prefixed, thinking-suffixed or aliased? */
export function isQwenModelId(value) {
	if (typeof value !== "string") return false;
	const raw = value.trim().toLowerCase();
	if (!raw) return false;
	const id = stripThinkingSuffix(raw);
	const leaf = id.includes("/") ? id.slice(id.lastIndexOf("/") + 1) : id;
	return /(^|[-_.])qwen(?=$|[-_.:0-9])/.test(leaf);
}

/** Only an http(s) URL to localhost, 127.0.0.1 or ::1 with no userinfo is a verified endpoint. */
export function isLoopbackEndpoint(value) {
	if (typeof value !== "string" || value.trim() === "") return false;
	let url;
	try {
		url = new URL(value.trim());
	} catch {
		return false;
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") return false;
	if (url.username !== "" || url.password !== "") return false;
	return LOOPBACK_HOSTS.has(url.hostname.toLowerCase());
}

/** Any non-empty proxy variable can route the loopback request elsewhere. */
export function hasExternalProxy(env = process.env) {
	return PROXY_ENV_KEYS.some((key) => typeof env[key] === "string" && env[key].trim() !== "");
}

/** Why a local target is refused, or undefined when it is pinned to local ollama. */
export function localTargetError(input = {}) {
	const model = input.model ?? MODEL;
	const endpoint = input.endpoint ?? ENDPOINT;
	const env = input.env ?? process.env;
	if (!isLoopbackEndpoint(endpoint)) {
		return `endpoint ${String(endpoint)} is not a verified loopback (localhost/127.0.0.1/::1) address with no userinfo`;
	}
	if (hasExternalProxy(env)) {
		return "a proxy environment variable is set (HTTP_PROXY/HTTPS_PROXY/ALL_PROXY)";
	}
	if (isQwenModelId(model) && String(model).includes("/")) {
		return `model ${model} names a provider prefix; qwen runs only on local ${OLLAMA_PROVIDER} as ${QWEN_MODEL_ID}`;
	}
	return undefined;
}

/** Path of the durable deferred-job queue. */
export function queuePath(env = process.env) {
	const override = env[QUEUE_ENV];
	if (typeof override === "string" && override.trim() !== "") return override.trim();
	const home = typeof env.HOME === "string" && env.HOME.trim() !== "" ? env.HOME.trim() : homedir();
	const root = typeof env.PI_HOME === "string" && env.PI_HOME.trim() !== "" ? env.PI_HOME.trim() : join(home, ".pi");
	return join(root, "state", "local-qwen-queue.jsonl");
}

/** Append one durable deferred job; it stays local and waits for the local model. */
export function deferLocalJob(input, env = process.env) {
	const path = queuePath(env);
	mkdirSync(dirname(path), { recursive: true });
	const entry = {
		id: `local-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
		at: new Date().toISOString(),
		status: "deferred",
		...input,
	};
	appendFileSync(path, `${JSON.stringify(entry)}\n`, "utf8");
	return { path, entry };
}

/** The visible notice for a deferred local job. */
export function deferredNotice(path, reason, model = MODEL) {
	return `qwen-local-only: ${model} unavailable (${reason}) — job deferred to ${path}; no cloud fallback was used and no external request was made.`;
}
