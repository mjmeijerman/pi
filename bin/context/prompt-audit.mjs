#!/usr/bin/env node
/**
 * context-prompt-audit — offline, read-only, deterministic inventory of the harness
 * instruction files and skills that Pi puts in front of a model.
 *
 * Radar basis: blip 29 (Harness quality evaluation) and blip 36 (Agent instruction bloat).
 * This is the prompt/skills instrument for specs/areas/context-budget.md (requirements 1, 2
 * and 5). `bin/context-audit baseline` measures what a session actually used from supplied
 * session JSONL; this CLI measures what the harness is about to inject from the tree itself.
 * The two do not overlap.
 *
 * Usage:
 *   bin/context-audit prompt-audit [--json] [--root DIR] [--task TEXT]
 *                                      [--loaded NAME[,NAME]] [--help]
 *
 * What it reads (fixed paths, never a directory scan outside agent/skills):
 *   - instruction sources: agent/AGENTS.override.md or agent/AGENTS.md (global),
 *     AGENTS.override.md or AGENTS.md (project root), and agent/space-rules.md when present
 *   - skills: every agent/skills/?? /SKILL.md below --root, with name/description frontmatter
 *
 * What it reports (metadata only — never file text, rule text, descriptions or secrets):
 *   - exact source sizes: bytes, Unicode code points and lines, plus a sha256 per file
 *   - budget attribution in bytes: instructions, skill advertisements (Pi's exact <skill>
 *     block format with repo-relative location), skill bodies, injected-per-turn and
 *     conditional-on-load totals, plus the repo's own byte/line limits
 *   - duplicate rules: markdown list items and numbered rules normalised (case, whitespace,
 *     backticks/emphasis, trailing punctuation) and grouped by sha256, with path:line only
 *   - unnecessary loads: given --task TEXT (and optionally --loaded a,b), a deterministic
 *     token-overlap check against each skill's name and description. No task text is printed.
 *
 * Exit: 0 an audit report (findings never fail the audit), 2 a usage or root error.
 *
 * Limits: no token estimate is made (bytes and characters are exact); fragment lengths are
 * UTF-8 bytes and Unicode code points; the skill advertisement location is repo-relative so
 * the same fixture under a different directory produces byte-identical output. This is a
 * measurement instrument, not a gate and not a claim of savings.
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import process from "node:process";

const TOOL = "context-prompt-audit";
const VERSION = 1;
const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const DEFAULT_AGENTS_MD_LIMIT = 8192;
const GLOBAL_AGENTS_MD_LIMIT = 3840;
const SKILL_LINES_LIMIT = 150;
const MIN_RULE_CHARS = 8;
const MAX_SKILLS_DEPTH = 8;

const HELP = `Usage: bin/context-audit prompt-audit [--json] [--root DIR] [--task TEXT]
                                        [--loaded NAME[,NAME]] [--help]

  Offline, read-only, deterministic audit of harness instruction files and the skill
  inventory. It never prints file contents, rule text, skill descriptions or secrets,
  never writes, never uses the network and never calls a model.

Flags:
  --json                one JSON document on stdout instead of the text report
  --root DIR            audit DIR instead of this checkout (paths stay relative to DIR)
  --task TEXT           task text for deterministic skill relevance; TEXT is never printed
  --loaded NAME[,NAME]  skill bodies loaded for that task (repeatable). Without --task this
                        is a usage error; omitted means no skill body was loaded.
  --help, -h            this help

Reported:
  budget       exact bytes/chars: instructions, skill advertisements, skill bodies,
               injected-per-turn, conditional-on-load, and the repo's own limits
  instructions each fixed source with bytes, chars, lines, sha256 and budget verdict
  skills       each SKILL.md with name, path, sizes, advertisement size and relevance
  duplicates   normalised rule groups by sha256 with path:line occurrences, never text
  loads        relevant, unnecessary and missed skills for --task, with wasted bytes
  missing      absent instruction roles, invalid skills and ignored short rules

Exit: 0 a report (findings do not fail the audit), 2 a usage or root error.`;

const SKILLS_PROMPT_PREFIX = `The following skills provide specialized instructions for specific tasks.
Use the read tool to load a skill's file when the task matches its description.
Resolve relative paths against the skill's directory (parent of SKILL.md). Use absolute paths in tool calls.

<available_skills>`;
const SKILLS_PROMPT_SUFFIX = "</available_skills>";

/** Words too generic to route a skill from a task; routing boilerplate is included. */
const STOPWORDS = new Set([
	"the", "and", "for", "with", "from", "this", "that", "these", "those", "you", "your",
	"are", "was", "were", "will", "would", "should", "could", "can", "may", "might", "must",
	"shall", "not", "all", "any", "only", "also", "has", "have", "had", "been", "being",
	"its", "their", "there", "then", "than", "when", "where", "which", "while", "who", "why",
	"how", "what", "into", "onto", "upon", "over", "under", "about", "after", "before",
	"between", "through", "during", "without", "within", "using", "use", "uses", "used",
	"ask", "asks", "asked", "user", "users", "task", "tasks", "work", "works", "working",
	"make", "makes", "made", "doing", "done", "does", "help", "helps", "helping", "give",
	"gives", "based", "need", "needs", "needed", "want", "wants", "just", "very", "more",
	"most", "some", "such", "each", "every", "other", "others", "same", "different", "new",
	"old", "good", "best", "better", "thing", "things", "type", "types", "kind", "kinds",
	"way", "ways", "part", "parts", "one", "two", "first", "second", "next", "last",
	"handles", "handling", "handle", "provides", "provide", "specialized", "instructions",
	"specific", "extract", "minimizes", "minimize", "across", "responses", "tool", "tools",
	"skill", "skills", "prompt", "prompts",
]);

