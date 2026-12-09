// Load a merged harness build into the session that is already running.
//
// Radar basis: #3 path-to-production mapping (Adopt) — what runs here is not what merged, and
// nothing said so. The measured problem: after the 304 merge and again after 305 the Boss kept
// pre-merge code until its tab was restarted, and the person had to be told in those words.
//
// The mechanism is pi's own: `/reload` hot-reloads auto-discovered extensions, `session_start`
// fires again with `reason: "reload"`, and `ctx.reload()` is the same flow from a command
// handler (pi docs, `extensions.md`: "### ctx.reload()"). An event handler gets an
// `ExtensionContext`, which has no `reload()`, so the reload is reached the way pi documents it
// for `agent_settled`: a command whose handler reloads, sent from the settled hook with
// `expandPromptTemplates: true` (`extensions.md`: "Calls made during…", see reload-runtime.ts).
//
// What was missing was not the reload but the news that a new build exists: this extension
// remembers the build it loaded and, once the agent is idle, compares it with `git HEAD`.
// `agent_settled` is the only trigger — never mid-turn, never while a prompt is open, because a
// reload that lands between a tool call and its result loses the result.

import { execFile } from "node:child_process";
import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** The folder whose changed files mean this process is running an old build. */
const WATCHED_PREFIXES = ["agent/extensions/", "bin/"];
/** A single file outside those folders that extensions read at load. */
const WATCHED_FILES = new Set(["agent/settings.json"]);

/** `git <args>` in `root`, as a promise. Rejects on a missing binary, a non-repo, or an error. */
export type Exec = (args: string[], root: string) => Promise<string>;

export interface BuildEvent {
	old: string;
	next: string;
	files: string[];
}

export interface Watch {
	/** Remember the build this process loaded. A no-repo or no-git outcome is remembered too. */
	prepare(): Promise<void>;
	/** One comparison against `HEAD`. Null when nothing was loaded, nothing moved, or nothing matters. */
	check(): Promise<BuildEvent | null>;
}

/**
 * The checkout this file lives in: `agent/extensions/` → two levels up. `import.meta.dirname`
 * rather than a hardcoded `~/.pi`, so a worktree reloads the worktree's own build.
 */
export function repoRoot(): string {
	return join(import.meta.dirname, "..", "..");
}

/** The deadline a `git` child gets: a hung child must not hold the settled hook open. */
export const GIT_TIMEOUT_MS = 5000;

/** The real `git`, with a deadline: after `timeoutMs` the child is killed and the promise rejects. */
export function gitExec(args: string[], root: string, timeoutMs: number = GIT_TIMEOUT_MS): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile("git", ["-C", root, ...args], { timeout: timeoutMs }, (error, stdout) => {
			if (error) reject(error);
			else resolve(stdout.trim());
		});
	});
}

/**
 * The state root the same way `bin/space-lib.sh` and `install.mjs` decide it: `$SPACE_STATE`
 * when someone said so, else `$PI_SPACE_ROOT/state`, else `$PI_HOME/state` (`~/.pi/state`).
 */
export function stateRoot(env: NodeJS.ProcessEnv = process.env): string {
	if (env.SPACE_STATE) return env.SPACE_STATE;
	if (env.PI_SPACE_ROOT) return join(env.PI_SPACE_ROOT, "state");
	return join(env.PI_HOME || join(homedir(), ".pi"), "state");
}

/** Where an ignored line is kept, so a Boss that missed it is on the record. */
export function reloadLogPath(env: NodeJS.ProcessEnv = process.env): string {
	return join(stateRoot(env), "reload.log");
}

/** One JSON line appended to `reload.log`; a bad path is silence, never a broken hook. */
export function appendLog(path: string, record: Record<string, unknown>): void {
	try {
		mkdirSync(dirname(path), { recursive: true });
		appendFileSync(path, `${JSON.stringify(record)}\n`);
	} catch {
		// A log nobody can write is not worth a turn that ends in an exception.
	}
}

/** Does this list of changed paths mean extension code moved? A docs-only merge does not. */
export function touchesBuild(files: readonly string[]): boolean {
	return files.some(
		(file) => WATCHED_FILES.has(file) || WATCHED_PREFIXES.some((prefix) => file.startsWith(prefix)),
	);
}

/**
 * The build watcher. Nothing is read until `prepare()`, and a first read that fails — git
 * absent, the folder is not a repo — is remembered as "no build to compare", so the rest of the
 * process is silent instead of spawning `git` on every settle.
 */
