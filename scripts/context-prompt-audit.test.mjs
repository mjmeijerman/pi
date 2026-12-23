// Tests for bin/context-prompt-audit.mjs — the offline, read-only prompt and skills audit.
//
// Radar basis: blip 29 (Harness quality evaluation) and blip 36 (Agent instruction bloat).
// The CLI serves requirements 1, 2 and 5 of specs/areas/context-budget.md: exact instruction
// and skill sizes with budget attribution, duplicate-rule detection and unnecessary-load
// detection, deterministically and without printing any prompt or secret content.

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CLI = join(ROOT, "bin/context-prompt-audit.mjs");
const tmp = mkdtempSync(join(tmpdir(), "context-prompt-audit-"));

let n = 0;

function hash(value) {
	return createHash("sha256").update(value).digest("hex");
}

function bytes(text) {
	return Buffer.byteLength(text, "utf8");
}

function chars(text) {
	return Array.from(text).length;
}

function lines(text) {
	if (text === "") return 0;
	const parts = text.split(/\r?\n/);
	if (parts[parts.length - 1] === "") parts.pop();
	return parts.length;
}

/** writeFile — write one fixture file under a fresh root and return its relative path. */
function writeFixture(root, relPath, content) {
	const abs = join(root, relPath);
	mkdirSync(dirname(abs), { recursive: true });
	writeFileSync(abs, content);
	return relPath;
}

function makeRoot(files) {
	const root = join(tmp, `root-${n++}`);
	mkdirSync(root, { recursive: true });
	for (const [relPath, content] of Object.entries(files)) writeFixture(root, relPath, content);
	return root;
}

function run(args, opts = {}) {
	return spawnSync(process.execPath, [CLI, ...args], {
		encoding: "utf8",
		env: { ...process.env, ...(opts.env ?? {}) },
	});
}

function runJson(args, opts = {}) {
	const result = run(["--json", ...args], opts);
	assert.equal(result.status, 0, `CLI failed: ${result.stderr}`);
	const report = JSON.parse(result.stdout);
	assertNoNaN(report);
	return report;
}

function assertNoNaN(value, where = "report") {
	if (typeof value === "number") {
		assert.ok(Number.isFinite(value), `${where} must be finite, got ${value}`);
		return;
	}
	if (Array.isArray(value)) {
		value.forEach((item, i) => assertNoNaN(item, `${where}[${i}]`));
		return;
	}
	if (value && typeof value === "object") {
		for (const [key, item] of Object.entries(value)) assertNoNaN(item, `${where}.${key}`);
	}
}

const SECRET_MARKER = "SECRET_MARKER_never_print_this_value";

const PROJECT_AGENTS = `# Project rules

- Always run the build before opening a pull request.
- Always keep \`${SECRET_MARKER}\` out of every output and log file.
- Run \`bin/preflight\` after a change.
`;

const GLOBAL_AGENTS = `# Global rules

- Always keep SECRET_MARKER_never_print_this_value out of every output and   log file.
- Run bin/preflight after a change.
- Antwoord altijd in het Nederlands.
`;

const SPACE_RULES = `## This space is {{SPACE}}

- Every request is about {{PROJECT}} only.
`;

const ALPHA_DESCRIPTION = `Handles alpha widgets. Use when the task asks about alpha widgets (${SECRET_MARKER}).`;

const ALPHA_SKILL = `---
name: alpha
description: ${ALPHA_DESCRIPTION}
---

# Alpha

- Always run the build before opening a pull request.
- Rotate any leaked credential immediately.
`;

const BETA_DESCRIPTION = "Handles beta invoices and Dutch bookkeeping.";
const BETA_SKILL = `---
name: beta-tool
description: ${BETA_DESCRIPTION}
---

# Beta

- Send invoices before the end of the month.
`;

const HIDDEN_SKILL = `---
name: hidden
description: Secret internal workflow for quarterly audits.
disable-model-invocation: true
---

# Hidden

- Never print the audit key.
`;

const BROKEN_SKILL = `---
name: broken
---

# Broken

- This file has no description.
`;

const NO_FRONTMATTER = `# No frontmatter

- This skill has no frontmatter block.
`;

function baseFixture() {
	return makeRoot({
		"AGENTS.md": PROJECT_AGENTS,
		"agent/AGENTS.md": GLOBAL_AGENTS,
		"agent/space-rules.md": SPACE_RULES,
		"agent/skills/alpha-skill/SKILL.md": ALPHA_SKILL,
		"agent/skills/beta-tool/SKILL.md": BETA_SKILL,
		"agent/skills/hidden/SKILL.md": HIDDEN_SKILL,
		"agent/skills/broken/SKILL.md": BROKEN_SKILL,
		"agent/skills/nofm/SKILL.md": NO_FRONTMATTER,
	});
}