function fail(message) {
	process.stderr.write(`${TOOL}: ${message}\n`);
	process.exit(2);
}

function byteLength(text) {
	return Buffer.byteLength(text, "utf8");
}

function charLength(text) {
	return Array.from(text).length;
}

function lineCount(text) {
	if (text === "") return 0;
	const parts = text.split(/\r?\n/);
	if (parts.length > 0 && parts[parts.length - 1] === "") parts.pop();
	return parts.length;
}

function sha256(value) {
	return createHash("sha256").update(value).digest("hex");
}

function posix(path) {
	return path.split(sep).join("/");
}

function xmlEscape(text) {
	return text
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&apos;");
}

function agentsMdLimit() {
	const raw = process.env.AGENTS_MD_LIMIT;
	if (raw === undefined || raw === "") return DEFAULT_AGENTS_MD_LIMIT;
	const parsed = Number.parseInt(raw, 10);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_AGENTS_MD_LIMIT;
}

function parseArgs(argv) {
	const opts = {
		json: false,
		root: DEFAULT_ROOT,
		task: undefined,
		loaded: [],
		loadedProvided: false,
	};
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--json") {
			opts.json = true;
		} else if (arg === "--help" || arg === "-h") {
			process.stdout.write(`${HELP}\n`);
			process.exit(0);
		} else if (arg === "--root") {
			if (i + 1 >= argv.length) fail("--root needs a directory");
			opts.root = resolve(argv[++i]);
		} else if (arg.startsWith("--root=")) {
			opts.root = resolve(arg.slice("--root=".length));
		} else if (arg === "--task") {
			if (i + 1 >= argv.length) fail("--task needs text");
			opts.task = argv[++i];
		} else if (arg.startsWith("--task=")) {
			opts.task = arg.slice("--task=".length);
		} else if (arg === "--loaded") {
			if (i + 1 >= argv.length) fail("--loaded needs a comma-separated skill name list");
			opts.loadedProvided = true;
			for (const name of argv[++i].split(",")) {
				const trimmed = name.trim();
				if (trimmed) opts.loaded.push(trimmed);
			}
		} else if (arg.startsWith("--loaded=")) {
			opts.loadedProvided = true;
			for (const name of arg.slice("--loaded=".length).split(",")) {
				const trimmed = name.trim();
				if (trimmed) opts.loaded.push(trimmed);
			}
		} else if (arg.startsWith("-")) {
			fail(`unknown flag: ${arg}`);
		} else {
			fail(`unexpected argument: ${arg}`);
		}
	}
	if (opts.task !== undefined && opts.task.trim() === "") fail("--task must not be empty");
	if (opts.loadedProvided && opts.task === undefined) fail("--loaded requires --task");
	if (!existsSync(opts.root)) fail(`root does not exist: ${opts.root}`);
	if (!statSync(opts.root).isDirectory()) fail(`root is not a directory: ${opts.root}`);
	return opts;
}

