/**
 * context-skill-routing — opt-in, fail-open routing of the skill catalog Pi
 * advertises in the system prompt.
 *
 * Radar basis: blip 29 harness quality evaluation (Assess), blip 5 progressive
 * context disclosure (Adopt). Requirement 2 of specs/areas/context-budget.md:
 * a session advertises only the skills the task names or needs; the same task
 * without skills loses no required instruction. Before this, every turn paid
 * for every skill's name, description and location whether or not the task
 * touched that skill.
 *
 * Supported prompt shape, verified against the installed runtime:
 * `before_agent_start` hands each handler the mutable
 * `event.systemPromptOptions` (`dist/core/extensions/runner.js`
 * `emitBeforeAgentStart`), `skills` is cloned per run
 * (`dist/core/system-prompt.js` `normalizeBuildSystemPromptOptions`), and
 * `buildSystemPromptSections` renders it with
 * `formatSkillsForPrompt(skills, skillFileReadTool)` into the `<skills>`
 * section, diffed per run (`diffSystemPromptSections`) and sent as one system
 * patch. Mutating that array changes only the advertisement. No skill file is
 * touched, `/skill:<name>` still expands from disk before `before_agent_start`
 * runs (`_expandSkillCommand`), and nothing injects messages or tool results.
 *
 * How it stays safe:
 *   - Opt-in: off unless `PI_CONTEXT_SKILL_ROUTING=1` (or `true`).
 *   - Fail-open on every doubt: a non-user run, a slash command, an expanded
 *     `/skill:` block, a prompt shorter than MIN_PROMPT_TOKENS, no skill at or
 *     above MIN_SCORE, two candidates closer than AMBIGUITY_MARGIN, more than
 *     MAX_CANDIDATES candidates, fewer than two advertised skills, or a
 *     negative byte saving all leave the catalog exactly as it was.
 *   - Never omits always-on or safety skills: DEFAULT_ALWAYS_KEEP,
 *     ALWAYS_KEEP_RE, `PI_CONTEXT_SKILL_ROUTING_KEEP` and every skill whose
 *     name the prompt mentions stay advertised.
 *   - Every hidden skill stays discoverable and loadable on demand: the
 *     `<skill_routing>` section lists each hidden skill's name and its
 *     SKILL.md path, so the read tool loads one in a single call; the next
 *     turn reroutes on the new prompt.
 *   - Bounded and deterministic: bounded lexicon, bounded prompt
 *     (MAX_PROMPT_CHARS), no clock, no randomness, no filesystem, no network,
 *     no model call, no session state.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Opt-in flag: only "1" or "true" turns routing on. */
export const ENABLE_ENV = "PI_CONTEXT_SKILL_ROUTING";

/** Extra always-kept skill names, comma-separated. */
export const KEEP_ENV = "PI_CONTEXT_SKILL_ROUTING_KEEP";

/** Section key the note is written under; must match Pi's section-name rule. */
export const SECTION_NAME = "skill_routing";

/** Never withheld: safety and always-on skills of this harness. */
export const DEFAULT_ALWAYS_KEEP: readonly string[] = ["secret-guard", "cost-optimizer"];

/** Any skill whose name says it is a guard/safety skill is never withheld. */
export const ALWAYS_KEEP_RE = /(?:^|[-_])(?:secret|secrets|safety|security|guard|guards)(?:$|[-_])/i;

/** Minimum weighted score for a skill to count as a candidate. */
export const MIN_SCORE = 3;

/** How far the winner must lead the runner-up when both are candidates. */
export const AMBIGUITY_MARGIN = 2;

/** More candidates than this is treated as an ambiguous request. */
export const MAX_CANDIDATES = 3;

/** A prompt without this many distinct tokens cannot prove anything. */
export const MIN_PROMPT_TOKENS = 3;

/** Prompt text beyond this many characters is ignored (bounds the work). */
export const MAX_PROMPT_CHARS = 4000;

/** Weight of an exact (stemmed) match against the skill name vs its description. */
const NAME_WEIGHT = 3;
const DESC_WEIGHT = 1;
/** Weight of a shared cross-language concept, plus extra when it is in the skill name. */
const CONCEPT_WEIGHT = 2;
const NAME_CONCEPT_WEIGHT = 2;
/** Extra weight when every word of the skill name appears in the prompt. */
const PHRASE_WEIGHT = 4;

/**
 * Bounded cross-language bridge: EN/NL/DE/FR/ES words that name the same task
 * concept. This is the only place routing vocabulary lives; extend here.
 */
