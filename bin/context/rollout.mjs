#!/usr/bin/env node
/**
 * context-rollout — offline, fail-closed rollout controller for the 120k / 40k / 32k
 * compaction thresholds (requirement 30 of specs/areas/context-budget.md, after requirement 29).
 *
 * Radar Vol. 35 blip 29 (Harness quality evaluation, Assess): a threshold that is only argued
 * in prose is not evaluated or controlled. This tool reads the real verdict of the existing
 * paired benchmark (`bin/context-audit compare --json`) and selects a threshold for ONE named,
 * explicitly opted-in trial profile, kept in an explicit isolated state file.
 *
 * Rules it enforces:
 *   - 120k is the default. 40k is selected only on real (not simulated), comparable, complete
 *     `context-compare` evidence with no regression at 40k; 32k only after 40k was already
 *     selected and validated by such evidence and a later real comparison shows 32k clean too.
 *   - A bad 32k trial (a real comparison where 32k regressed) or an explicit rollback falls
 *     back automatically to the last validated 40k, else to 120k.
 *   - Missing, corrupt, incomparable or simulated evidence NEVER downgrades the threshold and
 *     never changes the state file: the run fails closed or is ignored with exit 1/2.
 *   - State lives ONLY in the file named by --state. It never reads or writes Pi settings,
 *     sessions, memory, credentials or live activation, spawns no model, opens no socket and
 *     uses no clock: the same inputs print the same bytes. Selecting a threshold here activates
 *     nothing; it records a decision for a trial profile.
 *
 * Usage:
 *   bin/context-audit rollout [--json] [--help] <command> [flags]
 *
 * Commands:
 *   init     --state <file> --profile <name> --opt-in
 *   status   --state <file>
 *   apply    --state <file> --compare <benchmark.json>
 *   rollback --state <file>
 *
 * Exit:
 *   0  command succeeded; apply selected/reconfirmed 40k or 32k (or fell back to 40k)
 *   1  apply changed nothing: keep-120k verdict, simulated input, or no rollout evidence
 *   2  bad usage, invalid/corrupt state, protected path, or the comparison failed closed
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const TOOL = "context-rollout";
const VERSION = 1;
const SCHEMA = "context-rollout.v1";
const COMPARE_TOOL = "context-compare";
const COMPARE_SCHEMA_VERSION = 1;
const THRESHOLDS = Object.freeze(["120k", "40k", "32k"]);
const SAFE_THRESHOLD = "120k";
const MAX_HISTORY = 20;

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const COMPARE_BIN = join(ROOT, "bin/context/compare.mjs");

const NOTICE =
	"Isolated trial state only: this controller never edits settings, sessions, memory, credentials or live activation; it records a threshold decision for one opt-in trial profile.";

const HELP = `Usage: bin/context-audit rollout [--json] [--help] <command> [flags]

  Offline, fail-closed rollout controller for the 120k / 40k / 32k compaction thresholds
  (requirement 30 of specs/areas/context-budget.md). It runs the real bin/context-audit compare
  on an explicitly named benchmark input and selects a threshold for one opt-in trial profile,
  kept only in the state file named by --state. It reads no Pi settings, sessions, memory or
  credentials, writes nothing but that state file, uses no clock and no network.

Commands:
  init     --state <file> --profile <name> --opt-in
           create a fresh isolated trial state at 120k (refuses to overwrite an existing file)
  status   --state <file>
           print the selected threshold, validation flags and trial history
  apply    --state <file> --compare <benchmark.json>
           run bin/context-audit compare --json on the benchmark and apply its real verdict:
           120k -> 40k -> 32k in order, only on comparable non-simulated no-regression
           evidence; keep-120k or a bad 32k trial falls back to 40k (if validated) else 120k.
           Simulated or missing evidence never changes the state.
  rollback --state <file>
           explicit fallback: 32k -> last validated 40k else 120k; 40k -> 120k

Flags:
  --state <file>      explicit isolated state file (required for every command)
  --profile <name>    profile name (required for init, optional check elsewhere)
  --opt-in            explicit opt-in required for init
  --compare <file>    benchmark input for apply (context-compare.v1 JSON)
  --json              one JSON document on stdout instead of the text report
  --help              this help

Exit: 0 applied/selected 40k or 32k (or init/status/rollback); 1 no downgrade (keep-120k or
simulated input); 2 bad usage, invalid state, protected path or the comparison failed closed.`;

function fail(message) {
	process.stderr.write(`${TOOL}: ${message}\n`);
	process.exit(2);
}

function parseArgs(argv) {
	const opts = {
		json: false,
		state: null,
		profile: null,
		optIn: false,
		compare: null,
		command: null,
	};
	const takeValue = (flag, inline, index) => {
		if (inline !== null && inline !== undefined) return [inline, index];
		const next = argv[index + 1];
		if (next === undefined || next.startsWith("--")) fail(`${flag} needs a value`);
		return [next, index + 1];
	};
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--json") {
			opts.json = true;
		} else if (arg === "--opt-in") {
			opts.optIn = true;
		} else if (arg === "--help" || arg === "-h") {
			process.stdout.write(`${HELP}\n`);
			process.exit(0);
		} else if (arg === "--state" || arg.startsWith("--state=")) {
			const [value, next] = takeValue("--state", arg.startsWith("--state=") ? arg.slice("--state=".length) : null, i);
			opts.state = value;
			i = next;
		} else if (arg === "--profile" || arg.startsWith("--profile=")) {
			const [value, next] = takeValue(
				"--profile",
				arg.startsWith("--profile=") ? arg.slice("--profile=".length) : null,
				i,
			);
			opts.profile = value;
			i = next;
		} else if (arg === "--compare" || arg.startsWith("--compare=")) {
			const [value, next] = takeValue(
				"--compare",
				arg.startsWith("--compare=") ? arg.slice("--compare=".length) : null,
				i,
			);
			opts.compare = value;
			i = next;
		} else if (arg === "--") {
			fail(`unexpected '--' in arguments (try --help)`);
		} else if (arg.startsWith("-")) {
			fail(`unknown option: ${arg} (try --help)`);
		} else if (opts.command === null) {
			opts.command = arg;
		} else {
			fail(`unexpected argument: ${arg} (try --help)`);
		}
	}
	if (opts.command === null) fail("needs a command: init, status, apply or rollback (try --help)");
	if (!["init", "status", "apply", "rollback"].includes(opts.command)) {
		fail(`unknown command: ${opts.command} (try --help)`);
	}
	if (opts.state === null || opts.state.trim() === "") fail("--state <file> is required (an explicit isolated state file)");
	return opts;
}

function isObject(value) {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value) {
	return typeof value === "string" && value.trim() !== "" ? value : null;
}

/**
 * assertIsolatedStatePath — refuse the global config and session paths outright. The state file
 * is a trial ledger, not a settings store; pointing it at Pi's agent directory would make the
 * controller a live-activation tool, which it must never be.
 */
