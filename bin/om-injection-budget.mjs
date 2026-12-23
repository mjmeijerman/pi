#!/usr/bin/env node
/**
 * om-injection-budget — standalone, offline, read-only audit and plan for the full OM injected
 * summary: the compaction injection block OM renders from JOURNEY.md plus the memory map
 * (renderSummary(journey, map, []) in pi-observational-memory, observations excluded).
 *
 *   om-injection-budget [--cwd DIR] [--root DIR]... [--budget N] [--as-of YYYY-MM-DD]
 *                       [--stale-days N] [--json] [--help]
 *
 * Radar basis: blip 29 (Harness quality evaluation) and blip 26 (Context profiling). This is the
 * audit/plan instrument for requirements 6, 9 and 10 of specs/areas/context-budget.md:
 *   - requirement 6: the full injected summary — JOURNEY.md + the rendered memory map + the
 *     fixed injection instructions — is measured as one token total and compared with the 8,000
 *     estimated-token budget. Journey and map are counted together, so a small map no longer
 *     hides a large JOURNEY.md. The estimate is OM's own ceil(chars/4) heuristic, not real model
 *     tokens; the character counts themselves are exact.
 *   - requirement 9: lines that state protected hard rules or decisions are detected in
 *     JOURNEY.md and every topic file, so a compression plan keeps them outside any rewrite.
 *   - requirement 10: contradicting rule lines are marked with both sources (path:line and
 *     polarity), and stale or undated topics are reported. Informative only; nothing is chosen
 *     or changed here.
 *   - archive references: archive paths cited by memory files (and existing archive directories
 *     under `<root>/archive/`, where om-memory-budget keeps originals) are listed with whether
 *     the referenced path exists, so an audit never proposes dropping the originals.
 *
 * Relationship to om-memory-budget: that tool measures the memory map alone against 10,000
 * estimated tokens and may rewrite topics after archiving. This tool is independent: it never
 * calls it, never imports it, never writes, never deletes, never renames, never creates a temp
 * file, never uses the network, never spawns a process and never calls a model. It is the
 * read-only plan an operator runs first.
 *
 * Safety:
 *   - only explicitly named roots are read: `--root DIR` (repeatable) or the `.memory/<session-id>/`
 *     roots under `--cwd DIR`; `~/.pi/agent/sessions`, home directories and other projects are
 *     never scanned on their own;
 *   - allowlist only: `JOURNEY.md` and lowercase kebab-case topic files, the same set OM lists;
 *     INDEX.md and `.runs/` are ignored, symlinks are skipped by name, root symlinks are refused;
 *   - a file over the 512 KiB OM limit, unreadable, or not valid UTF-8 fails closed with a named
 *     error and exit 2 — no partial report that quietly drops the largest file;
 *   - no memory body text is printed: findings carry path, line number and matched marker only,
 *     and credential-looking lines are counted and never scanned or printed at all;
 *   - deterministic: no clock and no environment value enters the report; `--as-of` (default: the
 *     newest parseable `updated` date in the same root) fixes the stale-topic reference date.
 *
 * Exit: 0 every audited root is within budget, 1 at least one root is over budget, 2 bad usage
 * or unreadable/oversized/non-UTF-8 input (named error, nothing else on stdout).
 */

import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import process from "node:process";

const TOOL = "om-injection-budget";
const DEFAULT_BUDGET_TOKENS = 8_000;
const DEFAULT_STALE_DAYS = 90;
/** OM's per-file read limit (pi-observational-memory README: "Files are limited to 512 KiB"). */
const MAX_FILE_BYTES = 512 * 1024;
const MAX_ARCHIVE_REFS = 200;
const MAX_TEXT_ITEMS = 10;
const MAX_SUBJECT_KEY = 160;
const MAX_SUBJECT_SHOWN = 80;

const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const TOPIC_FILENAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*\.md$/;
const FRONT_MATTER_RE = /^---\n([\s\S]*?)\n---\n?/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATE_PREFIX_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[ T]|$)/;

const JOURNEY_FILENAME = "JOURNEY.md";
const INDEX_FILENAME = "INDEX.md";
const ARCHIVE_DIRNAME = "archive";

/**
 * The fixed instruction header OM prepends in renderSummary(). Quoted byte-for-byte from
 * pi-observational-memory src/ledger/render.ts so the measured block is the rendered block.
 */
const CONTEXT_USAGE_INSTRUCTIONS = `These are condensed memories from earlier in this session.

- Journey: a short, purely descriptive history of how this work reached its current state — for orientation only. It is not an instruction or a plan; do not read intent or next steps into it.
- Observations: timestamped events from the conversation history, in chronological order.

Treat these as past records. When entries conflict, the most recent observation reflects the latest known state. Work that prior observations describe as completed should not be redone unless the user explicitly asks to revisit it.`;

