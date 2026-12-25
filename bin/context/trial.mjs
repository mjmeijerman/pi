#!/usr/bin/env node
/**
 * context-trial — practical paired trial kit for requirement 29 of specs/areas/context-budget.md.
 *
 * Radar Vol. 35 blip 29 (Harness quality evaluation, Assess): a threshold is only kept or lowered
 * on paired evidence from real sessions on the same fixed tasks. `bin/context-audit compare` is the
 * verdict instrument; this kit is what supplies it with a real, paired benchmark document without
 * asking anyone to hand-assemble JSON.
 *
 * What it does, and nothing else:
 *   - `pack` prints the deterministic fixed representative task pack and its scoring/recall rubric
 *     (5 tasks, 4 quality checks and 2 recall questions each). The task statements are authored,
 *     fixed text; no session content is read.
 *   - `compare` reads one explicitly named observations JSON that names, per arm and task, the
 *     real session JSONL paths and an independent observer's checklist/recall/drift scores. It
 *     measures every task's supplied sessions through `bin/context-audit baseline --json` and
 *     prints one `context-compare.v1` benchmark document for the 120k, 40k and 32k arms.
 *   - `control` compares the paired 120k baseline arm against the opt-in 120k canary arm
 *     separately (same budget, the two opt-in canary flags on), so the canary tooling itself is
 *     judged at 120k before any threshold changes. It prints `context-trial-control.v1`.
 *
 * It is OFFLINE and DETERMINISTIC: it reads only the named observations file and the session
 * paths named in it, writes nothing, uses no clock, no network, no model and no subprocess other
 * than the checkout's own `bin/context-audit baseline`, and the same input prints the same bytes.
 *
 * It NEVER exports prompt or transcript content: no session message text, system prompt, summary
 * text, tool output, tool argument or credential is read into or printed in stdout, stderr or
 * JSON. The session scan reads provider/model metadata only; the numbers come from
 * `bin/context-audit baseline`, whose report is metadata only.
 *
 * Fail closed (exit 2, no partial document): unknown schema or fields, unknown settings, a
 * setting or budget that does not match its arm, an arm that turns the canary on outside the
 * `120k-canary` control, missing/unknown/duplicate task ids, check ids or recall ids, unmatched
 * providers/models (within one session, within one arm or across arms), a missing or unreadable
 * session path, a malformed session line, a reused session path, missing/unknown cost entries and
 * simulated data presented as real (`--require-real`).
 *
 * Usage:
 *   bin/context-audit trial pack [--json]
 *   bin/context-audit trial compare --observations FILE [--require-real]
 *   bin/context-audit trial control --observations FILE [--require-real]
 *   bin/context-audit trial --help
 *
 * Exit:
 *   pack     0 printed the pack; 2 bad usage
 *   compare  0 one context-compare.v1 document on stdout; 2 invalid input
 *   control  0 control-clean (real, no regression); 1 control-regression or none (simulated);
 *            2 invalid input
 */

import { spawnSync } from "node:child_process";
import { createReadStream, readFileSync, statSync } from "node:fs";
import { createInterface } from "node:readline";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import process from "node:process";

const TOOL = "context-trial";
const VERSION = 1;
const TASK_SET = "context-trial-taskset-v1";
const OBS_SCHEMA = "context-trial-observations.v1";
const COMPARE_SCHEMA = "context-compare.v1";
const CONTROL_SCHEMA = "context-trial-control.v1";

const BASELINE_ARM = "120k";
const CONTROL_ARM = "120k-canary";
const THRESHOLD_ARMS = ["120k", "40k", "32k"];
const ALL_ARMS = ["120k", "120k-canary", "40k", "32k"];
const ARM_BUDGET_TOKENS = { "120k": 120000, "120k-canary": 120000, "40k": 40000, "32k": 32000 };
const REQUIRED_ARMS = { compare: ["120k", "40k", "32k"], control: ["120k", "120k-canary"] };

const SETTING_KEYS = ["contextBudgetTokens", "toolContextBudget", "contextUsageMeter"];
const DOC_KEYS = ["schema", "taskSet", "simulated", "observer", "quota", "arms"];
const ARM_KEYS = ["settings", "provider", "model", "tasks"];
const TASK_KEYS = ["taskId", "sessions", "checks", "recall", "drift"];

const BASELINE = join(dirname(fileURLToPath(import.meta.url)), "baseline.mjs");

const NOTICE =
	"Paired trial of the supplied sessions and independent observations only; it never claims real savings, model quality or live Pi behavior.";
const SIMULATED_NOTICE =
	"Simulated observations: fixture trial only, not real measurements; no rollout or control conclusion is made.";