function readSource(root, relPath) {
	const abs = join(root, relPath);
	const buffer = readFileSync(abs);
	const content = buffer.toString("utf8");
	return { abs, relPath, buffer, content };
}

const INSTRUCTION_SOURCES = [
	{
		role: "global",
		candidates: ["agent/AGENTS.override.md", "agent/AGENTS.md"],
		limitBytes: () => GLOBAL_AGENTS_MD_LIMIT,
	},
	{
		role: "project",
		candidates: ["AGENTS.override.md", "AGENTS.md"],
		limitBytes: () => agentsMdLimit(),
	},
	{
		role: "space",
		candidates: ["agent/space-rules.md"],
		limitBytes: () => null,
	},
];

function loadInstructions(root) {
	const entries = [];
	const absentRoles = [];
	for (const source of INSTRUCTION_SOURCES) {
		const picked = source.candidates.find((candidate) => {
			const abs = join(root, candidate);
			return existsSync(abs) && statSync(abs).isFile();
		});
		if (!picked) {
			absentRoles.push(source.role);
			continue;
		}
		const { buffer, content } = readSource(root, picked);
		const bytes = buffer.length;
		const limitBytes = source.limitBytes();
		entries.push({
			path: posix(picked),
			role: source.role,
			bytes,
			chars: charLength(content),
			lines: lineCount(content),
			sha256: sha256(buffer),
			limitBytes,
			withinBudget: limitBytes === null ? null : bytes <= limitBytes,
			_content: content,
		});
	}
	entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	return { entries, absentRoles };
}

function walkSkillFiles(dir, depth) {
	if (depth > MAX_SKILLS_DEPTH || !existsSync(dir) || !statSync(dir).isDirectory()) return [];
	const found = [];
	const names = readdirSync(dir).sort();
	for (const name of names) {
		if (name === "node_modules" || name === ".git") continue;
		const abs = join(dir, name);
		let stat;
		try {
			stat = statSync(abs);
		} catch {
			continue;
		}
		if (stat.isDirectory()) {
			found.push(...walkSkillFiles(abs, depth + 1));
		} else if (stat.isFile() && name === "SKILL.md") {
			found.push(abs);
		}
	}
	return found;
}

function parseFrontmatter(text) {
	const match = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
	if (!match) return { found: false, data: {}, body: text, header: "" };
	const data = {};
	const lines = match[1].split(/\r?\n/);
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		if (!line.trim() || line.trim().startsWith("#")) continue;
		const keyMatch = /^([A-Za-z0-9_.-]+):\s*(.*)$/.exec(line);
		if (!keyMatch) continue;
		const key = keyMatch[1];
		let value = keyMatch[2].trim();
		if (value === ">" || value === "|" || value === ">-" || value === "|-") {
			const block = [];
			while (i + 1 < lines.length) {
				const next = lines[i + 1];
				if (next.trim() === "" || /^\s+/.test(next)) {
					i++;
					block.push(next.trim());
				} else {
					break;
				}
			}
			value = value.startsWith(">")
				? block.filter((part) => part !== "").join(" ")
				: block.join("\n");
			value = value.trim();
		} else if (
			value.length >= 2 &&
			((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))
		) {
			value = value.slice(1, -1);
		}
		if (value === "true") data[key] = true;
		else if (value === "false") data[key] = false;
		else data[key] = value;
	}
	return { found: true, data, body: text.slice(match[0].length), header: match[0] };
}

function skillBlock(name, description, location) {
	return [
		"  <skill>",
		`    <name>${xmlEscape(name)}</name>`,
		`    <description>${xmlEscape(description)}</description>`,
		`    <location>${xmlEscape(location)}</location>`,
		"  </skill>",
	].join("\n");
}

