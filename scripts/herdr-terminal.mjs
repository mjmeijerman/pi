// herdr-terminal: what a terminal's foreground argv means, in one place.
//
// Two programs ask the same question — `scripts/herdr-resume.mjs` before it types a line into a
// recovered tab, and `bin/guard` before it decides what an empty Boss tab is — and a second reading
// of one argv is how two answers start disagreeing. So the reading lives here and both import it:
// a shell is a shell, a pi launcher anywhere in the argv is a live Boss, and `hc`'s own `status.app`
// is the second witness when the first one lies.
//
// Nothing in this file runs, reads a terminal or touches a file: it is a judgement about facts
// `hc get <terminal> --json` returned, and the line that follows from them.
import { existsSync } from "node:fs";

/** Every word that is a plain shell at a prompt. Mirrors `isShellArgv` in agent/extensions/herdr-resume-map.ts. */
export const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish", "nu", "elvish", "xonsh"]);

/**
 * Every word that means a pi session is the thing in the terminal: the bare launcher, the
 * sandbox wrappers `install.sh` puts on PATH, and `sandbox/pi-sandbox.sh` by name. A sandboxed
 * Boss is started as `bash ~/.pi/sandbox/pi-sandbox.sh -- pi --session …`, so `argv[0]` says
 * `bash` and only the *whole* argv says `pi` — that is how `exec …` was typed into a live Boss.
 */
export const PI_LAUNCHERS = new Set(["pi", "pi-bare", "pi-sandboxed", "pisandbox", "pi-sandbox.sh"]);

export function isShellArgv(argv) {
	if (!Array.isArray(argv) || argv.length === 0) return false;
	return SHELLS.has(programName(argv[0]));
}

/**
 * Options that leave a shell at an interactive/login prompt: per shell, an explicit allowlist of
 * short flags (single letters that may be combined) and safe long options. Unknown options, `--`,
 * positional/script arguments and command options are all refused; POSIX shell options are
 * case-sensitive.
 */
const SHELL_OPTION_ALLOWLIST = new Map([
	["sh", { short: "il", long: new Set(["--login"]) }],
	["bash", { short: "il", long: new Set(["--login", "--interactive"]) }],
	["zsh", { short: "il", long: new Set(["--login", "--interactive"]) }],
	["dash", { short: "il", long: new Set(["--login"]) }],
	["ksh", { short: "il", long: new Set(["--login", "--interactive"]) }],
	["fish", { short: "il", long: new Set(["--login", "--interactive"]) }],
	["nu", { short: "il", long: new Set(["--login", "--interactive"]) }],
	["elvish", { short: "i", long: new Set(["--interactive"]) }],
	["xonsh", { short: "il", long: new Set(["--login", "--interactive"]) }],
]);

/**
 * A plain interactive shell at its prompt: the shell itself and at most harmless login/interactive
 * flags from its own allowlist. A shell running a script (`bash /tmp/script.sh`, `bash -- -job.sh`)
 * or a command (`bash -c …`) is a busy program, not a prompt a resume line may be typed into.
 */
export function isPlainShellArgv(argv) {
	if (!isShellArgv(argv)) return false;
	const spec = SHELL_OPTION_ALLOWLIST.get(programName(argv[0]));
	if (!spec) return false;
	for (let i = 1; i < argv.length; i += 1) {
		const raw = argv[i];
		if (typeof raw !== "string" || raw.length === 0 || raw === "-" || raw === "--") return false;
		if (spec.long.has(raw)) continue;
		if (spec.short && /^-[a-z]+$/.test(raw) && [...raw.slice(1)].every((ch) => spec.short.includes(ch))) continue;
		return false;
	}
	return true;
}

/**
 * One word of an argv, as the kernel would name the program: no folder.
 *
 * Never `node:path`'s `basename`: that one answers in the *host's* flavour, and the reading must
 * not depend on the host that runs a test.
 */
export function programName(word) {
	// Never coerce arbitrary JSON values: an object with `toString: null` throws in String().
	if (typeof word !== "string") return "";
	const name = word.slice(word.lastIndexOf("/") + 1);
	return name.toLowerCase();
}