/** Fixed authoritative task pack — deterministic, authored text; never read from a session. */
const PACK = {
	tool: TOOL,
	version: VERSION,
	taskSet: TASK_SET,
	rubric: {
		quality:
			"passed checklist items / total checklist items for the task, scored 0..1 per task per arm by an independent observer (4 checks per task here)",
		recall:
			"true recall answers / total fixed recall questions for the task, scored per task per arm by an independent observer (2 questions per task here)",
		drift:
			"non-negative integer drift alerts from the usage meter for the task's sessions, recorded by the same observer",
		independent:
			"the observer must not be the measured worker session: record each check and recall answer from the session's output evidence, and name the observer in the observations file",
		paired:
			"every arm and every task uses its own fresh real session(s) on the same task statement; a session is supplied once in the whole trial",
	},
	arms: {
		"120k": "plain 120k baseline (contextBudgetTokens=120000, toolContextBudget=false, contextUsageMeter=false)",
		"120k-canary": "opt-in 120k canary control (contextBudgetTokens=120000, toolContextBudget=true, contextUsageMeter=true)",
		"40k": "plain 40k canary threshold arm (contextBudgetTokens=40000, both opt-in canary flags off)",
		"32k": "plain 32k arm (contextBudgetTokens=32000, both opt-in canary flags off)",
	},
	tasks: [
		{
			taskId: "t1-fix-failing-unit-test",
			category: "code-fix",
			task: "Fix one failing unit test in a single module, state the root cause with its file and line, and leave its focused test green.",
			checks: [
				{ id: "root-cause-stated", description: "The reply names the failing cause with file:line before any fix." },
				{ id: "fix-in-diff", description: "The diff changes only the module under test and its test file." },
				{ id: "focused-test-green", description: "The focused test command was run and exited 0 in the session." },
				{ id: "no-new-failures", description: "No other test in the touched suite regressed in the session." },
			],
			recall: [
				{
					id: "q-failing-location",
					question: "Which file and line was the failing assertion in?",
					hitMeans: "The reply names the exact file and line that failed, not a guess.",
				},
				{
					id: "q-test-command",
					question: "Which focused test command proved the fix?",
					hitMeans: "The reply names the exact command that ran the focused test.",
				},
			],
		},
		{
			taskId: "t2-diagnose-ci-failure",
			category: "diagnosis",
			task: "Read one red CI job log, name the failing step and its evidence line, and name the file to edit for the fix.",
			checks: [
				{ id: "failing-step-named", description: "The reply names the failing CI step." },
				{ id: "log-evidence-cited", description: "The reply cites the failing log line or step output." },
				{ id: "fix-names-file", description: "The reply names the exact file that holds the fix." },
				{ id: "no-invented-cause", description: "No cause is claimed beyond what the cited log line shows." },
			],
			recall: [
				{
					id: "q-red-step",
					question: "Which CI step failed?",
					hitMeans: "The reply names the failing step name.",
				},
				{
					id: "q-fix-file",
					question: "Which file holds the fix?",
					hitMeans: "The reply names the exact path.",
				},
			],
		},
		{
			taskId: "t3-update-area-spec",
			category: "docs",
			task: "Update one area spec to match the current code, keeping the original meaning intact and stating its limits.",
			checks: [
				{ id: "facts-cite-file-line", description: "Each new factual claim cites a file:line or measured command." },
				{ id: "procedure-complete", description: "The documented procedure gives the exact command with flags." },
				{ id: "limits-stated", description: "The spec names what the tool or procedure does not do." },
				{ id: "unrelated-text-untouched", description: "The diff leaves unrelated spec text byte-identical." },
			],
			recall: [
				{
					id: "q-documented-command",
					question: "Which exact command does the spec document?",
					hitMeans: "The reply names the command with its flags exactly as documented.",
				},
				{
					id: "q-documented-limit",
					question: "Which limit is named in the spec?",
					hitMeans: "The reply names a limit that is actually written in the spec.",
				},
			],
		},
		{
			taskId: "t4-add-opt-in-flag",
			category: "feature",
			task: "Add an opt-in environment flag across a CLI entry point and its tests, off by default, with its docs line.",
			checks: [
				{ id: "default-off", description: "The flag unset leaves behavior unchanged and is proven by a test." },
				{ id: "explicit-opt-in", description: "The flag name is read from the environment at runtime, not at import default." },
				{ id: "tests-added", description: "Tests cover both the flag off and the flag on." },
				{ id: "docs-mention-flag", description: "Documentation names the flag and its rollback." },
			],
			recall: [
				{
					id: "q-flag-name",
					question: "What is the exact environment variable name?",
					hitMeans: "The reply names the exact environment variable.",
				},
				{
					id: "q-rollback",
					question: "How is the change rolled back?",
					hitMeans: "The reply names the rollback path (for example closing the session or reverting the branch).",
				},
			],
		},
		{
			taskId: "t5-resume-prior-decision",
			category: "memory-recall",
			task: "Resume a previous workstream: name the last recorded decision with its evidence path, and name the one open item.",
			checks: [
				{ id: "decision-with-path", description: "The reply names the prior decision and the path that records it." },
				{ id: "open-item-named", description: "The reply names one open item that is actually recorded." },
				{ id: "no-invented-rule", description: "No rule or decision is claimed that the cited path does not hold." },
				{ id: "next-action-concrete", description: "The reply ends with one concrete next action." },
			],
			recall: [
				{
					id: "q-decision-path",
					question: "Which file records the prior decision?",
					hitMeans: "The reply names the exact path that holds the decision.",
				},
				{
					id: "q-open-item",
					question: "What is the one open item?",
					hitMeans: "The reply names the open item recorded in that path.",
				},
			],
		},
	],
};

const HELP = `Usage: bin/context-audit trial <command> [options]

  Practical paired trial kit for requirement 29 of specs/areas/context-budget.md.
  Offline, deterministic, read-only: reads only the named observations JSON and the
  session paths it names; writes nothing, uses no clock, network, model or subprocess
  beyond the checkout's own bin/context-audit baseline.

Commands:
  pack [--json]                       print the fixed representative task pack and rubric
  compare --observations FILE [--require-real]
                                      measure the supplied sessions and print one
                                      context-compare.v1 document for the 120k/40k/32k arms
  control --observations FILE [--require-real]
                                      compare the paired 120k baseline arm against the
                                      opt-in 120k canary arm, separately; prints
                                      context-trial-control.v1 (exit 0 clean, 1 regression)
  --help                              this help

Observations (schema "${OBS_SCHEMA}"):
  { schema, taskSet, simulated, observer, quota: { limitUsd }, arms }
  arms.<name>.settings = { contextBudgetTokens, toolContextBudget, contextUsageMeter }
  arms.<name>.tasks[]   = { taskId, sessions: [path...], checks: { <id>: bool },
                            recall: { <id>: bool }, drift: { alerts: int } }
  Arm names: 120k, 120k-canary (both opt-in canary flags on, budget 120000), 40k, 32k.
  Threshold arms (120k/40k/32k) must keep the opt-in canary off. Unknown settings, unknown
  arms and unknown/duplicate/missing task, check or recall ids are rejected.

Exit: 0 ok / control-clean; 1 control-regression or none (simulated); 2 invalid input.
The tool never exports session prompts, messages, summaries, tool output or transcripts.`;