describe("context-prompt-audit: exact sizes and budget attribution", () => {
	test("inventory lists fixed instruction sources and skills with exact bytes, chars and lines", () => {
		const root = baseFixture();
		const report = runJson(["--root", root]);

		assert.equal(report.tool, "context-prompt-audit");
		assert.equal(report.root, ".");
		assert.equal(report.scope.contentsPrinted, false);
		assert.deepEqual(
			report.instructions.map((entry) => entry.path),
			["AGENTS.md", "agent/AGENTS.md", "agent/space-rules.md"],
		);
		const project = report.instructions.find((entry) => entry.path === "AGENTS.md");
		assert.equal(project.role, "project");
		assert.equal(project.bytes, bytes(PROJECT_AGENTS));
		assert.equal(project.chars, chars(PROJECT_AGENTS));
		assert.equal(project.lines, lines(PROJECT_AGENTS));
		assert.equal(project.sha256, hash(PROJECT_AGENTS));
		assert.equal(project.limitBytes, 8192);
		assert.equal(project.withinBudget, true);

		const global = report.instructions.find((entry) => entry.path === "agent/AGENTS.md");
		assert.equal(global.role, "global");
		assert.equal(global.limitBytes, 3840);
		assert.equal(global.bytes, bytes(GLOBAL_AGENTS));

		const space = report.instructions.find((entry) => entry.path === "agent/space-rules.md");
		assert.equal(space.role, "space");
		assert.equal(space.limitBytes, null);
		assert.equal(space.withinBudget, null);

		assert.deepEqual(
			report.skills.map((skill) => skill.name),
			["alpha", "beta-tool", "hidden"],
		);
		const alpha = report.skills.find((skill) => skill.name === "alpha");
		assert.equal(alpha.path, "agent/skills/alpha-skill/SKILL.md");
		assert.equal(alpha.bytes, bytes(ALPHA_SKILL));
		assert.equal(alpha.chars, chars(ALPHA_SKILL));
		assert.equal(alpha.lines, lines(ALPHA_SKILL));
		assert.equal(alpha.sha256, hash(ALPHA_SKILL));
		assert.equal(alpha.modelInvocable, true);
		const expectedBlock = [
			"  <skill>",
			"    <name>alpha</name>",
			`    <description>${ALPHA_DESCRIPTION.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}</description>`,
			"    <location>agent/skills/alpha-skill/SKILL.md</location>",
			"  </skill>",
		].join("\n");
		assert.equal(alpha.advertisement.advertised, true);
		assert.equal(alpha.advertisement.bytes, bytes(expectedBlock));
		assert.equal(alpha.advertisement.chars, chars(expectedBlock));

		const hidden = report.skills.find((skill) => skill.name === "hidden");
		assert.equal(hidden.modelInvocable, false);
		assert.deepEqual(hidden.advertisement, { advertised: false, bytes: 0, chars: 0 });

		const invalid = report.invalidSkills.map((entry) => [entry.path, entry.reason]);
		assert.deepEqual(invalid, [
			["agent/skills/broken/SKILL.md", "missing-description"],
			["agent/skills/nofm/SKILL.md", "missing-frontmatter"],
		]);
		assert.equal(report.missing.skillsMissingDescription, 1);
		assert.equal(report.missing.skillsMissingFrontmatter, 1);
		assert.equal(report.missing.skillsDirectoryPresent, true);
	});

	test("budget attribution adds exact bytes once and excludes non-advertised skills from ads", () => {
		const root = baseFixture();
		const report = runJson(["--root", root]);
		const budget = report.budget;
		assert.equal(budget.unit, "bytes");
		assert.equal(budget.tokenEstimate, "not computed");
		assert.deepEqual(budget.limits, {
			agentsMdBytes: 8192,
			globalAgentsMdBytes: 3840,
			skillLines: 150,
		});

		const instructionBytes =
			bytes(PROJECT_AGENTS) + bytes(GLOBAL_AGENTS) + bytes(SPACE_RULES);
		assert.equal(budget.attribution.instructions.files, 3);
		assert.equal(budget.attribution.instructions.bytes, instructionBytes);
		assert.equal(
			budget.attribution.instructions.chars,
			chars(PROJECT_AGENTS) + chars(GLOBAL_AGENTS) + chars(SPACE_RULES),
		);

		const alpha = report.skills.find((skill) => skill.name === "alpha");
		const beta = report.skills.find((skill) => skill.name === "beta-tool");
		const hidden = report.skills.find((skill) => skill.name === "hidden");
		const wrapper = bytes(
			[
				"The following skills provide specialized instructions for specific tasks.",
				"Use the read tool to load a skill's file when the task matches its description.",
				"Resolve relative paths against the skill's directory (parent of SKILL.md). Use absolute paths in tool calls.",
				"",
				"<available_skills>",
				"",
				"</available_skills>",
			].join("\n"),
		);
		const expectedAdBytes =
			wrapper + alpha.advertisement.bytes + beta.advertisement.bytes;
		assert.equal(budget.attribution.skillAdvertisements.skills, 2);
		assert.equal(budget.attribution.skillAdvertisements.wrapperBytes, wrapper);
		assert.equal(budget.attribution.skillAdvertisements.bytes, expectedAdBytes);
		assert.equal(hidden.advertisement.bytes, 0);

		const bodyBytes = bytes(ALPHA_SKILL) + bytes(BETA_SKILL) + bytes(HIDDEN_SKILL);
		assert.equal(budget.attribution.skillBodies.bytes, bodyBytes);
		assert.equal(budget.attribution.conditionalOnLoad.bytes, bodyBytes);
		assert.equal(
			budget.attribution.injectedPerTurn.bytes,
			instructionBytes + expectedAdBytes,
		);
		assert.deepEqual(budget.overBudget, []);

		const text = run(["--root", root]).stdout;
		assert.ok(text.includes("no token estimate"));
		assert.ok(text.includes(`injected per turn   ${instructionBytes + expectedAdBytes} B`));
	});

	test("byte and line limits are attributed to the named source when exceeded", () => {
		const longSkillBody = Array.from(
			{ length: 160 },
			(_, i) => `- Long skill rule number ${i + 1} with a unique tail.`,
		).join("\n");
		const longSkill = `---\nname: long-skill\ndescription: Handles long audits.\n---\n\n${longSkillBody}\n`;
		const root = makeRoot({
			"AGENTS.md": PROJECT_AGENTS,
			"agent/skills/long-skill/SKILL.md": longSkill,
		});
		const report = runJson(["--root", root], { env: { AGENTS_MD_LIMIT: "10" } });
		const project = report.instructions.find((entry) => entry.path === "AGENTS.md");
		assert.equal(project.limitBytes, 10);
		assert.equal(project.withinBudget, false);
		assert.equal(report.budget.limits.agentsMdBytes, 10);
		const over = report.budget.overBudget;
		assert.deepEqual(
			over.map((item) => [item.path, item.kind]),
			[
				["AGENTS.md", "bytes"],
				["agent/skills/long-skill/SKILL.md", "lines"],
			],
		);
		const lineItem = over.find((item) => item.kind === "lines");
		assert.equal(lineItem.limit, 150);
		assert.equal(lineItem.actual, lines(longSkill));
	});
});

