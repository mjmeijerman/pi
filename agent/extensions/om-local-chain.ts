/**
 * om-local-chain — the Observational Memory chain runs on local Ollama Qwen with at most 16k
 * tokens per opdracht, or it does not run at all.
 *
 * Radar basis: #44 naive context compression (Caution) — the observer/consolidator subprocesses
 * are the compaction this repository turns on by default; #26 context profiling — the injected
 * summary and the verbatim tail are measured separately; #30 local coding models and #19 small
 * language models — the memory work is local; #40 blanket frontier model usage (Caution) — the
 * incident this gate stops: `agent/settings.json` (or the OM package default) routed observer and
 * consolidator to `deepseek/deepseek-flash` and `openrouter/z-ai/glm-5.3`, so every compaction
 * spent cloud calls the person never asked for.
 *
 * The chain is three routes that must all be local Qwen: the observer worker, the consolidator
 * worker and the memory-map maintenance call. Their workers are `pi --model <provider>/<id>`
 * subprocesses built from `observational-memory.models` in the agent's settings, so the gate
 * reads exactly that file (live `settings.json`, then `settings.default.json`) and the provider
 * registry `models.json`, and fails closed when anything is off:
 *   - a route that is not `ollama`/`qwen3.8:27b` (including a missing block, because the OM
 *     package default is openrouter — an absent route is a cloud route);
 *   - a provider endpoint that is not verified loopback, carries userinfo, or sits behind a
 *     proxy environment variable;
 *   - a `models.json` entry whose `contextWindow` or `maxTokens` is above the 16k opdracht cap,
 *     so no observer or consolidator request can exceed it;
 *   - `PI_OLLAMA_URL`/`PI_LOCAL_MODEL` overriding the local runtime away from loopback Qwen.
 *
 * When the verdict fails, `om-autostart` withholds `/om on` and this extension sends `/om off`
 * for a session whose ledger already has the gate on, and tells the person what to run
 * (`/om-local-chain apply`, then `/reload`). Offline, timeout and an oversized payload are
 * deferrals on the local side (durable queue row plus a visible notice) — never a cloud call.
 */
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import {
	LOCAL_TOKEN_CAP,
	OLLAMA_PROVIDER,
	QWEN_MODEL_ID,
	endpointBlockReason,
	localEndpoint,
	localModel,
} from "./lib/local-qwen-pin.ts";

/** Status key the footer carries while the chain is blocked. */
export const STATUS_KEY = "om-local-chain";
/** pi's own override for the config directory; `~/.pi/agent` otherwise. */
export const CONFIG_DIR_ENV = "PI_CODING_AGENT_DIR";

export type Reader = (file: string) => string;

/** Default reader: a real file, a real error, never a silent empty string. */
export const readFile: Reader = (file) => readFileSync(file, "utf8");

export interface ChainPaths {
	/** Settings candidates in reading order: live file first, then the default. */
	files: string[];
	/** The provider registry that holds the ollama endpoint and the model caps. */
	models: string;
}

/**
 * The config directory the OM package itself reads: `PI_CODING_AGENT_DIR` when set, else the
 * harness root (`PI_HOME`, then `$HOME/.pi`) plus `agent`.
 */
export function omConfigDir(env: NodeJS.ProcessEnv = process.env): string {
	const override = env[CONFIG_DIR_ENV];
	if (typeof override === "string" && override.trim() !== "") return override.trim();
	const home = typeof env.PI_HOME === "string" && env.PI_HOME.trim() !== "" ? env.PI_HOME.trim() : join(env.HOME || homedir(), ".pi");
	return join(home, "agent");
}

export function chainPaths(env: NodeJS.ProcessEnv = process.env): ChainPaths {
	const dir = omConfigDir(env);
	return {
		files: [join(dir, "settings.json"), join(dir, "settings.default.json")],
		models: join(dir, "models.json"),
	};
}

export type ReadResult = { text: string; used: string } | { why: string };

/**
 * The first of `files` that can be read, with its path. Only "no such file" moves on to the next
 * candidate: a file that exists and cannot be read is a refusal, never a guess.
 */
export function readFirstFile(files: string[], read: Reader): ReadResult {
	for (const file of files) {
		try {
			return { text: read(file), used: file };
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code || "";
			if (code !== "ENOENT") {
				return { why: `${file} cannot be read (${code || "error"}), so the OM memory route cannot be confirmed` };
			}
		}
	}
	return { why: `no settings file under ${files[0]} — nothing declares the OM memory route` };
}

export type ChainVerdict =
	| {
			ok: true;
			/** The settings file the routes were read from. */
			used: string;
			/** The provider registry that proves loopback and the ≤16k caps. */
			models: string;
			/** Verified loopback Ollama base URL. */
			baseUrl: string;
			/** The endpoint this process will actually call. */
			endpoint: string;
			/** The one local model every role resolves to. */
			model: string;
			/** The per-opdracht token ceiling. */
			cap: number;
	  }
	| { ok: false; reason: string };