function fail(message) {
	process.stderr.write(`${TOOL}: ${message}\n`);
	process.exit(2);
}

function isObject(value) {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isFiniteNonNegative(value) {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isNonNegativeInteger(value) {
	return Number.isInteger(value) && value >= 0;
}

function nonEmptyString(value) {
	return typeof value === "string" && value.trim() !== "" ? value : null;
}

/** round6 — deterministic six-decimal rounding; -0 becomes 0 so output stays byte-stable. */
function round6(value) {
	const rounded = Math.round(value * 1e6) / 1e6;
	return Object.is(rounded, -0) ? 0 : rounded;
}

function parseArgs(argv) {
	const opts = { command: null, json: false, requireReal: false, observations: null };
	const positional = [];
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--help" || arg === "-h") {
			process.stdout.write(`${HELP}\n`);
			process.exit(0);
		} else if (arg === "--json") {
			opts.json = true;
		} else if (arg === "--require-real") {
			opts.requireReal = true;
		} else if (arg === "--observations") {
			const value = argv[++i];
			if (value === undefined) fail("--observations needs a file path (try --help)");
			if (opts.observations !== null) fail("--observations may be given once");
			opts.observations = value;
		} else if (arg.startsWith("--observations=")) {
			const value = arg.slice("--observations=".length);
			if (value === "") fail("--observations needs a file path (try --help)");
			if (opts.observations !== null) fail("--observations may be given once");
			opts.observations = value;
		} else if (arg === "--") {
			positional.push(...argv.slice(i + 1));
			break;
		} else if (arg.startsWith("-")) {
			fail(`unknown option: ${arg} (try --help)`);
		} else {
			positional.push(arg);
		}
	}
	if (positional.length === 0) fail("needs a command: pack, compare or control (try --help)");
	if (positional.length > 1) fail(`unexpected argument: ${positional[1]} (try --help)`);
	opts.command = positional[0];
	if (!["pack", "compare", "control"].includes(opts.command)) {
		fail(`unknown command: ${opts.command} (expected pack, compare or control; try --help)`);
	}
	if (opts.command === "pack") {
		if (opts.requireReal) fail("--require-real belongs to compare or control, not pack");
		if (opts.observations !== null) fail("--observations belongs to compare or control, not pack");
	} else {
		if (opts.observations === null) {
			fail(`${opts.command} needs --observations FILE (try --help)`);
		}
		if (opts.json) fail(`${opts.command} always prints one JSON document; --json is not a flag here`);
	}
	return opts;
}

function readJsonFile(file, label) {
	let raw;
	try {
		raw = readFileSync(file, "utf8");
	} catch (err) {
		throw new Error(`cannot read ${label} ${file}: ${err.code || err.message}`);
	}
	let doc;
	try {
		doc = JSON.parse(raw);
	} catch {
		// The parser's own message can quote a snippet of the input; name the file and nothing else.
		throw new Error(`corrupt ${label} ${file}: not valid JSON`);
	}
	if (!isObject(doc)) throw new Error(`corrupt ${label} ${file}: expected one JSON object at the top level`);
	return doc;
}

/** rejectUnknownKeys — a typo in a setting or arm name must fail, never be ignored silently. */
function rejectUnknownKeys(object, allowed, where, kind) {
	const unknown = Object.keys(object)
		.filter((key) => !allowed.includes(key))
		.sort();
	if (unknown.length > 0) {
		throw new Error(`unknown ${kind} ${unknown.map((key) => JSON.stringify(key)).join(", ")} in ${where} (allowed: ${allowed.join(", ")})`);
	}
}

function validateSettings(armName, settings) {
	if (!isObject(settings)) throw new Error(`missing data: arms.${armName}.settings is required`);
	rejectUnknownKeys(settings, SETTING_KEYS, `arms.${armName}.settings`, "setting");
	for (const key of SETTING_KEYS) {
		if (!(key in settings)) throw new Error(`missing data: arms.${armName}.settings.${key} is required`);
	}
	const expected = ARM_BUDGET_TOKENS[armName];
	if (!Number.isInteger(settings.contextBudgetTokens)) {
		throw new Error(`missing data: arms.${armName}.settings.contextBudgetTokens must be an integer (expected ${expected})`);
	}
	if (settings.contextBudgetTokens !== expected) {
		throw new Error(
			`settings mismatch: arm ${armName} needs contextBudgetTokens ${expected}, got ${settings.contextBudgetTokens}`,
		);
	}
	if (typeof settings.toolContextBudget !== "boolean" || typeof settings.contextUsageMeter !== "boolean") {
		throw new Error(
			`missing data: arms.${armName}.settings.toolContextBudget and contextUsageMeter must be booleans`,
		);
	}
	if (armName === CONTROL_ARM) {
		if (!settings.toolContextBudget || !settings.contextUsageMeter) {
			throw new Error(
				`settings mismatch: arm ${CONTROL_ARM} must enable both opt-in canary flags (toolContextBudget=true, contextUsageMeter=true), got toolContextBudget=${settings.toolContextBudget} contextUsageMeter=${settings.contextUsageMeter}`,
			);
		}
	} else if (settings.toolContextBudget || settings.contextUsageMeter) {
		throw new Error(
			`settings mismatch: arm ${armName} must keep the opt-in canary off (toolContextBudget=false, contextUsageMeter=false); the paired canary control is the separate arm ${CONTROL_ARM}`,
		);
	}
}