describe("context-prompt-audit: duplicate rule detection", () => {
	test("normalised duplicates across instruction files and skills are grouped by sha256 with path:line", () => {
		const root = baseFixture();
		const report = runJson(["--root", root]);
		const dup = report.duplicates;

		const buildNorm = "always run the build before opening a pull request";
		const buildGroup = dup.groups.find((group) => group.sha256 === hash(buildNorm));
		assert.ok(buildGroup, "cross-file build rule must be detected");
		assert.equal(buildGroup.chars, chars(buildNorm));
		assert.deepEqual(buildGroup.occurrences, [
			{ path: "AGENTS.md", line: 3, scope: "instruction" },
			{ path: "agent/skills/alpha-skill/SKILL.md", line: 8, scope: "skill" },
		]);

		const secretNorm = `always keep ${SECRET_MARKER.toLowerCase()} out of every output and log file`;
		const secretGroup = dup.groups.find((group) => group.sha256 === hash(secretNorm));
		assert.ok(secretGroup, "case and whitespace variants must normalise to one group");
		assert.deepEqual(
			secretGroup.occurrences.map((occ) => `${occ.path}:${occ.line}`),
			["AGENTS.md:4", "agent/AGENTS.md:3"],
		);

		const preflightNorm = "run bin/preflight after a change";
		const preflightGroup = dup.groups.find((group) => group.sha256 === hash(preflightNorm));
		assert.ok(preflightGroup, "backtick differences must normalise to one group");
		assert.equal(preflightGroup.occurrences.length, 2);

		assert.equal(dup.groupCount, dup.groups.length);
		const expectedOccurrences = dup.groups.reduce((sum, g) => sum + g.occurrences.length, 0);
		assert.equal(dup.occurrenceCount, expectedOccurrences);
		const expectedChars = dup.groups.reduce(
			(sum, g) => sum + g.chars * (g.occurrences.length - 1),
			0,
		);
		assert.equal(dup.duplicateChars, expectedChars);
		assert.ok(dup.ignoredShortRules >= 0);
	});

	test("duplicates inside one file are found and rules in fenced code blocks are ignored", () => {
		const content = `# Rules

- Repeat this exact rule line here.
- Repeat this exact rule line here.
- Unique rule that appears once only.

\`\`\`md
- Repeat this exact rule line here.
\`\`\`
`;
		const root = makeRoot({ "AGENTS.md": content });
		const report = runJson(["--root", root]);
		const norm = "repeat this exact rule line here";
		const group = report.duplicates.groups.find((g) => g.sha256 === hash(norm));
		assert.ok(group);
		assert.deepEqual(group.occurrences, [
			{ path: "AGENTS.md", line: 3, scope: "instruction" },
			{ path: "AGENTS.md", line: 4, scope: "instruction" },
		]);
		assert.equal(report.duplicates.groupCount, 1);
	});
});