function loadSkills(root) {
	const skillsDir = join(root, "agent", "skills");
	const files = walkSkillFiles(skillsDir, 0);
	const skills = [];
	const invalid = [];
	for (const abs of files) {
		const relPath = posix(relative(root, abs));
		const buffer = readFileSync(abs);
		const content = buffer.toString("utf8");
		const fm = parseFrontmatter(content);
		const dirName = basename(dirname(abs));
		const name = typeof fm.data.name === "string" && fm.data.name.trim() !== "" ? fm.data.name.trim() : dirName;
		const description =
			typeof fm.data.description === "string" ? fm.data.description.trim() : "";
		if (description === "") {
			invalid.push({
				path: relPath,
				bytes: buffer.length,
				chars: charLength(content),
				reason: fm.found ? "missing-description" : "missing-frontmatter",
			});
			continue;
		}
		const disableModelInvocation = fm.data["disable-model-invocation"] === true;
		const block = disableModelInvocation ? "" : skillBlock(name, description, relPath);
		skills.push({
			name,
			path: relPath,
			bytes: buffer.length,
			chars: charLength(content),
			lines: lineCount(content),
			bodyBytes: byteLength(fm.body),
			bodyChars: charLength(fm.body),
			sha256: sha256(buffer),
			modelInvocable: !disableModelInvocation,
			advertisement: {
				advertised: !disableModelInvocation,
				bytes: byteLength(block),
				chars: charLength(block),
			},
			_description: description,
			_body: fm.body,
			_bodyLineOffset: fm.header === "" ? 0 : lineCount(fm.header),
			relevance: null,
		});
	}
	skills.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	invalid.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	return { skills, invalid, skillsDirPresent: existsSync(skillsDir) };
}

/**
 * Extract markdown list items and numbered rules, following indented continuation lines and
 * skipping fenced code blocks. Returns { line, text } with 1-based start lines.
 */