function assertIsolatedStatePath(stateArg) {
	const abs = resolve(stateArg);
	const agentDir = resolve(homedir(), ".pi", "agent");
	const insideAgent = abs === agentDir || abs.startsWith(`${agentDir}/`);
	const repoAgentSettings = resolve(ROOT, "agent", "settings.json");
	if (insideAgent || abs === repoAgentSettings || basename(abs) === "settings.json") {
		fail(
			`refusing to use global config or session path as trial state (${abs}); pass an explicit isolated state file`,
		);
	}
	return abs;
}

function emptyState(profile) {
	return {
		schema: SCHEMA,
		profile,
		optIn: true,
		selected: SAFE_THRESHOLD,
		validated: { "40k": false, "32k": false },
		history: [],
	};
}

function validateState(doc, file) {
	if (!isObject(doc)) fail(`corrupt state ${file}: expected one JSON object`);
	if (doc.schema !== SCHEMA) {
		fail(`unsupported state schema in ${file}: expected ${JSON.stringify(SCHEMA)}, got ${JSON.stringify(doc.schema ?? null)}`);
	}
	const profile = nonEmptyString(doc.profile);
	if (profile === null) fail(`corrupt state ${file}: profile must be a non-empty string`);
	if (doc.optIn !== true) {
		fail(`state ${file} is not an opted-in trial profile; only an explicit --opt-in trial state may be controlled`);
	}
	if (!THRESHOLDS.includes(doc.selected)) {
		fail(`corrupt state ${file}: selected must be one of ${THRESHOLDS.join(", ")}`);
	}
	if (!isObject(doc.validated) || typeof doc.validated["40k"] !== "boolean" || typeof doc.validated["32k"] !== "boolean") {
		fail(`corrupt state ${file}: validated must hold booleans for 40k and 32k`);
	}
	if (!Array.isArray(doc.history)) fail(`corrupt state ${file}: history must be an array`);
	if (doc.history.length > MAX_HISTORY) fail(`corrupt state ${file}: history exceeds ${MAX_HISTORY} entries`);
	return doc;
}