const OM_ROLES = ["observer", "consolidator"] as const;

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/**
 * The whole chain check, pure over injected files: observer and consolidator must both be
 * `ollama`/`qwen3.8:27b`, the ollama provider must be verified loopback with no proxy/userinfo,
 * `models.json` must carry the model at no more than the 16k opdracht cap, and no environment
 * override may move the runtime away from that.
 */
export function omChainVerdict(options: { paths?: ChainPaths; env?: NodeJS.ProcessEnv; read?: Reader } = {}): ChainVerdict {
	const env = options.env ?? process.env;
	const paths = options.paths ?? chainPaths(env);
	const read = options.read ?? readFile;
	const settings = readFirstFile(paths.files, read);
	if ("why" in settings) return { ok: false, reason: settings.why };
	let settingsDoc: Record<string, unknown> | undefined;
	try {
		settingsDoc = asRecord(JSON.parse(settings.text));
	} catch {
		return { ok: false, reason: `${settings.used} is not JSON, so the OM memory route cannot be confirmed` };
	}
	if (!settingsDoc) return { ok: false, reason: `${settings.used} is not a JSON object, so the OM memory route cannot be confirmed` };
	const om = asRecord(settingsDoc["observational-memory"]);
	const routes = asRecord(om?.models);
	for (const role of OM_ROLES) {
		const route = asRecord(routes?.[role]);
		const provider = typeof route?.provider === "string" ? route.provider.trim().toLowerCase() : "";
		const id = typeof route?.id === "string" ? route.id.trim() : "";
		if (provider === "" || id === "") {
			return {
				ok: false,
				reason: `observational-memory.models.${role} is missing from ${settings.used}, so OM would use its cloud default instead of ${OLLAMA_PROVIDER}/${QWEN_MODEL_ID}`,
			};
		}
		if (provider !== OLLAMA_PROVIDER || id !== QWEN_MODEL_ID) {
			return {
				ok: false,
				reason: `observational-memory.models.${role} routes to ${provider}/${id}, not ${OLLAMA_PROVIDER}/${QWEN_MODEL_ID}`,
			};
		}
	}
	const registryFile = readFirstFile([paths.models], read);
	if ("why" in registryFile) return { ok: false, reason: registryFile.why };
	let registry: Record<string, unknown> | undefined;
	try {
		registry = asRecord(JSON.parse(registryFile.text));
	} catch {
		return { ok: false, reason: `${paths.models} is not JSON, so the local runtime cannot be confirmed` };
	}
	const ollama = asRecord(asRecord(registry?.providers)?.[OLLAMA_PROVIDER]);
	if (!ollama) {
		return {
			ok: false,
			reason: `${paths.models} declares no ${OLLAMA_PROVIDER} provider, so ${QWEN_MODEL_ID} has no verified local runtime`,
		};
	}
	const baseUrl = typeof ollama.baseUrl === "string" ? ollama.baseUrl : "";
	const endpointBad = endpointBlockReason(baseUrl, env);
	if (endpointBad) return { ok: false, reason: `the ${OLLAMA_PROVIDER} provider is not a verified loopback runtime: ${endpointBad}` };
	const entries = Array.isArray(ollama.models) ? ollama.models : [];
	const entry = asRecord(entries.find((candidate) => asRecord(candidate)?.id === QWEN_MODEL_ID));
	if (!entry) {
		return { ok: false, reason: `${paths.models} lists no ${OLLAMA_PROVIDER}/${QWEN_MODEL_ID} model` };
	}
	const contextWindow = Number(entry.contextWindow);
	if (!Number.isFinite(contextWindow) || contextWindow <= 0 || contextWindow > LOCAL_TOKEN_CAP) {
		return {
			ok: false,
			reason: `${OLLAMA_PROVIDER}/${QWEN_MODEL_ID} contextWindow is ${String(entry.contextWindow)} in ${paths.models}, outside the 1..${LOCAL_TOKEN_CAP}-token opdracht cap`,
		};
	}
	const maxTokens = Number(entry.maxTokens);
	if (!Number.isFinite(maxTokens) || maxTokens <= 0 || maxTokens > LOCAL_TOKEN_CAP) {
		return {
			ok: false,
			reason: `${OLLAMA_PROVIDER}/${QWEN_MODEL_ID} maxTokens is ${String(entry.maxTokens)} in ${paths.models}, outside the 1..${LOCAL_TOKEN_CAP}-token opdracht cap`,
		};
	}
	const endpoint = localEndpoint(env);
	const overrideBad = endpointBlockReason(endpoint, env);
	if (overrideBad) return { ok: false, reason: `PI_OLLAMA_URL is not a verified loopback runtime: ${overrideBad}` };
	const model = localModel(env);
	if (model !== QWEN_MODEL_ID) {
		return { ok: false, reason: `PI_LOCAL_MODEL names ${model}, not ${QWEN_MODEL_ID}` };
	}
	return { ok: true, used: settings.used, models: paths.models, baseUrl, endpoint, model, cap: LOCAL_TOKEN_CAP };
}