describe("context-prompt-audit: unnecessary skill loads", () => {
	test("--task and --loaded identify irrelevant loaded skills, misses and unknown names", () => {
		const root = baseFixture();
		const task = "fix the alpha widget";
		const report = runJson(["--root", root, "--task", task, "--loaded", "alpha,beta-tool,ghost"]);
		const loads = report.loads;
		assert.equal(loads.taskProvided, true);
		assert.equal(loads.taskCharacters, chars(task));
		assert.equal(loads.loadedProvided, true);
		assert.deepEqual(loads.loaded, ["alpha", "beta-tool"]);
		assert.deepEqual(loads.unknownLoaded, ["ghost"]);
		assert.ok(loads.relevant.includes("alpha"));
		assert.ok(!loads.relevant.includes("beta-tool"));
		assert.deepEqual(loads.unnecessary, [
			{
				name: "beta-tool",
				path: "agent/skills/beta-tool/SKILL.md",
				bytes: bytes(BETA_SKILL),
				chars: chars(BETA_SKILL),
				reason: "task does not mention the skill name or any description term",
			},
		]);
		assert.deepEqual(loads.missed, []);
		const alpha = report.skills.find((skill) => skill.name === "alpha");
		const beta = report.skills.find((skill) => skill.name === "beta-tool");
		assert.equal(alpha.relevance, true);
		assert.equal(beta.relevance, false);
		assert.equal(
			report.budget.attribution.loaded.bytes,
			bytes(ALPHA_SKILL) + bytes(BETA_SKILL),
		);
		assert.deepEqual(report.budget.attribution.loaded.names, ["alpha", "beta-tool"]);
	});

	test("a task without a matching loaded skill reports it as missed; description terms route too", () => {
		const root = baseFixture();
		const noLoads = runJson(["--root", root, "--task", "write Dutch documentation for invoices"]);
		assert.deepEqual(noLoads.loads.loaded, []);
		assert.deepEqual(noLoads.loads.unknownLoaded, []);
		assert.deepEqual(
			noLoads.loads.missed.map((entry) => entry.name),
			["beta-tool"],
		);
		assert.deepEqual(noLoads.loads.unnecessary, []);
		const beta = noLoads.skills.find((skill) => skill.name === "beta-tool");
		assert.equal(beta.relevance, true);
	});

	test("--loaded without --task is a usage error and never guesses relevance", () => {
		const root = baseFixture();
		const result = run(["--root", root, "--loaded", "alpha"]);
		assert.equal(result.status, 2);
		assert.match(result.stderr, /--loaded requires --task/);
	});
});

