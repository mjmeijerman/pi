/**
 * Covers agent/extensions/context-skill-routing.ts: opt-in registration, the
 * supported `before_agent_start` prompt-shape mutation, fail-open routing on
 * unknown and ambiguous requests, always-on/safety skills never omitted,
 * explicit `/skill:name` and slash commands left alone, hidden skills still
 * discoverable and loadable through their SKILL.md paths, bounded work, and a
 * measured byte reduction on identical synthetic multilingual fixtures.
 *
 * All fixtures are synthetic and live in a temp directory outside the
 * repository. No test reads or writes ~/.pi sessions, memory, settings or
 * credentials, and no test makes a network or model call.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { createFakePi } from "./helpers/fake-pi.ts";
import { loadRealModule } from "./stubs/real-packages.mjs";

const mod = await import("../context-skill-routing.ts");
const register = mod.default;
const {
	AMBIGUITY_MARGIN,
	CONCEPTS,
	DEFAULT_ALWAYS_KEEP,
	ENABLE_ENV,
	KEEP_ENV,
	MAX_PROMPT_CHARS,
	MIN_PROMPT_TOKENS,
	MIN_SCORE,
	SECTION_NAME,
	decideSkills,
	formatSkillsSection,
	isEnabled,
	keepList,
	promptBlocksRouting,
	scoreSkills,
	tokenize,
} = mod;

const realSkills = await loadRealModule("pi-coding-agent", "dist/core/skills.js");
const realSystemPrompt = await loadRealModule("pi-coding-agent", "dist/core/system-prompt.js");
const realFormat = realSkills?.formatSkillsForPrompt as ((skills: any[], tool?: string) => string) | undefined;
const missingReal = "real @earendil-works/pi-coding-agent dist/core/skills.js not found";
const missingPromptModule = "real @earendil-works/pi-coding-agent dist/core/system-prompt.js not found";

const ROOT = mkdtempSync(join(tmpdir(), "skill-routing-"));
process.on("exit", () => {
	try {
		rmSync(ROOT, { recursive: true, force: true });
	} catch {
		/* temp dir already gone */
	}
});

function skill(name: string, description: string, extra: Record<string, unknown> = {}) {
	const baseDir = join(ROOT, name);
	mkdirSync(baseDir, { recursive: true });
	const filePath = join(baseDir, "SKILL.md");
	writeFileSync(filePath, `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`, "utf8");
	return { name, description, filePath, baseDir, sourceInfo: { source: "synthetic" }, disableModelInvocation: false, ...extra };
}

const CATALOG = [
	skill(
		"agenda-builder",
		"Builds an overview of all activities and events in the Dutch Achterhoek region for a date window, with theater and municipal agendas.",
	),
	skill(
		"cost-optimizer",
		"Minimizes token usage and cost across all responses and tool use. Eliminates redundant tokens while preserving quality.",
	),
	skill(
		"git-helper",
		"Branch naming, conventional commits, syncing a branch and reading CI on a pull request.",
	),
	skill(
		"mystery-tool",
		"Handles frobnication of quux widgets with deterministic splines.",
	),
	skill(
		"pattern-grader",
		"Turn a Valentina pattern into a seam-only SVG with all sizes and a 1:1 PDF.",
	),
	skill(
		"quiz-maker",
		"Run an interactive multiple-choice questionnaire or trivia quiz with the user.",
	),
	skill(
		"repo-audit",
		"Scan a git repository for security vulnerabilities, dependency CVEs and leaked secrets. Use when asked to audit or scan a repo.",
	),
	skill(
		"secret-guard",
		"Protects secrets (passwords, API keys, tokens) from leaking to the model, git, logs or third parties.",
	),
	skill(
		"ui-reviewer",
		"Review interface design, CSS layout, accessibility (WCAG) and responsive components.",
	),
];

function decide(prompt: string, overrides: Record<string, unknown> = {}) {
	return decideSkills({
		skills: CATALOG,
		messageType: "user",
		prompt,
		enabled: true,
		keep: [],
		env: {},
		...overrides,
	});
}

