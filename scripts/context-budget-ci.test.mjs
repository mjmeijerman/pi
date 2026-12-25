// Tests for scripts/context-budget-ci.mjs and its discovered CI entry point
// scripts/test-context-budget-ci.sh — requirement 26 of specs/areas/context-budget.md.
//
// Radar basis: blip 29 (Harness quality evaluation) and blip 26 (Context profiling).
// They pin the discovery contract scripts/ci-offline.sh globs, the measured footprint
// baseline (bytes from bin/context-prompt-audit.mjs, never a token estimate), the
// meaningful-regression margin and the gate boundary profiles including the preserved
// 120k worker limit. Every case is offline and read-only; fixtures live under one
// mktemp directory and are synthetic boundary values, not session measurements.

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CI = join(ROOT, "scripts/context-budget-ci.mjs");
const SHELL_SUITE = join(ROOT, "scripts/test-context-budget-ci.sh");
const AUDIT = join(ROOT, "bin/context-prompt-audit.mjs");
const GATE = join(ROOT, "scripts/context-budget-gate.sh");
const TMP = mkdtempSync(join(tmpdir(), "context-budget-ci-test-"));

let n = 0;

function runCi(args, opts = {}) {
	return spawnSync(process.execPath, [CI, ...args], {
		encoding: "utf8",
		env: { ...process.env, ...(opts.env ?? {}) },
	});
}

function runCiAt(cli, args) {
	return spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
}

function auditJson(root) {
	const res = spawnSync(process.execPath, [AUDIT, "--json", "--root", root], { encoding: "utf8" });
	assert.equal(res.status, 0, `audit failed: ${res.stderr}`);
	return JSON.parse(res.stdout);
}

/** fixtureRoot — copy the tracked default instruction/skill tree so the real baseline applies. */
function fixtureRoot() {
	const root = join(TMP, `root-${n++}`);
	mkdirSync(root, { recursive: true });
	for (const rel of ["AGENTS.md", "agent/AGENTS.md", "agent/space-rules.md"]) {
		cpSync(join(ROOT, rel), join(root, rel));
	}
	const skills = join(ROOT, "agent/skills");
	if (existsSync(skills)) cpSync(skills, join(root, "agent/skills"), { recursive: true });
	else mkdirSync(join(root, "agent/skills"), { recursive: true });
	return root;
}

describe("discovery", () => {
	test("the shell suite is named for the scripts/test-*.sh CI glob", () => {
		assert.ok(existsSync(SHELL_SUITE), "scripts/test-context-budget-ci.sh is missing");
		const discovered = readdirSync(join(ROOT, "scripts")).filter((name) => /^test-.*\.sh$/.test(name));
		assert.ok(
			discovered.includes("test-context-budget-ci.sh"),
			`scripts/test-*.sh glob does not see the suite: ${discovered.join(", ")}`,
		);
		const runner = readFileSync(join(ROOT, "scripts/ci-offline.sh"), "utf8");
		assert.ok(runner.includes('"$DIR"/test-*.sh'), "ci-offline.sh no longer globs scripts/test-*.sh");
	});

	test("the shell suite is valid bash", () => {
		const res = spawnSync("bash", ["-n", SHELL_SUITE], { encoding: "utf8" });
		assert.equal(res.status, 0, `bash -n failed: ${res.stderr}`);
	});
});