/** The visible line a person sees when the chain is blocked; it names the fix and the reload. */
export function chainBlockNotice(reason: string): string {
	return `om-local-chain: OM memory is off — ${reason}. No memory call went to a cloud provider; run /om-local-chain apply (sets observer and consolidator to ${OLLAMA_PROVIDER}/${QWEN_MODEL_ID}), then /reload.`;
}

/**
 * Write the local Qwen route for observer and consolidator into the live settings file, keeping
 * every other key (theme, packages, thresholds) byte-for-byte equivalent in meaning. Atomic:
 * temp file then rename, so a crash never leaves half a settings document.
 */
export function applyLocalRoute(options: { paths?: ChainPaths; env?: NodeJS.ProcessEnv; read?: Reader } = {}): {
	path: string;
	changed: boolean;
} {
	const env = options.env ?? process.env;
	const paths = options.paths ?? chainPaths(env);
	const read = options.read ?? readFile;
	const source = readFirstFile(paths.files, read);
	if ("why" in source) throw new Error(source.why);
	const doc = asRecord(JSON.parse(source.text));
	if (!doc) throw new Error(`${source.used} is not a JSON object, so the route cannot be written`);
	const om = asRecord(doc["observational-memory"]) ?? {};
	const models = asRecord(om.models) ?? {};
	const route = { provider: OLLAMA_PROVIDER, id: QWEN_MODEL_ID };
	const same = OM_ROLES.every((role) => {
		const current = asRecord(asRecord(models[role]));
		return current?.provider === route.provider && current?.id === route.id;
	});
	const next = { ...doc, "observational-memory": { ...om, models: { ...models, observer: route, consolidator: route } } };
	const target = paths.files[0];
	writeFileSync(`${target}.tmp-${process.pid}`, `${JSON.stringify(next, null, 2)}\n`, "utf8");
	renameSync(`${target}.tmp-${process.pid}`, target);
	return { path: target, changed: !same };
}

export interface OmLocalChainOptions {
	env?: NodeJS.ProcessEnv;
	read?: Reader;
}

function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function notifyVisible(ctx: any, text: string): void {
	try {
		if (ctx && typeof ctx.ui?.notify === "function") ctx.ui.notify(text, "warning");
	} catch {
		// A notice that throws must not take the session-start gate with it.
	}
}

function setChainStatus(ctx: any, text: string | undefined): void {
	// A context without a status writer is fine: the notice and the settings file are the record,
	// and a ctx.ui whose setStatus is not a function is skipped rather than thrown from.
	if (ctx && typeof ctx.ui?.setStatus === "function") ctx.ui.setStatus(STATUS_KEY, text);
}

export default function omLocalChain(pi: ExtensionAPI, options: OmLocalChainOptions = {}) {
	const env = options.env ?? process.env;
	const read = options.read ?? readFile;

	pi.on("session_start", async (_event: unknown, ctx: any) => {
		const verdict = omChainVerdict({ env, read });
		if (verdict.ok) return;
		notifyVisible(ctx, chainBlockNotice(verdict.reason));
		setChainStatus(ctx, "OM memory off — chain not local Qwen");
		try {
			// Fail closed for a session whose ledger already holds the gate on: an enabled gate
			// would spawn observer and consolidator workers on the unchanged cloud route.
			pi.sendUserMessage("/om off", { expandPromptTemplates: true });
		} catch {
			// A session without the om command has nothing to switch off.
		}
	});

	pi.registerCommand("om-local-chain", {
		description: "Check the OM memory chain (local Ollama Qwen, ≤16k tokens per opdracht); apply writes the local route",
		handler: async (args: unknown, ctx: any) => {
			const action = typeof args === "string" ? args.trim().toLowerCase() : "";
			if (action === "apply") {
				try {
					const { path, changed } = applyLocalRoute({ env, read });
					const verdict = omChainVerdict({ env, read });
					if (!verdict.ok) {
						notifyVisible(ctx, chainBlockNotice(verdict.reason));
						return;
					}
					const wrote = changed
						? `wrote ${OLLAMA_PROVIDER}/${QWEN_MODEL_ID} for observer and consolidator into ${path}`
						: `${path} already routes observer and consolidator to ${OLLAMA_PROVIDER}/${QWEN_MODEL_ID}`;
					ctx.ui.notify(`om-local-chain: ${wrote} — reload required (/reload) before OM runs on it.`, "info");
				} catch (error) {
					notifyVisible(ctx, `om-local-chain: apply failed: ${message(error)}`);
				}
				return;
			}
			const verdict = omChainVerdict({ env, read });
			if (verdict.ok) {
				ctx.ui.notify(
					`om-local-chain: observer and consolidator run on ${verdict.model} at ${verdict.endpoint}, at most ${verdict.cap} tokens per opdracht (route from ${verdict.used})`,
					"info",
				);
				return;
			}
			notifyVisible(ctx, chainBlockNotice(verdict.reason));
		},
	});
}