function names(list: { name: string }[]): string[] {
	return list.map((entry) => entry.name).sort();
}

describe("context-skill-routing: opt-in and registration", () => {
	test("disabled unless the env flag is exactly 1 or true", () => {
		assert.equal(isEnabled({}), false);
		assert.equal(isEnabled({ [ENABLE_ENV]: "0" }), false);
		assert.equal(isEnabled({ [ENABLE_ENV]: "yes" }), false);
		assert.equal(isEnabled({ [ENABLE_ENV]: "1" }), true);
		assert.equal(isEnabled({ [ENABLE_ENV]: "true" }), true);
	});

	test("with the flag off the handler leaves the catalog untouched", async () => {
		const { pi, emit } = createFakePi();
		register(pi);
		const previous = process.env[ENABLE_ENV];
		delete process.env[ENABLE_ENV];
		try {
			const options: any = {
				skills: CATALOG.map((entry) => ({ ...entry })),
				sections: {},
			};
			const results = await emit(
				"before_agent_start",
				{ type: "before_agent_start", messageType: "user", prompt: "scan this repository for security vulnerabilities", systemPromptOptions: options },
				{},
			);
			assert.deepEqual(results, [undefined]);
			assert.equal(options.skills.length, CATALOG.length);
			assert.equal(options.sections[SECTION_NAME], undefined);
		} finally {
			if (previous === undefined) delete process.env[ENABLE_ENV];
			else process.env[ENABLE_ENV] = previous;
		}
	});

	test("the opt-in flag is the documented PI_CONTEXT_SKILL_ROUTING variable read from process.env", () => {
		assert.equal(ENABLE_ENV, "PI_CONTEXT_SKILL_ROUTING");
		assert.equal(isEnabled({ PI_CONTEXT_SKILL_ROUTING: "1" }), true);
		const previous = process.env.PI_CONTEXT_SKILL_ROUTING;
		process.env.PI_CONTEXT_SKILL_ROUTING = "true";
		try {
			assert.equal(isEnabled(), true);
		} finally {
			if (previous === undefined) delete process.env.PI_CONTEXT_SKILL_ROUTING;
			else process.env.PI_CONTEXT_SKILL_ROUTING = previous;
		}
	});

	test("keepList reads trimmed lowercased names from the env", () => {
		assert.equal(KEEP_ENV, "PI_CONTEXT_SKILL_ROUTING_KEEP");
		assert.deepEqual(keepList({ [KEEP_ENV]: " foo , BAR ,, " }), ["foo", "bar"]);
		assert.deepEqual(keepList({ PI_CONTEXT_SKILL_ROUTING_KEEP: " foo , BAR ,, " }), ["foo", "bar"]);
		assert.deepEqual(keepList({}), []);
	});
});

