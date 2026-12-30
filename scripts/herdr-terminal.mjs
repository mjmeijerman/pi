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
export const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish", "nu", "pwsh", "powershell", "elvish", "xonsh"]);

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
 * Options that leave a shell at an interactive/login prompt: per shell family, an explicit
 * allowlist of short flags (single letters that may be combined) and safe long options. Unknown
 * options, `--`, positional/script arguments and command options are all refused. PowerShell
 * options are case-insensitive; POSIX shell options are not.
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
	["pwsh", { short: "", long: new Set(["-noexit", "-nologo", "-noprofile", "-login"]), foldCase: true }],
	["powershell", { short: "", long: new Set(["-noexit", "-nologo", "-noprofile", "-login"]), foldCase: true }],
]);

/**
 * A plain interactive shell at its prompt: the shell itself and at most harmless login/interactive
 * flags from its own allowlist. A shell running a script (`bash /tmp/script.sh`, `bash -- -job.sh`)
 * or a command (`bash -c …`, `pwsh -Command …`) is a busy program, not a prompt a resume line may
 * be typed into.
 */
export function isPlainShellArgv(argv) {
	if (!isShellArgv(argv)) return false;
	const spec = SHELL_OPTION_ALLOWLIST.get(programName(argv[0]));
	if (!spec) return false;
	for (let i = 1; i < argv.length; i += 1) {
		const raw = argv[i];
		if (typeof raw !== "string" || raw.length === 0 || raw === "-" || raw === "--") return false;
		const arg = spec.foldCase ? raw.toLowerCase() : raw;
		if (spec.long.has(arg)) continue;
		if (spec.short && /^-[a-z]+$/.test(arg) && [...arg.slice(1)].every((ch) => spec.short.includes(ch))) continue;
		return false;
	}
	return true;
}

/**
 * One word of an argv, as the kernel would name the program: no folder, no `.exe`.
 *
 * Both separators, always, and never `node:path`'s `basename`: that one answers in the *host's*
 * flavour, so on a Linux host `basename("C:\\WINDOWS\\…\\powershell.exe")` is the whole string and
 * a Windows tab classified as POSIX — six green cases on Windows and six red ones in CI
 * (PR #262, job `scripts tests`). The path's own spelling decides, not the host's.
 */
