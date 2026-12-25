/**
 * Turn observational memory on for the Boss's sessions — and only where the command exists.
 *
 * Radar basis: #44 naive context compression — the compaction here is
 * deliberate and lands at a task boundary, not mid-stream — and #26 context
 * profiling.
 *
 * `pi-observational-memory` gates itself per session: the gate lives in the
 * session ledger and defaults to off, so a new session starts without it unless
 * someone types `/om on`. This dispatches that command at session start, which
 * the input pipeline handles without starting an agent turn.
 *
 * OM then owns compaction: it observes chunks of the conversation and compacts at
 * `observational-memory.compactAtContextTokens` in settings.json. Pi's own
 * built-in threshold (context window minus `compaction.reserveTokens`) stays as
 * the last-resort safety net far above it.
 *
 * Measured, 2026-11-xx: `agent/settings.json` had been emptied to
 * `{"lastChangelogVersion": "1.8.0"}` — no `packages`, so no OM — and three
 * workers spawned that evening each spent the whole turn investigating `/om on`
 * instead of their spec (19, 32 and 9 tool calls, one commit between them: none).
 * `expandPromptTemplates` expands a prompt template; with the extension absent,
 * the string went to the model as a user message *after* the task text, and the
 * worker answered it and stopped.
 *
 * So the message is only sent where it can be a command: a Boss session, in a
 * checkout whose settings still name the package. Two ways to know that, both
 * read here rather than hoped for.
 *
 * A third read joins them: the OM memory chain itself. Observer and consolidator
 * must explicitly name the temporary human-approved route — `deepseek/deepseek-flash`
 * with `thinking: "low"` (`om-local-chain.ts`). A missing block, a missing thinking
 * level or any other route is refused: the OM package default is openrouter, so
 * nothing may fall back silently. Local Qwen stays local-only for short tasks
 * without tools, so it is not accepted for tool-using OM workers.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { omChainVerdict } from "./om-local-chain.ts";
import { notABossMarker } from "./lib/not-boss-marker.ts";

/** The package whose extension registers `/om`. A settings file without it has no command. */
export const OM_PACKAGE = "pi-observational-memory";

export type Reader = (file: string) => string;

/** Default reader: a real file, a real error, never a silent empty string. */
export const readFile: Reader = (file) => readFileSync(file, "utf8");

/**
 * The harness root, resolved the way `self-learn.ts` resolves it: `$PI_HOME`
 * when the installer wrote one, `$HOME/.pi` otherwise. The
 * env argument is the test seam; nothing here hardcodes a path.
 */
export function harnessRoot(env: NodeJS.ProcessEnv = process.env): string {
	return env.PI_HOME || join(env.HOME || homedir(), ".pi");
}

/**
 * The marker that says this process is a worker or a learner, or "" when it is a
 * Boss. `notABossMarker` is imported rather than copied: one definition of "not
 * the Boss" is the point of a marker set, and a second list would drift. It is
 * only widened here by `PI_WORKER`, the flag the launcher sets for every worker
 * tab — the same news under a second name.
 */
export function workerMarker(env: NodeJS.ProcessEnv = process.env): string {
	if (env.PI_WORKER) return "PI_WORKER";
	return notABossMarker(env);
}

/**
 * The `packages` array of a settings document, `[]` when it declares none, and
 * `null` when the text is not a JSON object at all. Non-string entries are
 * dropped rather than trusted: a number in that list names no source.
 */
/**
 * The value a document has when the text was not JSON at all. An object rather
 * than `undefined`, so "not JSON" and "a JSON value that is not an object" stay
 * two different answers instead of collapsing into one — the emptiness of the
 * second is what made the first invisible.
 */
export const NOT_JSON: Readonly<{ notJson: true }> = Object.freeze({ notJson: true });

/**
 * `JSON.parse` as a value: `{ doc }` on success, `{ doc: NOT_JSON }` on a syntax
 * error. A wrapper rather than a try/catch at every call site, because the
 * invalid-text branch is the one a caller must not forget.
 */