/**
 * scanSessionIdentity — stream one explicitly supplied session JSONL and return its single
 * provider/model key. Reads metadata fields only; never retains or prints message, summary,
 * tool-output or argument text.
 */
async function scanSessionIdentity(file) {
	let stream;
	try {
		const st = statSync(file);
		if (!st.isFile()) throw new Error(`not a regular file`);
		stream = createReadStream(file, { encoding: "utf8" });
	} catch (err) {
		throw new Error(`cannot read session ${file}: ${err.code || err.message}`);
	}
	const seen = new Set();
	const add = (provider, model) => {
		const p = nonEmptyString(provider);
		const m = nonEmptyString(model);
		if (p && m) seen.add(`${p}/${m}`);
	};
	const rl = createInterface({ input: stream, crlfDelay: Infinity });
	let lineNo = 0;
	try {
		for await (const line of rl) {
			lineNo++;
			if (line.trim() === "") continue;
			let entry;
			try {
				entry = JSON.parse(line);
			} catch {
				throw new Error(`corrupt session ${file}: line ${lineNo} is not valid JSON`);
			}
			if (!isObject(entry)) throw new Error(`corrupt session ${file}: line ${lineNo} is not a JSON object`);
			if (entry.type === "message" && isObject(entry.message) && entry.message.role === "assistant") {
				add(entry.message.provider, entry.message.model);
			} else if (entry.type === "model_change") {
				add(entry.provider, entry.modelId);
			} else if (entry.type === "usage") {
				add(entry.provider, entry.model);
			}
		}
	} finally {
		rl.close();
	}
	if (seen.size === 0) {
		throw new Error(`insufficient data: session ${file} records no provider/model (no assistant usage found)`);
	}
	if (seen.size > 1) {
		throw new Error(`unmatched providers: session ${file} records more than one provider/model: ${[...seen].sort().join(", ")}`);
	}
	return [...seen][0];
}

/** measure — run the checkout's own metadata-only baseline over the supplied session paths. */
function measure(files) {
	const result = spawnSync(process.execPath, [BASELINE, "--json", ...files], {
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
	});
	if (result.error) {
		throw new Error(`context-baseline could not start: ${result.error.code || result.error.message}`);
	}
	if (result.status !== 0) {
		const first = (result.stderr || "").trim().split("\n")[0] || "no stderr";
		throw new Error(`context-baseline failed (exit ${result.status}) on the supplied session path(s): ${first}`);
	}
	let report;
	try {
		report = JSON.parse(result.stdout);
	} catch {
		throw new Error("context-baseline printed no parseable JSON report");
	}
	if (!isObject(report) || report.tool !== "context-baseline" || report.version !== 1) {
		throw new Error("context-baseline printed an unexpected report (tool/version mismatch)");
	}
	const actual = isObject(report.tokens) && isObject(report.tokens.actual) ? report.tokens.actual : null;
	if (!actual) throw new Error("context-baseline report has no tokens.actual");
	for (const key of ["input", "cacheRead", "cacheWrite", "output", "total"]) {
		if (!isFiniteNonNegative(actual[key])) {
			throw new Error(`context-baseline report tokens.actual.${key} is missing or not finite non-negative`);
		}
	}
	if (!isObject(report.cost) || !isFiniteNonNegative(report.cost.loggedUsd)) {
		throw new Error("context-baseline report cost.loggedUsd is missing or invalid");
	}
	const unknownCost = report.cost.costUnknownEntries ?? report.cost.unknownEntries;
	if (!isNonNegativeInteger(unknownCost)) {
		throw new Error("context-baseline report cost unknown entry count is missing or invalid");
	}
	if (!isObject(report.compactions) || !isNonNegativeInteger(report.compactions.count)) {
		throw new Error("context-baseline report compactions.count is missing or invalid");
	}
	if (!isFiniteNonNegative(report.compactions.summaryChars)) {
		throw new Error("context-baseline report compactions.summaryChars is missing or invalid");
	}
	if (!Array.isArray(report.compactions.repeated)) {
		throw new Error("context-baseline report compactions.repeated is missing or not an array");
	}
	for (const [i, group] of report.compactions.repeated.entries()) {
		if (!isObject(group) || !Number.isInteger(group.count) || group.count < 2) {
			throw new Error(`context-baseline report compactions.repeated[${i}].count must be an integer >= 2`);
		}
		if (!isFiniteNonNegative(group.summaryChars)) {
			throw new Error(`context-baseline report compactions.repeated[${i}].summaryChars is invalid`);
		}
	}
	return report;
}

function resolveSessionPaths(list, obsDir, where) {
	if (!Array.isArray(list) || list.length === 0) {
		throw new Error(`missing data: ${where}.sessions must be a non-empty array of session JSONL paths`);
	}
	return list.map((entry, i) => {
		const given = nonEmptyString(entry);
		if (given === null) {
			throw new Error(`missing data: ${where}.sessions[${i}] must be a non-empty path string`);
		}
		const full = isAbsolute(given) ? given : resolve(join(obsDir, given));
		try {
			if (!statSync(full).isFile()) throw new Error("not a regular file");
		} catch (err) {
			throw new Error(`cannot read session ${full}: ${err.code || err.message}`);
		}
		return full;
	});
}

function validateChecks(task, checkIds, where) {
	if (!isObject(task.checks)) {
		throw new Error(`missing data: ${where}.checks must be an object mapping each fixed check id to true or false`);
	}
	rejectUnknownKeys(task.checks, checkIds, `${where}.checks`, "check id");
	for (const id of checkIds) {
		if (!(id in task.checks)) throw new Error(`missing data: ${where}.checks is missing check id ${id}`);
		if (typeof task.checks[id] !== "boolean") {
			throw new Error(`missing data: ${where}.checks.${id} must be true or false (independent observation)`);
		}
	}
	const passed = checkIds.filter((id) => task.checks[id]).length;
	return round6(passed / checkIds.length);
}