/**
 * Does any word of this argv name a pi launcher? The whole argv, not `argv[0]`: a sandboxed Boss
 * reads as `["bash", "…/pi-sandbox.sh", "--", "pi", "--session", …]`, and `argv[0]` alone
 * called that a plain shell.
 */
export function isPiArgv(argv) {
	return Array.isArray(argv) && argv.some((word) => PI_LAUNCHERS.has(programName(word)));
}

/**
 * The reason a terminal is busy because pi is in it, or `""`. Two witnesses, because either one
 * alone was fooled: the whole foreground argv (a wrapper in front of pi), and hc's own `status.app`
 * — a live Boss answered `status {app: "pi"}` while its `foreground.argv[0]` was `bash`.
 */
export function piWitness(facts) {
	const foreground = facts?.foreground?.argv;
	if (isPiArgv(foreground)) return `foreground ${foreground.filter((word) => typeof word === "string").join(" ")}`;
	const apps = appStatus(facts);
	if (apps.reason) return apps.reason;
	const app = apps.names.find((name) => PI_LAUNCHERS.has(name)) ?? "";
	if (app) return `app ${app}`;
	return "";
}

/**
 * Validate both app fields hc may answer (`status.app` and the older top-level `app`) separately.
 * Returns the distinct names and, for an invalid or contradictory pair, the reason it cannot be
 * trusted. An absent optional field is fine; a present `null`, `""`, whitespace, object, empty
 * name, or `status.app: "bash"` with `app: "pi"` is not.
 */
export function appStatus(facts) {
	const names = [];
	const values = [];
	const status = facts && typeof facts === "object" && !Array.isArray(facts) ? facts.status : undefined;
	if (status && typeof status === "object" && !Array.isArray(status) && Object.prototype.hasOwnProperty.call(status, "app")) {
		values.push(status.app);
	}
	if (facts && typeof facts === "object" && !Array.isArray(facts) && Object.prototype.hasOwnProperty.call(facts, "app")) {
		values.push(facts.app);
	}
	for (const raw of values) {
		if (typeof raw !== "string" || raw.trim() === "") return { names: [], reason: "invalid app status" };
		const name = programName(raw);
		if (!name) return { names: [], reason: "invalid app status" };
		if (!names.includes(name)) names.push(name);
	}
	if (names.length > 1) return { names: [], reason: `conflicting app status (${names.join(" vs ")})` };
	return { names, reason: "" };
}

/** A plain shell at a prompt: recovery's outcome, and the only thing safe to type into. */
export function isQuietShell(facts) {
	if (appStatus(facts).reason) return false;
	return isShellArgv(facts?.foreground?.argv) && piWitness(facts) === "";
}