export const CONCEPTS: Readonly<Record<string, readonly string[]>> = {
	agenda: [
		"agenda", "event", "events", "activity", "activities", "kalender", "calendar",
		"activiteit", "activiteiten", "afspraak", "afspraken", "uitagenda", "achterhoek",
		"veranstaltung", "veranstaltungen", "evenement", "evenementen", "theater",
	],
	cost: [
		"cost", "costs", "token", "tokens", "usage", "price", "pricing", "budget",
		"kosten", "prijs", "besparing", "besparen", "save", "saving", "savings",
		"goedkoop", "goedkoper", "concise", "beknopt", "beperkt", "reduire", "reducir",
	],
	secrets: [
		"secret", "secrets", "geheim", "geheimen", "credential", "credentials",
		"password", "passwords", "wachtwoord", "wachtwoorden", "sleutel", "sleutels",
		"key", "keys", "auth", "authenticatie", "authentifizierung", "leak", "lekken",
		"lekkage", "rotate", "roteren",
	],
	security: [
		"security", "beveiliging", "sicherheit", "securite", "seguridad", "vulnerability",
		"vulnerabilities", "kwetsbaarheid", "kwetsbaarheden", "schwachstelle",
		"schwachstellen", "sicherheitslücke", "sicherheitslücken", "sicherheitslucke",
		"sicherheitslucken", "audit", "penetration", "pentest", "hack", "hacker", "cve",
		"cves", "exploit",
	],
	git: [
		"git", "github", "branch", "branches", "commit", "commits", "pull", "request",
		"merge", "mergen", "rebase", "sync", "synchroniseren", "ci", "push", "pushen",
		"werkbranch", "samenvoegen",
	],
	interface: [
		"ui", "ux", "interface", "layout", "css", "react", "component", "components",
		"componenten", "design", "ontwerp", "accessibility", "toegankelijkheid", "wcag",
		"responsive", "styling", "opmaak", "vormgeving",
	],
	pattern: [
		"pattern", "patterns", "patroon", "patronen", "muster", "valentina", "seam",
		"naad", "naden", "svg", "vit", "grading", "gradatie", "sizes", "maten",
		"kleding", "jurk",
	],
	quiz: [
		"quiz", "questionnaire", "vragenlijst", "vraag", "vragen", "trivia",
		"meerkeuze", "multiple", "frage", "fragen", "enquete", "survey", "keuze",
		"choices",
	],
	decision: [
		"decision", "beslissing", "beslissen", "jev", "sandbox", "permission",
		"toestemming", "goedkeuring", "unsure", "twijfel", "routing", "routeren",
	],
	repair: [
		"fix", "fixes", "bug", "bugs", "debug", "debuggen", "kapot", "broken", "error",
		"fout", "foutmelding", "test", "tests", "failing", "faalt", "repareren",
		"reparatur",
	],
};

const STOPWORDS = new Set([
	"the", "a", "an", "and", "or", "of", "to", "for", "in", "on", "with", "is",
	"are", "be", "this", "that", "it", "as", "at", "by", "from", "do", "does",
	"de", "het", "een", "en", "van", "voor", "op", "met", "zijn", "dat", "dit",
	"die", "der", "das", "und", "oder", "von", "fur", "ist", "sind", "les", "des",
	"une", "un", "et", "ou", "pour", "avec", "est", "el", "la", "los", "las", "y",
	"o", "para", "con", "son", "je", "jij", "ik",
]);

export interface SkillLike {
	name: string;
	description: string;
	filePath: string;
	disableModelInvocation?: boolean;
	[extra: string]: unknown;
}

export interface SkillScore {
	name: string;
	score: number;
}

export interface RouteDecision {
	/** "full" leaves the catalog untouched; "routed" names what to advertise. */
	mode: "full" | "routed";
	reason: string;
	kept: SkillLike[];
	hidden: SkillLike[];
	/** Bytes of the rendered skills block before, and skills block plus note after. */
	beforeBytes: number;
	afterBytes: number;
	savedBytes: number;
	/** The `<skill_routing>` note when routed, else "". */
	note: string;
	scores: SkillScore[];
}

/** Opt-in: off unless the flag says otherwise. */
export function isEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = env[ENABLE_ENV];
	return raw === "1" || raw === "true";
}

/** Names given by KEEP_ENV, trimmed and lowercased. */
export function keepList(env: NodeJS.ProcessEnv = process.env): string[] {
	const raw = env[KEEP_ENV] ?? "";
	return raw
		.split(",")
		.map((name) => name.trim().toLowerCase())
		.filter((name) => name.length > 0);
}

/** Fold accents and lowercase, so `Übersicht` and `ubersicht` are one word. */
export function fold(text: string): string {
	return String(text ?? "")
		.normalize("NFD")
		.replace(/\p{M}+/gu, "")
		.toLowerCase();
}

/** Light, deterministic suffix strip shared by prompt and skill text. */
export function stem(token: string): string {
	if (token.length > 5) return token.replace(/(?:en|es|s|e)$/, "");
	if (token.length > 3) return token.replace(/s$/, "");
	return token;
}