describe("context-prompt-audit: no content or secrets leak and output is stable", () => {
	test("text and JSON output never print prompt text, rule text, descriptions or secrets", () => {
		const root = baseFixture();
		const marker = "RULE_MARKER_never_print_rule_text";
		writeFixture(
			root,
			"agent/space-rules.md",
			`## This space is {{SPACE}}\n\n- A rule containing ${marker} stays private.\n`,
		);
		const jsonRun = run(["--json", "--root", root, "--task", "fix the alpha widget", "--loaded", "alpha,beta-tool"]);
		const textRun = run(["--root", root, "--task", "fix the alpha widget", "--loaded", "alpha,beta-tool"]);
		assert.equal(jsonRun.status, 0);
		assert.equal(textRun.status, 0);
		const combined = `${jsonRun.stdout}${jsonRun.stderr}${textRun.stdout}${textRun.stderr}`;
		for (const forbidden of [
			SECRET_MARKER,
			marker,
			"Always run the build before opening",
			"Rotate any leaked credential",
			"Handles beta invoices",
			"fix the alpha widget",
			"Never print the audit key",
		]) {
			assert.ok(!combined.includes(forbidden), `output leaked: ${forbidden}`);
		}
		const report = JSON.parse(jsonRun.stdout);
		assert.equal(report.scope.contentsPrinted, false);
	});

	test("identical input gives byte-identical output, also from a different root path", () => {
		const root = baseFixture();
		const copy = join(tmp, `copy-${n++}`);
		cpSync(root, copy, { recursive: true });

		const args = ["--root", root, "--task", "fix the alpha widget", "--loaded", "alpha,beta-tool"];
		const first = run(["--json", ...args]);
		const second = run(["--json", ...args]);
		assert.equal(first.status, 0);
		assert.equal(first.stdout, second.stdout);

		const copied = run([
			"--json",
			"--root",
			copy,
			"--task",
			"fix the alpha widget",
			"--loaded",
			"alpha,beta-tool",
		]);
		assert.equal(copied.status, 0);
		assert.equal(copied.stdout, first.stdout, "repo-relative output must not depend on the root path");

		const textFirst = run(["--root", root, "--task", "fix the alpha widget", "--loaded", "alpha,beta-tool"]);
		const textSecond = run(["--root", copy, "--task", "fix the alpha widget", "--loaded", "alpha,beta-tool"]);
		assert.equal(textFirst.stdout, textSecond.stdout);
	});
});

describe("context-prompt-audit: missing inputs and usage errors", () => {
	test("an absent agent directory and absent skills are reported, not crashed on", () => {
		const root = makeRoot({ "AGENTS.md": "# Only project rules\n\n- One rule here.\n" });
		const report = runJson(["--root", root]);
		assert.deepEqual(
			report.instructions.map((entry) => entry.path),
			["AGENTS.md"],
		);
		assert.deepEqual(report.missing.absentInstructionRoles, ["global", "space"]);
		assert.equal(report.missing.skillsDirectoryPresent, false);
		assert.deepEqual(report.skills, []);
		assert.deepEqual(report.invalidSkills, []);
		assert.equal(report.budget.attribution.skillAdvertisements.bytes, 0);
		assert.equal(report.budget.attribution.skillAdvertisements.wrapperBytes, 0);
		assert.equal(report.budget.attribution.injectedPerTurn.bytes, bytes("# Only project rules\n\n- One rule here.\n"));
		assert.deepEqual(report.duplicates.groups, []);
	});

	test("name falls back to the directory name and folded descriptions parse", () => {
		const skill = `---
description: >
  Handles orbit widgets
  for the lab.
---

# Orbit

- Keep the orbit list sorted.
`;
		const root = makeRoot({ "agent/skills/orbit/SKILL.md": skill });
		const report = runJson(["--root", root]);
		assert.equal(report.skills.length, 1);
		const orbit = report.skills[0];
		assert.equal(orbit.name, "orbit");
		assert.equal(orbit.advertisement.advertised, true);
		assert.ok(orbit.advertisement.bytes > 0);
		const withTask = runJson(["--root", root, "--task", "sort the orbit widgets"]);
		assert.equal(withTask.skills[0].relevance, true);
	});

	test("usage errors exit 2; --help exits 0 and missing root is named", () => {
		const root = makeRoot({});
		const help = run(["--help"]);
		assert.equal(help.status, 0);
		assert.match(help.stdout, /Usage: node bin\/context-prompt-audit\.mjs/);
		assert.match(run(["--bogus"]).stderr, /unknown flag/);
		assert.equal(run(["--bogus"]).status, 2);
		assert.equal(run(["--root"]).status, 2);
		assert.equal(run(["--root", root, "extra"]).status, 2);
		assert.equal(run(["--root", join(root, "missing")]).status, 2);
		assert.equal(run(["--root", root, "--task", "   "]).status, 2);
		assert.equal(run(["--root", root, "--loaded"]).status, 2);
		assert.equal(run(["--root", join(root, "AGENTS.md")]).status, 2);
	});
});
