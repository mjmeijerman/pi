/**
 * om-local-chain — the Observational Memory observer and consolidator must use the explicitly
 * chosen route, or OM stays off.
 *
 * Temporary human-approved exception: OM observer and consolidator are set explicitly to
 * `deepseek/deepseek-flash` with `thinking: "low"`. A missing block or a missing/cloud/other
 * route is refused: the OM package default is openrouter, so nothing may fall back silently.
 * Local Qwen stays exclusively local for short tasks without tools; OM workers use tools and
 * long inputs, so the gate refuses `ollama/qwen3.8:27b` for the OM roles.
 *
 * Radar basis: #44 naive context compression (Caution) — the observer/consolidator subprocesses
 * are the compaction this repository turns on by default; #26 context profiling — the injected
 * summary and the verbatim tail are measured separately; #30 local coding models and #19 small
 * language models — Qwen is local-only for short tasks without tools; #40 blanket frontier model
 * usage (Caution) — the incident this gate stops: an absent or unapproved route would silently
 * spend cloud calls the person never asked for.
 *
 * Workers are `pi --model <provider>/<id> --thinking <level>` subprocesses built from
 * `observational-memory.models` in the agent's settings, so the gate reads exactly that file
 * (live `settings.json`, then `settings.default.json`) and fails closed when anything is off:
 *   - observer or consolidator missing its provider, id or explicit thinking level;
 *   - either role not exactly `deepseek`/`deepseek-flash` with `thinking: "low"` (including the
 *     package's cloud default and local Qwen for tool-using OM work);
 *   - a settings file that is absent, unreadable, not JSON or not an object.
 *
 * When the verdict fails, `om-autostart` withholds `/om on` and this extension sends `/om off`
 * for a session whose ledger already has the gate on, and tells the person what to run
 * (`/om-local-chain apply`, then `/reload`).
 */
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { OLLAMA_PROVIDER, QWEN_MODEL_ID } from "./lib/local-qwen-pin.ts";

/** The human-approved temporary OM route: explicit DeepSeek Flash at low thinking. */
export const APPROVED_PROVIDER = "deepseek";
export const APPROVED_MODEL_ID = "deepseek-flash";
export const APPROVED_THINKING = "low";
export const APPROVED_ROUTE = Object.freeze({
	provider: APPROVED_PROVIDER,
	id: APPROVED_MODEL_ID,
	thinking: APPROVED_THINKING,
} as const);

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
			/** The explicit provider both OM roles resolve to. */
			provider: string;
			/** The explicit model id both OM roles resolve to. */
			model: string;
			/** The explicit thinking level; never inherited from a package default. */
			thinking: string;
	  }
	| { ok: false; reason: string };

const OM_ROLES = ["observer", "consolidator"] as const;

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/**
 * The whole chain check, pure over injected files: observer and consolidator must both be
 * explicitly `deepseek`/`deepseek-flash` at thinking `low`. A missing block, a missing thinking
 * level, any other cloud route or local Qwen for tool-using OM work is refused; no silent cloud
 * fallback is allowed.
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
		const thinking = typeof route?.thinking === "string" ? route.thinking.trim().toLowerCase() : "";
		if (provider === "" || id === "") {
			return {
				ok: false,
				reason: `observational-memory.models.${role} is missing from ${settings.used}, so OM would use its cloud default instead of the explicit ${APPROVED_PROVIDER}/${APPROVED_MODEL_ID} (thinking ${APPROVED_THINKING})`,
			};
		}
		if (provider === OLLAMA_PROVIDER && id === QWEN_MODEL_ID) {
			return {
				ok: false,
				reason: `observational-memory.models.${role} routes to ${provider}/${id}, but local Qwen is only for short tasks without tools; set the explicit ${APPROVED_PROVIDER}/${APPROVED_MODEL_ID} with thinking ${APPROVED_THINKING}`,
			};
		}
		if (thinking === "") {
			return {
				ok: false,
				reason: `observational-memory.models.${role} has no explicit thinking level in ${settings.used}, so it could silently inherit a package default instead of ${APPROVED_PROVIDER}/${APPROVED_MODEL_ID} with thinking ${APPROVED_THINKING}`,
			};
		}
		if (provider !== APPROVED_PROVIDER || id !== APPROVED_MODEL_ID || thinking !== APPROVED_THINKING) {
			return {
				ok: false,
				reason: `observational-memory.models.${role} routes to ${provider}/${id} (thinking ${thinking}), not the explicitly approved ${APPROVED_PROVIDER}/${APPROVED_MODEL_ID} with thinking ${APPROVED_THINKING}`,
			};
		}
	}
	return {
		ok: true,
		used: settings.used,
		provider: APPROVED_PROVIDER,
		model: APPROVED_MODEL_ID,
		thinking: APPROVED_THINKING,
	};
}

/** The visible line a person sees when the chain is blocked; it names the fix and the reload. */
export function chainBlockNotice(reason: string): string {
	return `om-local-chain: OM memory is off — ${reason}. No memory call was sent and no silent cloud fallback was used; run /om-local-chain apply (sets observer and consolidator explicitly to ${APPROVED_PROVIDER}/${APPROVED_MODEL_ID} with thinking ${APPROVED_THINKING}), then /reload.`;
}

/**
 * Write the explicit approved DeepSeek Flash low route for observer and consolidator into the
 * live settings file, keeping every other key (theme, packages, thresholds) equivalent in
 * meaning. Atomic: temp file then rename, so a crash never leaves half a settings document.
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
	const route = { provider: APPROVED_PROVIDER, id: APPROVED_MODEL_ID, thinking: APPROVED_THINKING };
	const same = OM_ROLES.every((role) => {
		const current = asRecord(asRecord(models[role]));
		const provider = current?.provider;
		const id = current?.id;
		const thinking = current?.thinking;
		return provider === route.provider && id === route.id && thinking === route.thinking;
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
		setChainStatus(ctx, "OM memory off — chain not explicit DeepSeek Flash low");
		try {
			// Fail closed for a session whose ledger already holds the gate on: an enabled gate
			// would spawn observer and consolidator workers on the unchanged cloud route.
			pi.sendUserMessage("/om off", { expandPromptTemplates: true });
		} catch {
			// A session without the om command has nothing to switch off.
		}
	});

	pi.registerCommand("om-local-chain", {
		description: "Check the OM memory chain (explicit deepseek/deepseek-flash at low thinking); apply writes that route",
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
						? `wrote ${APPROVED_PROVIDER}/${APPROVED_MODEL_ID} with thinking ${APPROVED_THINKING} for observer and consolidator into ${path}`
						: `${path} already routes observer and consolidator to ${APPROVED_PROVIDER}/${APPROVED_MODEL_ID} with thinking ${APPROVED_THINKING}`;
					ctx.ui.notify(`om-local-chain: ${wrote} — reload required (/reload) before OM runs on it.`, "info");
				} catch (error) {
					notifyVisible(ctx, `om-local-chain: apply failed: ${message(error)}`);
				}
				return;
			}
			const verdict = omChainVerdict({ env, read });
			if (verdict.ok) {
				ctx.ui.notify(
					`om-local-chain: observer and consolidator run explicitly on ${verdict.provider}/${verdict.model} with thinking ${verdict.thinking} (route from ${verdict.used})`,
					"info",
				);
				return;
			}
			notifyVisible(ctx, chainBlockNotice(verdict.reason));
		},
	});
}