const USAGE = `${TOOL} — offline, read-only audit/plan for the full OM injected summary.

Usage:
  ${TOOL} [--cwd DIR] [--root DIR]... [--budget N] [--as-of YYYY-MM-DD]
         [--stale-days N] [--json] [--help]

What is measured: the compaction injection block OM renders from JOURNEY.md plus the memory map
(renderSummary with observations excluded) — the fixed instructions, the Journey section and the
rendered memory map. Tokens are OM's ceil(chars/4) estimate, not real model tokens.

Options:
  --cwd DIR         project whose .memory/<session-id>/ roots are audited (default $PWD)
  --root DIR        one session memory root to audit; repeatable; overrides --cwd scanning
  --budget N        injected-summary budget in estimated tokens (default ${DEFAULT_BUDGET_TOKENS})
  --as-of DATE      reference date for stale topics, YYYY-MM-DD (default: newest topic updated)
  --stale-days N    stale when updated is more than N days before --as-of (default ${DEFAULT_STALE_DAYS})
  --json            machine-readable report on stdout
  --help, -h        this help

Reported per root: estimated tokens for instructions/Journey/map and the total against the
budget; protected hard-rule and decision lines; contradicting rule pairs with both sources;
stale and undated topics; archive references and existing archive directories; and a read-only
plan. Nothing is written, renamed, deleted or called.

Exit: 0 every audited root is within budget, 1 at least one root is over budget, 2 bad usage or
unreadable/oversized/non-UTF-8 input (named error, no partial report).
`;

class InputError extends Error {}

function fail(message) {
	throw new InputError(message);
}

function parseArgs(argv) {
	const opts = {
		cwd: process.cwd(),
		roots: [],
		budget: DEFAULT_BUDGET_TOKENS,
		asOf: null,
		staleDays: DEFAULT_STALE_DAYS,
		json: false,
		help: false,
	};
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--help" || arg === "-h") {
			opts.help = true;
		} else if (arg === "--json") {
			opts.json = true;
		} else if (arg === "--cwd" || arg === "--root" || arg === "--budget" || arg === "--as-of" || arg === "--stale-days") {
			const value = argv[++i];
			if (value === undefined || value === "") fail(`${arg} needs a value`);
			if (arg === "--cwd") opts.cwd = value;
			else if (arg === "--root") opts.roots.push(value);
			else if (arg === "--budget") opts.budget = positiveInt(value, "--budget");
			else if (arg === "--as-of") opts.asOf = validAsOf(value);
			else opts.staleDays = nonNegativeInt(value, "--stale-days");
		} else if (arg.startsWith("-")) {
			fail(`unknown option ${arg}`);
		} else {
			fail(`unexpected argument ${arg}; name roots with --root DIR`);
		}
	}
	return opts;
}

function positiveInt(value, flag) {
	if (!/^[0-9]+$/.test(value) || Number(value) < 1) fail(`${flag} takes a positive integer, got '${value}'`);
	return Number(value);
}

function nonNegativeInt(value, flag) {
	if (!/^[0-9]+$/.test(value)) fail(`${flag} takes a non-negative integer, got '${value}'`);
	return Number(value);
}

function validAsOf(value) {
	const match = DATE_RE.exec(value);
	if (!match || parseDateMs(value) === null) fail(`--as-of takes a real YYYY-MM-DD date, got '${value}'`);
	return value;
}

/** UTC milliseconds for the date prefix `YYYY-MM-DD`, or null when absent/invalid. */
function parseDateMs(value) {
	const text = String(value ?? "").trim();
	const match = DATE_PREFIX_RE.exec(text);
	if (!match) return null;
	const year = Number(match[1]);
	const month = Number(match[2]);
	const day = Number(match[3]);
	const ms = Date.UTC(year, month - 1, day);
	const date = new Date(ms);
	if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
	return ms;
}

function formatDate(ms) {
	return new Date(ms).toISOString().slice(0, 10);
}

/** OM's own token estimate. The character count is exact; the token count is an estimate. */
function estimateTokens(text) {
	return Math.ceil(text.length / 4);
}

/** Port of OM's tiny YAML-ish front-matter parser (flat foo: bar fields). */
function parseFrontMatter(content) {
	const match = FRONT_MATTER_RE.exec(content);
	if (!match) return { front: {}, body: content };
	const front = {};
	for (const line of match[1].split("\n")) {
		const idx = line.indexOf(":");
		if (idx < 0) continue;
		const key = line.slice(0, idx).trim();
		let value = line.slice(idx + 1).trim();
		if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
			value = value.slice(1, -1);
		}
		if (key === "id" || key === "title" || key === "summary" || key === "updated") front[key] = value;
	}
	return { front, body: content.slice(match[0].length) };
}

function summaryOf(topic) {
	const s = (topic.summary ?? "").trim();
	return s.length > 0 ? s : "(no summary)";
}

/** Byte-for-byte port of OM's renderMemoryMap (the "## Memory map" section). */
function renderMemoryMap(topics) {
	if (topics.length === 0) return undefined;
	const lines = [
		"## Memory map",
		"Durable long-term notes live in `.memory/`. Read a file when a topic below looks relevant; these summaries are intentionally terse.",
	];
	for (const topic of topics) {
		const updated = topic.updated ? ` (updated ${topic.updated})` : "";
		lines.push(`- \`${topic.path}\` — ${summaryOf(topic)}${updated}`);
	}
	return lines.join("\n");
}