describe("context-skill-routing: fail-open decisions", () => {
	test("unknown requests leave the full catalog advertised", () => {
		const decision = decide("herschrijf deze paragraaf in het Nederlands");
		assert.equal(decision.mode, "full");
		assert.equal(decision.reason, "no-match");
		assert.equal(decision.kept.length, CATALOG.length);
		assert.equal(decision.note, "");
	});

	test("ambiguous requests leave the full catalog advertised", () => {
		const decision = decide("review de interface design en maak een quiz");
		const topScores = decision.scores.slice(0, 2);
		assert.ok(topScores[0].score >= MIN_SCORE, JSON.stringify(topScores));
		assert.ok(topScores[0].score - topScores[1].score < AMBIGUITY_MARGIN, JSON.stringify(topScores));
		assert.equal(decision.mode, "full");
		assert.equal(decision.reason, "ambiguous");
	});

	test("non-user runs, slash commands and expanded skill blocks are untouched", () => {
		assert.equal(decide("scan this repository for security vulnerabilities", { messageType: "custom" }).reason, "not-a-user-turn");
		assert.equal(decide("/help").reason, "slash-command");
		assert.equal(decide("/skill:repo-audit this repository").reason, "slash-command");
		assert.equal(
			decide('<skill name="repo-audit" location="/tmp/SKILL.md">\nscan this repository for security vulnerabilities\n</skill>').reason,
			"expanded-skill-command",
		);
		assert.equal(decide("ok").reason, "prompt-too-short");
		assert.equal(decide("   ").reason, "empty-prompt");
	});

	test("fewer than two advertised skills cannot save anything", () => {
		const decision = decideSkills({
			skills: [CATALOG[7]],
			messageType: "user",
			prompt: "scan this repository for security vulnerabilities",
			enabled: true,
			keep: [],
			env: {},
		});
		assert.equal(decision.mode, "full");
		assert.equal(decision.reason, "too-few-skills");
	});

	test("a note that costs more than it saves fails open", () => {
		const tiny = [
			{ name: "agenda-tool", description: "events", filePath: "/x/agenda-tool/SKILL.md" },
			{ name: "other-tool", description: "other", filePath: "/x/other-tool/SKILL.md" },
		];
		const decision = decideSkills({
			skills: tiny,
			messageType: "user",
			prompt: "maak een agenda met events voor dit weekend",
			enabled: true,
			keep: [],
			env: {},
		});
		assert.equal(decision.mode, "full");
		assert.equal(decision.reason, "no-saving");
	});

	test("promptBlocksRouting names the reason and prompt tokens are bounded", () => {
		assert.equal(promptBlocksRouting("/skill:quiz-maker", CATALOG as any), "slash-command");
		assert.equal(promptBlocksRouting(`<skill name="x" location="/x">\n...\n</skill>`, CATALOG as any), "expanded-skill-command");
		const long = `${"agenda ".repeat(2000)}${"quiz ".repeat(2000)}`;
		assert.ok(long.length > MAX_PROMPT_CHARS);
		assert.equal(decide(long).mode, "full", "beyond MAX_PROMPT_CHARS the text is ignored, so nothing proves a match");
		assert.ok(tokenize("Activiteiten in de Achterhoek").includes("activiteit"));
	});
});