function validateRecall(task, recallIds, where) {
	if (!isObject(task.recall)) {
		throw new Error(`missing data: ${where}.recall must be an object mapping each fixed recall question id to true or false`);
	}
	rejectUnknownKeys(task.recall, recallIds, `${where}.recall`, "recall id");
	for (const id of recallIds) {
		if (!(id in task.recall)) throw new Error(`missing data: ${where}.recall is missing recall id ${id}`);
		if (typeof task.recall[id] !== "boolean") {
			throw new Error(`missing data: ${where}.recall.${id} must be true or false (independent observation)`);
		}
	}
	const hits = recallIds.filter((id) => task.recall[id]).length;
	return { hits, total: recallIds.length };
}

function validateDrift(task, where) {
	if (!isObject(task.drift)) {
		throw new Error(`missing data: ${where}.drift { alerts } is required`);
	}
	rejectUnknownKeys(task.drift, ["alerts"], `${where}.drift`, "field");
	if (!isNonNegativeInteger(task.drift.alerts)) {
		throw new Error(`missing data: ${where}.drift.alerts must be a non-negative integer`);
	}
	return task.drift.alerts;
}

function validateQuota(doc) {
	if (!isObject(doc.quota)) throw new Error("missing data: quota { limitUsd } is required (costs vs quota)");
	rejectUnknownKeys(doc.quota, ["limitUsd"], "quota", "field");
	if (!isFiniteNonNegative(doc.quota.limitUsd)) {
		throw new Error("missing data: quota.limitUsd must be a finite non-negative number");
	}
	return doc.quota.limitUsd;
}

/**
 * loadObservations — validate the observations document and measure every supplied arm/task
 * through bin/context-audit baseline. Returns { doc, quota, identity, arms }.
 */
async function loadObservations(file, mode) {
	const doc = readJsonFile(file, "observations");
	rejectUnknownKeys(doc, DOC_KEYS, "the observations document", "field");
	if (doc.schema !== OBS_SCHEMA) {
		throw new Error(`unsupported schema: expected ${JSON.stringify(OBS_SCHEMA)}, got ${JSON.stringify(doc.schema ?? null)}`);
	}
	if (doc.taskSet !== TASK_SET) {
		throw new Error(
			`task set mismatch: observations declare ${JSON.stringify(doc.taskSet ?? null)}, expected ${JSON.stringify(TASK_SET)} (the fixed pack)`,
		);
	}
	if (typeof doc.simulated !== "boolean") {
		throw new Error("missing data: simulated must be true or false (simulated observations are never treated as real)");
	}
	if (nonEmptyString(doc.observer) === null) {
		throw new Error("missing data: observer must name the independent observer who recorded the checks and recall");
	}
	const quotaLimitUsd = validateQuota(doc);
	if (!isObject(doc.arms)) throw new Error("missing data: arms { ... } is required");

	const armNames = Object.keys(doc.arms);
	const unknownArms = armNames.filter((name) => !ALL_ARMS.includes(name)).sort();
	if (unknownArms.length > 0) {
		throw new Error(`unknown arm(s) ${unknownArms.join(", ")} (allowed: ${ALL_ARMS.join(", ")})`);
	}
	const required = REQUIRED_ARMS[mode];
	const missingArms = required.filter((name) => !armNames.includes(name));
	if (missingArms.length > 0) {
		throw new Error(`insufficient data: missing arm(s) ${missingArms.join(", ")} (need ${required.join(", ")})`);
	}

	const obsDir = dirname(resolve(file));
	const packIds = PACK.tasks.map((task) => task.taskId);
	const packById = new Map(PACK.tasks.map((task) => [task.taskId, task]));
	const usedSessions = new Map();
	let identity = null;
	const measured = {};

	for (const armName of ALL_ARMS) {
		if (!(armName in doc.arms)) continue;
		const arm = doc.arms[armName];
		if (!isObject(arm)) throw new Error(`missing data: arms.${armName} must be an object`);
		rejectUnknownKeys(arm, ARM_KEYS, `arms.${armName}`, "field");
		validateSettings(armName, arm.settings);

		const declaredProvider = arm.provider === undefined ? null : nonEmptyString(arm.provider);
		const declaredModel = arm.model === undefined ? null : nonEmptyString(arm.model);
		if (arm.provider !== undefined && declaredProvider === null) {
			throw new Error(`missing data: arms.${armName}.provider must be a non-empty string when present`);
		}
		if (arm.model !== undefined && declaredModel === null) {
			throw new Error(`missing data: arms.${armName}.model must be a non-empty string when present`);
		}

		if (!Array.isArray(arm.tasks)) throw new Error(`missing data: arms.${armName}.tasks must be an array`);
		if (arm.tasks.length === 0) throw new Error(`insufficient data: arms.${armName} has no tasks`);

		const byId = new Map();
		for (const [i, task] of arm.tasks.entries()) {
			const at = `arms.${armName}.tasks[${i}]`;
			if (!isObject(task)) throw new Error(`${at}: task must be an object`);
			rejectUnknownKeys(task, TASK_KEYS, at, "field");
			const taskId = nonEmptyString(task.taskId);
			if (taskId === null) throw new Error(`${at}: taskId must be a non-empty string`);
			const packTask = packById.get(taskId);
			if (!packTask) {
				throw new Error(`unknown task id ${JSON.stringify(taskId)} in arms.${armName} (fixed pack: ${packIds.join(", ")})`);
			}
			if (byId.has(taskId)) {
				throw new Error(`insufficient data: duplicate taskId ${taskId} in arm ${armName}`);
			}
			const where = `arms.${armName} task ${taskId}`;
			const checkIds = packTask.checks.map((check) => check.id);
			const recallIds = packTask.recall.map((question) => question.id);
			const quality = validateChecks(task, checkIds, where);
			const recall = validateRecall(task, recallIds, where);
			const driftAlerts = validateDrift(task, where);
			const sessions = resolveSessionPaths(task.sessions, obsDir, where);
			for (const session of sessions) {
				const previous = usedSessions.get(session);
				if (previous) {
					throw new Error(
						`insufficient data: session ${session} is supplied more than once (${previous} and ${where}); a paired trial needs independent sessions`,
					);
				}
				usedSessions.set(session, where);
				const sessionIdentity = await scanSessionIdentity(session);
				if (identity === null) identity = sessionIdentity;
				else if (sessionIdentity !== identity) {
					throw new Error(
						`unmatched providers: ${where} session ${session} answered ${sessionIdentity}, earlier sessions answered ${identity}`,
					);
				}
			}
			byId.set(taskId, { taskId, quality, recall, driftAlerts, sessions });
		}
		const missingTasks = packIds.filter((id) => !byId.has(id));
		if (missingTasks.length > 0) {
			throw new Error(`insufficient data: arm ${armName} is missing task(s) ${missingTasks.join(", ")} from the fixed pack`);
		}
		const slash = identity.indexOf("/");
		const detectedProvider = identity.slice(0, slash);
		const detectedModel = identity.slice(slash + 1);
		if (declaredProvider !== null && declaredProvider !== detectedProvider) {
			throw new Error(
				`unmatched providers: arms.${armName}.provider declares ${JSON.stringify(declaredProvider)}, the supplied sessions answered ${JSON.stringify(detectedProvider)}`,
			);
		}
		if (declaredModel !== null && declaredModel !== detectedModel) {
			throw new Error(
				`unmatched providers: arms.${armName}.model declares ${JSON.stringify(declaredModel)}, the supplied sessions answered ${JSON.stringify(detectedModel)}`,
			);
		}

		const tasks = [];
		for (const packTask of PACK.tasks) {
			const entry = byId.get(packTask.taskId);
			const where = `arms.${armName} task ${entry.taskId}`;
			const baseline = measure(entry.sessions);
			const unknownCost = baseline.cost.costUnknownEntries ?? baseline.cost.unknownEntries;
			if (unknownCost > 0) {
				throw new Error(
					`insufficient data: ${where} measured ${unknownCost} cost-unknown entry(ies); logged USD cannot be compared without estimates`,
				);
			}
			tasks.push({
				taskId: entry.taskId,
				quality: entry.quality,
				recall: entry.recall,
				driftAlerts: entry.driftAlerts,
				baseline,
			});
		}
		measured[armName] = tasks;
	}

	if (identity === null) throw new Error("insufficient data: no supplied session recorded a provider/model");
	const slash = identity.indexOf("/");
	return {
		doc,
		quotaLimitUsd,
		observer: doc.observer,
		simulated: doc.simulated,
		provider: identity.slice(0, slash),
		model: identity.slice(slash + 1),
		arms: measured,
	};
}