/** Port of OM's renderSummary() with observations omitted: instructions + Journey + memory map. */
function renderInjectedSummary(journeyText, map) {
	const parts = [CONTEXT_USAGE_INSTRUCTIONS];
	if (journeyText) parts.push(`## Journey\n${journeyText}`);
	if (map && map.trim().length > 0) parts.push(map);
	return parts.join("\n\n");
}

/** OM topic order: lexicographic by filename. */
function sortTopics(topics) {
	return [...topics].sort((a, b) => (a.filename < b.filename ? -1 : a.filename > b.filename ? 1 : 0));
}

function lstatOrFail(path, what) {
	let st;
	try {
		st = lstatSync(path);
	} catch (error) {
		if (error && error.code === "ENOENT") fail(`${what} does not exist: ${path}`);
		fail(`cannot read ${what} ${path}: ${error instanceof Error ? error.message : String(error)}`);
	}
	return st;
}

function assertRealDir(path, what) {
	const st = lstatOrFail(path, what);
	if (st.isSymbolicLink()) fail(`${what} is a symlink, refusing to follow it: ${path}`);
	if (!st.isDirectory()) fail(`${what} is not a directory: ${path}`);
	return st;
}

/** The `.memory/<session-id>/` roots under a project cwd, sorted; never a home or sessions scan. */
function listSessionRoots(cwd) {
	const base = join(resolve(cwd), ".memory");
	let st;
	try {
		st = lstatSync(base);
	} catch (error) {
		if (error && error.code === "ENOENT") return [];
		fail(`cannot read ${base}: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (st.isSymbolicLink()) fail(`${base} is a symlink, refusing to follow it`);
	if (!st.isDirectory()) fail(`${base} is not a directory`);
	const roots = [];
	for (const name of readdirSync(base).sort()) {
		if (!SESSION_ID_RE.test(name)) continue;
		const abs = join(base, name);
		let entry;
		try {
			entry = lstatSync(abs);
		} catch {
			continue;
		}
		if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
		roots.push(abs);
	}
	return roots;
}

const decoder = new TextDecoder("utf-8", { fatal: true });

/** Read one memory file, refusing symlinks, non-files, oversize and non-UTF-8 with a named error. */
function readMemoryFile(abs, rel) {
	let st;
	try {
		st = lstatSync(abs);
	} catch (error) {
		fail(`cannot read ${rel}: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (st.isSymbolicLink()) return { skipped: "symlink" };
	if (!st.isFile()) return { skipped: "not-a-file" };
	if (st.size > MAX_FILE_BYTES) {
		fail(`${rel} is ${st.size} bytes, over the ${MAX_FILE_BYTES}-byte (512 KiB) OM file limit; refusing a partial audit`);
	}
	let buffer;
	try {
		buffer = readFileSync(abs);
	} catch (error) {
		fail(`cannot read ${rel}: ${error instanceof Error ? error.message : String(error)}`);
	}
	let text;
	try {
		text = decoder.decode(buffer);
	} catch {
		fail(`${rel} is not valid UTF-8; refusing to estimate a summary from unreadable bytes`);
	}
	return { text };
}

/* ------------------------------------------------------------------ safety patterns */

/**
 * Credential-looking content. A line that matches is counted and never scanned for rules,
 * contradictions or archive references, and no body text is ever echoed, so a memory file
 * cannot carry a credential into the report.
 */
const SECRET_PATTERNS = [
	/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
	/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/,
	/\bgh[pousr]_[A-Za-z0-9]{20,}/,
	/\bAKIA[0-9A-Z]{16}\b/,
	/\bxox[baprs]-[A-Za-z0-9-]{10,}/,
	/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
	/(?:\b(?:api[_-]?key|secret|token|password|passwd|credential)\b)\s*[:=]\s*['"]?[A-Za-z0-9/_+=-]{16,}/i,
];

function isSecretLine(line) {
	for (const pattern of SECRET_PATTERNS) {
		if (pattern.test(line)) return true;
	}
	return false;
}

/** Protected hard-rule and decision markers (English and Dutch). Deterministic, informational. */
const PROTECTED_MARKERS = [
	{ kind: "rule", label: "hard rule", re: /\bhard[- ]rules?\b/i },
	{ kind: "rule", label: "non-negotiable", re: /\bnon[- ]negotiable\b/i },
	{ kind: "rule", label: "must never", re: /\bmust never\b/i },
	{ kind: "rule", label: "must not", re: /\bmust not\b|\bmustn't\b/i },
	{ kind: "rule", label: "shall not", re: /\bshall not\b/i },
	{ kind: "rule", label: "do not", re: /\bdo not\b|\bdon't\b/i },
	{ kind: "rule", label: "never", re: /\bnever\b/i },
	{ kind: "rule", label: "must", re: /\bmust\b/i },
	{ kind: "rule", label: "shall", re: /\bshall\b/i },
	{ kind: "rule", label: "always", re: /\balways\b/i },
	{ kind: "rule", label: "required", re: /\brequired\b/i },
	{ kind: "rule", label: "forbidden", re: /\bforbidden\b|\bprohibited\b/i },
	{ kind: "rule", label: "nooit", re: /\bnooit\b/i },
	{ kind: "rule", label: "altijd", re: /\baltijd\b/i },
	{ kind: "rule", label: "mag niet", re: /\bmag niet\b|\bverboden\b/i },
	{ kind: "decision", label: "decision", re: /\bdecisions?\b|\bdecided\b/i },
	{ kind: "decision", label: "chosen", re: /\bchosen\b|\bwe chose\b|\bgekozen\b/i },
	{ kind: "decision", label: "approved", re: /\bapproved\b|\bgoedgekeurd\b/i },
	{ kind: "decision", label: "beslissing", re: /\bbeslissing(?:en)?\b|\bbesloten\b|\bbesluit\b/i },
];

/**
 * Polarity markers for contradiction detection, matched at the earliest position (longest, then
 * negative on a tie). A line without a polarity marker contributes no contradiction clause.
 */
const POLARITY_MARKERS = [
	{ re: /\bmust never\b/i, polarity: "-" },
	{ re: /\bmust not\b/i, polarity: "-" },
	{ re: /\bmustn't\b/i, polarity: "-" },
	{ re: /\bshall not\b/i, polarity: "-" },
	{ re: /\bdo not\b/i, polarity: "-" },
	{ re: /\bdon't\b/i, polarity: "-" },
	{ re: /\bdecided not to\b/i, polarity: "-" },
	{ re: /\bnot allowed\b/i, polarity: "-" },
	{ re: /\bnever\b/i, polarity: "-" },
	{ re: /\bnooit\b/i, polarity: "-" },
	{ re: /\bmag niet\b/i, polarity: "-" },
	{ re: /\bforbidden\b/i, polarity: "-" },
	{ re: /\bprohibited\b/i, polarity: "-" },
	{ re: /\bdisallowed?\b/i, polarity: "-" },
	{ re: /\bdisabled?\b/i, polarity: "-" },
	{ re: /\bavoid\b/i, polarity: "-" },
	{ re: /\balways\b/i, polarity: "+" },
	{ re: /\brequired to\b/i, polarity: "+" },
	{ re: /\bdecided to\b/i, polarity: "+" },
	{ re: /\bwe chose\b/i, polarity: "+" },
	{ re: /\bmust\b/i, polarity: "+" },
	{ re: /\bshall\b/i, polarity: "+" },
	{ re: /\ballowed\b/i, polarity: "+" },
	{ re: /\benabl(?:e|ed)\b/i, polarity: "+" },
];

function normalizeSubject(text) {
	return text
		.toLowerCase()
		.replace(/^[\s>*_`~"'([-]+/, "")
		.replace(/^\d+[.)]\s*/, "")
		.replace(/[^\p{L}\p{N}\s-]+/gu, " ")
		.replace(/\s+/g, " ")
		.trim();
}

/** Extract one `{subject, polarity, marker}` clause from a rule-like line, or null. */
function extractClause(line) {
	let best = null;
	for (const marker of POLARITY_MARKERS) {
		const match = marker.re.exec(line);
		if (!match) continue;
		const candidate = { index: match.index, length: match[0].length, polarity: marker.polarity, text: match[0] };
		if (
			best === null ||
			candidate.index < best.index ||
			(candidate.index === best.index && candidate.length > best.length) ||
			(candidate.index === best.index && candidate.length === best.length && candidate.polarity === "-")
		) {
			best = candidate;
		}
	}
	if (!best) return null;
	let rest = line.slice(best.index + best.length).trim();
	if (rest.length < 4) {
		rest = line
			.slice(0, best.index)
			.replace(/\b(?:is|are|be|to)\s*$/i, "")
			.trim();
	}
	const subject = normalizeSubject(rest);
	if (subject.length < 4) return null;
	return { subject: subject.slice(0, MAX_SUBJECT_KEY), polarity: best.polarity, marker: best.text.toLowerCase() };
}

const PATH_CHARS_RE = /[A-Za-z0-9._/-]/;

/**
 * Linear scan for archive path references (`archive/…`, `specs/archive/…`,
 * `.memory/<id>/archive/…`). Splitting on path characters keeps the scan O(line length); a
 * nested repetition regex backtracks quadratically on a long single-line topic.
 */
function archiveRefsIn(line) {
	const refs = [];
	if (!line.includes("archive/")) return refs;
	let i = 0;
	while (i < line.length) {
		if (!PATH_CHARS_RE.test(line[i])) {
			i += 1;
			continue;
		}
		const start = i;
		while (i < line.length && PATH_CHARS_RE.test(line[i])) i += 1;
		const token = line.slice(start, i).replace(/[.,:;]+$/, "");
		const segments = token.split("/");
		const archiveIndex = segments.indexOf("archive");
		if (archiveIndex >= 0 && archiveIndex < segments.length - 1 && segments[segments.length - 1] !== "") {
			refs.push(token);
		}
	}
	return refs;
}

/* ------------------------------------------------------------------ analysis */

/**
 * Scan one memory file for protected rules/decisions, contradiction clauses and archive refs.
 * Topic front-matter structural lines (`id:`, `title:`, `updated:`) are skipped: a stem like
 * "decided" is a filename, not a decision. The `summary:` line is scanned because the memory
 * map injects it verbatim; JOURNEY.md is scanned from line 1. No body text is stored.
 */
function scanFile(rel, content, ctx, kind) {
	const lines = content.split("\n");
	let frontLines = 0;
	if (kind === "topic") {
		const match = FRONT_MATTER_RE.exec(content);
		if (match) {
			frontLines = match[0].split("\n").length;
			if (match[0].endsWith("\n")) frontLines -= 1;
		}
	}
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i].replace(/\r$/, "");
		const lineNo = i + 1;
		if (i < frontLines && !/^summary\s*:/.test(line)) continue;
		if (line.trim() === "---" || line.trim() === "") continue;
		if (isSecretLine(line)) {
			ctx.secretLines.push({ path: rel, line: lineNo });
			continue;
		}
		const markers = [];
		const kinds = new Set();
		for (const marker of PROTECTED_MARKERS) {
			if (marker.re.test(line)) {
				markers.push(marker.label);
				kinds.add(marker.kind);
			}
		}
		if (markers.length > 0) {
			const kind = kinds.size > 1 ? "both" : kinds.has("rule") ? "rule" : "decision";
			ctx.protectedItems.push({ path: rel, line: lineNo, kind, markers });
			if (kinds.has("rule")) ctx.protectedRules += 1;
			if (kinds.has("decision")) ctx.protectedDecisions += 1;
		}
		const clause = extractClause(line);
		if (clause) ctx.clauses.push({ path: rel, line: lineNo, ...clause });
		for (const ref of archiveRefsIn(line)) {
			if (ctx.archiveRefs.length < MAX_ARCHIVE_REFS) ctx.archiveRefs.push({ path: rel, line: lineNo, ref });
			else ctx.archiveRefsTruncated += 1;
		}
	}
}

function statInside(base, ref) {
	const abs = resolve(base, ref);
	const rel = relative(base, abs);
	if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return null;
	try {
		const st = lstatSync(abs);
		if (st.isSymbolicLink()) return { exists: null, note: "symlink" };
		return { exists: true, type: st.isDirectory() ? "dir" : st.isFile() ? "file" : "other" };
	} catch {
		return { exists: false };
	}
}

/**
 * Resolve an archive reference read-only. om-memory-budget writes archives under
 * `<memory-root>/archive/<stamp>-<id>/` and notes them root-relative, while project archives
 * are cited project-relative (`.memory/<session>/archive/...`, `specs/archive/...`), so both
 * bases are tried and the matching one is named. Symlinks are never followed; a path escaping
 * both bases is reported, never stat-ed.
 */
function archiveRefTarget(root, projectRoot, ref) {
	if (isAbsolute(ref)) return { exists: null, note: "absolute-path" };
	const fromRoot = statInside(root, ref);
	if (fromRoot && fromRoot.exists === true) return { ...fromRoot, resolvedFrom: "root" };
	const fromProject = statInside(projectRoot, ref);
	if (fromProject && fromProject.exists === true) return { ...fromProject, resolvedFrom: "project" };
	if (fromRoot && fromRoot.note) return fromRoot;
	if (fromProject && fromProject.note) return fromProject;
	const base = fromRoot ? fromRoot : fromProject ? fromProject : { exists: null, note: "outside-project" };
	return base;
}

function listArchiveDirs(root, projectRoot) {
	const dir = join(root, ARCHIVE_DIRNAME);
	let st;
	try {
		st = lstatSync(dir);
	} catch {
		return { dirs: [], skipped: [] };
	}
	if (st.isSymbolicLink() || !st.isDirectory()) {
		return { dirs: [], skipped: [{ path: relative(projectRoot, dir), reason: "symlink-or-not-a-directory" }] };
	}
	const dirs = [];
	const skipped = [];
	for (const name of readdirSync(dir).sort()) {
		const abs = join(dir, name);
		let entry;
		try {
			entry = lstatSync(abs);
		} catch {
			continue;
		}
		if (entry.isSymbolicLink() || !entry.isDirectory()) {
			skipped.push({ path: relative(projectRoot, abs), reason: "symlink-or-not-a-directory" });
			continue;
		}
		let files = 0;
		for (const child of readdirSync(abs)) {
			try {
				const childStat = lstatSync(join(abs, child));
				if (childStat.isFile() && !childStat.isSymbolicLink()) files += 1;
			} catch {
				/* counted as 0; nothing followed */
			}
		}
		dirs.push({ path: relative(projectRoot, abs), files });
	}
	return { dirs, skipped };
}

function analyzeRoot(rootInput, opts) {
	const root = resolve(rootInput);
	assertRealDir(root, "memory root");
	const projectRoot = resolve(root, "..", "..");
	const ctx = {
		protectedItems: [],
		protectedRules: 0,
		protectedDecisions: 0,
		clauses: [],
		secretLines: [],
		archiveRefs: [],
		archiveRefsTruncated: 0,
	};
	const skipped = [];
	const topics = [];
	let journeyText;

	for (const filename of readdirSync(root).sort()) {
		const abs = join(root, filename);
		const rel = relative(projectRoot, abs);
		if (filename === JOURNEY_FILENAME) {
			const read = readMemoryFile(abs, rel);
			if (read.skipped) {
				skipped.push({ path: rel, reason: read.skipped });
			} else {
				const trimmed = read.text.trim();
				if (trimmed.length > 0) {
					journeyText = trimmed;
					scanFile(rel, read.text, ctx, "journey");
				}
			}
			continue;
		}
		if (filename === INDEX_FILENAME) continue; // orchestrator-owned render; not injected
		if (filename === ".runs" || filename.startsWith(".")) continue; // transient, never injected
		if (!TOPIC_FILENAME_RE.test(filename)) continue; // allowlist: OM topics only
		const read = readMemoryFile(abs, rel);
		if (read.skipped) {
			skipped.push({ path: rel, reason: read.skipped });
			continue;
		}
		const { front } = parseFrontMatter(read.text);
		topics.push({
			filename,
			path: rel,
			title: front.title,
			summary: front.summary,
			updated: front.updated,
			content: read.text,
		});
		scanFile(rel, read.text, ctx, "topic");
	}

	const sortedTopics = sortTopics(topics);
	const map = renderMemoryMap(sortedTopics);
	const journeySection = journeyText ? `## Journey\n${journeyText}` : "";
	const durable = Boolean(journeyText || map);
	const rendered = durable ? renderInjectedSummary(journeyText, map) : "";
	const tokens = estimateTokens(rendered);

	const components = {
		instructions: durable
			? { chars: CONTEXT_USAGE_INSTRUCTIONS.length, tokens: estimateTokens(CONTEXT_USAGE_INSTRUCTIONS) }
			: { chars: 0, tokens: 0 },
		journey: {
			present: Boolean(journeyText),
			chars: journeySection.length,
			tokens: estimateTokens(journeySection),
		},
		map: {
			topics: sortedTopics.length,
			chars: map ? map.length : 0,
			tokens: estimateTokens(map ?? ""),
		},
		totalChars: rendered.length,
		tokens,
	};

	const overBy = Math.max(0, tokens - opts.budget);
	const status = overBy > 0 ? "over-budget" : "ok";

	/* stale topics: deterministic reference date (--as-of, else newest parseable updated) */
	const topicRows = sortedTopics.map((topic) => {
		const renderedLine = `- \`${topic.path}\` — ${summaryOf(topic)}${topic.updated ? ` (updated ${topic.updated})` : ""}`;
		const dateMs = parseDateMs(topic.updated);
		return {
			filename: topic.filename,
			path: topic.path,
			title: topic.title ?? topic.filename,
			summaryChars: summaryOf(topic).length,
			updated: topic.updated ?? null,
			updatedDate: dateMs === null ? null : formatDate(dateMs),
			dateMs,
			chars: renderedLine.length,
			protected: ctx.protectedItems.some((item) => item.path === topic.path),
		};
	});
	let asOfMs;
	let asOfSource;
	if (opts.asOf) {
		asOfMs = parseDateMs(opts.asOf);
		asOfSource = "--as-of";
	} else {
		const dates = topicRows.map((row) => row.dateMs).filter((ms) => ms !== null);
		asOfMs = dates.length > 0 ? Math.max(...dates) : null;
		asOfSource = asOfMs === null ? null : "newest-updated";
	}
	const staleItems = [];
	const undatedItems = [];
	for (const row of topicRows) {
		if (row.dateMs === null) {
			undatedItems.push({
				path: row.path,
				updated: row.updated,
				reason: row.updated === null || row.updated === "" ? "missing-updated" : "unparseable-updated",
			});
			row.stale = false;
			row.days = null;
			continue;
		}
		if (asOfMs === null) {
			row.stale = false;
			row.days = null;
			continue;
		}
		const days = Math.round((asOfMs - row.dateMs) / 86_400_000);
		row.days = days;
		row.stale = days > opts.staleDays;
		if (row.stale) staleItems.push({ path: row.path, updated: row.updated, date: row.updatedDate, days });
	}
	staleItems.sort((a, b) => b.days - a.days || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

	/* contradictions: same normalized subject, opposite polarity; both sources kept */
	const bySubject = new Map();
	for (const clause of ctx.clauses) {
		let group = bySubject.get(clause.subject);
		if (!group) {
			group = { subject: clause.subject, plus: [], minus: [] };
			bySubject.set(clause.subject, group);
		}
		(group[clause.polarity === "+" ? "plus" : "minus"] ??= []).push(clause);
	}
	const contradictions = [];
	for (const subject of [...bySubject.keys()].sort()) {
		const group = bySubject.get(subject);
		if (group.plus.length === 0 || group.minus.length === 0) continue;
		const positive = [...group.plus].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line))[0];
		const negative = [...group.minus].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line))[0];
		contradictions.push({
			subject: subject.slice(0, MAX_SUBJECT_SHOWN),
			positive: { path: positive.path, line: positive.line, marker: positive.marker },
			negative: { path: negative.path, line: negative.line, marker: negative.marker },
		});
	}

	/* archive references and existing archive directories */
	const refs = ctx.archiveRefs.map((entry) => ({
		path: entry.path,
		line: entry.line,
		ref: entry.ref,
		...archiveRefTarget(root, projectRoot, entry.ref),
	}));
	const archives = listArchiveDirs(root, projectRoot);
	for (const entry of archives.skipped) skipped.push(entry);

	/* read-only plan: deterministic, informative, never an action */
	const plan = [];
	if (!durable) {
		plan.push("no durable memory: nothing to inject, 0 estimated tokens");
	} else if (overBy > 0) {
		plan.push(
			`over budget by ${overBy} estimated tokens: compress topics without protected lines, or shorten JOURNEY.md (${components.journey.tokens} tokens)`,
		);
		const candidates = [...topicRows]
			.sort((a, b) => b.chars - a.chars || (a.filename < b.filename ? -1 : 1))
			.filter((row) => !row.protected)
			.slice(0, 3);
		for (const row of candidates) plan.push(`compression candidate: ${row.path} (${row.chars} rendered chars)`);
		if (candidates.length === 0) plan.push("no unprotected topic is a compression candidate; keep every protected file");
	} else {
		plan.push(`within budget: ${tokens} <= ${opts.budget} estimated tokens`);
	}
	if (ctx.protectedItems.length > 0) {
		plan.push(
			`keep ${ctx.protectedRules} rule line(s) and ${ctx.protectedDecisions} decision line(s) outside compression; nothing here rewrites them`,
		);
	}
	for (const item of contradictions.slice(0, MAX_TEXT_ITEMS)) {
		plan.push(
			`resolve by hand: "${item.subject}" at ${item.positive.path}:${item.positive.line} (${item.positive.marker}) vs ${item.negative.path}:${item.negative.line} (${item.negative.marker})`,
		);
	}
	for (const item of staleItems.slice(0, MAX_TEXT_ITEMS)) {
		plan.push(`review stale topic: ${item.path} (updated ${item.updated}, ${item.days} days before ${formatDate(asOfMs)})`);
	}
	for (const item of undatedItems.slice(0, MAX_TEXT_ITEMS)) {
		plan.push(`set a parseable updated date on: ${item.path} (${item.reason})`);
	}
	if (refs.length > 0 || archives.dirs.length > 0) {
		plan.push(
			`preserve archives: ${refs.length} reference(s), ${archives.dirs.length} archive dir(s) under ${relative(projectRoot, join(root, ARCHIVE_DIRNAME))}`,
		);
	}

	const protectedItems = [...ctx.protectedItems].sort(
		(a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line),
	);

	return {
		root,
		projectRoot,
		status,
		budget: opts.budget,
		tokens,
		overBy,
		empty: !durable,
		components,
		topics: topicRows.map(({ dateMs, ...rest }) => rest),
		protected: {
			rules: ctx.protectedRules,
			decisions: ctx.protectedDecisions,
			items: protectedItems,
		},
		contradictions: { count: contradictions.length, items: contradictions },
		secretLines: { count: ctx.secretLines.length, lines: ctx.secretLines },
		stale: {
			asOf: asOfMs === null ? null : formatDate(asOfMs),
			asOfSource,
			staleDays: opts.staleDays,
			count: staleItems.length,
			items: staleItems,
			undated: undatedItems,
		},
		archive: {
			refs,
			refsTruncated: ctx.archiveRefsTruncated,
			dirs: archives.dirs,
		},
		skipped,
		plan,
	};
}

/* ------------------------------------------------------------------ output */

function printRootText(report) {
	const lines = [];
	lines.push(report.root);
	if (report.empty) {
		lines.push("  injected summary: 0 tokens (OM estimate, ceil(chars/4)); no durable memory (no JOURNEY.md, no topics)");
	} else {
		const head =
			report.status === "over-budget"
				? `OVER by ${report.overBy}`
				: "within budget";
		lines.push(
			`  injected summary: ${report.tokens} tokens (OM estimate, ceil(chars/4)); budget ${report.budget} — ${head}`,
		);
		lines.push(`    instructions: ${report.components.instructions.tokens} tokens (${report.components.instructions.chars} chars)`);
		lines.push(
			`    journey: ${report.components.journey.tokens} tokens (${report.components.journey.chars} chars)${report.components.journey.present ? "" : " — no JOURNEY.md"}`,
		);
		lines.push(
			`    memory map: ${report.components.map.tokens} tokens (${report.components.map.chars} chars, ${report.components.map.topics} topics)`,
		);
	}
	lines.push(`  protected: ${report.protected.rules} rule line(s), ${report.protected.decisions} decision line(s)`);
	for (const item of report.protected.items.slice(0, MAX_TEXT_ITEMS)) {
		lines.push(`    [${item.kind}] ${item.path}:${item.line} (${item.markers.join(", ")})`);
	}
	if (report.protected.items.length > MAX_TEXT_ITEMS) {
		lines.push(`    ... ${report.protected.items.length - MAX_TEXT_ITEMS} more`);
	}
	lines.push(`  contradictions: ${report.contradictions.count}`);
	for (const item of report.contradictions.items.slice(0, MAX_TEXT_ITEMS)) {
		lines.push(
			`    "${item.subject}": ${item.positive.path}:${item.positive.line} (${item.positive.marker}) vs ${item.negative.path}:${item.negative.line} (${item.negative.marker})`,
		);
	}
	if (report.contradictions.count > MAX_TEXT_ITEMS) {
		lines.push(`    ... ${report.contradictions.count - MAX_TEXT_ITEMS} more`);
	}
	if (report.secretLines.count > 0) {
		lines.push(`  secret-looking lines skipped: ${report.secretLines.count}`);
		for (const item of report.secretLines.lines.slice(0, MAX_TEXT_ITEMS)) {
			lines.push(`    ${item.path}:${item.line}`);
		}
	}
	const asOf = report.stale.asOf === null ? "no reference date" : `as of ${report.stale.asOf} via ${report.stale.asOfSource}`;
	lines.push(
		`  stale: ${report.stale.count} (> ${report.stale.staleDays} days, ${asOf}); undated: ${report.stale.undated.length}`,
	);
	for (const item of report.stale.items.slice(0, MAX_TEXT_ITEMS)) {
		lines.push(`    ${item.path} updated ${item.updated} (${item.days} days)`);
	}
	for (const item of report.stale.undated.slice(0, MAX_TEXT_ITEMS)) {
		lines.push(`    ${item.path}: ${item.reason}`);
	}
	lines.push(
		`  archive references: ${report.archive.refs.length}${report.archive.refsTruncated > 0 ? ` (+${report.archive.refsTruncated} truncated)` : ""}; archive dirs: ${report.archive.dirs.length}`,
	);
	for (const item of report.archive.refs.slice(0, MAX_TEXT_ITEMS)) {
		const state = item.exists === true ? `exists (${item.type})` : item.exists === false ? "missing" : item.note;
		lines.push(`    ${item.path}:${item.line} -> ${item.ref} [${state}]`);
	}
	for (const item of report.archive.dirs.slice(0, MAX_TEXT_ITEMS)) {
		lines.push(`    ${item.path} (${item.files} file(s))`);
	}
	if (report.skipped.length > 0) {
		lines.push(`  skipped: ${report.skipped.length}`);
		for (const item of report.skipped.slice(0, MAX_TEXT_ITEMS)) {
			lines.push(`    ${item.path}: ${item.reason}`);
		}
	}
	lines.push("  plan:");
	for (const step of report.plan) lines.push(`    - ${step}`);
	return lines.join("\n");
}

function publicReport(report) {
	// projectRoot is an internal convenience; keep the JSON report about the audit only.
	const { projectRoot, ...rest } = report;
	return rest;
}

function main() {
	let opts;
	try {
		opts = parseArgs(process.argv.slice(2));
	} catch (error) {
		process.stderr.write(`${TOOL}: ${error instanceof Error ? error.message : String(error)}\n\n${USAGE}`);
		return 2;
	}
	if (opts.help) {
		process.stdout.write(USAGE);
		return 0;
	}
	let roots;
	try {
		if (opts.roots.length > 0) {
			roots = opts.roots.map((root) => resolve(root));
		} else {
			const cwd = resolve(opts.cwd);
			assertRealDir(cwd, "cwd");
			roots = listSessionRoots(cwd);
		}
	} catch (error) {
		if (error instanceof InputError) {
			process.stderr.write(`${TOOL}: ${error.message}\n`);
			return 2;
		}
		throw error;
	}
	const reports = [];
	try {
		for (const root of roots) reports.push(analyzeRoot(root, opts));
	} catch (error) {
		if (error instanceof InputError) {
			process.stderr.write(`${TOOL}: ${error.message}\n`);
			return 2;
		}
		throw error;
	}

	if (opts.json) {
		const document = {
			budget: opts.budget,
			staleDays: opts.staleDays,
			asOf: opts.asOf,
			roots: reports.map(publicReport),
		};
		process.stdout.write(`${JSON.stringify(document, null, 2)}\n`);
	} else if (roots.length === 0) {
		process.stdout.write(`${TOOL}: no .memory session roots under ${resolve(opts.cwd)}\n`);
	} else {
		const blocks = reports.map(printRootText);
		blocks.push("read-only: nothing was written");
		process.stdout.write(`${blocks.join("\n")}\n`);
	}
	return reports.some((report) => report.status === "over-budget") ? 1 : 0;
}

process.exit(main());