describe("enforce measured footprint", () => {
	test("the real tracked tree passes and names the measured bytes", () => {
		const audit = auditJson(ROOT);
		const res = runCi(["enforce", "--root", ROOT]);
		assert.equal(res.status, 0, `enforce failed: ${res.stdout}\n${res.stderr}`);
		assert.match(res.stdout, /^context-budget-ci: enforce PASS/m);
		const attribution = audit.budget.attribution;
		for (const [name, bytes] of [
			["instructions", attribution.instructions.bytes],
			["skillAdvertisements", attribution.skillAdvertisements.bytes],
			["injectedPerTurn", attribution.injectedPerTurn.bytes],
			["skillBodies", attribution.skillBodies.bytes],
		]) {
			assert.ok(
				res.stdout.includes(`footprint ${name} bytes=${bytes} `),
				`missing measured ${name}=${bytes} in:\n${res.stdout}`,
			);
		}
		assert.ok(res.stdout.includes("baseline_source=node bin/context-prompt-audit.mjs --json commit="));
		assert.ok(res.stdout.includes("repo_limits over=0 status=ok"));
	});

	test("output is byte-identical across runs (deterministic)", () => {
		const a = runCi(["enforce", "--root", ROOT]);
		const b = runCi(["enforce", "--root", ROOT]);
		assert.equal(a.status, 0);
		assert.equal(a.stdout, b.stdout);
	});

	test("--json reports the same checks as a structured result", () => {
		const res = runCi(["enforce", "--root", ROOT, "--json"]);
		assert.equal(res.status, 0, res.stderr);
		const report = JSON.parse(res.stdout);
		assert.equal(report.ok, true);
		assert.equal(report.checks.length, 4);
		for (const check of report.checks) {
			assert.equal(check.status, "ok", check.name);
			assert.ok(check.ceiling >= check.baseline, check.name);
			assert.equal(check.measured > check.ceiling, false, check.name);
		}
		assert.deepEqual(report.overBudget, []);
	});

	test("an unchanged fixture copy of the tree passes", () => {
		const root = fixtureRoot();
		const res = runCi(["enforce", "--root", root]);
		assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
	});

	test("small growth inside the tolerance margin still passes", () => {
		const root = fixtureRoot();
		appendFileSync(join(root, "agent/space-rules.md"), `\n- padding ${"x".repeat(40)}\n`);
		const res = runCi(["enforce", "--root", root]);
		assert.equal(res.status, 0, `within-tolerance growth should pass:\n${res.stdout}`);
	});

	test("controlled instruction regression fails and names the measurement", () => {
		const root = fixtureRoot();
		appendFileSync(join(root, "agent/space-rules.md"), `\n${"- an extra rule line for the regression case\n".repeat(60)}`);
		const audit = auditJson(root);
		const res = runCi(["enforce", "--root", root]);
		assert.equal(res.status, 1, `regression should fail:\n${res.stdout}\n${res.stderr}`);
		assert.match(res.stdout, /^context-budget-ci: enforce FAIL/m);
		assert.ok(
			res.stdout.includes(
				`footprint injectedPerTurn bytes=${audit.budget.attribution.injectedPerTurn.bytes} `,
			),
			res.stdout,
		);
		assert.ok(res.stdout.includes("footprint injectedPerTurn bytes="));
		assert.match(res.stdout, /footprint injectedPerTurn bytes=\d+ baseline=\d+ ceiling=\d+ delta=\+\d+ status=over/);
		assert.match(res.stdout, /footprint instructions bytes=\d+ baseline=\d+ ceiling=\d+ delta=\+\d+ status=over/);
	});

	test("controlled skill-body regression fails on skillBodies", () => {
		const root = fixtureRoot();
		const skillDir = join(root, "agent/skills/regression-fixture");
		mkdirSync(skillDir, { recursive: true });
		writeFileSync(
			join(skillDir, "SKILL.md"),
			`---\nname: regression-fixture\ndescription: Fixture skill for the context budget CI regression test.\n---\n\n${"Body line for the regression fixture.\n".repeat(120)}`,
		);
		const audit = auditJson(root);
		const res = runCi(["enforce", "--root", root]);
		assert.equal(res.status, 1, `skill regression should fail:\n${res.stdout}`);
		assert.match(res.stdout, /footprint skillBodies bytes=\d+ baseline=\d+ ceiling=\d+ delta=\+\d+ status=over/);
		assert.ok(
			res.stdout.includes(`footprint skillBodies bytes=${audit.budget.attribution.skillBodies.bytes} `),
			res.stdout,
		);
	});
});