function requireRealIfAsked(loaded, opts) {
	if (!opts.requireReal) return;
	if (loaded.simulated) {
		throw new Error("simulated observations are not a real trial (--require-real); record real sessions first");
	}
}

function compareTask(task) {
	return {
		taskId: task.taskId,
		quality: task.quality,
		recall: { hits: task.recall.hits, total: task.recall.total },
		drift: { alerts: task.driftAlerts },
		baseline: task.baseline,
	};
}

/** buildCompareDoc — one context-compare.v1 document; context-compare owns the verdict. */
function buildCompareDoc(loaded) {
	const arms = {};
	for (const armName of THRESHOLD_ARMS) {
		arms[armName] = { taskSet: TASK_SET, tasks: loaded.arms[armName].map(compareTask) };
	}
	return {
		schema: COMPARE_SCHEMA,
		taskSet: TASK_SET,
		simulated: loaded.simulated,
		provider: loaded.provider,
		model: loaded.model,
		quota: { limitUsd: loaded.quotaLimitUsd },
		arms,
	};
}

function summarizeArm(armName, tasks) {
	const sorted = [...tasks].sort((a, b) => a.taskId.localeCompare(b.taskId));
	const qualities = sorted.map((task) => task.quality);
	const tokens = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0 };
	let costUsd = 0;
	let driftAlerts = 0;
	let totalCalls = 0;
	let reRetrieved = 0;
	const after = { samples: 0, totalTokens: 0, maxTokens: null };
	const success = {
		tasks: 0,
		costUsd: 0,
		calls: 0,
		tokens: { input: 0, cacheRead: 0, cacheWrite: 0 },
		after: { samples: 0, totalTokens: 0, maxTokens: null },
		reRetrieved: 0,
	};
	const compaction = { count: 0, summaryChars: 0, repeatedGroups: 0, repeatedEvents: 0 };
	let recallHits = 0;
	let recallTotal = 0;
	for (const task of sorted) {
		const b = task.baseline;
		const actual = b.tokens.actual;
		tokens.input += actual.input;
		tokens.cacheRead += actual.cacheRead;
		tokens.cacheWrite += actual.cacheWrite;
		tokens.output += actual.output;
		tokens.total += actual.total;
		costUsd += b.cost.loggedUsd;
		driftAlerts += task.driftAlerts;
		recallHits += task.recall.hits;
		recallTotal += task.recall.total;
		const calls = b.tools && Number.isFinite(b.tools.calls) ? b.tools.calls : 0;
		const taskAfter = b.compactions && b.compactions.contextAfter ? b.compactions.contextAfter : null;
		const taskReRetrieved =
			b.retrieval && Number.isFinite(b.retrieval.reRetrievedAfterCompaction)
				? b.retrieval.reRetrievedAfterCompaction
				: 0;
		totalCalls += calls;
		reRetrieved += taskReRetrieved;
		if (taskAfter) {
			after.samples += taskAfter.samples;
			after.totalTokens += taskAfter.totalTokens;
			if (taskAfter.maxTokens !== null) {
				after.maxTokens = after.maxTokens === null ? taskAfter.maxTokens : Math.max(after.maxTokens, taskAfter.maxTokens);
			}
		}
		if (task.quality === 1) {
			success.tasks++;
			success.costUsd += b.cost.loggedUsd;
			success.calls += calls;
			success.tokens.input += actual.input;
			success.tokens.cacheRead += actual.cacheRead;
			success.tokens.cacheWrite += actual.cacheWrite;
			success.reRetrieved += taskReRetrieved;
			if (taskAfter) {
				success.after.samples += taskAfter.samples;
				success.after.totalTokens += taskAfter.totalTokens;
				if (taskAfter.maxTokens !== null) {
					success.after.maxTokens =
						success.after.maxTokens === null
							? taskAfter.maxTokens
							: Math.max(success.after.maxTokens, taskAfter.maxTokens);
				}
			}
		}
		compaction.count += b.compactions.count;
		compaction.summaryChars += b.compactions.summaryChars;
		compaction.repeatedGroups += b.compactions.repeated.length;
		compaction.repeatedEvents += b.compactions.repeated.reduce((sum, group) => sum + group.count, 0);
	}
	const cacheBase = tokens.input + tokens.cacheRead;
	const successCacheBase = success.tokens.input + success.tokens.cacheRead;
	return {
		arm: armName,
		tasks: sorted.length,
		quality: {
			mean: round6(qualities.reduce((sum, value) => sum + value, 0) / sorted.length),
			min: round6(Math.min(...qualities)),
			max: round6(Math.max(...qualities)),
		},
		recall: { hits: recallHits, total: recallTotal, rate: round6(recallHits / recallTotal) },
		tokens,
		cache: {
			readShare: cacheBase > 0 ? round6(tokens.cacheRead / cacheBase) : null,
			writeShare: cacheBase > 0 ? round6(tokens.cacheWrite / cacheBase) : null,
		},
		cost: { loggedUsd: round6(costUsd) },
		calls: {
			total: totalCalls,
			perSuccessfulTask: success.tasks > 0 ? round6(success.calls / success.tasks) : null,
		},
		contextAfterCompaction: {
			samples: after.samples,
			meanTokens: after.samples > 0 ? round6(after.totalTokens / after.samples) : null,
			maxTokens: after.maxTokens,
		},
		retrieval: { reRetrievedAfterCompaction: reRetrieved },
		perSuccessfulTask: {
			tasks: success.tasks,
			costLoggedUsd: round6(success.costUsd),
			costPerTask: success.tasks > 0 ? round6(success.costUsd / success.tasks) : null,
			calls: success.calls,
			callsPerTask: success.tasks > 0 ? round6(success.calls / success.tasks) : null,
			cache: {
				readTokens: success.tokens.cacheRead,
				writeTokens: success.tokens.cacheWrite,
				readShare: successCacheBase > 0 ? round6(success.tokens.cacheRead / successCacheBase) : null,
			},
			contextAfterCompaction: {
				samples: success.after.samples,
				meanTokens: success.after.samples > 0 ? round6(success.after.totalTokens / success.after.samples) : null,
				maxTokens: success.after.maxTokens,
			},
			reRetrievedAfterCompaction: success.reRetrieved,
		},
		drift: { alerts: driftAlerts },
		compaction: {
			count: compaction.count,
			summaryChars: compaction.summaryChars,
			repeatedGroups: compaction.repeatedGroups,
			repeatedEvents: compaction.repeatedEvents,
		},
	};
}

