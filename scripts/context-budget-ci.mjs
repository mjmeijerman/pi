#!/usr/bin/env node
/**
 * context-budget-ci — the automatic offline CI wiring for the context budget gate.
 *
 * Radar basis: blip 29 (Harness quality evaluation: a gate whose passing case was never
 * run is a gate that can go dead quietly) and blip 26 (Context profiling). It lands
 * requirement 26 of specs/areas/context-budget.md: CI fails above the agreed context /
 * cost budget and names the measurement, offline and deterministically.
 *
 * It is discovered by CI with no workflow edit: scripts/test-context-budget-ci.sh matches
 * the scripts/test-*.sh contract scripts/ci-offline.sh globs.
 *
 * Two things it enforces:
 *
 *   enforce        runs bin/context-prompt-audit.mjs --json over the tracked default
 *                  instruction and skill footprint (AGENTS.md sources, space rules, every
 *                  agent/skills/[...]/SKILL.md) and compares the measured bytes against the
 *                  baseline measured on the same tree. Exact bytes, never a token estimate:
 *                  the audit does not estimate tokens and neither does this gate. A growth
 *                  above the declared tolerance is a meaningful regression, fails with the
 *                  measured numbers, and is answered by updating BASELINE in this file in
 *                  the same change. The audit's own hard limits (AGENTS.md bytes, skill
 *                  lines) are checked too.
 *
 *   gate-profiles  exercises scripts/context-budget-gate.sh against deterministic boundary
 *                  profiles for the fixed limits in specs/areas/context-budget.md:
 *                  boss-32k (32000), canary-40k (40000) and worker-120k (120000, preserved).
 *                  Each profile feeds a synthetic fixture at the budget (must PASS) and one
 *                  byte over it (must FAIL and print the measured number). The fixtures are
 *                  synthetic boundary values, not session measurements: no cost or token
 *                  count here is a claim about a real session.
 *
 * Usage:
 *   node scripts/context-budget-ci.mjs enforce [--root DIR] [--json]
 *   node scripts/context-budget-ci.mjs gate-profiles [--json]
 *   node scripts/context-budget-ci.mjs --help
 *
 * Exit: 0 within budget and gate behaves; 1 a measured regression or a broken gate;
 * 2 usage error, missing audit CLI or unreadable audit report.
 *
 * Limits: reads the audited tree and the gate script only; writes only temp fixture files
 * under TMPDIR; never touches sessions, settings, memory, credentials or the network and
 * makes no model call.
 */

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import process from "node:process";

const TOOL = "context-budget-ci";
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const AUDIT = join(REPO_ROOT, "bin/context-prompt-audit.mjs");
const GATE = join(REPO_ROOT, "scripts/context-budget-gate.sh");
const GATE_TOOL = "context-budget-gate";

// Deterministic measurement, not an estimate: exact UTF-8 bytes from
// `node bin/context-prompt-audit.mjs --json` on branch skills-packages-off (skills and two packages removed).
// Raise a number here only in the change that grows the footprint, with its measurement.
const BASELINE = {
	commit: "skills-packages-off",
	measuredOn: "2026-12-25",
	command: "node bin/context-prompt-audit.mjs --json",
	components: {
		instructions: 14310,
		skillAdvertisements: 0,
		injectedPerTurn: 14310,
		skillBodies: 0,
	},
};

// A regression is meaningful when measured growth passes this margin. The audit is
// byte-exact and deterministic so nothing here is noise allowance for measurement jitter;
// 2% lets a short rule or description edit through while a new skill (its body is ~16k
// bytes) or a new block of instructions fails CI until the baseline is raised on purpose.
const TOLERANCE_PERCENT = 2;

// Fixed limits from specs/areas/context-budget.md: Boss 32k target, 40k canary, 120k
// workers (kept as-is until the same-task comparison shows no regression).
const PROFILES = [
	{ name: "boss-32k", maxContext: 32000 },
	{ name: "canary-40k", maxContext: 40000 },
	{ name: "worker-120k", maxContext: 120000 },
];