function extractRules(text) {
	const lines = text.split(/\r?\n/);
	const rules = [];
	let inFence = false;
	let current = null;
	const flush = () => {
		if (current) {
			rules.push(current);
			current = null;
		}
	};
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		if (/^\s*(```|~~~)/.test(line)) {
			flush();
			inFence = !inFence;
			continue;
		}
		if (inFence) continue;
		const item = /^\s*(?:[-*+]|\d+[.)])\s+(.*)$/.exec(line);
		if (item) {
			flush();
			current = { line: i + 1, parts: [item[1].trim()] };
			continue;
		}
		if (!current) continue;
		if (line.trim() === "" || /^\s*#/.test(line)) {
			flush();
			continue;
		}
		if (/^\s+/.test(line)) {
			current.parts.push(line.trim());
			continue;
		}
		flush();
	}
	flush();
	return rules.map((rule) => ({ line: rule.line, text: rule.parts.join(" ") }));
}

function normalizeRule(text) {
	return text
		.toLowerCase()
		.replace(/`([^`]*)`/g, "$1")
		.replace(/\*\*([^*]+)\*\*/g, "$1")
		.replace(/\*([^*]+)\*/g, "$1")
		.replace(/\s+/g, " ")
		.replace(/[\s.;,:!?]+$/g, "")
		.trim();
}

function collectDuplicates(instructions, skills) {
	const groups = new Map();
	let ignoredShort = 0;
	const add = (path, scope, rule, lineOffset = 0) => {
		const normalized = normalizeRule(rule.text);
		if (normalized.length < MIN_RULE_CHARS) {
			if (normalized !== "") ignoredShort++;
			return;
		}
		const hash = sha256(normalized);
		let group = groups.get(hash);
		if (!group) {
			group = { sha256: hash, chars: charLength(normalized), occurrences: [] };
			groups.set(hash, group);
		}
		group.occurrences.push({ path, line: rule.line + lineOffset, scope });
	};
	for (const entry of instructions) {
		for (const rule of extractRules(entry._content)) add(entry.path, "instruction", rule);
	}
	for (const skill of skills) {
		for (const rule of extractRules(skill._body)) {
			add(skill.path, "skill", rule, skill._bodyLineOffset);
		}
	}
	const duplicates = [];
	for (const group of groups.values()) {
		if (group.occurrences.length < 2) continue;
		group.occurrences.sort(
			(a, b) =>
				(a.path < b.path ? -1 : a.path > b.path ? 1 : 0) || a.line - b.line,
		);
		duplicates.push(group);
	}
	duplicates.sort((a, b) => (a.sha256 < b.sha256 ? -1 : a.sha256 > b.sha256 ? 1 : 0));
	const occurrenceCount = duplicates.reduce((sum, group) => sum + group.occurrences.length, 0);
	const duplicateChars = duplicates.reduce(
		(sum, group) => sum + group.chars * (group.occurrences.length - 1),
		0,
	);
	return {
		groups: duplicates,
		groupCount: duplicates.length,
		occurrenceCount,
		duplicateChars,
		ignoredShortRules: ignoredShort,
	};
}

function tokensOf(text) {
	const raw = String(text).toLowerCase().match(/[a-z0-9]+(?:-[a-z0-9]+)*/g) ?? [];
	const tokens = new Set();
	for (const word of raw) {
		for (const part of [word, ...word.split("-")]) {
			if (part.length < 3 || STOPWORDS.has(part)) continue;
			tokens.add(part);
			if (part.length > 4 && part.endsWith("s")) tokens.add(part.slice(0, -1));
		}
	}
	return tokens;
}

function scoreRelevance(skills, task, loadedNames, loadedProvided) {
	const taskTokens = tokensOf(task);
	const taskLower = task.toLowerCase();
	for (const skill of skills) {
		const nameTokens = tokensOf(skill.name);
		const descTokens = tokensOf(skill._description);
		const nameParts = skill.name.toLowerCase().split(/[^a-z0-9]+/).filter((part) => part.length >= 3);
		const nameMentioned =
			taskLower.includes(skill.name.toLowerCase()) ||
			nameParts.some((part) => taskTokens.has(part));
		let overlap = nameMentioned;
		if (!overlap) {
			for (const token of nameTokens) if (taskTokens.has(token)) overlap = true;
		}
		if (!overlap) {
			for (const token of descTokens) if (taskTokens.has(token)) overlap = true;
		}
		skill.relevance = overlap;
	}
	const byName = new Map();
	for (const skill of skills) if (!byName.has(skill.name)) byName.set(skill.name, skill);
	const loadedUnique = [...new Set(loadedNames)].sort();
	const known = [];
	const unknown = [];
	for (const name of loadedUnique) {
		if (byName.has(name)) known.push(name);
		else unknown.push(name);
	}
	const relevant = skills.filter((skill) => skill.relevance === true).map((skill) => skill.name);
	const loadedSet = new Set(known);
	const unnecessary = [];
	for (const name of known) {
		const skill = byName.get(name);
		if (skill.relevance === true) continue;
		unnecessary.push({
			name,
			path: skill.path,
			bytes: skill.bytes,
			chars: skill.chars,
			reason: "task does not mention the skill name or any description term",
		});
	}
	unnecessary.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
	const missed = skills
		.filter((skill) => skill.relevance === true && !loadedSet.has(skill.name))
		.map((skill) => ({
			name: skill.name,
			path: skill.path,
			bytes: skill.bytes,
			reason: "task matches the skill name or description but it was not in --loaded",
		}));
	missed.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
	return {
		taskProvided: true,
		taskCharacters: charLength(task),
		loadedProvided,
		loaded: known,
		unknownLoaded: unknown,
		relevant: [...new Set(relevant)].sort(),
		unnecessary,
		missed,
	};
}

function buildBudget(instructions, skills, loaded) {
	const instructionBytes = instructions.reduce((sum, entry) => sum + entry.bytes, 0);
	const instructionChars = instructions.reduce((sum, entry) => sum + entry.chars, 0);
	const instructionLines = instructions.reduce((sum, entry) => sum + entry.lines, 0);

	const advertised = skills.filter((skill) => skill.advertisement.advertised);
	const wrapperBytes =
		advertised.length > 0
			? byteLength(`${SKILLS_PROMPT_PREFIX}\n\n${SKILLS_PROMPT_SUFFIX}`)
			: 0;
	const wrapperChars =
		advertised.length > 0
			? charLength(`${SKILLS_PROMPT_PREFIX}\n\n${SKILLS_PROMPT_SUFFIX}`)
			: 0;
	const advertisementBytes = wrapperBytes + advertised.reduce((sum, skill) => sum + skill.advertisement.bytes, 0);
	const advertisementChars = wrapperChars + advertised.reduce((sum, skill) => sum + skill.advertisement.chars, 0);

	const skillBodyBytes = skills.reduce((sum, skill) => sum + skill.bytes, 0);
	const skillBodyChars = skills.reduce((sum, skill) => sum + skill.chars, 0);
	const skillBodyLines = skills.reduce((sum, skill) => sum + skill.lines, 0);

	const loadedSet = new Set(loaded.loaded ?? []);
	const loadedSkills = skills.filter((skill) => loadedSet.has(skill.name));
	const loadedBytes = loadedSkills.reduce((sum, skill) => sum + skill.bytes, 0);
	const loadedChars = loadedSkills.reduce((sum, skill) => sum + skill.chars, 0);

	const overBudget = [];
	for (const entry of instructions) {
		if (entry.limitBytes !== null && entry.bytes > entry.limitBytes) {
			overBudget.push({ path: entry.path, kind: "bytes", actual: entry.bytes, limit: entry.limitBytes });
		}
	}
	for (const skill of skills) {
		if (skill.lines > SKILL_LINES_LIMIT) {
			overBudget.push({ path: skill.path, kind: "lines", actual: skill.lines, limit: SKILL_LINES_LIMIT });
		}
	}
	overBudget.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

	return {
		unit: "bytes",
		tokenEstimate: "not computed",
		limits: {
			agentsMdBytes: agentsMdLimit(),
			globalAgentsMdBytes: GLOBAL_AGENTS_MD_LIMIT,
			skillLines: SKILL_LINES_LIMIT,
		},
		attribution: {
			instructions: {
				files: instructions.length,
				bytes: instructionBytes,
				chars: instructionChars,
				lines: instructionLines,
			},
			skillAdvertisements: {
				skills: advertised.length,
				bytes: advertisementBytes,
				chars: advertisementChars,
				wrapperBytes,
			},
			skillBodies: {
				skills: skills.length,
				bytes: skillBodyBytes,
				chars: skillBodyChars,
				lines: skillBodyLines,
			},
			injectedPerTurn: {
				bytes: instructionBytes + advertisementBytes,
				chars: instructionChars + advertisementChars,
			},
			conditionalOnLoad: {
				bytes: skillBodyBytes,
				chars: skillBodyChars,
			},
			loaded: {
				skills: loadedSkills.length,
				bytes: loadedBytes,
				chars: loadedChars,
				names: loadedSkills.map((skill) => skill.name).sort(),
			},
		},
		overBudget,
	};
}

function buildReport(opts) {
	const { entries: instructions, absentRoles } = loadInstructions(opts.root);
	const { skills, invalid, skillsDirPresent } = loadSkills(opts.root);
	const duplicates = collectDuplicates(instructions, skills);
	let loads = {
		taskProvided: false,
		loadedProvided: false,
		loaded: [],
		unknownLoaded: [],
		relevant: [],
		unnecessary: [],
		missed: [],
	};
	if (opts.task !== undefined) {
		loads = scoreRelevance(skills, opts.task, opts.loaded, opts.loadedProvided);
	}
	const budget = buildBudget(instructions, skills, loads);
	const report = {
		tool: TOOL,
		version: VERSION,
		root: ".",
		scope: {
			instructions: "fixed harness context files under root",
			skills: "agent/skills/**/SKILL.md",
			contentsPrinted: false,
		},
		budget,
		instructions: instructions.map((entry) => ({
			path: entry.path,
			role: entry.role,
			bytes: entry.bytes,
			chars: entry.chars,
			lines: entry.lines,
			sha256: entry.sha256,
			limitBytes: entry.limitBytes,
			withinBudget: entry.withinBudget,
		})),
		skills: skills.map((skill) => ({
			name: skill.name,
			path: skill.path,
			bytes: skill.bytes,
			chars: skill.chars,
			lines: skill.lines,
			bodyBytes: skill.bodyBytes,
			bodyChars: skill.bodyChars,
			sha256: skill.sha256,
			modelInvocable: skill.modelInvocable,
			advertisement: skill.advertisement,
			relevance: skill.relevance,
		})),
		invalidSkills: invalid,
		duplicates,
		loads,
		missing: {
			absentInstructionRoles: absentRoles,
			skillsDirectoryPresent: skillsDirPresent,
			skillsMissingDescription: invalid.filter((entry) => entry.reason === "missing-description").length,
			skillsMissingFrontmatter: invalid.filter((entry) => entry.reason === "missing-frontmatter").length,
			ignoredShortRules: duplicates.ignoredShortRules,
		},
	};
	return report;
}

function formatText(report) {
	const b = report.budget;
	const lines = [];
	const advertisedCount = b.attribution.skillAdvertisements.skills;
	lines.push(
		`${TOOL}: ${report.instructions.length} instruction source(s) ${b.attribution.instructions.bytes} B, ` +
			`${report.skills.length} skill(s) (${advertisedCount} advertised, ${b.attribution.skillBodies.bytes} B bodies), ` +
			`${report.duplicates.groupCount} duplicate rule group(s), ${report.loads.unnecessary.length} unnecessary load(s)`,
	);
	lines.push("budget (bytes, no token estimate):");
	lines.push(
		`  instructions        ${b.attribution.instructions.bytes} B in ${b.attribution.instructions.files} file(s)`,
	);
	lines.push(
		`  skill advertisements ${b.attribution.skillAdvertisements.bytes} B for ${advertisedCount} skill(s)`,
	);
	lines.push(
		`  skill bodies        ${b.attribution.skillBodies.bytes} B in ${b.attribution.skillBodies.skills} file(s)`,
	);
	lines.push(
		`  injected per turn   ${b.attribution.injectedPerTurn.bytes} B; conditional on load ${b.attribution.conditionalOnLoad.bytes} B`,
	);
	if (report.loads.taskProvided) {
		lines.push(
			`  loaded bodies       ${b.attribution.loaded.bytes} B for ${b.attribution.loaded.skills} skill(s)`,
		);
	}
	lines.push("instructions:");
	if (report.instructions.length === 0) lines.push("  (none)");
	for (const entry of report.instructions) {
		const verdict =
			entry.limitBytes === null
				? "no byte limit"
				: `${entry.bytes} B / ${entry.limitBytes} B ${entry.withinBudget ? "ok" : "OVER"}`;
		lines.push(`  ${entry.path} [${entry.role}] ${verdict}, ${entry.lines} lines, sha256:${entry.sha256.slice(0, 12)}`);
	}
	lines.push("skills:");
	if (report.skills.length === 0) lines.push("  (none)");
	for (const skill of report.skills) {
		const relevance =
			skill.relevance === null ? "" : ` relevance=${skill.relevance ? "yes" : "no"}`;
		const advert = skill.advertisement.advertised
			? `advert ${skill.advertisement.bytes} B`
			: "not advertised";
		const lineVerdict = skill.lines > SKILL_LINES_LIMIT ? ` OVER ${SKILL_LINES_LIMIT} lines` : "";
		lines.push(
			`  ${skill.name} ${skill.path} ${skill.bytes} B, ${skill.lines} lines${lineVerdict}, ${advert}${relevance}`,
		);
	}
	if (report.invalidSkills.length > 0) {
		lines.push("invalid skills:");
		for (const entry of report.invalidSkills) {
			lines.push(`  ${entry.path} ${entry.reason} (${entry.bytes} B, not loadable)`);
		}
	}
	lines.push(`duplicates: ${report.duplicates.groupCount} group(s), ${report.duplicates.occurrenceCount} occurrence(s), ${report.duplicates.duplicateChars} duplicate chars`);
	for (const group of report.duplicates.groups) {
		const where = group.occurrences.map((occ) => `${occ.path}:${occ.line}`).join(", ");
		lines.push(`  sha256:${group.sha256} ${group.occurrences.length}x ${where}`);
	}
	if (report.budget.overBudget.length > 0) {
		lines.push("over budget:");
		for (const item of report.budget.overBudget) {
			lines.push(`  ${item.path} ${item.actual} ${item.kind} > ${item.limit}`);
		}
	}
	if (report.loads.taskProvided) {
		lines.push(
			`loads: task ${report.loads.taskCharacters} chars, loaded [${report.loads.loaded.join(", ")}]`,
		);
		if (report.loads.unknownLoaded.length > 0) {
			lines.push(`  unknown loaded: ${report.loads.unknownLoaded.join(", ")}`);
		}
		for (const entry of report.loads.unnecessary) {
			lines.push(`  unnecessary: ${entry.name} (${entry.bytes} B) — ${entry.reason}`);
		}
		for (const entry of report.loads.missed) {
			lines.push(`  missed: ${entry.name} (${entry.bytes} B) — ${entry.reason}`);
		}
	}
	return `${lines.join("\n")}\n`;
}

function main() {
	const opts = parseArgs(process.argv.slice(2));
	const report = buildReport(opts);
	if (opts.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
	else process.stdout.write(formatText(report));
}

main();