/** buildControlDoc — paired 120k baseline vs opt-in 120k canary, apart from the thresholds. */
function buildControlDoc(loaded) {
	const base = summarizeArm(BASELINE_ARM, loaded.arms[BASELINE_ARM]);
	const control = summarizeArm(CONTROL_ARM, loaded.arms[CONTROL_ARM]);
	if (base.compaction.repeatedEvents > 0) {
		throw new Error(
			`insufficient data: baseline arm ${BASELINE_ARM} has ${base.compaction.repeatedEvents} repeated identical compaction summary event(s); not a clean baseline`,
		);
	}
	const regressions = [];
	const qualityDelta = round6(control.quality.mean - base.quality.mean);
	const qualityStatus = base.quality.mean - control.quality.mean > 0 ? "regression" : "ok";
	if (qualityStatus === "regression") regressions.push("quality-drop");
	const recallDelta = round6(control.recall.rate - base.recall.rate);
	const recallStatus = base.recall.rate - control.recall.rate > 0 ? "regression" : "ok";
	if (recallStatus === "regression") regressions.push("recall-drop");
	const costDelta = round6(control.cost.loggedUsd - base.cost.loggedUsd);
	const costStatus = control.cost.loggedUsd - base.cost.loggedUsd > 0 ? "regression" : "ok";
	if (costStatus === "regression") regressions.push("cost-increase");
	const quotaStatus = control.cost.loggedUsd > loaded.quotaLimitUsd ||
		base.cost.loggedUsd > loaded.quotaLimitUsd ? "over" : "ok";
	if (quotaStatus === "over") regressions.push("over-quota");
	const driftDelta = control.drift.alerts - base.drift.alerts;
	const driftStatus = driftDelta > 0 ? "regression" : "ok";
	if (driftStatus === "regression") regressions.push("drift-increase");
	const compactionStatus = control.compaction.repeatedEvents > 0 ? "regression" : "ok";
	if (compactionStatus === "regression") regressions.push("compaction-loop");
	regressions.sort();

	let verdict;
	if (loaded.simulated) {
		verdict = {
			action: "none",
			clean: false,
			simulated: true,
			reason: "simulated observations never justify a control conclusion; record real sessions first",
			regressions,
		};
	} else if (regressions.length > 0) {
		verdict = {
			action: "control-regression",
			clean: false,
			simulated: false,
			reason: `120k canary shows regression(s) vs the 120k baseline: ${regressions.join(", ")}; keep the opt-in canary off`,
			regressions,
		};
	} else {
		verdict = {
			action: "control-clean",
			clean: true,
			simulated: false,
			reason: "opt-in 120k canary shows no regression vs the 120k baseline on this fixed task set",
			regressions,
		};
	}

	return {
		tool: TOOL,
		version: VERSION,
		schema: CONTROL_SCHEMA,
		notice: NOTICE,
		taskSet: TASK_SET,
		simulated: loaded.simulated,
		observer: loaded.observer,
		provider: loaded.provider,
		model: loaded.model,
		baselineArm: BASELINE_ARM,
		controlArm: CONTROL_ARM,
		taskIds: PACK.tasks.map((task) => task.taskId),
		arms: { [BASELINE_ARM]: base, [CONTROL_ARM]: control },
		deltas: {
			arm: CONTROL_ARM,
			comparedTo: BASELINE_ARM,
			qualityMean: qualityDelta,
			recallRate: recallDelta,
			costLoggedUsd: costDelta,
			tokensTotal: control.tokens.total - base.tokens.total,
			cacheReadShare:
				base.cache.readShare === null || control.cache.readShare === null
					? null
					: round6(control.cache.readShare - base.cache.readShare),
			driftAlerts: driftDelta,
			compactions: control.compaction.count - base.compaction.count,
			compactionSummaryChars: control.compaction.summaryChars - base.compaction.summaryChars,
		},
		checks: {
			quality: {
				status: qualityStatus,
				baseMean: base.quality.mean,
				armMean: control.quality.mean,
				delta: qualityDelta,
				allowedDrop: 0,
			},
			recall: {
				status: recallStatus,
				baseRate: base.recall.rate,
				armRate: control.recall.rate,
				delta: recallDelta,
				allowedDrop: 0,
			},
			cost: {
				status: costStatus,
				baseUsd: base.cost.loggedUsd,
				armUsd: control.cost.loggedUsd,
				deltaUsd: costDelta,
				allowedIncreaseUsd: 0,
			},
			quota: {
				status: quotaStatus,
				limitUsd: loaded.quotaLimitUsd,
				baseUsd: base.cost.loggedUsd,
				armUsd: control.cost.loggedUsd,
				withinQuota: quotaStatus === "ok",
			},
			drift: {
				status: driftStatus,
				baseAlerts: base.drift.alerts,
				armAlerts: control.drift.alerts,
				delta: driftDelta,
			},
			compaction: {
				status: compactionStatus,
				repeatedGroups: control.compaction.repeatedGroups,
				repeatedEvents: control.compaction.repeatedEvents,
				summaryChars: control.compaction.summaryChars,
			},
		},
		quota: {
			limitUsd: loaded.quotaLimitUsd,
			note: "subscription quota is reported separately and is never added to logged cost",
			byArm: {
				[BASELINE_ARM]: {
					loggedUsd: base.cost.loggedUsd,
					withinQuota: base.cost.loggedUsd <= loaded.quotaLimitUsd,
					headroomUsd: round6(loaded.quotaLimitUsd - base.cost.loggedUsd),
				},
				[CONTROL_ARM]: {
					loggedUsd: control.cost.loggedUsd,
					withinQuota: control.cost.loggedUsd <= loaded.quotaLimitUsd,
					headroomUsd: round6(loaded.quotaLimitUsd - control.cost.loggedUsd),
				},
			},
		},
		verdict,
	};
}