describe("context-skill-routing: routing and always-keep", () => {
	test("a clear English request advertises the one skill it needs and keeps safety skills", () => {
		const decision = decide("scan this repository for security vulnerabilities and dependency CVEs");
		assert.equal(decision.mode, "routed");
		assert.deepEqual(names(decision.kept), ["cost-optimizer", "repo-audit", "secret-guard"]);
		assert.equal(decision.hidden.length, CATALOG.length - 3);
		assert.ok(decision.scores[0].score >= MIN_SCORE);
		assert.ok(decision.savedBytes > 0);
		assert.ok(decision.afterBytes < decision.beforeBytes);
	});

	test("always-on and safety skills are never withheld", () => {
		const decision = decide("maak een patroon voor een jurk met maten");
		assert.equal(decision.mode, "routed");
		for (const always of DEFAULT_ALWAYS_KEEP) assert.ok(names(decision.kept).includes(always));
		assert.ok(names(decision.kept).includes("pattern-grader"));
		assert.ok(!names(decision.kept).includes("quiz-maker"));
	});

	test("ALWAYS_KEEP_RE keeps whole delimiter-bounded guard names and nothing else", () => {
		const catalog = [
			...CATALOG,
			skill("guard", "unrelated words for a fixture"),
			skill("myguard-tool", "unrelated words for a fixture"),
			skill("guardrail-tool", "unrelated words for a fixture"),
		];
		const decision = decideSkills({
			skills: catalog,
			messageType: "user",
			prompt: "scan this repository for security vulnerabilities and dependency CVEs",
			enabled: true,
			keep: [],
			env: {},
		});
		assert.equal(decision.mode, "routed");
		const kept = names(decision.kept);
		assert.ok(kept.includes("guard"), "a name that is exactly a guard keyword stays");
		assert.ok(!kept.includes("myguard-tool"), "a keyword inside a longer word is not a guard name");
		assert.ok(!kept.includes("guardrail-tool"), "a keyword with a letter suffix is not a guard name");
	});

	test("an env keep list and a prompt-named skill are never withheld", () => {
		const withEnv = decideSkills({
			skills: CATALOG,
			messageType: "user",
			prompt: "commit en push deze branch naar github",
			enabled: true,
			keep: ["pattern-grader"],
			env: {},
		});
		assert.equal(withEnv.mode, "routed");
		assert.ok(names(withEnv.kept).includes("git-helper"));
		assert.ok(names(withEnv.kept).includes("pattern-grader"));
		assert.ok(!names(withEnv.kept).includes("quiz-maker"));

		const named = decide("gebruik mystery-tool voor deze taak");
		assert.equal(named.mode, "routed");
		assert.ok(names(named.kept).includes("mystery-tool"));
	});

	test("hidden skills stay discoverable and loadable: note names each skill and its SKILL.md path", () => {
		const decision = decide("scan this repository for security vulnerabilities and dependency CVEs");
		assert.ok(decision.note.includes("with the read tool"));
		for (const skill of decision.hidden) {
			const line = `- ${skill.name}: ${skill.filePath}`;
			assert.ok(decision.note.includes(line), `note misses ${line}`);
			assert.ok(readFileSync(skill.filePath, "utf8").includes(`name: ${skill.name}`), "hidden skill file still readable");
		}
		for (const kept of decision.kept) assert.ok(!decision.note.includes(`- ${kept.name}:`), "kept skill must not be listed as hidden");
	});

	test("skills hidden from model invocation by Pi stay in the array untouched", () => {
		const disabled = skill("private-tool", "handles frobnication privately", { disableModelInvocation: true });
		const catalog = [...CATALOG, disabled];
		const decision = decideSkills({
			skills: catalog,
			messageType: "user",
			prompt: "scan this repository for security vulnerabilities and dependency CVEs",
			enabled: true,
			keep: [],
			env: {},
		});
		assert.equal(decision.mode, "routed");
		assert.ok(decision.kept.includes(disabled));
		assert.ok(!decision.hidden.includes(disabled));
	});

	test("input array, skill objects and order are untouched and the decision is deterministic", () => {
		const catalog = CATALOG.map((entry) => ({ ...entry }));
		const snapshot = JSON.stringify(catalog);
		const prompt = "maak een overzicht van alle activiteiten en evenementen in de achterhoek dit weekend";
		const first = decideSkills({ skills: catalog, messageType: "user", prompt, enabled: true, keep: [], env: {} });
		const second = decideSkills({ skills: catalog, messageType: "user", prompt, enabled: true, keep: [], env: {} });
		assert.equal(JSON.stringify(catalog), snapshot);
		assert.deepEqual(first, second);
		const keptOrder = first.kept.map((entry: any) => entry.name);
		const catalogOrder = catalog.map((entry) => entry.name).filter((name) => keptOrder.includes(name));
		assert.deepEqual(keptOrder, catalogOrder);
	});

	test("routing needs no filesystem: skills with paths that do not exist route identically", () => {
		const nowhere = CATALOG.map((entry) => ({ ...entry, filePath: `/nonexistent/${entry.name}/SKILL.md` }));
		const fromDisk = decide("scan this repository for security vulnerabilities and dependency CVEs");
		const fromNowhere = decideSkills({
			skills: nowhere,
			messageType: "user",
			prompt: "scan this repository for security vulnerabilities and dependency CVEs",
			enabled: true,
			keep: [],
			env: {},
		});
		assert.deepEqual(names(fromNowhere.kept), names(fromDisk.kept));
		assert.equal(fromNowhere.mode, "routed");
	});

	test("an explicit skill block does not change the skill file on disk", () => {
		const before = readFileSync(CATALOG[5].filePath, "utf8");
		const decision = decide('<skill name="quiz-maker" location="x">\nRun an interactive quiz with the user.\n</skill>');
		assert.equal(decision.mode, "full");
		assert.equal(readFileSync(CATALOG[5].filePath, "utf8"), before);
	});
});