/** A word as the recovered shell should read it. */
export function shellQuote(word) {
	if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(word)) return word;
	return `'${String(word).replace(/'/g, `'\\''`)}'`;
}

/** Every role bin/pi-bare accepts as an explicit PI_CONTEXT_ROLE/PI_SPACE_ROLE. Anything else is no role. */
export const EXPLICIT_ROLES = new Set(["boss", "overleg", "worker"]);

function explicitRole(role) {
	return typeof role === "string" && EXPLICIT_ROLES.has(role) ? role : "";
}

/**
 * The explicit role environment a restored tab carries. The role is handed over on the resume line,
 * never inferred later from the tab name or the session file name: bin/pi-bare reads
 * PI_CONTEXT_ROLE/PI_SPACE_ROLE first and validates them fail-closed, and bin/context-settings then
 * gives that role its effective limit. `/usr/bin/env` affects that one process and nothing in the
 * recovered shell.
 */
export function roleEnvPrefix(role) {
	const value = explicitRole(role);
	if (!value) return "";
	return `/usr/bin/env PI_CONTEXT_ROLE=${value} PI_SPACE_ROLE=${value} `;
}

/**
 * The session selection of an argv without any `--session`/`--session-id`/`--fork`/`-c`/
 * `--continue`/`-r`/`--resume` words: the one session a resume line names is `entry.session_path`.
 */
export function stripSessionArgs(argv) {
	const out = [];
	const words = Array.isArray(argv) ? argv : [];
	for (let index = 0; index < words.length; index += 1) {
		const arg = String(words[index]);
		if (arg === "--session" || arg === "--session-id" || arg === "--fork") {
			index += 1;
			continue;
		}
		if (/^--(session|session-id|fork)=/.test(arg)) continue;
		if (arg === "-c" || arg === "--continue" || arg === "-r" || arg === "--resume") continue;
		out.push(words[index]);
	}
	return out;
}

/**
 * launchLine(argv, facts) — the line that runs `argv` in the shell this terminal holds.
 *
 * Linux gets `exec …`: the shell is replaced, so the tab's program *is* pi and a second paste has
 * nothing to land in. A `.js` argv[0] runs through the kernel's shebang handling like any other
 * executable.
 *
 * Two callers ask for this line and ask for it once each: `herdr-resume` types it into a recovered
 * tab, `bin/guard` fills an empty Boss tab with it. One sentence, so the two cannot drift.
 */
export function launchLine(argv, facts, role = "") {
	const words = Array.isArray(argv) ? argv.map(String) : [];
	return `exec ${roleEnvPrefix(role)}${words.map(shellQuote).join(" ")}`;
}

/**
 * resumeLine(entry, facts, role) — `launchLine` for a resume entry: the entry's argv, with its
 * session selection normalised away, plus exactly one `--session`, in the recovered shell's syntax,
 * with the entry's registered role when it has one.
 */
export function resumeLine(entry, facts, role = entry?.role) {
	const words = stripSessionArgs(Array.isArray(entry?.argv) ? entry.argv : []);
	return launchLine([...words, "--session", entry?.session_path], facts, role);
}

/**
 * Is the foreground program still there? A reboot leaves hc reporting the dead
 * program for a moment after the terminal is live again; without this check that
 * stale pid reads as "busy" and the restore is skipped.
 */
export function programAlive(facts) {
	const pid = facts?.foreground?.pid;
	if (typeof pid !== "number") return true;
	if (!existsSync("/proc/self")) return true;
	return existsSync(`/proc/${pid}`);
}

/**
 * Is a real program in the foreground, alive enough to keep us out? A foreground
 * with no `argv` or no `pid` is a terminal that has not attached yet: nothing to
 * measure, so nothing to conclude.
 */
export function runningProgram(facts) {
	const foreground = facts?.foreground;
	if (!Array.isArray(foreground?.argv) || foreground.argv.length === 0) return false;
	if (typeof foreground.pid !== "number") return false;
	return programAlive(facts);
}

/**
 * Did the line we typed start something? A shell that is still the foreground
 * did not run it: a first-run prompt or a stray keystroke can swallow the start
 * of a pasted line, and without this check that failure would be recorded as a
 * restore. The pid cannot answer this — `exec` replaces the shell in place and
 * keeps its pid — so the check is "not a shell, and that process is alive".
 *
 * An app-only answer (`status {app: "pi"}` over a bare shell) is not proof: counting
 * it as started would leave the exec line untyped and the tab a plain shell. `exec`
 * through a sandbox wrapper keeps `bash` as the foreground program and keeps the pid:
 * `bash …/pi-sandbox.sh -- pi …` is a live Boss even though `argv[0]` is a shell, and
 * that shape is positively proven by the whole foreground argv. A bare shell with an
 * unknown or pi app status is still not a start.
 */
export function startedWitness(facts) {
	if (facts?.state !== "live") return false;
	const apps = appStatus(facts);
	if (apps.reason) return false;
	// An app that is neither absent nor a pi launcher contradicts a restored pi.
	const appOk = apps.names.length === 0 || apps.names.every((name) => PI_LAUNCHERS.has(name));
	const foreground = facts?.foreground?.argv;
	const started = appOk && Array.isArray(foreground) && foreground.length > 0 && !isShellArgv(foreground) && programAlive(facts);
	const witness = piWitness(facts);
	return started || (appOk && witness.startsWith("foreground ") && programAlive(facts));
}
