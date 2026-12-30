#!/usr/bin/env node
// herdr-resume: put the pi sessions back after a reboot.
//
// Radar basis: #95 Herdr.
//
// herdr-core survives a core restart and a host shutdown by replacing each lost
// program with a plain shell in the same tab, in the same folder (see
// `hc --skill`, `hc keep`). It never re-runs the program, on purpose. For an
// agent terminal that is the wrong half of the promise: the conversation is on
// disk, the tab is empty.
//
// This script closes that gap and nothing else:
//
//   - the resume entries are written by `agent/extensions/herdr-resume-map.ts`
//     while the pi session runs; one file per hc terminal;
//   - after a reboot this script asks hc for each of those terminals and, when
//     the terminal is a recovered *shell* (foreground is a shell and hc's own
//     `argv` is the replacement shell, not the lost program), types
//     `exec <argv> --session <session-file>` into it.
//
// It touches no terminal that never held pi: an entry only exists because a pi
// session ran there. It never leaves two pi in one tab: a terminal whose
// foreground carries a pi launcher *anywhere* in its argv is skipped — a
// sandboxed Boss reads as `bash …/pi-sandbox.sh -- pi …`, so `argv[0]` alone
// called a live Boss a shell and typed `exec …` into it — and hc's own
// `status.app` is asked as a second witness. That skip and every other action
// are recorded in the entry, so a second run in the same boot is a no-op; a
// line that was typed into something which turned out not to be a shell marks
// the entry for the boot instead of being retried on every pass. It never reads
// or writes terminal output: no screen capture, no pane history, no scrollback.
//
// It also prunes the map instead of walking it forever: an entry whose terminal
// the core has never heard of cannot come back as a shell, so the entry is
// deleted rather than waited on. Entries whose session file is gone go the same
// way. Both would otherwise sit in `hc get` until the per-entry deadline, every
// boot, for the life of the folder (`agent/extensions/herdr-resume-map.ts` only
// ever writes). Pruning is two questions, never one: an empty terminal list is
// not evidence, and a miss the core answers twice is.
//
// Usage: herdr-resume.mjs [--dry-run]
//
// Environment:
//   PI_HERDR_RESUME_DIR        entries folder (default ~/.pi/agent/herdr-resume)
//   PI_HERDR_RESUME_HC         hc binary (default: hc from PATH; a test hook)
//   PI_HERDR_RESUME_WAIT_MS    how long to wait for the core (default 120000)
//   PI_HERDR_RESUME_ENTRY_MS   per-terminal wait for the recovered shell (20000)
//   PI_HERDR_RESUME_START_MS   after a send, how long to wait for it to start (15000)
//   PI_HERDR_RESUME_SPACES     space records folder (default ~/.pi/state/spaces)
//   PI_HERDR_RESUME_PI_BARE    bare Boss wrapper (default ../bin/pi-bare; a test hook)
import { execFileSync } from "node:child_process";
import { accessSync, appendFileSync, constants, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
// The argv judgement and the line it implies are one reading, shared with `bin/guard`: a second
// copy is how two programs start disagreeing about whether a terminal is a shell. See
// `scripts/herdr-terminal.mjs`.
import { appStatus, isPiArgv, isPlainShellArgv, isQuietShell, isShellArgv, piWitness, programAlive, programName, resumeLine, roleEnvPrefix, roleNotCarried, runningProgram, shellFamily, startedWitness, stripSessionArgs } from "./herdr-terminal.mjs";
/**
 * The Boss's model, pinned to its provider before a restored session is started.
 *
 * Radar basis: #29 harness quality evaluation — measured, not felt. An entry written before the
 * provider flag carries `--model openai/gpt-6.3-astra`; with only OpenRouter credentials pi resolved
 * that to `openrouter/openai/gpt-6.3-astra` and billed $26.16. So a restored Boss gets the explicit
 * `--provider openai --model gpt-6.3-astra --thinking medium`, the same flags `bin/space` and
 * `bin/guard` write; every other argv (workers, learners, manual sessions) is returned unchanged, by
 * value, not rewritten in place.
 */
const BOSS_PROVIDER = "openai";
const BOSS_MODEL = "gpt-6.3-astra";
const BOSS_THINKING = "medium";
const THINKING_SUFFIX = /:(off|minimal|low|medium|high|xhigh|max)$/i;

export function resumeArgv(argv) {
	if (!Array.isArray(argv) || argv.length === 0) return argv;
	const words = argv.slice();
	const at = words.findIndex((w) => w === "--model" || (typeof w === "string" && w.startsWith("--model=")));
	if (at < 0) return argv;
	const pair = words[at] === "--model";
	const raw = pair ? (typeof words[at + 1] === "string" ? words[at + 1] : "") : String(words[at]).slice("--model=".length);
	const suffix = /:(off|minimal|low|medium|high|xhigh|max)$/i.exec(raw.trim());
	const id = raw.trim().replace(THINKING_SUFFIX, "").toLowerCase();
	if (id !== BOSS_MODEL && !id.endsWith(`/${BOSS_MODEL}`)) return argv;
	const has = (flag) => words.some((w) => w === flag || (typeof w === "string" && w.startsWith(`${flag}=`)));
	if (pair) words[at + 1] = BOSS_MODEL;
	else words[at] = `--model=${BOSS_MODEL}`;
	if (!has("--provider")) words.splice(at, 0, "--provider", BOSS_PROVIDER);
	if (!has("--thinking")) words.push("--thinking", suffix ? suffix[1].toLowerCase() : BOSS_THINKING);
	return words;
}

export { resumeLine, roleEnvPrefix, roleNotCarried, shellFamily, startedWitness, stripSessionArgs };

const env = process.env;
const home = env.HOME ?? "";
const dir = env.PI_HERDR_RESUME_DIR || join(home, ".pi", "agent", "herdr-resume");
// The entries and the log share one folder: the extension writes `<id>.json`
// next to it, under the same PI_HERDR_RESUME_DIR.
const entriesDir = dir;
const logFile = join(dir, "restore.log");
const hcBin = env.PI_HERDR_RESUME_HC || "hc";
const waitMs = Number(env.PI_HERDR_RESUME_WAIT_MS || "120000");
const entryMs = Number(env.PI_HERDR_RESUME_ENTRY_MS || "20000");
const startMs = Number(env.PI_HERDR_RESUME_START_MS || "15000");
const spacesDir = env.PI_HERDR_RESUME_SPACES || join(home, ".pi", "state", "spaces");
const piBare = env.PI_HERDR_RESUME_PI_BARE || fileURLToPath(new URL("../bin/pi-bare", import.meta.url));
const dryRun = process.argv.includes("--dry-run");
const ROLE_WRAPPERS = new Set(["pi-bare", "pi-sandboxed", "pi-nonet", "pisandbox", "pi-sandbox.sh"]);

/** One line per decision: journal for the person, file for the next reader. */
function log(message) {
	const line = `${new Date().toISOString()} ${message}`;
	console.log(line);
	try {
		mkdirSync(dir, { recursive: true });
		appendFileSync(logFile, `${line}\n`);
	} catch {
		// A log that cannot be written is not a reason to skip a restore.
	}
}

function hc(args) {
	try {
		const out = execFileSync(hcBin, args, {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
			maxBuffer: 8 * 1024 * 1024,
		});
		return { ok: true, out };
	} catch (error) {
		return { ok: false, out: String(error?.stdout ?? ""), error: String(error?.stderr ?? error?.message ?? error) };
	}
}

function hcJson(args) {
	const result = hc(args);
	if (!result.ok) return null;
	try {
		return JSON.parse(result.out);
	} catch {
		return null;
	}
}

function runnable(path) {
	try {
		accessSync(path, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

function sleep(ms) {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Every terminal address the core knows, asked once before the walk.
 *
 * `--all` on purpose: a finished terminal is a terminal hc knows, and its entry
 * may still name a session worth keeping. Only a terminal hc has never heard of
 * is dead, and asking `hc get` about it answers `not_found` until the per-entry
 * deadline runs out — the wait that made the unit time out.
 *
 * `null` means the question failed: that is never a reason to delete an entry.
 */
function knownTerminals() {
	const list = hcJson(["ls", "--json", "--all"]);
	if (!list || !Array.isArray(list.terminals)) return null;
	const known = new Set();
	for (const terminal of list.terminals) {
		if (typeof terminal?.address === "string") known.add(terminal.address);
	}
	return known;
}

/** The core that hosts the terminals starts with the window; wait for it once. */
function waitForCore() {
	const deadline = Date.now() + waitMs;
	for (;;) {
		if (hcJson(["server", "status"]) !== null) return true;
		if (Date.now() >= deadline) return false;
		sleep(1000);
	}
}

/**
 * The recovered shell appears a moment after the core answers (`hc keep` has a
 * short grace delay), so ask again instead of concluding too early.
 *
 * A terminal that has only just come back is reported `state: "live"` *before*
 * the recovered shell has replaced the lost program, and then its foreground
 * carries no `argv` (often no `pid` either). That is "not attached yet", not
 * "busy": the answer here is to wait, exactly as one waits for a foreground that
 * is not a shell yet. Only two things answer straight away — the terminal is no
 * longer live, or a real program that is not a shell is running in it.
 */
function waitForTerminal(terminal, deadline) {
	let facts = null;
	for (;;) {
		const next = hcJson(["get", terminal, "--json"]);
		if (next) {
			facts = next;
			if (facts.state !== "live") return facts;
			// Validate app fields before any conversion or shell judgement; main logs the skip.
			if (appStatus(facts).reason) return facts;
			// A wrapped pi (`bash …/pi-sandbox.sh -- pi …`) reads as a shell by `argv[0]` and is
			// a live Boss: returning here is what let a resume line be typed into one.
			if (isQuietShell(facts)) return facts;
			if (runningProgram(facts)) return facts;
		}
		if (Date.now() >= deadline) return facts;
		sleep(500);
	}
}

function waitForStart(terminal, deadline) {
	for (;;) {
		const facts = hcJson(["get", terminal, "--json"]);
		if (facts && facts.state === "live" && startedWitness(facts)) return facts;
		if (Date.now() >= deadline) return null;
		sleep(500);
	}
}

/**
 * Is a retry safe? Only a freshly read, live, demonstrably available ordinary
 * shell with no Pi signal may receive the line a second time. Returns the reason
 * it is not safe, or "" when it is.
 */
function retryBlocker(facts) {
	if (!facts) return "the terminal did not answer";
	if (facts.state !== "live") return `the terminal is ${facts.state ?? "unknown"}`;
	const apps = appStatus(facts);
	if (apps.reason) return apps.reason;
	const busy = piWitness(facts);
	if (busy) return `busy (${busy})`;
	if (isPiArgv(facts.argv)) return `busy (facts argv ${(facts.argv ?? []).join(" ")})`;
	if (apps.names.length > 0 && !apps.names.every((name) => isShellArgv([name]))) return `unknown app status (app ${apps.names.join(" vs ")})`;
	const foreground = facts.foreground;
	if (!Array.isArray(foreground?.argv) || foreground.argv.length === 0) return "no foreground program";
	if (!isPlainShellArgv(foreground.argv)) return `busy (${foreground.argv.join(" ")})`;
	if (!isShellArgv(facts.argv)) return `hc holds ${(facts.argv ?? []).join(" ") || "no argv"}, not a recovered shell`;
	if (!isPlainShellArgv(facts.argv)) return `hc holds ${facts.argv.join(" ")}, not an ordinary shell`;
	if (typeof foreground.pid !== "number") return "the foreground has no pid";
	if (!programAlive(facts)) return "the foreground pid is gone";
	return "";
}

/** The kernel's boot id: a service rerun in the same boot must not type twice. */
function bootId() {
	try {
		return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
	} catch {
		return "";
	}
}

function readEntries() {
	if (!existsSync(entriesDir)) return [];
	return readdirSync(entriesDir)
		.filter((name) => name.endsWith(".json"))
		.sort()
		.map((name) => {
			const path = join(entriesDir, name);
			try {
				return { path, entry: JSON.parse(readFileSync(path, "utf8")) };
			} catch (error) {
				log(`skip ${name}: unreadable entry (${error?.message ?? error})`);
				return null;
			}
		})
		.filter(Boolean);
}

/** The space records: a role tab is identified by its labels and its space record. */
function readSpaceRecords() {
	if (!existsSync(spacesDir)) return [];
	const out = [];
	for (const name of readdirSync(spacesDir).sort()) {
		const file = join(spacesDir, name, "space.json");
		if (!existsSync(file)) continue;
		try {
			const record = JSON.parse(readFileSync(file, "utf8"));
			if (record && typeof record === "object") out.push(record);
		} catch {
			// An unreadable space record is not a restore decision.
		}
	}
	return out;
}

/** A usable space, tab or terminal identifier: present, a string, and not only whitespace. */
function identifier(value) {
	return typeof value === "string" && value.trim() !== "" ? value : "";
}

function entrySpace(entry) {
	// The primary `space` and `tab` fields are the required identity. Labels are never an identity
	// source: a missing or whitespace-only primary value must not be repaired by a leftover
	// `herdr.space`/`herdr.tab` label, because that would make an incomplete registration look valid.
	const space = identifier(entry?.space);
	const tab = identifier(entry?.tab);
	return { space, tab };
}

/**
 * The role of a resume entry, read from ONE space record's registration only — `overleg_tab` /
 * `overleg_terminals` for Overleg, `boss_claim.tab` / `uberboss_tab` / `terminals` for Werk-Boss.
 *
 * The entry's own primary `space` and `tab` fields select the record; the `where` label, other
 * labels (`herdr.space`/`herdr.tab`), a tab name and a terminal id are never used to pick a space
 * or a record, and a missing or whitespace-only primary id is not repaired by a label. An entry
 * without a usable space id is a manual session and gets no role. A space id with no record, with
 * more than one record (the order in the folder must never decide a role), or with a record
 * registering it as both Boss and Overleg gives no role at all and a message — never silently
 * `overleg` or `worker`. Whitespace-only identifiers are not evidence.
 */
export function roleForEntry(entry, records) {
	const { space, tab } = entrySpace(entry);
	const terminal = identifier(entry?.terminal);
	if (!space) return { role: "", problem: "no space id", record: null };
	const matches = records.filter((record) => record.id === space);
	if (matches.length === 0) return { role: "", problem: `no space record with id ${space}`, record: null };
	if (matches.length > 1) return { role: "", problem: `more than one space record with id ${space}`, record: null };
	const record = matches[0];
	const overleg =
		(Array.isArray(record.overleg_terminals) && terminal !== "" && record.overleg_terminals.includes(terminal)) ||
		(typeof record.overleg_tab === "string" && tab !== "" && record.overleg_tab === tab);
	const boss =
		(Array.isArray(record.terminals) && terminal !== "" && record.terminals.includes(terminal)) ||
		(tab !== "" && record.boss_claim && typeof record.boss_claim.tab === "string" && record.boss_claim.tab === tab) ||
		(tab !== "" && typeof record.uberboss_tab === "string" && record.uberboss_tab === tab);
	if (overleg && boss) return { role: "", problem: "registered as both Boss and Overleg", record: null };
	if (overleg) return { role: "overleg", problem: "", record };
	if (boss) return { role: "boss", problem: "", record };
	if (!tab) return { role: "", problem: "no tab id", record };
	return { role: "", problem: "not registered", record };
}

function roleRecordArgv(record, role) {
	if (!record) return [];
	const direct = role === "overleg" ? record.overleg_argv : record.boss_argv;
	if (Array.isArray(direct) && direct.length > 0) return direct;
	const wanted = String(role === "overleg" ? (record.overleg ?? "Overleg") : (record.boss ?? "Boss")).toLowerCase();
	if (Array.isArray(record.tabs)) {
		const tab = record.tabs.find((item) => item && typeof item.name === "string" && item.name.toLowerCase() === wanted);
		if (tab && Array.isArray(tab.argv) && tab.argv.length > 0) return tab.argv;
	}
	return [];
}

function piArgsOf(argv) {
	const words = stripSessionArgs(argv);
	if (words.length === 0) return [];
	const name = programName(words[0]);
	if (name === "node" && words.length > 2 && /\.[cm]?js$/i.test(String(words[1]))) return words.slice(2);
	if (name === "cli.js" || name === "pi" || ROLE_WRAPPERS.has(name)) return words.slice(1);
	return words;
}

/** A Boss/Overleg tab never restores as plain pi: the record's wrapper, or bin/pi-bare, wins. */
/**
 * Would the restored line let bin/pi-bare claim Overleg from the session file name? bin/pi-bare
 * derives `overleg` from an argv naming `overleg.jsonl` when no explicit role is present. Without a
 * registered role that inference must never decide the role, so such an entry is skipped.
 */
function wouldInferOverleg(entry) {
	if (entry.role) return false;
	const argv = Array.isArray(entry.argv) ? entry.argv : [];
	if (programName(String(argv[0] ?? "")) !== "pi-bare") return false;
	const words = [...stripSessionArgs(argv), entry.session_path].map((word) => String(word ?? ""));
	return words.some((word) => word.endsWith("overleg.jsonl") || word.includes("overleg.jsonl="));
}

/**
 * A Boss/Overleg tab never restores as plain pi: the record's wrapper, or bin/pi-bare, wins, and the
 * registered role travels with the entry so the resume line can hand it over explicitly. Without an
 * unambiguous registration the entry is returned as it was, minus any stale role.
 */
export function resolveRoleEntry(entry, records = readSpaceRecords()) {
	const { role, problem, record } = roleForEntry(entry, records);
	const resolved = { ...entry };
	if (problem) resolved.role_problem = problem;
	else delete resolved.role_problem;
	if (!role) {
		delete resolved.role;
		return resolved;
	}
	resolved.role = role;
	const fromRecord = roleRecordArgv(record, role);
	const wrapped = fromRecord.length > 0 && ROLE_WRAPPERS.has(programName(fromRecord[0]));
	const argv = fromRecord.length > 0 ? (wrapped ? stripSessionArgs(fromRecord) : [piBare, ...piArgsOf(fromRecord)]) : [piBare, ...piArgsOf(entry.argv)];
	return { ...resolved, argv, mode: "bare", wrapper: argv[0] };
}

/**
 * A dead entry is deleted, not skipped once per boot forever: nothing else ever
 * removes one, so the folder would grow by one file per hc terminal, always.
 */
function forget(path, message) {
	if (dryRun) {
		log(`would delete ${message}`);
		return;
	}
	try {
		unlinkSync(path);
		log(`deleted ${message}`);
	} catch (error) {
		log(`failed to delete ${message}: ${error?.message ?? error}`);
	}
}

function markRestored(path, entry, bootId) {
	const next = { ...entry, restored_at: new Date().toISOString(), restored_boot_id: bootId };
	const temp = `${path}.${process.pid}.tmp`;
	writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`);
	renameSync(temp, path);
}

/**
 * A paste that landed in something which was not a shell. Not `restored_at` (nothing was restored)
 * and not left unmarked either: the entry would be typed into the same live program on every
 * guard pass. The mark is per boot, so the next boot tries again.
 */
function markAttempted(path, entry, bootId) {
	const next = { ...entry, attempted_at: new Date().toISOString(), attempted_boot_id: bootId };
	const temp = `${path}.${process.pid}.tmp`;
	writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`);
	renameSync(temp, path);
}

function main() {
	const entries = readEntries();
	if (entries.length === 0) {
		log(`nothing to restore: no entries in ${entriesDir}`);
		return 0;
	}
	const boot = bootId();
	const records = readSpaceRecords();

	if (!waitForCore()) {
		log(`skip all: hc did not answer within ${waitMs} ms (${hcBin} server status)`);
		return 0;
	}

	// One question for every entry, instead of one per entry: a terminal the
	// core does not know is not a wait, it is a deletion.
	const known = knownTerminals();
	if (known === null) log(`skip pruning: ${hcBin} ls did not answer with a terminal list`);
	else if (known.size === 0) log(`keep every entry: ${hcBin} ls answered with an empty terminal list, which is not evidence that a terminal is gone`);

	// A miss is not a deletion on one read: on 2026-11-26 one `hc ls` answered an empty list while
	// four Bosses were live, and every entry in the folder was deleted in one pass. So a terminal
	// the first list does not know is asked about again, and only a second non-empty list that also
	// lacks it is the core agreeing it is gone. `undefined` is "not asked yet", `null` is "no usable
	// second answer" — asked at most once, only when an entry is actually missing.
	let reread;
	const goneFromCore = (terminal) => {
		if (known === null || known.size === 0) return false;
		if (known.has(terminal)) return false;
		if (reread === undefined) {
			const again = knownTerminals();
			reread = again !== null && again.size > 0 ? again : null;
			if (reread === null) log(`keep every entry: the second ${hcBin} ls did not answer with a non-empty terminal list`);
		}
		return reread !== null && !reread.has(terminal);
	};

	let restored = 0;
	let pruned = 0;
	for (const { path, entry } of entries) {
		const terminal = typeof entry.terminal === "string" ? entry.terminal : "";
		if (!terminal) {
			log("skip ?: entry has no terminal id");
			continue;
		}
		const where = `terminal ${terminal}${entry.tab ? ` (${entry.tab})` : ""}`;

		if (typeof entry.session_path !== "string" || !existsSync(entry.session_path)) {
			forget(path, `${where}: session file is gone (${entry.session_path ?? "unset"})`);
			pruned += 1;
			continue;
		}
		if (goneFromCore(terminal)) {
			forget(path, `${where}: hc does not know this terminal`);
			pruned += 1;
			continue;
		}
		const effective = resolveRoleEntry(entry, records);
		if (effective.role_problem) log(`no role for ${where}: ${effective.role_problem}`);
		if (!effective.role && wouldInferOverleg(effective)) {
			// Without a registered role, a line that goes through bin/pi-bare must never let the
			// session file name claim the protected Overleg role: the tab is left alone this boot.
			log(`skip ${where}: no registered role${effective.role_problem ? ` (${effective.role_problem})` : ""} and the session file name would still claim overleg`);
			continue;
		}
		if (!Array.isArray(effective.argv) || effective.argv.length === 0) {
			log(`skip ${where}: entry has no launch argv (mode ${effective.mode ?? "unknown"})`);
			continue;
		}
		if (!runnable(String(effective.argv[0]))) {
			log(`skip ${where}: not executable: ${effective.argv[0]}`);
			continue;
		}
		if (boot && entry.restored_boot_id === boot) {
			log(`skip ${where}: already restored in this boot at ${entry.restored_at}`);
			continue;
		}
		if (boot && entry.attempted_boot_id === boot) {
			log(`skip ${where}: typed into a program that was not a shell earlier in this boot at ${entry.attempted_at}`);
			continue;
		}

		const facts = waitForTerminal(terminal, Date.now() + entryMs);
		if (!facts) {
			// Only reachable when the terminal list could not be read and the core
			// still refuses this one: keep the entry, one boot of waiting is cheaper
			// than a deletion the core never agreed to.
			log(`skip ${where}: hc does not know this terminal`);
			continue;
		}
		if (facts.state !== "live") {
			log(`skip ${where}: terminal is ${facts.state}`);
			continue;
		}
		const apps = appStatus(facts);
		if (apps.reason) {
			// Invalid or contradictory app fields are not evidence of a quiet shell.
			log(`skip ${where}: unknown app status (${apps.reason})`);
			continue;
		}
		const busy = piWitness(facts);
		if (busy) {
			// A live pi, whoever wraps it: one paste into a person's Boss is the bug.
			log(`skip ${where}: terminal is busy (${busy})`);
			continue;
		}
		if (!isShellArgv(facts.foreground?.argv)) {
			if (!Array.isArray(facts.foreground?.argv) || facts.foreground.argv.length === 0) {
				// The deadline passed and still nothing is attached: hc says `live`
				// but the recovered shell never showed up. This is not a busy
				// terminal — typing into it would land in no program at all.
				log(`skip ${where}: terminal never became a shell within ${entryMs} ms (foreground has no program)`);
				continue;
			}
			// Something is running there — a person, or pi itself. Never a second pi.
			const running = facts.foreground.argv.join(" ");
			log(`skip ${where}: terminal is busy (${running})`);
			continue;
		}
		if (!isShellArgv(facts.argv)) {
			// hc still holds the launch command: the program exited on its own,
			// nobody lost it. Resuming would overrule the person quitting pi.
			log(`skip ${where}: hc still holds the launch argv (${(facts.argv ?? []).join(" ")}), not a recovered shell`);
			continue;
		}
		if (apps.names.length > 0 && !apps.names.every((name) => isShellArgv([name]))) {
			// A shell foreground with an app that is neither a shell nor pi is contradictory:
			// not a demonstrably ordinary shell, so nothing is typed into it.
			log(`skip ${where}: unknown app status (app ${apps.names.join(" vs ")})`);
			continue;
		}
		const line = resumeLine({ ...effective, argv: resumeArgv(effective.argv) }, facts, effective.role);
		const missingRole = roleNotCarried(effective.role, shellFamily(facts.foreground?.argv));
		if (missingRole) {
			// cmd.exe cannot carry an explicit environment on one command: the line stays as it was
			// and the missing role is said out loud instead of silently dropped.
			log(`role ${effective.role} not passed for ${where}: ${missingRole}`);
		}
		if (dryRun) {
			log(`would send ${where}: ${line}`);
			continue;
		}
		let started = false;
		let attempts = 0;
		let blocker = "";
		for (let attempt = 1; attempt <= 2 && !started; attempt += 1) {
			if (attempt > 1) {
				// Re-check before every retry: the terminal may have become a live pi,
				// another app, a dead pid, a running script or gone altogether since
				// the first send. Log the retry only once that check passed.
				blocker = retryBlocker(hcJson(["get", terminal, "--json"]));
				if (blocker) {
					log(`no retry ${where}: ${blocker}`);
					break;
				}
				log(`retry ${where}: the line was typed but nothing started`);
			}
			attempts += 1;
			const send = hc(["send", terminal, line]);
			if (!send.ok) {
				log(`failed ${where}: hc send exited non-zero (${send.error.trim() || "no stderr"})`);
				break;
			}
			started = waitForStart(terminal, Date.now() + startMs) !== null;
		}
		if (!started) {
			const after = hcJson(["get", terminal, "--json"]);
			const afterApps = after ? appStatus(after) : null;
			if (afterApps?.reason) {
				// Validate app fields before isQuietShell/piWitness so an invalid JSON value
				// is neither a quiet shell nor a crash after a blocked retry.
				log(`failed ${where}: unknown app status (${afterApps.reason}), entry left unmarked`);
				continue;
			}
			if (after && !isQuietShell(after)) {
				// The line went into something that was not a shell — a live program that
				// ignores pasted text. Marked for this boot, never retried on every pass.
				log(`failed ${where}: the line was typed into something that is not a shell (${piWitness(after) || (after.foreground?.argv ?? []).join(" ")}), marked for this boot`);
				markAttempted(path, effective, boot);
				continue;
			}
			if (attempts >= 2) log(`failed ${where}: nothing started after two attempts, entry left unmarked`);
			else log(`failed ${where}: nothing started after ${attempts} attempt${attempts === 1 ? "" : "s"}${blocker ? ` (no retry: ${blocker})` : ""}, entry left unmarked`);
			continue;
		}
		markRestored(path, effective, boot);
		restored += 1;
		log(`restored ${where}: ${line}`);
	}

	if (restored === 0 && pruned === 0 && !dryRun) log("nothing restored: every entry was skipped");
	return 0;
}

/** Is this module the program that was started? Importing it (tests, a reader) restores nothing. */
function isEntryPoint() {
	const arg = process.argv[1];
	if (!arg) return false;
	try {
		return realpathSync(arg) === realpathSync(fileURLToPath(import.meta.url));
	} catch {
		return false;
	}
}

if (isEntryPoint()) process.exitCode = main();