describe("context-skill-routing: multilingual fixtures and measured bytes", () => {
	const cases: { label: string; prompt: string; expected: string }[] = [
		{ label: "English", prompt: "scan this repository for security vulnerabilities and dependency CVEs", expected: "repo-audit" },
		{ label: "Dutch", prompt: "maak een overzicht van alle activiteiten en evenementen in de achterhoek dit weekend", expected: "agenda-builder" },
		{ label: "German", prompt: "prüfe das Repository auf Sicherheitslücken und Schwachstellen", expected: "repo-audit" },
		{ label: "Dutch ui", prompt: "review de interface design en css layout voor toegankelijkheid", expected: "ui-reviewer" },
	];

	for (const item of cases) {
		test(`${item.label}: routes to ${item.expected} and saves bytes on the identical fixture`, () => {
			const decision = decide(item.prompt);
			assert.equal(decision.mode, "routed", `${item.label} failed open: ${decision.reason} ${JSON.stringify(decision.scores.slice(0, 3))}`);
			const kept = names(decision.kept);
			assert.ok(kept.includes(item.expected), `${item.label} advertised ${kept.join(",")}`);
			assert.equal(decision.beforeBytes, formatSkillsSection(CATALOG as any).length);
			assert.equal(decision.afterBytes, formatSkillsSection(decision.kept as any).length + decision.note.length);
			assert.ok(decision.savedBytes > 0);
			assert.ok(decision.savedBytes === decision.beforeBytes - decision.afterBytes);
			assert.ok(
				decision.afterBytes / decision.beforeBytes < 0.75,
				`${item.label}: after ${decision.afterBytes} of ${decision.beforeBytes} bytes is not a reduction`,
			);
		});
	}
});