function readState(file) {
	if (!existsSync(file)) fail(`state file does not exist: ${file} (run init first)`);
	let raw;
	try {
		raw = readFileSync(file, "utf8");
	} catch (err) {
		fail(`cannot read state ${file}: ${err.code || err.message}`);
	}
	let doc;
	try {
		doc = JSON.parse(raw);
	} catch (err) {
		fail(`corrupt state ${file}: ${err.message}`);
	}
	return validateState(doc, file);
}

function writeState(file, state) {
	if (state.history.length > MAX_HISTORY) {
		state.history = state.history.slice(state.history.length - MAX_HISTORY);
	}
	mkdirSync(dirname(file), { recursive: true });
	const tmpFile = `${file}.tmp-${process.pid}`;
	writeFileSync(tmpFile, `${JSON.stringify(state, null, 2)}\n`);
	renameSync(tmpFile, file);
}

function record(state, entry) {
	state.history.push(entry);
	if (state.history.length > MAX_HISTORY) state.history = state.history.slice(state.history.length - MAX_HISTORY);
}

/** runCompare — the real integration: spawn the existing comparison CLI on the named input. */
function runCompare(inputFile) {
	if (!existsSync(COMPARE_BIN)) {
		fail(`comparison CLI missing: ${COMPARE_BIN}`);
	}
	const result = spawnSync(process.execPath, [COMPARE_BIN, "--json", inputFile], { encoding: "utf8" });
	if (result.error) fail(`cannot run ${COMPARE_BIN}: ${result.error.message}`);
	if (result.status !== 0 && result.status !== 1) {
		const detail = String(result.stderr || "").trim().split("\n")[0] || `exit ${result.status}`;
		fail(`comparison failed closed (exit ${result.status}): ${detail}`);
	}
	let report;
	try {
		report = JSON.parse(result.stdout);
	} catch (err) {
		fail(`comparison printed corrupt JSON (exit ${result.status}): ${err.message}`);
	}
	return { report, exitStatus: result.status };
}

const ACTIONS = new Set(["none", "keep-120k", "canary-40k", "rollout-32k"]);

/** validateReport — never trust a verdict the comparison itself would not have produced. */
function validateReport(report) {
	if (!isObject(report)) fail("comparison report is not an object");
	if (report.tool !== COMPARE_TOOL) {
		fail(`comparison report is not ${COMPARE_TOOL} (tool=${JSON.stringify(report.tool ?? null)})`);
	}
	if (report.version !== COMPARE_SCHEMA_VERSION) {
		fail(`unsupported comparison version ${JSON.stringify(report.version ?? null)} (expected ${COMPARE_SCHEMA_VERSION})`);
	}
	if (typeof report.simulated !== "boolean") fail("comparison report has no simulated flag");
	if (report.baselineArm !== "120k") fail("comparison report is not paired against the 120k baseline arm");
	if (nonEmptyString(report.provider) === null || nonEmptyString(report.model) === null) {
		fail("comparison report has no provider/model identity");
	}
	const taskSet = nonEmptyString(report.taskSet);
	if (taskSet === null) fail("comparison report has no taskSet");
	if (!Array.isArray(report.taskIds) || report.taskIds.length === 0) {
		fail("comparison report has no paired taskIds (missing evidence)");
	}
	if (!isObject(report.arms)) fail("comparison report has no arms");
	for (const arm of THRESHOLDS) {
		const a = report.arms[arm];
		if (!isObject(a) || !Number.isInteger(a.tasks) || a.tasks <= 0 || a.tasks !== report.taskIds.length) {
			fail(`comparison report arm ${arm} is missing or not paired with the task set`);
		}
	}
	const verdict = report.verdict;
	if (!isObject(verdict)) fail("comparison report has no verdict");
	if (!ACTIONS.has(verdict.action)) fail(`comparison report has an unknown verdict action: ${JSON.stringify(verdict.action)}`);
	if (typeof verdict.rolloutEligible !== "boolean") fail("comparison verdict has no rolloutEligible flag");
	if (!isObject(verdict.regressions)) fail("comparison verdict has no regressions object");
	for (const arm of ["40k", "32k"]) {
		if (!Array.isArray(verdict.regressions[arm])) {
			fail(`comparison verdict has no regression list for ${arm}`);
		}
	}
	const clean40 = verdict.regressions["40k"].length === 0;
	const clean32 = verdict.regressions["32k"].length === 0;
	if (verdict.action === "none") {
		if (!report.simulated) fail("comparison verdict none without simulated input");
		if (verdict.rolloutEligible !== false) fail("comparison verdict none claimed rolloutEligible");
	} else {
		if (report.simulated) fail("simulated comparison claimed an action; refusing a false rollout claim");
		const eligible = verdict.action === "canary-40k" || verdict.action === "rollout-32k";
		if (verdict.rolloutEligible !== eligible) {
			fail(`inconsistent comparison verdict: action ${verdict.action} with rolloutEligible=${verdict.rolloutEligible}`);
		}
		if (verdict.action === "keep-120k" && clean40) {
			fail("inconsistent comparison verdict: keep-120k without a 40k regression");
		}
		if (verdict.action === "canary-40k" && (!clean40 || clean32)) {
			fail("inconsistent comparison verdict: canary-40k needs clean 40k and a regressed 32k");
		}
		if (verdict.action === "rollout-32k" && (!clean40 || !clean32)) {
			fail("inconsistent comparison verdict: rollout-32k needs clean 40k and 32k evidence");
		}
	}
	return {
		taskSet,
		tasks: report.taskIds.length,
		simulated: report.simulated,
		action: verdict.action,
		rolloutEligible: verdict.rolloutEligible,
		provider: nonEmptyString(report.provider),
		model: nonEmptyString(report.model),
		clean40,
		clean32,
	};
}