export function programName(word) {
	// Never coerce arbitrary JSON values: an object with `toString: null` throws in String().
	if (typeof word !== "string") return "";
	const name = word.slice(Math.max(word.lastIndexOf("/"), word.lastIndexOf("\\")) + 1);
	return name.toLowerCase().replace(/\.exe$/, "");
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

/** A word as a recovered PowerShell reads it: `'…'`, and a quote inside is `''`. */
export function psQuote(word) {
	return `'${String(word).replace(/'/g, "''")}'`;
}

/** A word as a recovered cmd.exe reads it. */
export function cmdQuote(word) {
	return `"${String(word).replace(/"/g, '""')}"`;
}

/**
 * A word neither shell will take apart: no space, no quote, no `@`, no sigil. Everything else is
 * quoted, which is what makes a `C:\Program Files\…` path and npm's `@earendil-works` folder work.
 */
export function plainWord(word) {
	return /^[A-Za-z0-9_+:,./\\-]+$/.test(String(word));
}

export function psWord(word) {
	return plainWord(word) ? String(word) : psQuote(word);
}

export function cmdWord(word) {
	return plainWord(word) ? String(word) : cmdQuote(word);
}

/**
 * Which shell owns a recovered terminal. herdr hands out `powershell.exe` on Windows, and
 * PowerShell has no `exec`: the POSIX line was typed there every boot and every boot it was a
 * `CommandNotFoundException` in the tab, so the Boss came back as a prompt full of red text
 * (measured 2026-11-24: `hc read t15`, the same four lines, one pair per attempt).
 */
export function shellFamily(argv) {
	const name = programName(argv?.[0]);
	if (name === "powershell" || name === "pwsh") return "powershell";
	if (name === "cmd") return "cmd";
	return "posix";
}

/** Every role bin/pi-bare accepts as an explicit PI_CONTEXT_ROLE/PI_SPACE_ROLE. Anything else is no role. */
export const EXPLICIT_ROLES = new Set(["boss", "overleg", "worker"]);

function explicitRole(role) {
	return typeof role === "string" && EXPLICIT_ROLES.has(role) ? role : "";
}

/**
 * The explicit role environment a restored POSIX tab carries. The role is handed over on the
 * resume line, never inferred later from the tab name or the session file name: bin/pi-bare reads
 * PI_CONTEXT_ROLE/PI_SPACE_ROLE first and validates them fail-closed, and bin/context-settings then
 * gives that role its effective limit. POSIX runs the command through `/usr/bin/env`, which affects
 * that one process and nothing in the recovered shell.
 *
 * PowerShell sets `$env:` on the shell's own process, so `psRoleCall` puts both values back
 * afterwards; cmd.exe has no safe way to prefix one command, so it adds nothing — the existing line
 * and the default role stay as they were (fail-closed, no role escalation) and the caller logs the
 * missing role.
 */
export function roleEnvPrefix(role, family) {
	const value = explicitRole(role);
	if (!value) return "";
	if (family === "posix") return `/usr/bin/env PI_CONTEXT_ROLE=${value} PI_SPACE_ROLE=${value} `;
	return "";
}

/**
 * PowerShell has no `exec` and no `env`: the two role variables are set on the shell itself, so the
 * whole call runs in a scriptblock `& { }` with local variables of its own (never the user's `$r1`
 * or `$r2`) and the environment is put back in `finally` — including the difference between absent
 * and present, and on the failure path too. Both original states are inventoried before any change;
 * the `$piResumeRoleChanged` flag is set only once the preparation is complete and just before the
 * first `$env:` assignment, and `finally` restores only when that phase was reached. A preparation
 * that throws before it leaves the environment untouched and starts nothing. The launcher's real
 * `$LASTEXITCODE` (0 on success, 7 when the launched program fails) is carried out of the
 * scriptblock; a scope-local assignment would be lost, so it is written to `$global:` after the
 * restore. Without a valid role the command is untouched (no env at all).
 */
function psRoleCall(role, command) {
	const value = explicitRole(role);
	if (!value) return command;
	const restoreOne = (variable, saved, flag) =>
		`if ($${flag}) { $env:${variable}=$${saved} } else { Remove-Item Env:${variable} -ErrorAction SilentlyContinue }`;
	return (
		"& { " +
		"$piResumeRoleCtxSet=$false; $piResumeRoleSpaceSet=$false; $piResumeRoleCtx=$null; $piResumeRoleSpace=$null; $piResumeRoleExit=$null; $piResumeRoleChanged=$false; " +
		"try { " +
		"if (Test-Path Env:PI_CONTEXT_ROLE) { $piResumeRoleCtx=$env:PI_CONTEXT_ROLE; $piResumeRoleCtxSet=$true }; " +
		"if (Test-Path Env:PI_SPACE_ROLE) { $piResumeRoleSpace=$env:PI_SPACE_ROLE; $piResumeRoleSpaceSet=$true }; " +
		"$piResumeRoleChanged=$true; " +
		`$env:PI_CONTEXT_ROLE='${value}'; $env:PI_SPACE_ROLE='${value}'; ` +
		`${command}; $piResumeRoleExit=$LASTEXITCODE ` +
		"} finally { " +
		`if ($piResumeRoleChanged) { ${restoreOne("PI_CONTEXT_ROLE", "piResumeRoleCtx", "piResumeRoleCtxSet")}; ${restoreOne("PI_SPACE_ROLE", "piResumeRoleSpace", "piResumeRoleSpaceSet")} }; ` +
		"if ($null -ne $piResumeRoleExit) { $global:LASTEXITCODE=$piResumeRoleExit } " +
		"} }"
	);
}

/**
 * Why a registered role did not fit on the line for this shell family, or "" when it did. cmd.exe
 * has no safe per-command environment, so the role cannot travel; the caller says so out loud
 * instead of dropping it silently.
 */
export function roleNotCarried(role, family) {
	const value = explicitRole(role);
	if (!value) return "";
	if (family === "posix" || family === "powershell") return "";
	return `${family} cannot carry an explicit environment`;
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
 * launchLine(argv, facts) — the line that runs `argv` in the shell this terminal holds, in that
 * shell's own syntax.
 *
 * POSIX gets `exec …`: the shell is replaced, so the tab's program *is* pi and a second paste has
 * nothing to land in. Windows has no `exec`, so there the line runs pi inside the shell (`& …`)
 * and the prompt returns when pi exits — the only thing PowerShell can promise.
 *
 * `argv[0]` is `…/cli.js`, a script and not a program. A POSIX shell runs it through its shebang;
 * PowerShell and cmd would hand it to the file association, which is whatever that machine happens
 * to have, so the interpreter already running this script is named explicitly instead.
 *
 * Two callers ask for this line and ask for it once each: `herdr-resume` types it into a recovered
 * tab, `bin/guard` fills an empty Boss tab with it. One sentence, so the two cannot drift.
 */
export function launchLine(argv, facts, role = "") {
	const family = shellFamily(facts?.foreground?.argv);
	const words = Array.isArray(argv) ? argv.map(String) : [];
	if (family === "posix") return `exec ${roleEnvPrefix(role, "posix")}${words.map(shellQuote).join(" ")}`;
	const program = /\.[cm]?js$/i.test(String(words[0])) ? [process.execPath, ...words] : words;
	if (family === "powershell") return psRoleCall(role, `& ${program.map(psWord).join(" ")}`);
	return program.map(cmdWord).join(" ");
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
 * The platform this one decision is made for, in one place, so both answers can be
 * asked on a host that is only one of them. Not a `PI_*` value: this is a fact about
 * the machine, not a setting to tune.
 */
export const IS_WIN = process.platform === "win32";

/**
 * Did the line we typed start something? A shell that is still the foreground
 * did not run it: a first-run prompt or a stray keystroke can swallow the start
 * of a pasted line, and without this check that failure would be recorded as a
 * restore. The pid cannot answer this — `exec` replaces the shell in place and
 * keeps its pid — so the check is "not a shell, and that process is alive".
 *
 * On Windows that check cannot be trusted alone, so pi announces itself instead.
 * herdr launches a tab as `powershell.exe -NoExit -Command "& '<program>'"`, and
 * hc sometimes keeps answering that launch program as the terminal's `foreground`
 * after the program has replaced the shell — measured 2026-11-24, a bash tab
 * running node answered `foreground {name: "bash.exe", pid: 5940}` from the first
 * poll to the last. A Windows pi is launched as `node …/cli.js`, and neither word
 * is in PI_LAUNCHERS, so a live Boss is recognised by its own report and not by
 * its argv: `status {app: "pi"}` while the foreground says `node.exe`. Without
 * that witness a resumed Windows tab read as "nothing started", and the second
 * attempt was typed into the pi the first attempt had started.
 *
 * That second witness stays Windows-only for an app-only answer: off Windows a
 * bare shell whose status still claims `app: pi` has *not* started — counting it
 * as started would leave the exec line untyped and the tab a plain shell, the
 * exact failure this service exists to end.
 *
 * Off Windows, `exec` through a sandbox wrapper keeps `bash` as the foreground
 * program and keeps the pid: `bash …/pi-sandbox.sh -- pi …` is a live Boss even
 * though `argv[0]` is a shell. That shape is positively proven by the whole
 * foreground argv (the existing `piWitness` foreground branch), not by `status.app`
 * alone, so a bare shell with an unknown or pi app status is still not a start.
 * `onWindows` is a parameter only so both answers can be exercised on one machine
 * (`scripts/tests/herdr-resume-witness.test.mjs`).
 */
export function startedWitness(facts, onWindows = IS_WIN) {
	if (facts?.state !== "live") return false;
	const apps = appStatus(facts);
	if (apps.reason) return false;
	// An app that is neither absent nor a pi launcher contradicts a restored pi.
	const appOk = apps.names.length === 0 || apps.names.every((name) => PI_LAUNCHERS.has(name));
	const foreground = facts?.foreground?.argv;
	const started = appOk && Array.isArray(foreground) && foreground.length > 0 && !isShellArgv(foreground) && programAlive(facts);
	const witness = piWitness(facts);
	if (onWindows) return started || (appOk && witness !== "");
	// Off Windows the app-only witness is not proof; a foreground argv that names pi is.
	return started || (appOk && witness.startsWith("foreground ") && programAlive(facts));
}