describe("context-skill-routing: supported prompt shape", () => {
	test("formatSkillsSection matches the installed formatSkillsForPrompt byte for byte", { skip: realFormat ? false : missingReal }, () => {
		assert.equal(formatSkillsSection(CATALOG as any, "read"), realFormat!(CATALOG, "read"));
		assert.equal(formatSkillsSection(CATALOG as any, "bash"), realFormat!(CATALOG, "bash"));
		const withDisabled = [...CATALOG, { name: "hidden-by-pi", description: "never advertised", filePath: "/x/SKILL.md", disableModelInvocation: true }];
		assert.equal(formatSkillsSection(withDisabled as any, "read"), realFormat!(withDisabled, "read"));
	});

	test(
		"mutating systemPromptOptions.skills changes only the rendered <skills> section and adds <skill_routing>",
		{ skip: realSystemPrompt ? false : missingPromptModule },
		async () => {
			const { pi, emit } = createFakePi();
			register(pi);
			const previous = process.env[ENABLE_ENV];
			process.env[ENABLE_ENV] = "1";
			try {
				const prompt = "scan this repository for security vulnerabilities and dependency CVEs";
				const options = realSystemPrompt!.normalizeBuildSystemPromptOptions({
					cwd: "/tmp/project",
					selectedTools: ["read", "bash"],
					contextFiles: [{ path: "/tmp/project/AGENTS.md", content: "always-on instructions stay" }],
					skills: CATALOG.map((entry) => ({ ...entry })),
					sections: {},
				});
				const result = await emit(
					"before_agent_start",
					{ type: "before_agent_start", messageType: "user", prompt, systemPromptOptions: options },
					{},
				);
				assert.deepEqual(result, [undefined], "the handler injects no message and forces no prompt");

				const sections = realSystemPrompt!.buildSystemPromptSections(options);
				assert.ok(sections.skills.includes("<name>repo-audit</name>"));
				assert.ok(sections.skills.includes("<name>secret-guard</name>"));
				assert.ok(!sections.skills.includes("<name>quiz-maker</name>"), "hidden skill must not be advertised");
				assert.ok(!sections.skills.includes("trivia quiz"), "hidden description must not be in the prompt");
				assert.equal(sections.skills, `<skills>\n${formatSkillsSection(decide(prompt).kept as any).trim()}\n</skills>`);

				const routed = realSystemPrompt!.buildSystemPromptSections(
					realSystemPrompt!.normalizeBuildSystemPromptOptions({ cwd: "/tmp/project", selectedTools: ["read"], skills: [CATALOG[5]] }),
				);
				assert.ok(!routed[SECTION_NAME], "untouched input renders no skill_routing section");
				assert.ok(sections[SECTION_NAME], "routed input renders the skill_routing section");
				assert.ok(sections[SECTION_NAME].includes(`<skill_routing>`));
				assert.ok(sections[SECTION_NAME].includes(CATALOG[5].filePath), "hidden skill path is loadable from the note");

				assert.ok(sections.project_context.includes("always-on instructions stay"), "always-on context is preserved");
				assert.ok(sections.rules.includes("Use bash"), "tool rules are preserved");
				assert.ok(sections.docs, "docs section is preserved");
			} finally {
				if (previous === undefined) delete process.env[ENABLE_ENV];
				else process.env[ENABLE_ENV] = previous;
			}
		},
	);

	test(
		"a routed turn followed by an unknown turn removes the note again (fail-open is reversible)",
		{ skip: realSystemPrompt ? false : missingPromptModule },
		async () => {
			const { pi, emit } = createFakePi();
			register(pi);
			const previous = process.env[ENABLE_ENV];
			process.env[ENABLE_ENV] = "1";
			try {
				const known = realSystemPrompt!.normalizeBuildSystemPromptOptions({
					cwd: "/tmp/project",
					selectedTools: ["read"],
					skills: CATALOG.map((entry) => ({ ...entry })),
				});
				await emit("before_agent_start", { type: "before_agent_start", messageType: "user", prompt: "scan this repository for security vulnerabilities", systemPromptOptions: known }, {});
				const routedSections = realSystemPrompt!.buildSystemPromptSections(known);
				assert.ok(routedSections[SECTION_NAME]);

				const unknownOptions = realSystemPrompt!.normalizeBuildSystemPromptOptions({
					cwd: "/tmp/project",
					selectedTools: ["read"],
					skills: CATALOG.map((entry) => ({ ...entry })),
				});
				await emit("before_agent_start", { type: "before_agent_start", messageType: "user", prompt: "herschrijf deze paragraaf", systemPromptOptions: unknownOptions }, {});
				const fullSections = realSystemPrompt!.buildSystemPromptSections(unknownOptions);
				assert.equal(fullSections[SECTION_NAME], undefined);
				assert.equal(fullSections.skills, `<skills>\n${formatSkillsSection(CATALOG as any).trim()}\n</skills>`);
				const patch = realSystemPrompt!.diffSystemPromptSections(
					{ skills: routedSections.skills, [SECTION_NAME]: routedSections[SECTION_NAME] },
					{ skills: fullSections.skills },
				);
				assert.equal(patch[SECTION_NAME], null, "Pi removes the note through its own section diff");
			} finally {
				if (previous === undefined) delete process.env[ENABLE_ENV];
				else process.env[ENABLE_ENV] = previous;
			}
		},
	);

	test("every CONCEPTS term scores a prompt against a skill carrying that concept", () => {
		for (const [concept, terms] of Object.entries(CONCEPTS)) {
			const anchor = terms[0];
			const catalog = [{ name: `${anchor}-tool`, description: "unrelated words", filePath: `/x/${concept}/SKILL.md` }];
			for (const term of terms) {
				const scores = scoreSkills(catalog as any, term);
				assert.ok(scores[0].score > 0, `term ${JSON.stringify(term)} should route to the ${concept} concept`);
			}
		}
	});

	test("scoreSkills weights name matches over description matches", () => {
		const catalog = [
			{ name: "alpha-tool", description: "unrelated words", filePath: "/x/alpha/SKILL.md" },
			{ name: "beta-tool", description: "alpha is mentioned here", filePath: "/x/beta/SKILL.md" },
		];
		const scores = scoreSkills(catalog as any, "use alpha to fix this");
		assert.equal(scores[0].name, "alpha-tool");
		assert.ok(scores[0].score > scores[1].score);
		assert.ok(scores[1].score > 0);
	});
});