function printResult(opts, payload, textLines) {
	if (opts.json) {
		process.stdout.write(`${JSON.stringify(payload)}\n`);
	} else {
		process.stdout.write(`${textLines.join("\n")}\n`);
	}
}

function statusPayload(state, notice) {
	return {
		tool: TOOL,
		version: VERSION,
		notice,
		profile: state.profile,
		optIn: state.optIn,
		selected: state.selected,
		validated: { "40k": state.validated["40k"], "32k": state.validated["32k"] },
		trials: state.history.length,
		last: state.history.length > 0 ? state.history[state.history.length - 1] : null,
	};
}

function formatStatus(state, notice) {
	const lines = [
		`${TOOL}: profile=${state.profile} optIn=${state.optIn} selected=${state.selected} validated40k=${state.validated["40k"]} validated32k=${state.validated["32k"]} trials=${state.history.length}`,
	];
	const last = state.history.length > 0 ? state.history[state.history.length - 1] : null;
	if (last) {
		lines.push(
			`last: command=${last.command} from=${last.from} to=${last.to} action=${last.action} taskSet=${last.taskSet ?? "n/a"} tasks=${last.tasks ?? "n/a"}`,
		);
	}
	lines.push(`note: ${notice}`);
	return lines;
}

function cmdInit(opts, stateFile) {
	if (opts.profile === null || opts.profile.trim() === "" || /\s/.test(opts.profile)) {
		fail("init needs --profile <name> (one non-empty word, no whitespace)");
	}
	if (!opts.optIn) {
		fail("init needs --opt-in: trial profiles are opt-in only, never enabled by default");
	}
	if (existsSync(stateFile)) {
		fail(`state file already exists: ${stateFile} (refusing to overwrite trial state)`);
	}
	const state = emptyState(opts.profile);
	record(state, {
		command: "init",
		from: null,
		to: SAFE_THRESHOLD,
		action: "none",
		taskSet: null,
		tasks: null,
	});
	writeState(stateFile, state);
	const payload = statusPayload(state, NOTICE);
	payload.command = "init";
	payload.note = `fresh isolated trial state created at ${SAFE_THRESHOLD}; nothing is activated`;
	printResult(opts, payload, formatStatus(state, payload.note));
	return 0;
}

function cmdStatus(opts, stateFile) {
	const state = readState(stateFile);
	if (opts.profile !== null && opts.profile !== state.profile) {
		fail(`state ${stateFile} belongs to profile ${state.profile}, not ${opts.profile}`);
	}
	const payload = statusPayload(state, NOTICE);
	payload.command = "status";
	printResult(opts, payload, formatStatus(state, NOTICE));
	return 0;
}