export function parseJson(text: string): { doc: unknown } {
	try {
		return { doc: JSON.parse(text) as unknown };
	} catch {
		return { doc: NOT_JSON };
	}
}

export function parsePackages(text: string): string[] | null {
	const { doc: value } = parseJson(text);
	if (value === NOT_JSON) return null;
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const list = (value as { packages?: unknown }).packages;
	if (list === undefined) return [];
	if (!Array.isArray(list)) return null;
	return list.filter((entry): entry is string => typeof entry === "string");
}

/** Whether one package entry is the OM package: it arrives as `npm:…` or a git URL. */
export function namesOmPackage(entry: string): boolean {
	return entry.includes(OM_PACKAGE);
}

export interface Decision {
	/** Send `/om on` at session start. */
	run: boolean;
	/** Why, in one line — the reason a skipped session is skipped, so it can be said out loud. */
	why: string;
}

/**
 * The whole decision, with no side effects: the order is cheapest gate first, so
 * a worker never opens a file to learn it is a worker.
 *
 * The live file is read first and `agent/settings.default.json` is the fallback,
 * because a checkout that lost its live file is exactly the case that made this
 * bug: the default still names the package, so a session seeded from it has `/om`.
 * A live file that exists and cannot be read is a skip, not a guess.
 */
export function decision(env: NodeJS.ProcessEnv = process.env, read: Reader = readFile): Decision {
	if (env.PI_OM_AUTOSTART === "0") {
		return { run: false, why: "PI_OM_AUTOSTART=0" };
	}
	const marker = workerMarker(env);
	if (marker) {
		return { run: false, why: `${marker} is set, so this is a worker or learner session — /om is the Boss's` };
	}
	const settings = readSettings(
		[
			join(harnessRoot(env), "agent", "settings.json"),
			join(harnessRoot(env), "agent", "settings.default.json"),
		],
		read,
	);
	if ("why" in settings) return { run: false, why: settings.why };
	const packages = parsePackages(settings.text);
	const used = settings.used;
	if (!packages) {
		return { run: false, why: `${used} is not a JSON object, so the package cannot be confirmed` };
	}
	if (!packages.some(namesOmPackage)) {
		return { run: false, why: `${used} names ${packages.length} package(s) and not ${OM_PACKAGE} — no package, no command` };
	}
	const chain = omChainVerdict({ env, read });
	if (!chain.ok) {
		return {
			run: false,
			why: `the OM memory chain is not the explicit DeepSeek Flash low route (${chain.reason}) — /om stays off, so no memory call leaves the machine without an explicit approved route`,
		};
	}
	return { run: true, why: `${used} names ${OM_PACKAGE}` };
}

/**
 * The first of `files` that can be read, with its path, or the reason none could:
 * two files are tried in order, and only "no such file" moves on to the next one
 * — a file that exists and cannot be read is a skip, never a guess.
 */
export function readSettings(files: string[], read: Reader): { text: string; used: string } | { why: string } {
	for (const file of files) {
		try {
			return { text: read(file), used: file };
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code || "";
			if (code !== "ENOENT") {
				return { why: `${file} cannot be read (${code || "error"}), so the package cannot be confirmed` };
			}
		}
	}
	return { why: `no settings file under ${files[0]} — nothing declares a package` };
}

export interface AutostartOptions {
	/** Injected in tests; defaults to `process.env` read at session start. */
	env?: NodeJS.ProcessEnv;
	/** Injected in tests; defaults to a real `readFileSync`. */
	read?: Reader;
}

export default function omAutostart(pi: ExtensionAPI, options: AutostartOptions = {}) {
	const enable = () => {
		// Read at session start, never at import: `PI_HOME` and the settings file are
		// the session's, and a cached answer would be last session's.
		const verdict = decision(options.env ?? process.env, options.read ?? readFile);
		if (!verdict.run) return;
		try {
			// expandPromptTemplates makes this run the `/om` extension command
			// instead of sending text to the model.
			pi.sendUserMessage("/om on", { expandPromptTemplates: true });
		} catch {
			// A session without the om command (extension removed or disabled) is fine.
		}
	};

	pi.on("session_start", enable);
}