export function createBuildWatch(deps: { root: string; exec?: Exec }): Watch {
	const exec = deps.exec ?? gitExec;
	let loaded: string | null = null;
	let prepared: Promise<void> | null = null;

	async function head(): Promise<string | null> {
		try {
			// Trimmed here too, not only in `gitExec`: an injected exec is allowed to hand over the
			// newline a real `git` prints.
			const sha = String(await exec(["rev-parse", "--short", "HEAD"], deps.root)).trim();
			return sha || null;
		} catch {
			return null;
		}
	}

	const prepare = async (): Promise<void> => {
		if (prepared) return prepared;
		prepared = (async () => {
			loaded = await head();
		})();
		return prepared;
	};

	return {
		prepare,
		async check(): Promise<BuildEvent | null> {
			// Awaited, not merely started: the factory may not have finished its first read, and a
			// check that ran beside it would read `null` as "not a repo" and go quiet for good.
			await prepare();
			if (loaded === null) return null;
			const next = await head();
			// A changed HEAD is the only reason to ask git a second question: one `rev-parse` per
			// settle, and a diff only when the answer moved.
			if (next === null || next === loaded) return null;
			let files: string[];
			try {
				const out = await exec(["diff", "--name-only", `${loaded}..${next}`], deps.root);
				// Paths one per line; a padded path still counts, and an empty diff is no files at all.
				files = out.split("\n").map((line) => line.trim()).filter(Boolean);
			} catch {
				// An unreadable diff says nothing about the build; stay quiet and ask again later.
				return null;
			}
			const previous = loaded;
			// The baseline moves whether or not the news is worth a line: a docs commit followed by
			// an extension commit is the second diff's business, not the first one's.
			loaded = next;
			if (!touchesBuild(files)) return null;
			return { old: previous, next, files };
		},
	};
}

/** The line a person reads. One build, one line, and it says what to do when it cannot act. */
export function buildLine(change: BuildEvent, reloading: boolean): string {
	const suffix = reloading ? "reloading extensions" : "/reload to load it";
	return `π: new build ${change.old}→${change.next} — extension code changed, ${suffix}`;
}

export interface HookDeps {
	watch: Watch;
	/** Called once per build. Defaults to the context's own notice, which no surface lacks. */
	notify?: (line: string, level: "info" | "warn") => void;
	/** The programmatic reload, or null when the runtime has none. */
	reload?: (() => void) | null;
	log?: (record: { ts: number; old: string; next: string; files: string[] }) => void;
	now?: () => number;
}

/**
 * The `agent_settled` hook body, with every dependency injected so a test drives it without a
 * repo, without `git`, and without a running pi (`discord-notify.ts` does the same).
 */
export function settleHook(deps: HookDeps) {
	return async (event: any, ctx?: any): Promise<string | null> => {
		// An interrupted run is already in front of the person, and the merged build is still there
		// on the next settle: silence now, the same news then.
		if (event?.aborted) return null;
		const change = await deps.watch.check();
		if (!change) return null;
		const reloading = typeof deps.reload === "function";
		const line = buildLine(change, reloading);
		(deps.log ?? (() => {}))({
			ts: (deps.now ?? Date.now)(),
			old: change.old,
			next: change.next,
			files: change.files,
		});
		const notify = deps.notify ?? ((text: string, level: "info" | "warn") => ctx?.ui?.notify?.(text, level));
		notify(line, "info");
		// Reload last: it tears this instance down, so nothing may depend on running after it.
		deps.reload?.();
		return line;
	};
}

export const RELOAD_COMMAND = "reload-on-merge";

export interface ExtensionOptions {
	root?: string;
	exec?: Exec;
	watch?: Watch;
	env?: NodeJS.ProcessEnv;
	reload?: (() => void) | null;
	log?: HookDeps["log"];
}

/**
 * `pi.registerCommand` + `pi.sendUserMessage` are the documented way to reach `ctx.reload()`
 * from `agent_settled`; without both there is no programmatic reload and the line says `/reload`.
 */
export default function (pi: any, options: ExtensionOptions = {}) {
	const env = options.env ?? process.env;
	const watch = options.watch ?? createBuildWatch({ root: options.root ?? repoRoot(), exec: options.exec });
	void watch.prepare();

	let reload = options.reload;
	if (reload === undefined) {
		const programmable =
			typeof pi.registerCommand === "function" && typeof pi.sendUserMessage === "function";
		let handler: (() => void) | null = null;
		if (programmable) {
			pi.registerCommand(RELOAD_COMMAND, {
				description: "Load a merged harness build into this session",
				handler: async (_args: string, ctx: any) => {
					await ctx.reload();
					return;
				},
			});
			handler = () => pi.sendUserMessage(`/${RELOAD_COMMAND}`, { expandPromptTemplates: true });
		}
		reload = handler;
	}

	const log = options.log ?? ((record: any) => appendLog(reloadLogPath(env), record));
	pi.on("agent_settled", settleHook({ watch, reload, log }));
}