const HELP = `Usage: node scripts/context-budget-ci.mjs [enforce] [--root DIR] [--json]
       node scripts/context-budget-ci.mjs gate-profiles [--json]
       node scripts/context-budget-ci.mjs --help

Commands:
  enforce        measure the tracked default instruction/skill footprint with
                 bin/context-prompt-audit.mjs --json and fail on a meaningful regression
                 above the measured baseline (tolerance: ${TOLERANCE_PERCENT}% of the baseline bytes)
  gate-profiles  exercise scripts/context-budget-gate.sh at deterministic boundaries for
                 boss-32k, canary-40k and worker-120k

Flags:
  --root DIR     audit DIR instead of this checkout (enforce only)
  --json         one JSON document on stdout instead of the text report
  --help, -h     this help

Exit: 0 within budget; 1 measured regression or failing gate profile; 2 usage or audit error.`;

function fail(message) {
	process.stderr.write(`${TOOL}: ${message}\n`);
	process.exit(2);
}

function ceilingFor(baseline) {
	return Math.ceil((baseline * (100 + TOLERANCE_PERCENT)) / 100);
}

function readComponent(report, name) {
	const attribution = report?.budget?.attribution;
	const table = {
		instructions: attribution?.instructions,
		skillAdvertisements: attribution?.skillAdvertisements,
		injectedPerTurn: attribution?.injectedPerTurn,
		skillBodies: attribution?.skillBodies,
	};
	const entry = table[name];
	if (!entry || typeof entry.bytes !== "number" || !Number.isFinite(entry.bytes)) {
		throw new Error(`audit report has no finite byte count for ${name}`);
	}
	return entry.bytes;
}

/** evaluateFootprint — pure comparison of one audit JSON report against BASELINE. */
function evaluateFootprint(report) {
	const checks = [];
	for (const [name, baseline] of Object.entries(BASELINE.components)) {
		const measured = readComponent(report, name);
		const ceiling = ceilingFor(baseline);
		const delta = measured - baseline;
		checks.push({
			name,
			measured,
			baseline,
			ceiling,
			delta,
			status: measured > ceiling ? "over" : "ok",
		});
	}
	const overBudget = Array.isArray(report?.budget?.overBudget) ? report.budget.overBudget : [];
	const ok = checks.every((c) => c.status === "ok") && overBudget.length === 0;
	return { ok, tolerancePercent: TOLERANCE_PERCENT, checks, overBudget };
}

function runAudit(root) {
	const run = spawnSync(process.execPath, [AUDIT, "--json", "--root", root], {
		encoding: "utf8",
		env: { ...process.env, LC_ALL: "C" },
	});
	if (run.error) throw new Error(`cannot run audit CLI ${AUDIT}: ${run.error.message}`);
	if (run.status !== 0) {
		const why = (run.stderr || "").trim() || `exit ${run.status}`;
		throw new Error(`audit CLI failed: ${why}`);
	}
	try {
		return JSON.parse(run.stdout);
	} catch (err) {
		throw new Error(`audit CLI printed unreadable JSON: ${err.message}`);
	}
}

function enforce(root, json) {
	const report = runAudit(root);
	let result;
	try {
		result = evaluateFootprint(report);
	} catch (err) {
		fail(err.message);
	}
	if (json) {
		process.stdout.write(
			`${JSON.stringify({ command: "enforce", root, baseline: BASELINE, ...result }, null, 2)}\n`,
		);
		return result.ok ? 0 : 1;
	}
	const lines = [`${TOOL}: enforce ${result.ok ? "PASS" : "FAIL"} (tolerance=${TOLERANCE_PERCENT}%)`];
	for (const c of result.checks) {
		const delta = c.delta >= 0 ? `+${c.delta}` : String(c.delta);
		lines.push(
			`footprint ${c.name} bytes=${c.measured} baseline=${c.baseline} ceiling=${c.ceiling} delta=${delta} status=${c.status}`,
		);
	}
	if (result.overBudget.length === 0) {
		lines.push("repo_limits over=0 status=ok");
	} else {
		for (const item of result.overBudget) {
			lines.push(
				`repo_limits path=${item.path} kind=${item.kind} actual=${item.actual} limit=${item.limit} status=over`,
			);
		}
	}
	lines.push(`baseline_source=${BASELINE.command} commit=${BASELINE.commit} measured=${BASELINE.measuredOn}`);
	process.stdout.write(`${lines.join("\n")}\n`);
	return result.ok ? 0 : 1;
}