/** Folded, stopword-free, stemmed tokens of a text. */
export function tokenize(text: string): string[] {
	const out: string[] = [];
	for (const raw of fold(text).split(/[^a-z0-9]+/)) {
		if (raw.length < 2 || STOPWORDS.has(raw)) continue;
		out.push(stem(raw));
	}
	return out;
}

/** Reverse index: stemmed term -> concept keys it belongs to. */
const TERM_CONCEPTS: ReadonlyMap<string, readonly string[]> = (() => {
	const index = new Map<string, string[]>();
	for (const [concept, terms] of Object.entries(CONCEPTS)) {
		for (const term of terms) {
			const key = stem(fold(term));
			const list = index.get(key);
			if (list) {
				if (!list.includes(concept)) list.push(concept);
			} else {
				index.set(key, [concept]);
			}
		}
	}
	return index;
})();

/** Concept keys a token belongs to. */
export function conceptsOf(token: string): readonly string[] {
	return TERM_CONCEPTS.get(token) ?? [];
}

/**
 * The exact shape Pi renders for the `<skills>` section: the same XML
 * `formatSkillsForPrompt` produces (`dist/core/skills.js`), so the byte
 * measurement is the real prompt bytes and a test pins it against the
 * installed formatter.
 */
export function formatSkillsSection(skills: SkillLike[], fileReadTool = "read"): string {
	const visible = skills.filter((skill) => !skill.disableModelInvocation);
	if (visible.length === 0) return "";
	const hint =
		fileReadTool === "read"
			? "Use the read tool to load a skill's file when the task matches its description."
			: fileReadTool === "bash"
				? "Use bash to load a skill's file when the task matches its description."
				: "Load a skill's file when the task matches its description.";
	const escape = (value: string) =>
		String(value)
			.replace(/&/g, "&amp;")
			.replace(/</g, "&lt;")
			.replace(/>/g, "&gt;")
			.replace(/"/g, "&quot;")
			.replace(/'/g, "&apos;");
	const lines = [
		"\n\nThe following skills provide specialized instructions for specific tasks.",
		hint,
		"Resolve relative paths against the skill's directory (parent of SKILL.md). Use absolute paths in tool calls.",
		"",
		"<available_skills>",
	];
	for (const skill of visible) {
		lines.push("  <skill>");
		lines.push(`    <name>${escape(skill.name)}</name>`);
		lines.push(`    <description>${escape(skill.description)}</description>`);
		lines.push(`    <location>${escape(skill.filePath)}</location>`);
		lines.push("  </skill>");
	}
	lines.push("</available_skills>");
	return lines.join("\n");
}

/** Score every advertised skill against the prompt. Pure and deterministic. */
export function scoreSkills(skills: SkillLike[], prompt: string): SkillScore[] {
	const promptStems = [...new Set(tokenize(String(prompt).slice(0, MAX_PROMPT_CHARS)))];
	const promptConcepts = new Set<string>();
	for (const token of promptStems) for (const concept of conceptsOf(token)) promptConcepts.add(concept);

	const scores: SkillScore[] = [];
	for (const skill of skills) {
		if (skill.disableModelInvocation) continue;
		const nameStems = new Set(tokenize(skill.name));
		const descStems = new Set(tokenize(skill.description));
		let score = 0;
		for (const token of promptStems) {
			if (nameStems.has(token)) score += NAME_WEIGHT;
			if (descStems.has(token)) score += DESC_WEIGHT;
		}
		if (nameStems.size > 0 && [...nameStems].every((token) => promptStems.includes(token))) {
			score += PHRASE_WEIGHT;
		}
		const nameConcepts = new Set<string>();
		for (const token of nameStems) for (const concept of conceptsOf(token)) nameConcepts.add(concept);
		const skillConcepts = new Set<string>(nameConcepts);
		for (const token of descStems) for (const concept of conceptsOf(token)) skillConcepts.add(concept);
		for (const concept of skillConcepts) {
			if (!promptConcepts.has(concept)) continue;
			score += CONCEPT_WEIGHT + (nameConcepts.has(concept) ? NAME_CONCEPT_WEIGHT : 0);
		}
		scores.push({ name: skill.name, score: Math.round(score * 100) / 100 });
	}
	return scores.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
}

/** Why a prompt must not be routed at all. "" means it may be. */
export function promptBlocksRouting(prompt: string, skills: SkillLike[]): string {
	const text = String(prompt ?? "").trim();
	if (text.length === 0) return "empty-prompt";
	if (text.startsWith("/")) return "slash-command";
	if (/^<skill\s+name=/.test(text)) return "expanded-skill-command";
	if (new Set(tokenize(text)).size < MIN_PROMPT_TOKENS) return "prompt-too-short";
	const advertised = skills.filter((skill) => !skill.disableModelInvocation);
	if (advertised.length < 2) return "too-few-skills";
	return "";
}

/** The compact `<skill_routing>` note naming every hidden skill and how to load it. */
export function routingNote(hidden: SkillLike[], kept: SkillLike[]): string {
	return [
		"The skill catalog is routed to this request; other skills are hidden to save context.",
		`${kept.length} advertised. Load any hidden skill with the read tool at its SKILL.md path:`,
		...hidden.map((skill) => `- ${skill.name}: ${skill.filePath}`),
	].join("\n");
}

/** Skill names the prompt mentions, so an explicit request is never routed away. */
function mentionedNames(skills: SkillLike[], prompt: string): Set<string> {
	const promptText = fold(String(prompt).slice(0, MAX_PROMPT_CHARS));
	const promptStems = new Set(tokenize(prompt));
	const out = new Set<string>();
	for (const skill of skills) {
		const folded = fold(skill.name);
		const words = tokenize(skill.name);
		if (promptText.includes(folded) || (words.length > 0 && words.every((word) => promptStems.has(word)))) {
			out.add(skill.name);
		}
	}
	return out;
}

export interface DecideInput {
	skills: SkillLike[];
	messageType?: string;
	prompt?: string;
	enabled?: boolean;
	keep?: readonly string[];
	env?: NodeJS.ProcessEnv;
}

/** The whole routing decision: pure, exported, and fail-open by construction. */
export function decideSkills(input: DecideInput): RouteDecision {
	const skills = Array.isArray(input.skills) ? input.skills : [];
	const env = input.env ?? process.env;
	const enabled = input.enabled ?? isEnabled(env);
	const keep = (input.keep ?? keepList(env)).map((name) => String(name).toLowerCase());
	const beforeBytes = formatSkillsSection(skills).length;
	const full = (reason: string, scores: SkillScore[] = []): RouteDecision => ({
		mode: "full",
		reason,
		kept: skills,
		hidden: [],
		beforeBytes,
		afterBytes: beforeBytes,
		savedBytes: 0,
		note: "",
		scores,
	});

	if (!enabled) return full("disabled");
	if (input.messageType !== "user") return full("not-a-user-turn");
	const prompt = String(input.prompt ?? "");
	const blocked = promptBlocksRouting(prompt, skills);
	if (blocked) return full(blocked);

	const scores = scoreSkills(skills, prompt);
	const candidates = scores.filter((entry) => entry.score >= MIN_SCORE);
	if (candidates.length === 0) return full("no-match", scores);
	if (candidates.length > MAX_CANDIDATES) return full("too-many-candidates", scores);
	const top = candidates[0];
	const second = candidates[1];
	if (second && top.score - second.score < AMBIGUITY_MARGIN) return full("ambiguous", scores);

	const always = new Set<string>([
		...DEFAULT_ALWAYS_KEEP,
		...keep,
		...mentionedNames(skills, prompt),
	]);
	const keepNames = new Set<string>([top.name]);
	for (const skill of skills) {
		if (always.has(skill.name.toLowerCase()) || ALWAYS_KEEP_RE.test(skill.name)) keepNames.add(skill.name);
	}
	const kept = skills.filter((skill) => skill.disableModelInvocation || keepNames.has(skill.name));
	const hidden = skills.filter((skill) => !kept.includes(skill));
	if (hidden.length === 0) return full("nothing-to-hide", scores);

	const note = routingNote(hidden, kept);
	const afterBytes = formatSkillsSection(kept).length + note.length;
	if (afterBytes >= beforeBytes) return full("no-saving", scores);

	return {
		mode: "routed",
		reason: "routed",
		kept,
		hidden,
		beforeBytes,
		afterBytes,
		savedBytes: beforeBytes - afterBytes,
		note,
		scores,
	};
}

/**
 * Register the `before_agent_start` hook. The handler reads the env flag and
 * the prompt on every run, so it can be switched per session and stays a pure
 * function of (prompt, skills).
 */
export function register(pi: ExtensionAPI): void {
	pi.on("before_agent_start", (event: any) => {
		if (!isEnabled()) return undefined;
		const options = event?.systemPromptOptions;
		const skills = options?.skills;
		if (!Array.isArray(skills)) return undefined;
		const prompt = event.messageType === "user" ? String(event.prompt ?? "") : "";
		const decision = decideSkills({ skills, messageType: event.messageType, prompt });
		if (decision.mode !== "routed") return undefined;
		options.skills = decision.kept;
		options.sections = { ...(options.sections ?? {}), [SECTION_NAME]: decision.note };
		return undefined;
	});
}

export default register;