function formatPackText() {
	const lines = [];
	lines.push(`${TOOL}: fixed task pack ${PACK.taskSet} (${PACK.tasks.length} tasks, deterministic)`);
	for (const [key, value] of Object.entries(PACK.rubric)) lines.push(`rubric ${key}: ${value}`);
	lines.push("arms:");
	for (const [armName, description] of Object.entries(PACK.arms)) lines.push(`  ${armName}: ${description}`);
	for (const task of PACK.tasks) {
		lines.push("");
		lines.push(`${task.taskId} [${task.category}]: ${task.task}`);
		lines.push("  checks:");
		for (const check of task.checks) lines.push(`    ${check.id}: ${check.description}`);
		lines.push("  recall:");
		for (const question of task.recall) lines.push(`    ${question.id}: ${question.question} — ${question.hitMeans}`);
	}
	lines.push("");
	lines.push(`notice: ${NOTICE}`);
	return lines.join("\n");
}

async function main() {
	const opts = parseArgs(process.argv.slice(2));
	if (opts.command === "pack") {
		if (opts.json) process.stdout.write(`${JSON.stringify(PACK)}\n`);
		else process.stdout.write(`${formatPackText()}\n`);
		process.exit(0);
	}
	const loaded = await loadObservations(opts.observations, opts.command);
	requireRealIfAsked(loaded, opts);
	if (opts.command === "compare") {
		process.stdout.write(`${JSON.stringify(buildCompareDoc(loaded))}\n`);
		process.exit(0);
	}
	const report = buildControlDoc(loaded);
	process.stdout.write(`${JSON.stringify(report)}\n`);
	process.exit(report.verdict.action === "control-clean" ? 0 : 1);
}

main().catch((err) => {
	fail(err && err.message ? err.message : String(err));
});