describe("gate profiles", () => {
	test("all deterministic baseline profiles behave at and over budget", () => {
		const res = runCi(["gate-profiles"]);
		assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
		assert.match(res.stdout, /^context-budget-ci: gate-profiles PASS/m);
		for (const [name, budget] of [
			["boss-32k", 32000],
			["canary-40k", 40000],
			["worker-120k", 120000],
		]) {
			assert.ok(
				res.stdout.includes(`profile ${name} budget=${budget} status=ok`),
				`missing profile ${name} budget ${budget} in:\n${res.stdout}`,
			);
		}
	});

	test("--json names the gate's measured boundary lines including 120k", () => {
		const res = runCi(["gate-profiles", "--json"]);
		assert.equal(res.status, 0, res.stderr);
		const report = JSON.parse(res.stdout);
		assert.equal(report.ok, true);
		assert.equal(report.profiles.length, 3);
		const worker = report.profiles.find((p) => p.name === "worker-120k");
		assert.ok(worker, "worker-120k profile missing");
		assert.equal(worker.budget, 120000);
		const at = worker.outcomes.find((o) => o.kind === "at-budget");
		const over = worker.outcomes.find((o) => o.kind === "over-budget");
		assert.equal(at.contextTokens, 120000);
		assert.equal(at.measuredLine, "context_tokens=120000 budget=120000 status=ok");
		assert.equal(over.contextTokens, 120001);
		assert.equal(over.measuredLine, "context_tokens=120001 budget=120000 status=over");
		assert.equal(over.exit, 1);
		assert.ok(over.output.some((line) => line.includes("context-budget-gate: FAIL")));
	});

	test("a gate that never fails makes the profile check fail", () => {
		const fake = join(TMP, `fake-repo-${n++}`);
		mkdirSync(join(fake, "scripts"), { recursive: true });
		mkdirSync(join(fake, "bin"), { recursive: true });
		cpSync(CI, join(fake, "scripts/context-budget-ci.mjs"));
		cpSync(AUDIT, join(fake, "bin/context-prompt-audit.mjs"));
		writeFileSync(
			join(fake, "scripts/context-budget-gate.sh"),
			'#!/usr/bin/env bash\necho "context-budget-gate: PASS"\nexit 0\n',
		);
		const res = runCiAt(join(fake, "scripts/context-budget-ci.mjs"), ["gate-profiles"]);
		assert.equal(res.status, 1, `a gate that always passes must not count green:\n${res.stdout}`);
		assert.match(res.stdout, /^context-budget-ci: gate-profiles FAIL/m);
		assert.ok(res.stdout.includes("status=broken"), res.stdout);
	});

	test("a missing audit CLI is a named error, not a pass", () => {
		const fake = join(TMP, `no-audit-${n++}`);
		mkdirSync(join(fake, "scripts"), { recursive: true });
		cpSync(CI, join(fake, "scripts/context-budget-ci.mjs"));
		const res = runCiAt(join(fake, "scripts/context-budget-ci.mjs"), ["enforce", "--root", ROOT]);
		assert.equal(res.status, 2, `${res.stdout}\n${res.stderr}`);
		assert.match(res.stderr, /^context-budget-ci: /m);
		assert.ok(res.stderr.includes("audit CLI"), res.stderr);
	});
});

describe("usage", () => {
	test("--help exits 0 and names the commands", () => {
		const res = runCi(["--help"]);
		assert.equal(res.status, 0);
		assert.ok(res.stdout.includes("enforce"));
		assert.ok(res.stdout.includes("gate-profiles"));
	});

	test("an unknown command exits 2", () => {
		const res = runCi(["nonsense"]);
		assert.equal(res.status, 2);
		assert.match(res.stderr, /unknown command/);
	});
});