function cmdApply(opts, stateFile) {
	if (opts.compare === null || opts.compare.trim() === "") {
		fail("apply needs --compare <benchmark.json> (the context-compare.v1 input to run)");
	}
	const state = readState(stateFile);
	if (opts.profile !== null && opts.profile !== state.profile) {
		fail(`state ${stateFile} belongs to profile ${state.profile}, not ${opts.profile}`);
	}
	const inputFile = resolve(opts.compare);
	if (!existsSync(inputFile)) fail(`benchmark input does not exist: ${inputFile}`);

	const { report } = runCompare(inputFile);
	const evidence = validateReport(report);

	// No evidence, or synthetic evidence: never downgrade and never record it as a trial.
	if (evidence.simulated || evidence.action === "none") {
		const reason = evidence.simulated
			? "simulated inputs never justify a rollout; threshold unchanged"
			: "no rollout evidence; threshold unchanged";
		const payload = statusPayload(state, NOTICE);
		payload.command = "apply";
		payload.evidence = {
			action: evidence.action,
			simulated: evidence.simulated,
			taskSet: evidence.taskSet,
			tasks: evidence.tasks,
		};
		payload.note = reason;
		printResult(opts, payload, formatStatus(state, reason));
		return 1;
	}

	const from = state.selected;
	let to = from;
	let note = "";
	let exitCode = 0;

	if (evidence.action === "keep-120k") {
		// A real regression at 40k: fall all the way back to the safe 120k, clear validation.
		to = SAFE_THRESHOLD;
		state.validated["40k"] = false;
		state.validated["32k"] = false;
		note = "40k regressed vs 120k on real evidence; keeping 120k";
		exitCode = 1;
	} else if (evidence.action === "canary-40k") {
		// 40k clean, 32k regressed: fall back from 32k to 40k when we were there, else select 40k.
		to = "40k";
		state.validated["40k"] = true;
		state.validated["32k"] = false;
		note =
			from === "32k"
				? "32k trial regressed on real evidence; fell back to the validated 40k"
				: "40k clean on real evidence; 32k regressed, so 40k is the selected threshold";
	} else if (evidence.action === "rollout-32k") {
		// Both clean, but the order is 120k -> 40k -> 32k: 32k only from a validated 40k.
		if (state.validated["40k"] !== true || state.selected === "120k") {
			to = "40k";
			state.validated["40k"] = true;
			state.validated["32k"] = false;
			note = "40k and 32k clean on real evidence; canary 40k first, 32k requires the next clean comparison";
		} else {
			to = "32k";
			state.validated["40k"] = true;
			state.validated["32k"] = true;
			note = "40k validated and 32k clean on real evidence; selected 32k";
		}
	}

	state.selected = to;
	record(state, {
		command: "apply",
		from,
		to,
		action: evidence.action,
		taskSet: evidence.taskSet,
		tasks: evidence.tasks,
	});
	writeState(stateFile, state);

	const payload = statusPayload(state, NOTICE);
	payload.command = "apply";
	payload.evidence = {
		action: evidence.action,
		simulated: evidence.simulated,
		taskSet: evidence.taskSet,
		tasks: evidence.tasks,
	};
	payload.note = note;
	printResult(opts, payload, formatStatus(state, note));
	return exitCode;
}

function cmdRollback(opts, stateFile) {
	const state = readState(stateFile);
	if (opts.profile !== null && opts.profile !== state.profile) {
		fail(`state ${stateFile} belongs to profile ${state.profile}, not ${opts.profile}`);
	}
	const from = state.selected;
	let to = from;
	let note = "";
	if (from === "32k") {
		if (state.validated["40k"] === true) {
			to = "40k";
			state.validated["32k"] = false;
			note = "rolled back from 32k to the last validated 40k";
		} else {
			to = SAFE_THRESHOLD;
			state.validated["40k"] = false;
			state.validated["32k"] = false;
			note = "rolled back from 32k to 120k: no validated 40k to fall back to";
		}
	} else if (from === "40k") {
		to = SAFE_THRESHOLD;
		state.validated["40k"] = false;
		state.validated["32k"] = false;
		note = "rolled back from 40k to 120k";
	} else {
		note = "already at 120k; nothing to roll back";
	}
	if (to !== from) {
		state.selected = to;
		record(state, {
			command: "rollback",
			from,
			to,
			action: "rollback",
			taskSet: null,
			tasks: null,
		});
		writeState(stateFile, state);
	}
	const payload = statusPayload(state, NOTICE);
	payload.command = "rollback";
	payload.note = note;
	printResult(opts, payload, formatStatus(state, note));
	return 0;
}

function main() {
	const opts = parseArgs(process.argv.slice(2));
	const stateFile = assertIsolatedStatePath(opts.state);
	let code = 0;
	if (opts.command === "init") code = cmdInit(opts, stateFile);
	else if (opts.command === "status") code = cmdStatus(opts, stateFile);
	else if (opts.command === "apply") code = cmdApply(opts, stateFile);
	else if (opts.command === "rollback") code = cmdRollback(opts, stateFile);
	process.exit(code);
}

main();