function gateProfiles(json) {
	const results = [];
	const dir = mkdtempSync(join(tmpdir(), "context-budget-ci-"));
	try {
		for (const profile of PROFILES) {
			const cases = [
				{ kind: "at-budget", value: profile.maxContext, expectExit: 0, expectStatus: "ok", expectVerdict: "PASS" },
				{ kind: "over-budget", value: profile.maxContext + 1, expectExit: 1, expectStatus: "over", expectVerdict: "FAIL" },
			];
			const outcomes = [];
			for (const c of cases) {
				const fixture = join(dir, `${profile.name}-${c.kind}.json`);
				// Synthetic boundary fixture, explicitly labelled: contextTokens is the profile
				// edge being exercised and costUsd is zero, never a claim about a measured session.
				writeFileSync(
					fixture,
					`${JSON.stringify({
						fixture: "synthetic-boundary",
						profile: profile.name,
						contextTokens: c.value,
						costUsd: 0,
					})}\n`,
				);
				const run = spawnSync(
					"bash",
					[GATE, "--input", fixture, "--max-context", String(profile.maxContext), "--max-cost", "0"],
					{ encoding: "utf8", env: { ...process.env, LC_ALL: "C" } },
				);
				const out = run.stdout ?? "";
				const wantLine = `context_tokens=${c.value} budget=${profile.maxContext} status=${c.expectStatus}`;
				const ok =
					!run.error &&
					run.status === c.expectExit &&
					out.includes(`${GATE_TOOL}: ${c.expectVerdict}`) &&
					out.includes(wantLine);
				outcomes.push({
					kind: c.kind,
					contextTokens: c.value,
					budget: profile.maxContext,
					expectedExit: c.expectExit,
					exit: run.status,
					status: ok ? "ok" : "unexpected",
					error: run.error ? run.error.message : undefined,
					measuredLine: wantLine,
					output: out.trim().split("\n"),
				});
			}
			const ok = outcomes.every((o) => o.status === "ok");
			results.push({ name: profile.name, budget: profile.maxContext, ok, outcomes });
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
	const ok = results.length === PROFILES.length && results.every((r) => r.ok);
	if (json) {
		process.stdout.write(`${JSON.stringify({ command: "gate-profiles", ok, profiles: results }, null, 2)}\n`);
		return ok ? 0 : 1;
	}
	const lines = [`${TOOL}: gate-profiles ${ok ? "PASS" : "FAIL"}`];
	for (const r of results) {
		const detail = r.outcomes
			.map((o) => `${o.kind}:exit=${o.exit === null ? "null" : o.exit}:${o.status}`)
			.join(" ");
		lines.push(`profile ${r.name} budget=${r.budget} status=${r.ok ? "ok" : "broken"} ${detail}`);
		for (const o of r.outcomes) {
			if (o.status !== "ok") {
				lines.push(`  unexpected ${o.kind}: expected exit ${o.expectedExit} with '${o.measuredLine}'`);
				lines.push(`  output: ${o.output.join(" | ") || "(empty)"}`);
			}
		}
	}
	process.stdout.write(`${lines.join("\n")}\n`);
	return ok ? 0 : 1;
}

function main(argv) {
	let command = "";
	let root = REPO_ROOT;
	let json = false;
	let i = 0;
	if (argv.length > 0 && !argv[0].startsWith("-")) {
		command = argv[0];
		i = 1;
	}
	for (; i < argv.length; i++) {
		const arg = argv[i];
		switch (arg) {
			case "--json":
				json = true;
				break;
			case "--root": {
				const value = argv[++i];
				if (!value) fail("--root needs a directory");
				root = resolve(value);
				break;
			}
			case "-h":
			case "--help":
				process.stdout.write(`${HELP}\n`);
				return 0;
			default:
				fail(`unknown option ${arg} (try --help)`);
		}
	}
	if (command === "") command = "enforce";
	if (command === "enforce") {
		try {
			return enforce(root, json);
		} catch (err) {
			fail(err.message);
		}
	}
	if (command === "gate-profiles") {
		if (root !== REPO_ROOT) fail("--root is only for enforce");
		return gateProfiles(json);
	}
	fail(`unknown command ${command} (try --help)`);
}

process.exitCode = main(process.argv.slice(2));
