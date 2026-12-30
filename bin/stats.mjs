#!/usr/bin/env node
/**
 * stats — what the local model actually did.
 *
 * `delegate stats [--since DURATION] [--json]` runs this. It reads the two append-only files
 * and prints one screen: which questions jev answered and how, where the route sent the work,
 * how often a caller overruled jev, and whether the local work path (bin/local-run) ever ran.
 *
 * The point is the last line. Until now "is the local model used" could only be inferred from
 * the absence of something else; state/usage.jsonl makes it a count.
 *
 * The futures panel is the newest block and the reason it sits at the top: the three numbers
 * that make the futures the harness buys back visible — how many finished reports name what they
 * threw away, how many say they ran two or more cycles, and how many carry a checkable Evidence
 * block. All three are credit. They are read from every space's reports/ alone, so a report that
 * exists and is not empty is a finished one, and no reports/ directory at all is zero, not an error.
 *
 * The jev scorecard is the gap Radar blip 62 names: the decision log records what jev answered and
 * nothing scores it against what the human did. Per kind it splits the rows into answered / unknown /
 * overridden and states the override rate, then lists every override by slug with its reason and
 * whether that worker produced a report at all. A row written before the `jev` field existed is
 * unknown, never agreement; a legacy spawn-wide flag is named as such instead of being scored. An
 * override that ended with no report is an override that ended with no PR — jev was right.
 *
 * It is an override count, not an agreement rate, and the distinction is the whole point: a spawn that
 * does not pass --override-jev copies jev's answer into the decision (bin/delegate, `mode=$jev_mode`),
 * so `decision === jev` on every such row by construction. There is no row shape in which a person's
 * answer is recorded independently of jev's, so no agreement rate is computable and none is printed;
 * the scorecard says so out loud (the `agreement.measurable` field) instead of letting a tautology be
 * read as a score. The two things the tautology hid are printed instead: how many rows had a field
 * jev defaulted (and which), and the permit answers — jev's highest-consequence calls — which used
 * to be answered and never scored at all.
 *
 * The review queue is the other number worth having: how many workers have reported and nobody has
 * read the report, and how old the oldest one is. It is current state, not a windowed count — an
 * unread report from three days ago is exactly the problem — so it reads every
 * state/spaces/<slug>/delegations.json plus state/read/ and ignores --since. Reports live per space
 * since workers did, so the legacy single state/delegations.json and reports/ are read as a fallback
 * and never written back; reading only them made the queue print 0 over a screen of unread reports.
 * Age is the report file's mtime: when the worker wrote
 * it. That is the queue the in-flight cap in `delegate spawn` protects, made visible without gh and
 * without the network.
 *
 * Both files are read defensively: a line that is not JSON is skipped and counted, a missing
 * file is an empty one, and a row written before a field existed is read without it. Older
 * decision rows carry a spawn-wide `overridden` flag (see `delegate spawn`); those rows are
 * counted and reported as legacy rather than re-interpreted.
 *
 * The space overview and completed-task costs are read-only and current-state: per space the
 * roles, model, last activity, blocker and next action; per completed task the worker session
 * usage (logged USD or tokens times the model rate), retry attempts and jury (jev decision) calls.
 * An unknown part is null with a reason and prints as `unknown`, never 0; session usage entries are
 * deduplicated by entry id and responseId and usage rows by exact line, so a restart or replayed
 * line cannot double-count. No message content, task text or secret is read into the output.
 *
 * DURATION is <number><s|m|h|d|w>; the default window is the last 7 days.
 */
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { costOfUsage, dedupeRows, formatUsd, loadModelRates, readSessionUsage } from "./usage.mjs";

const ROOT =
	process.env.PI_BOSS_ROOT ||
	process.env.PI_MASTER_ROOT ||
	path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DECISIONS = path.join(ROOT, "state", "decisions.jsonl");
const USAGE = path.join(ROOT, "state", "usage.jsonl");
const SPACES = path.join(ROOT, "state", "spaces");
const READ_MARKS = path.join(ROOT, "state", "read");
// The single-document paths, read for an install that predates the per-space split and never
// written back. `bin/space-lib.sh`'s space_merge_delegations does the same for the shell side.
const LEGACY_DELEGATIONS = path.join(ROOT, "state", "delegations.json");
const LEGACY_REPORTS = path.join(ROOT, "reports");
// The learner's publication queue and the log of the attempts that did not publish. Both are
// read, and neither is written here: `state/learn-publish.log` is the extension's, one JSON line
// per failed attempt (agent/extensions/self-learn.ts, logPublishFailure).
const LEARN_QUEUE = path.join(ROOT, "agent", "proposals", "queue");
const LEARN_FAILED = path.join(LEARN_QUEUE, "failed");
const LEARN_FAIL_LOG = path.join(ROOT, "state", "learn-publish.log");
// terminal -> session_path/model, written by herdr-resume; the only task-to-session link.
const HERDR_RESUME = path.join(ROOT, "agent", "herdr-resume");
const DAY = 86_400_000;

const UNITS = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 };
const DEFAULT_WINDOW = "7d";

function die(message) {
	process.stderr.write(`stats: ${message}\n`);
	process.exit(2);
}

/** parseSince — "<number><s|m|h|d|w>" to milliseconds. Anything else is a usage error. */
function parseSince(text) {
	const m = /^(\d+)([smhdw])$/.exec(String(text || "").trim());
	if (!m) die(`--since takes a duration like 24h, 7d or 2w, not '${text}'`);
	const ms = Number(m[1]) * UNITS[m[2]];
	if (!Number.isFinite(ms) || ms <= 0) die(`--since must be a positive duration, not '${text}'`);
	return { ms, label: `${m[1]}${m[2]}` };
}

/** readJsonl — [{...}] plus how many lines were unreadable. A missing file is empty. */
function readJsonl(file) {
	let raw = "";
	try {
		raw = fs.readFileSync(file, "utf8");
	} catch {
		return { rows: [], unreadable: 0 };
	}
	const rows = [];
	let unreadable = 0;
	for (const line of raw.split("\n")) {
		if (!line.trim()) continue;
		try {
			const row = JSON.parse(line);
			if (row && typeof row === "object") rows.push(row);
			else unreadable += 1;
		} catch {
			unreadable += 1;
		}
	}
	return { rows, unreadable };
}

/**
 * readAllDecisions — the legacy state/decisions.jsonl plus every per-space
 * state/spaces/<slug>/state/decisions.jsonl. A missing file is empty; unreadable lines are summed,
 * and exact duplicate rows (a replay or the same row in legacy and per-space) are removed once,
 * with the dropped count kept so the deduplication is visible instead of silent.
 */
function readAllDecisions() {
	const files = [DECISIONS];
	for (const name of spaceNames()) files.push(path.join(SPACES, name, "state", "decisions.jsonl"));
	const rows = [];
	let unreadable = 0;
	for (const file of files) {
		const part = readJsonl(file);
		rows.push(...part.rows);
		unreadable += part.unreadable;
	}
	const deduped = dedupeRows(rows);
	return { rows: deduped.rows, unreadable, duplicates: deduped.duplicates };
}

/**
 * spaceNames — every space folder under state/spaces, sorted. A space keeps its own record.
 */
function spaceNames() {
	try {
		return fs
			.readdirSync(SPACES, { withFileTypes: true })
			.filter((e) => e.isDirectory())
			.map((e) => e.name)
			.sort();
	} catch {
		return [];
	}
}

/**
 * readDelegations — every space's workers as one map, plus the legacy document for a slug no space
 * claims. Workers are recorded per space since the split, so the old single file this file used to
 * read no longer exists on a migrated install: the review queue then counted nothing and printed
 * "0 unread reports" over unread ones sitting on disk. Reading the spaces makes the number real.
 */
function readDelegations() {
	const out = {};
	for (const name of spaceNames()) {
		let doc = {};
		try {
			doc = JSON.parse(fs.readFileSync(path.join(SPACES, name, "delegations.json"), "utf8")) || {};
		} catch {
			continue;
		}
		for (const [slug, entry] of Object.entries(doc)) {
			out[slug] = Object.assign({}, entry || {}, { spaceName: name });
		}
	}
	let legacy = {};
	try {
		legacy = JSON.parse(fs.readFileSync(LEGACY_DELEGATIONS, "utf8")) || {};
	} catch {}
	for (const [slug, entry] of Object.entries(legacy)) {
		if (!out[slug]) out[slug] = Object.assign({}, entry || {}, { legacy: true });
	}
	return out;
}

/**
 * reportFiles — every space's reports/ plus the legacy reports/ dir, as {space, slug, label, file}.
 * The same split moved reports under their space, so a reader that only looked at reports/ saw an
 * empty directory and printed "0 of 0 finished reports" on a machine with hundreds. A slug two
 * spaces both used keeps one line each, labelled by its space, so neither report hides the other.
 */
function reportFiles() {
	const files = [];
	const addDir = (dir, space) => {
		let names = [];
		try {
			names = fs.readdirSync(dir).filter((f) => f.endsWith(".md")).sort();
		} catch {
			return;
		}
		for (const file of names) files.push({ space, slug: file.replace(/\.md$/, ""), file: path.join(dir, file) });
	};
	for (const name of spaceNames()) addDir(path.join(SPACES, name, "reports"), name);
	addDir(LEGACY_REPORTS, "legacy");
	const counts = new Map();
	for (const f of files) counts.set(f.slug, (counts.get(f.slug) || 0) + 1);
	return files.map((f) => ({ ...f, label: counts.get(f.slug) > 1 ? `${f.space}/${f.slug}` : f.slug }));
}

/** ts — milliseconds for a row's timestamp, or NaN when it has none. */
function ts(row) {
	const value = row.timestamp || row.ts;
	const t = Date.parse(String(value || ""));
	return Number.isNaN(t) ? Number.NaN : t;
}

function median(values) {
	const sorted = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
	if (!sorted.length) return null;
	const mid = Math.floor(sorted.length / 2);
	return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

/**
 * section — the body of a "## <heading>" section, or null when the report has none.
 * A heading line ends the section; the text below it is the body either way.
 */
function section(text, heading) {
	const lines = String(text).split("\n");
	let start = -1;
	for (let i = 0; i < lines.length; i += 1) {
		const m = /^##\s+(.+?)\s*$/.exec(lines[i]);
		if (m && m[1].toLowerCase() === heading) {
			start = i + 1;
			break;
		}
	}
	if (start < 0) return null;
	const body = [];
	for (let i = start; i < lines.length; i += 1) {
		if (/^#{1,2}\s/.test(lines[i])) break;
		body.push(lines[i]);
	}
	return body.join("\n");
}

/** filled — a section body counts when some line carries text. "nothing" counts: it is written down. */
const filled = (body) => body !== null && body.split("\n").some((line) => line.trim() !== "");

const NUMBER_WORDS = {
	one: 1,
	two: 2,
	three: 3,
	four: 4,
	five: 5,
	six: 6,
	seven: 7,
	eight: 8,
	nine: 9,
	ten: 10,
};

/**
 * statedCycles — the highest cycle count a report states, 0 when it states none.
 * A report says it in prose ("ran 3 cycles", "it took two cycles"); the spec boilerplate a
 * worker sometimes pastes back ("expect two or more cycles") is not the report saying it ran
 * them, so a line carrying "expect ... cycles" is skipped.
 */
function statedCycles(text) {
	let best = 0;
	for (const line of String(text).split("\n")) {
		if (/expect\b.*\bcycles?\b/i.test(line)) continue;
		const seen = [];
		for (const m of line.matchAll(/\bcycles?\s*[:=]\s*(\d+)/gi)) seen.push(Number(m[1]));
		for (const m of line.matchAll(/\b(\d+)\s*\+?\s*cycles?\b/gi)) seen.push(Number(m[1]));
		for (const m of line.matchAll(/\b([a-z]+)\s*\+?\s*cycles?\b/gi)) {
			const n = NUMBER_WORDS[m[1].toLowerCase()];
			if (n) seen.push(n);
		}
		for (const n of seen) if (Number.isFinite(n) && n > best) best = n;
	}
	return best;
}

/**
 * futures — the three numbers nobody was counting: what the harness bought back.
 * Throwing work away is the only way an iteration shows up as progress, so a non-empty
 * "## Thrown away" section is credit. A report stating two or more cycles is the same credit
 * on the other axis: the first attempt was allowed to be wrong. The Evidence share says how
 * much of the finished work a reader can check without re-running it. Reports are the only
 * input; a report present and non-empty is a finished one, and a missing directory is zero.
 */
function collectFutures() {
	let finished = 0;
	const allSlugs = [];
	const thrownAway = [];
	const twoCycles = [];
	const withEvidence = [];
	const byCycles = [];
	for (const { label: slug, file } of reportFiles()) {
		let text = "";
		try {
			text = fs.readFileSync(file, "utf8");
		} catch {
			continue;
		}
		if (!text.trim()) continue;
		finished += 1;
		allSlugs.push(slug);
		if (filled(section(text, "thrown away"))) thrownAway.push(slug);
		if (filled(section(text, "evidence"))) withEvidence.push(slug);
		const cycles = statedCycles(text);
		if (cycles >= 2) twoCycles.push(slug);
		if (cycles) byCycles.push({ slug, cycles });
	}
	return {
		finished_reports: finished,
		thrown_away: {
			count: thrownAway.length,
			share: percent(thrownAway.length, finished),
			reports: thrownAway,
		},
		two_or_more_cycles: {
			count: twoCycles.length,
			share: percent(twoCycles.length, finished),
			reports: twoCycles,
		},
		evidence: {
			count: withEvidence.length,
			share: percent(withEvidence.length, finished),
			reports_without: allSlugs.filter((s) => !withEvidence.includes(s)),
		},
		cycles_stated: byCycles,
	};
}

/**
 * collectScorecard — per jev decision kind: answered, unknown, overridden, the override rate, and how
 * many rows carried a field jev defaulted; then every override per slug with its reason and whether a
 * report exists. Rows that predate the `jev` field are unknown, never agreement (counting them as
 * agreement is the bug blip 62 describes). `in-flight` is the spawn cap, not a jev answer, so its rows
 * are never unknown. `permit` is a jev answer with no person behind it, so it is counted like the rest
 * and the verdict split is stated. The `in-flight` row is the spawn cap, which jev does not answer:
 * it is printed as its own line with the number of cap checks recorded, what each decided, and how
 * many refused a spawn, because folded into answered/rows it reads as a guard that never decides.
 *
 * `copied` is the tautology made visible: rows whose decision equals jev's answer without an override,
 * i.e. rows where the two fields are equal because one was assigned from the other. It is printed as
 * a count and never as a score, and `agreement` says in words that no real one is computable.
 * `defaults` names the fields jev filled in under the caller without the caller saying so — the rows
 * that most need a person's eyes, and the ones that were invisible until now.
 */
function collectScorecard(rows) {
	const KINDS = ["mode", "count", "route", "thinking", "permit", "in-flight"];
	const answered = (r) =>
		Object.prototype.hasOwnProperty.call(r, "jev") && r.jev !== undefined && r.jev !== null && r.jev !== "";
	// A row written before `defaults` existed (or with an empty list) has nothing to count.
	const defaultedFields = (r) => (Array.isArray(r.defaults) ? r.defaults.filter((f) => typeof f === "string") : []);
	const kinds = {};
	for (const kind of KINDS) {
		const rs = rows.filter((r) => r.command === kind);
		const withJev = rs.filter(answered);
		const copied = withJev.filter((r) => r.overridden !== true && String(r.decision) === String(r.jev));
		const overridden = rs.filter((r) => r.overridden === true);
		const defaulted = rs.filter((r) => defaultedFields(r).length > 0);
		const isCap = kind === "in-flight";
		kinds[kind] = {
			rows: rs.length,
			answered: withJev.length,
			unknown: isCap ? 0 : rs.length - withJev.length,
			overridden: overridden.length,
			overridden_with_jev: overridden.filter(answered).length,
			// How often a person overruled jev, out of every row of this kind. This is the number the
			// word "agreement" used to be printed on; `1 - rate` is the tautology, not the rate.
			override_rate: rs.length ? percent(overridden.length, rs.length) : null,
			copied: copied.length,
			defaulted: defaulted.length,
			defaulted_fields: tally(defaulted.flatMap(defaultedFields), (f) => f),
		};
		if (isCap) {
			// The cap row is not a jev answer — the collision guard is the branch diff (worker_paths vs
			// task_paths in bin/delegate) — so the row carries what it is instead: how many cap checks
			// were recorded, what each decided, and how many refused a spawn.
			kinds[kind].cap = rs.length;
			kinds[kind].jev_answers = false;
			kinds[kind].decisions = tally(rs, (r) => (r.decision ? String(r.decision) : ""));
			kinds[kind].blocked = rs.filter((r) => r.decision === "blocked").length;
		}
	}
	const permitRows = rows.filter((r) => r.command === "permit");
	const permitVerdicts = tally(permitRows, (r) => (r.decision ? String(r.decision) : ""));
	const defaultRows = rows.filter((r) => defaultedFields(r).length > 0);
	const defaultsByKind = {};
	for (const row of defaultRows) {
		const kind = row.command || "(no command)";
		defaultsByKind[kind] = (defaultsByKind[kind] || 0) + 1;
	}

	// One entry per slug, not per row: an old overridden spawn wrote the flag on all four lines.
	const bySlug = new Map();
	for (const row of rows) {
		if (row.overridden !== true) continue;
		const slug = row.slug || "(no slug)";
		let entry = bySlug.get(slug);
		if (!entry) {
			entry = { slug, rows: 0, commands: [], reasons: [], jev_known: false, report_exists: false };
			bySlug.set(slug, entry);
		}
		entry.rows += 1;
		if (row.command && !entry.commands.includes(row.command)) entry.commands.push(row.command);
		if (row.reason && !entry.reasons.includes(row.reason)) entry.reasons.push(row.reason);
		if (answered(row)) entry.jev_known = true;
	}
	const reportBy = new Map();
	for (const f of reportFiles()) if (!reportBy.has(f.slug)) reportBy.set(f.slug, f.file);
	const entries = [...bySlug.values()]
		.map((entry) => {
			const file = reportBy.get(entry.slug);
			let size = 0;
			if (file) {
				try {
					size = fs.statSync(file).size;
				} catch {}
			}
			return { ...entry, reason: entry.reasons[0] || null, reasons: undefined, report_exists: size > 0 };
		})
		.sort((a, b) => Number(a.report_exists) - Number(b.report_exists) || a.slug.localeCompare(b.slug));
	const withReport = entries.filter((e) => e.report_exists).length;

	return {
		kinds,
		// No agreement rate exists in this log: a non-override row copies jev's answer into the
		// decision, so the two fields are equal by construction. Said here rather than in a comment
		// alone, because the screen is what people quote.
		agreement: {
			measurable: false,
			rows_scored: 0,
			measured_on: null,
			why: "every row without --override-jev copies jev's answer into `decision` (bin/delegate), so decision === jev by construction; no row records a person's answer independently",
		},
		// The fields jev filled in under the caller, per kind and in total: jev deciding four things
		// and defaulting two of them is the case that needs review, and it was invisible.
		defaults: {
			rows: defaultRows.length,
			by_kind: defaultsByKind,
			by_field: tally(defaultRows.flatMap(defaultedFields), (f) => f),
		},
		// jev's permit answers: allow / deny / ask. `recorded` false is the finding, not a zero.
		permit: {
			recorded: permitRows.length > 0,
			rows: permitRows.length,
			verdicts: permitVerdicts,
			// Nobody's counter-answer is in the log, so nothing scores these yet.
			human_counter_answers: 0,
		},
		overrides: {
			rows: entries.reduce((n, e) => n + e.rows, 0),
			slugs: entries.length,
			with_report: withReport,
			without_report: entries.length - withReport,
			entries,
		},
	};
}

/**
 * collectLearnQueue — the learner's publication queue, as one line.
 *
 * WHY this exists: `agent/proposals/queue/` held 79 files for a fortnight and nobody could say
 * whether any of them was an unpublished branch, because nothing printed the queue. It counts
 * only real publish requests (`.publish.json`), so the launch evidence `.md` files that share the
 * directory are not read as unpublished work — that misreading is what sent a worker hunting a
 * head-of-line block that the code did not have. `oldest` is the mtime of the oldest waiting
 * request, and the failure count is the last 24 hours of `state/learn-publish.log`: a file that
 * keeps failing its window is visible here instead of rotting.
 */
function collectLearnQueue(now) {
	const publishRequests = (dir) => {
		try {
			return fs.readdirSync(dir).filter((name) => name.endsWith(".publish.json"));
		} catch {
			return [];
		}
	};
	const names = publishRequests(LEARN_QUEUE);
	const failedNames = publishRequests(LEARN_FAILED);
	let oldest = null;
	for (const [dir, list] of [
		[LEARN_QUEUE, names],
		[LEARN_FAILED, failedNames],
	]) {
		for (const name of list) {
			let st;
			try {
				st = fs.statSync(path.join(dir, name));
			} catch {
				continue;
			}
			if (!oldest || st.mtimeMs < oldest.ms) oldest = { ms: st.mtimeMs, name };
		}
	}
	const failures = readJsonl(LEARN_FAIL_LOG).rows.filter((row) => {
		const at = ts(row);
		return Number.isFinite(at) && at >= now - DAY;
	});
	return {
		unpublished: names.length,
		failed: failedNames.length,
		oldest: oldest ? new Date(oldest.ms).toISOString() : null,
		oldest_file: oldest ? oldest.name : null,
		failed_24h: failures.length,
	};
}

const tally = (list, keyFn) => {
	const out = {};
	for (const item of list) {
		const k = keyFn(item);
		if (!k) continue;
		out[k] = (out[k] || 0) + 1;
	}
	return out;
};
const sum = (obj) => Object.values(obj).reduce((a, b) => a + b, 0);
const percent = (part, whole) => (whole ? Math.round((part / whole) * 1000) / 10 : 0);

/** readJson — one object from a file, or the fallback when it is missing or unreadable. */
function readJson(file, fallback = null) {
	try {
		const doc = JSON.parse(fs.readFileSync(file, "utf8"));
		return doc && typeof doc === "object" ? doc : fallback;
	} catch {
		return fallback;
	}
}

/** argvValue — the value after a recorded argv flag, or null. */
function argvValue(argv, flag) {
	const list = Array.isArray(argv) ? argv.map(String) : [];
	for (let i = 0; i < list.length; i += 1) {
		if (list[i] === flag) return list[i + 1] ?? null;
		if (list[i].startsWith(`${flag}=`)) return list[i].slice(flag.length + 1);
	}
	return null;
}

/** readHerdrResume — terminal id -> the resume record carrying its session path and model. */
function readHerdrResume() {
	const out = {};
	let names = [];
	try {
		names = fs.readdirSync(HERDR_RESUME).filter((name) => name.endsWith(".json"));
	} catch {
		return out;
	}
	for (const name of names) {
		const doc = readJson(path.join(HERDR_RESUME, name));
		if (!doc) continue;
		const terminal = typeof doc.terminal === "string" && doc.terminal ? doc.terminal : name.slice(0, -5);
		out[terminal] = doc;
	}
	return out;
}

/** resolveSessionPath — absolute as recorded, relative under ROOT. */
function resolveSessionPath(sessionPath) {
	if (typeof sessionPath !== "string" || !sessionPath) return null;
	return path.isAbsolute(sessionPath) ? sessionPath : path.resolve(ROOT, sessionPath);
}

/** clipLine — one bounded line for a marker; never used on message or task text. */
function clipLine(text, limit = 160) {
	const one = String(text || "").replace(/\s+/g, " ").trim();
	return one.length > limit ? `${one.slice(0, limit - 1)}…` : one;
}

function readMtime(file) {
	try {
		return new Date(fs.statSync(file).mtimeMs).toISOString();
	} catch {
		return null;
	}
}

/** reportText — the report body, empty when it cannot be read. */
function reportText(file) {
	try {
		return fs.readFileSync(file, "utf8");
	} catch {
		return "";
	}
}

/**
 * reportFacts — the structured markers a report carries: a DECISION NEEDED line and the Next action
 * of its Still open line. Only those marker lines are kept, clipped; prose is never copied.
 */
function reportFacts(text) {
	let decision = null;
	let nextAction = null;
	for (const line of String(text || "").split("\n")) {
		if (!decision) {
			const m = /^\s*(?:#+\s*)?DECISION NEEDED\s*:?\s*(.*)$/i.exec(line);
			if (m) decision = clipLine(m[1] || "DECISION NEEDED", 120);
		}
		if (!nextAction) {
			const so = /^\s*Still open\s*:\s*(.+)$/i.exec(line);
			if (so) {
				const n = /\bNext action\s*:\s*(.+)$/i.exec(so[1]);
				if (n) nextAction = clipLine(n[1]);
			}
		}
		if (!nextAction) {
			const n = /^\s*(?:Next action|Volgende actie)\s*:\s*(.+)$/i.exec(line);
			if (n) nextAction = clipLine(n[1]);
		}
	}
	return { decision, nextAction };
}

/** delegationReport — a delegation's report path, absolute or relative to its space folder. */
function delegationReport(name, slug, entry) {
	if (entry && typeof entry.report === "string" && entry.report) {
		return path.isAbsolute(entry.report) ? entry.report : path.join(SPACES, name, entry.report);
	}
	return path.join(SPACES, name, "reports", `${slug}.md`);
}

/** delegationDocs — one space's open delegations and the closed record store. */
function delegationDocs(name) {
	const open = readJson(path.join(SPACES, name, "delegations.json"), {});
	const closed = readJson(path.join(SPACES, name, "state", "delegations.closed.json"), {});
	return { open, closed };
}

/** openAsks — unanswered asks of one space, without their question or reply text. */
function openAsks(name) {
	const dir = path.join(SPACES, name, "asks");
	let names = [];
	try {
		names = fs.readdirSync(dir).filter((file) => file.endsWith(".json")).sort();
	} catch {
		return [];
	}
	const open = [];
	for (const file of names) {
		const ask = readJson(path.join(dir, file));
		if (!ask || typeof ask !== "object") continue;
		if (ask.status === "answered" || ask.answered) continue;
		open.push({
			id: String(ask.id || file.replace(/\.json$/, "")),
			from: typeof ask.from === "string" ? ask.from : null,
			to: typeof ask.to === "string" ? ask.to : null,
		});
	}
	return open;
}

/**
 * collectSpaces — the read-only per-space overview: roles, model, last activity, blocker and next
 * action. Current state, not windowed: a space record, its open delegations, its unanswered asks and
 * its reports are read and never written. An unknown model or time is null, never invented.
 */
function collectSpaces() {
	const resume = readHerdrResume();
	const reports = reportFiles();
	const out = {};
	for (const name of spaceNames()) {
		const rec = readJson(path.join(SPACES, name, "space.json"), {});
		const { open, closed } = delegationDocs(name);
		let lastActivity = null;
		const touch = (value) => {
			if (!value) return;
			const at = Date.parse(String(value));
			if (Number.isNaN(at)) return;
			if (!lastActivity || at > lastActivity) lastActivity = at;
		};
		touch(rec.created);
		touch(rec.boss_claim && rec.boss_claim.at);
		touch(rec.overleg_claim && rec.overleg_claim.at);
		const bossModel = argvValue(rec.boss_argv, "--model") || "unknown";
		const bossProvider = argvValue(rec.boss_argv, "--provider") || "unknown";
		const bossThinking = argvValue(rec.boss_argv, "--thinking") || null;
		const overlegModel = argvValue(rec.overleg_argv, "--model") || "unknown";
		const overlegProvider = argvValue(rec.overleg_argv, "--provider") || "unknown";
		const overlegThinking = argvValue(rec.overleg_argv, "--thinking") || null;
		const bossTerminal = rec.boss_claim?.terminal || (Array.isArray(rec.terminals) ? rec.terminals[0] : null) || null;
		const overlegTerminal =
			rec.overleg_claim?.terminal || (Array.isArray(rec.overleg_terminals) ? rec.overleg_terminals[0] : null) || null;
		const roles = [
			{
				role: "boss",
				name: typeof rec.boss === "string" && rec.boss ? rec.boss : "Boss",
				model: bossModel,
				provider: bossProvider,
				thinking: bossThinking,
				terminal: bossTerminal,
				status: "role",
			},
			{
				role: "overleg",
				name: typeof rec.overleg === "string" && rec.overleg ? rec.overleg : "Overleg",
				model: overlegModel,
				provider: overlegProvider,
				thinking: overlegThinking,
				terminal: overlegTerminal,
				status: "role",
			},
		];
		const workers = [];
		for (const [slug, raw] of Object.entries(open)) {
			const entry = raw && typeof raw === "object" ? raw : {};
			const reportFile = delegationReport(name, slug, entry);
			let size = 0;
			try {
				size = fs.statSync(reportFile).size;
			} catch {}
			const facts = size ? reportFacts(reportText(reportFile)) : { decision: null, nextAction: null };
			const resumeDoc = entry.terminal ? resume[entry.terminal] : null;
			const model = resumeDoc && typeof resumeDoc.model === "string" ? resumeDoc.model : "unknown";
			const attempt = Number.isFinite(Number(entry.attempt)) ? Number(entry.attempt) : 1;
			workers.push({
				role: "worker",
				name: slug,
				model,
				thinking: entry.thinking || null,
				mode: entry.mode || null,
				terminal: entry.terminal || null,
				status: size > 0 ? "reported" : "working",
				attempt,
				decision: facts.decision,
			});
			touch(entry.started);
			if (resumeDoc) touch(resumeDoc.updated_at);
			if (size > 0) touch(readMtime(reportFile));
		}
		for (const entry of Object.values(closed)) {
			if (entry && typeof entry === "object") touch(entry.closedAt);
		}
		for (const f of reports) if (f.space === name) touch(readMtime(f.file));
		roles.push(...workers);
		const workerModels = [];
		for (const worker of workers) {
			if (worker.model && worker.model !== "unknown" && !workerModels.includes(worker.model)) workerModels.push(worker.model);
		}
		const model = { boss: bossModel, overleg: overlegModel, workers: workerModels };
		let blocker = null;
		const decided = workers.find((worker) => worker.decision);
		if (decided) blocker = { kind: "decision-needed", slug: decided.name, text: decided.decision };
		const asks = openAsks(name);
		if (!blocker && asks.length) {
			blocker = { kind: "ask", id: asks[0].id, from: asks[0].from, to: asks[0].to, open: asks.length };
		}
		let nextAction = null;
		if (blocker && blocker.kind === "decision-needed") nextAction = `answer DECISION NEEDED for ${blocker.slug}`;
		else if (blocker && blocker.kind === "ask") {
			nextAction = `answer ask ${blocker.id} (from ${blocker.from || "?"} to ${blocker.to || "?"})`;
		}
		if (!nextAction) {
			for (const f of reports.filter((r) => r.space === name)) {
				let size = 0;
				try {
					size = fs.statSync(f.file).size;
				} catch {}
				if (!size) continue;
				try {
					fs.statSync(path.join(READ_MARKS, f.slug));
					continue;
				} catch {}
				nextAction = `read report ${f.slug}`;
				break;
			}
		}
		if (!nextAction) {
			const working = workers.find((worker) => worker.status === "working");
			if (working) nextAction = `wait for ${working.name}`;
		}
		if (!nextAction) {
			let newest = null;
			for (const f of reports.filter((r) => r.space === name)) {
				let st;
				try {
					st = fs.statSync(f.file);
				} catch {
					continue;
				}
				if (!st.size) continue;
				if (!newest || st.mtimeMs > newest.ms) newest = { ms: st.mtimeMs, file: f.file };
			}
			if (newest) {
				const facts = reportFacts(reportText(newest.file));
				if (facts.nextAction) nextAction = facts.nextAction;
			}
		}
		out[name] = {
			name,
			project: typeof rec.project === "string" ? rec.project : null,
			roles,
			model,
			last_activity: lastActivity ? new Date(lastActivity).toISOString() : null,
			blocker,
			next_action: nextAction,
		};
	}
	return out;
}

/**
 * collectTaskCosts — cost per completed task (a non-empty report), read-only, including its
 * worker session usage, retry attempts and jury (jev decision) calls. Session usage is deduplicated
 * by entry id and responseId and usage rows by exact row, so a replay, restart or repeated read
 * cannot double-count cost; no writes are made, so it cannot double-act either. Every part is
 * either a known USD number or null with a reason: unknown is never rendered as 0. No task text,
 * message content, tool output or secret is read or printed.
 */
async function collectTaskCosts(rates) {
	const resume = readHerdrResume();
	const reports = reportFiles();
	const usageAll = readJsonl(USAGE);
	const usageDedup = dedupeRows(usageAll.rows);
	const decisionDedup = readAllDecisions();
	const jevBySlug = new Map();
	for (const row of usageDedup.rows) {
		const kind = row.kind ? String(row.kind) : row.command === "run" ? "local-run" : "jev";
		if (kind !== "jev") continue;
		const ctx = typeof row.context === "string" ? row.context : "";
		if (!ctx.startsWith("spawn:")) continue;
		const slug = ctx.slice("spawn:".length);
		if (!jevBySlug.has(slug)) jevBySlug.set(slug, []);
		jevBySlug.get(slug).push(row);
	}
	const decisionsBySlug = new Map();
	for (const row of decisionDedup.rows) {
		if (!row || typeof row.slug !== "string" || !row.slug) continue;
		if (!decisionsBySlug.has(row.slug)) decisionsBySlug.set(row.slug, []);
		decisionsBySlug.get(row.slug).push(row);
	}
	const docsBySpace = {};
	for (const name of spaceNames()) docsBySpace[name] = delegationDocs(name);
	const tasks = [];
	for (const f of reports) {
		let st;
		try {
			st = fs.statSync(f.file);
		} catch {
			continue;
		}
		if (!st.size) continue;
		const docs = docsBySpace[f.space] || { open: {}, closed: {} };
		const entry = Object.prototype.hasOwnProperty.call(docs.open, f.slug)
			? docs.open[f.slug]
			: Object.prototype.hasOwnProperty.call(docs.closed, f.slug)
				? docs.closed[f.slug]
				: null;
		const record = entry && typeof entry === "object" ? entry : null;
		const attempt = record && Number.isFinite(Number(record.attempt)) ? Number(record.attempt) : null;
		const retries = attempt === null ? null : Math.max(0, attempt - 1);
		const retryCost =
			retries === null
				? { count: null, usd: null, known_usd: 0, source: "unknown", reason: "no delegation record" }
				: retries === 0
					? { count: 0, usd: 0, known_usd: 0, source: "known", reason: null }
					: { count: retries, usd: null, known_usd: 0, source: "unknown", reason: "retry usage per attempt not recorded" };
		const terminal = record && typeof record.terminal === "string" ? record.terminal : null;
		const resumeDoc = terminal ? resume[terminal] : null;
		const sessionPath = resolveSessionPath(resumeDoc && resumeDoc.session_path);
		let worker;
		if (sessionPath) {
			const s = await readSessionUsage(sessionPath, rates);
			const source =
				s.sources.logged > 0 && s.sources.rates > 0
					? "logged+rates"
					: s.sources.logged > 0
						? "logged"
						: s.sources.rates > 0
							? "rates"
							: "unknown";
			worker = {
				usd: s.calls > 0 && s.unknown_calls === 0 ? s.known_usd : null,
				known_usd: s.known_usd,
				calls: s.calls,
				unknown_calls: s.unknown_calls,
				duplicates: s.duplicates,
				source,
				reason:
					s.calls === 0
						? s.reason || "no usage records in session"
						: s.unknown_calls > 0
							? "some calls have no logged cost and no usable rate"
							: null,
				models: s.models,
				terminal,
				session: sessionPath,
			};
		} else {
			worker = {
				usd: null,
				known_usd: 0,
				calls: 0,
				unknown_calls: 0,
				duplicates: 0,
				source: "unknown",
				reason: !terminal
					? "no delegation record with a terminal"
					: !resumeDoc
						? `no herdr-resume mapping for terminal ${terminal}`
						: "session path missing",
				models: [],
				terminal,
				session: null,
			};
		}
		const jevRows = jevBySlug.get(f.slug) || [];
		const decRows = decisionsBySlug.get(f.slug) || [];
		const juryModels = [];
		let juryKnown = 0;
		let juryUnknown = 0;
		for (const row of jevRows) {
			const model = typeof row.model === "string" ? row.model : null;
			if (model && !juryModels.includes(model)) juryModels.push(model);
			const c = costOfUsage(row, { model, provider: null, rates });
			if (c.usd === null) juryUnknown++;
			else juryKnown += c.usd;
		}
		const jury = {
			decisions: decRows.length,
			calls: jevRows.length,
			usd: jevRows.length > 0 && juryUnknown === 0 ? Math.round(juryKnown * 1e10) / 1e10 : null,
			known_usd: Math.round(juryKnown * 1e10) / 1e10,
			unknown_calls: juryUnknown,
			models: juryModels,
			source: jevRows.length > 0 && juryUnknown === 0 ? "logged" : "unknown",
			reason:
				jevRows.length === 0
					? "no jury (jev) usage records for this task"
					: juryUnknown > 0
						? "jury usage rows carry no tokens or cost"
						: null,
		};
		const parts = { worker, retries: retryCost, jury };
		const unknownParts = Object.entries(parts)
			.filter(([, part]) => part.usd === null)
			.map(([key]) => key);
		const knownUsd = Math.round(
			Object.values(parts).reduce((total, part) => total + (part.usd === null ? part.known_usd || 0 : part.usd), 0) * 1e10,
		) / 1e10;
		tasks.push({
			space: f.space,
			slug: f.slug,
			report: f.file,
			completed_at: new Date(st.mtimeMs).toISOString(),
			terminal,
			attempt,
			retries,
			cost: { ...parts, total: { usd: unknownParts.length ? null : knownUsd, known_usd: knownUsd, unknown_parts: unknownParts } },
		});
	}
	tasks.sort((a, b) => (a.completed_at < b.completed_at ? 1 : a.completed_at > b.completed_at ? -1 : a.space.localeCompare(b.space) || a.slug.localeCompare(b.slug)));
	return {
		completed: tasks.length,
		known_total: tasks.filter((task) => task.cost.total.usd !== null).length,
		unknown_total: tasks.filter((task) => task.cost.total.usd === null).length,
		usage_duplicates: usageDedup.duplicates,
		decision_duplicates: decisionDedup.duplicates,
		tasks,
	};
}

async function collect(sinceMs, windowLabel) {
	const now = Date.now();
	const cutoff = now - sinceMs;
	const decisions = readAllDecisions();
	const usage = readJsonl(USAGE);

	const inWindow = (row) => {
		const t = ts(row);
		return Number.isFinite(t) && t >= cutoff && t <= now;
	};
	const dRows = decisions.rows.filter(inWindow);
	const uRows = usage.rows.filter(inWindow);

	const byCommand = tally(dRows, (r) => r.command);
	const routeSplit = {};
	const modeSplit = {};
	const thinkingSplit = {};
	for (const row of dRows) {
		if (row.command === "route") routeSplit[row.decision] = (routeSplit[row.decision] || 0) + 1;
		if (row.command === "mode") modeSplit[row.decision] = (modeSplit[row.decision] || 0) + 1;
		if (row.command === "thinking") thinkingSplit[row.decision] = (thinkingSplit[row.decision] || 0) + 1;
	}

	// The override flag: correctly set from now on (only the decision that was actually
	// overturned, and it now carries jev's original answer in `jev`). A row without `jev`
	// predates that fix and its flag is spawn-wide, so it is counted, not re-read. The
	// obviously-wrong ones are named: a route jev answered remote was never an override.
	// An `in-flight` line records the spawn cap, not a jev answer, so it has no `jev` field by
	// design and is never a legacy row.
	const overridden = dRows.filter((r) => r.overridden === true);
	const legacy = overridden.filter((r) => r.jev === undefined && r.command !== "in-flight");
	const legacySuspect = legacy.filter((r) => r.command === "route" && r.decision === "remote");

	// Three units, kept apart: Jev calls (usage.jsonl rows), decision rows (all commands, from the
	// combined decision sources above) and spawn attempts (one per `mode` decision row, including a
	// refused attempt that never got a slug). The override summary is scored against spawn attempts,
	// never against every decision row: notify-boss, wipe, publish and the rest are not override
	// candidates. Old rows carried a spawn-wide flag on every line of one attempt, so an attempt
	// counts once when one or more of its mode/route/thinking rows is overridden. An override row
	// that cannot be tied to a spawn attempt is named separately, never dropped from view.
	const modeRows = dRows.filter((r) => r.command === "mode");
	const spawnAttempts = modeRows.length;
	const spawnAttemptsWithSlug = modeRows.filter((r) => typeof r.slug === "string" && r.slug).length;
	const attemptSlugs = new Set(modeRows.map((r) => r.slug).filter((s) => typeof s === "string" && s));
	const overrideFieldRows = overridden.filter((r) => r.command === "mode" || r.command === "route" || r.command === "thinking");
	const overriddenAttemptSlugs = new Set();
	let unlinkedOverrideRows = 0;
	for (const row of overrideFieldRows) {
		const slug = typeof row.slug === "string" ? row.slug : "";
		if (slug && attemptSlugs.has(slug)) overriddenAttemptSlugs.add(slug);
		else unlinkedOverrideRows += 1;
	}
	const overriddenAttempts = overriddenAttemptSlugs.size;

	// Usage rows: the local model calls themselves. Old files may predate `kind`, so a row
	// without one is treated as a decision-engine call (jev) rather than dropped.
	const kindOf = (r) => (r.kind ? String(r.kind) : r.command === "run" ? "local-run" : "jev");
	const jevCalls = uRows.filter((r) => kindOf(r) === "jev");
	const isSpawnContext = (r) => typeof r.context === "string" && r.context.startsWith("spawn:");
	const jevSpawnCalls = jevCalls.filter(isSpawnContext);
	const jevLooseCalls = jevCalls.filter((r) => !isSpawnContext(r));
	const runs = uRows.filter((r) => kindOf(r) === "local-run");
	const okRuns = runs.filter((r) => r.ok === true);
	const runLatencies = okRuns.map((r) => Number(r.latency_ms)).filter((v) => Number.isFinite(v));
	const jevLatencies = jevCalls.filter((r) => r.ok === true).map((r) => Number(r.latency_ms));
	const lastRun = runs.length ? runs[runs.length - 1].ts || runs[runs.length - 1].timestamp || null : null;

	// The review queue: reported workers whose report no read marker covers. See the header.
	const unread = [];
	const delegations = readDelegations();
	for (const [slug, entry] of Object.entries(delegations)) {
		if (!slug || !entry || !entry.report) continue;
		const report = delegationReport(entry.spaceName || "", slug, entry);
		let st;
		try {
			st = fs.statSync(report);
		} catch {
			continue; // no report yet: still working, not unread
		}
		if (!st.size) continue;
		try {
			fs.statSync(path.join(READ_MARKS, slug));
			continue; // marked read
		} catch {}
		unread.push({ slug, report, age_seconds: Math.max(0, Math.round((now - st.mtimeMs) / 1000)) });
	}
	unread.sort((a, b) => b.age_seconds - a.age_seconds);

	return {
		window: { since: new Date(cutoff).toISOString(), until: new Date(now).toISOString(), duration: windowLabel },
		decisions: {
			total: dRows.length,
			unreadable: decisions.unreadable,
			duplicates: decisions.duplicates,
			by_command: byCommand,
			route: routeSplit,
			mode: modeSplit,
			thinking: thinkingSplit,
			spawn_attempts: spawnAttempts,
			spawn_attempts_with_slug: spawnAttemptsWithSlug,
			override: {
				count: overriddenAttempts,
				attempts: spawnAttempts,
				rate: percent(overriddenAttempts, spawnAttempts),
				legacy_rows: legacy.length,
				legacy_route_remote: legacySuspect.length,
				unlinked_rows: unlinkedOverrideRows,
			},
			// Counted so a row that carries no usable timestamp is visible instead of silently
			// dropped by the window: the files are append-only, and holes are worth knowing.
			outside_window: decisions.rows.length - dRows.length,
		},
		local_model: {
			jev_calls: jevCalls.length,
			jev_loose_calls: jevLooseCalls.length,
			jev_spawn_calls: jevSpawnCalls.length,
			jev_failed: jevCalls.filter((r) => r.ok !== true).length,
			jev_median_latency_ms: median(jevLatencies),
			error_classes: tally(jevCalls.filter((r) => r.ok !== true), (r) => r.error || "unknown"),
		},
		local_run: {
			invocations: runs.length,
			ok: okRuns.length,
			failed: runs.length - okRuns.length,
			total_latency_ms: runLatencies.reduce((a, b) => a + b, 0),
			median_latency_ms: median(runLatencies),
			last: lastRun,
			error_classes: tally(runs.filter((r) => r.ok !== true), (r) => r.error || "unknown"),
		},
		local_work_path: {
			used: runs.length > 0,
			invocations: runs.length,
			last: lastRun,
			summary: runs.length
				? `local work path: ${runs.length} invocation${runs.length === 1 ? "" : "s"} (last: ${lastRun})`
				: "local work path: never used",
		},
		review_queue: {
			unread_reports: unread.length,
			oldest_age_seconds: unread.length ? unread[0].age_seconds : null,
			oldest_slug: unread.length ? unread[0].slug : null,
			unread: unread.map((u) => ({ slug: u.slug, age_seconds: u.age_seconds, report: u.report })),
		},
		usage: { rows: uRows.length, unreadable: usage.unreadable },
		futures: collectFutures(),
		jev_scorecard: collectScorecard(dRows),
		learn_queue: collectLearnQueue(now),
		spaces: collectSpaces(),
		task_costs: await collectTaskCosts(loadModelRates()),
	};
}

/** renderSpaces — the read-only space overview and completed-task cost panel. */
function renderSpaces(stats) {
	const lines = [];
	const spaces = stats.spaces || {};
	const names = Object.keys(spaces).sort();
	lines.push("");
	lines.push(`spaces (read-only): ${names.length}`);
	for (const name of names) {
		const s = spaces[name];
		const roles = s.roles
			.map((r) => `${r.role}${r.role === "worker" ? `/${r.name}` : ""}:${r.model || "unknown"}${r.terminal ? `@${r.terminal}` : ""}`)
			.join(" ");
		const blocker = s.blocker
			? s.blocker.kind === "ask"
				? `ask ${s.blocker.id}`
				: `${s.blocker.kind} ${s.blocker.slug || ""}`.trim()
			: "none";
		lines.push(
			`  ${name}: ${roles}; model boss=${s.model.boss} overleg=${s.model.overleg} workers=${s.model.workers.join(",") || "none"}; last activity ${s.last_activity || "unknown"}; blocker ${blocker}; next action ${s.next_action || "none"}`,
		);
	}
	const tc = stats.task_costs;
	if (tc) {
		lines.push("");
		lines.push(
			`completed task costs: ${tc.completed} completed, ${tc.known_total} fully known, ${tc.unknown_total} unknown`,
		);
		for (const t of tc.tasks.slice(0, 20)) {
			const retry =
				t.retries === null ? "unknown" : t.retries === 0 ? "0" : `${t.retries} (${formatUsd(t.cost.retries.usd)})`;
			const total = formatUsd(t.cost.total.usd);
			const note = t.cost.total.unknown_parts.length ? ` (unknown: ${t.cost.total.unknown_parts.join(", ")})` : "";
			lines.push(
				`  ${t.space}/${t.slug}: worker ${formatUsd(t.cost.worker.usd)}; retries ${retry}; jury ${formatUsd(t.cost.jury.usd)} (${t.cost.jury.calls} call${t.cost.jury.calls === 1 ? "" : "s"}, ${t.cost.jury.decisions} decision${t.cost.jury.decisions === 1 ? "" : "s"}); total ${total}${note}`,
			);
		}
		if (tc.tasks.length > 20) lines.push(`  ... ${tc.tasks.length - 20} more in --json`);
	}
	return lines;
}

function render(stats) {
	const out = [];
	const d = stats.decisions;
	const pct = (obj) => {
		const entries = Object.entries(obj).sort((a, b) => b[1] - a[1]);
		return entries.length ? entries.map(([k, v]) => `${k} ${v}`).join("  ") : "none";
	};
	const ms = (v) => (v === null || v === undefined ? "—" : `${(v / 1000).toFixed(1)}s`);
	// Seconds to something a reader can compare with a workday: m under 90 minutes, h above.
	const age = (v) =>
		v === null || v === undefined ? "—" : v < 90 ? `${v}s` : v < 5400 ? `${Math.round(v / 60)}m` : `${(v / 3600).toFixed(1)}h`;
	// The futures panel goes above the usage numbers: it is the one block a reader acts on,
	// and a number that needs scrolling past call latencies to find does not get read.
	const f = stats.futures;
	const futuresLines = [
		"futures bought back (credit, not cost):",
		`  thrown away:  ${f.thrown_away.count} of ${f.finished_reports} finished reports (${f.thrown_away.share}%)`,
		`  two+ cycles:  ${f.two_or_more_cycles.count} of ${f.finished_reports} finished reports (${f.two_or_more_cycles.share}%)`,
		`  evidence:     ${f.evidence.count} of ${f.finished_reports} finished reports (${f.evidence.share}%)`,
	];
	// The scorecard: the one block that says whether the local model is worth its place, so it
	// sits with the futures panel above the latency numbers.
	const s = stats.jev_scorecard;
	// `in-flight` is not a jev answer: it is the spawn cap, decided from the branch diff, and folded
	// into answered/rows it read as "jev never answered" on a guard that decides on every spawn.
	const jevKinds = ["mode", "count", "route", "thinking", "permit"];
	const hasJevRows = jevKinds.some((k) => s.kinds[k] && s.kinds[k].rows);
	const cap = s.kinds["in-flight"] || { rows: 0, decisions: {}, blocked: 0 };
	const hasScore = hasJevRows || cap.rows || s.overrides.rows;
	const scoreLines = hasScore
		? ["jev scorecard (what jev answered, how often a person overruled it, and what it defaulted):"]
		: ["jev scorecard: no scored decisions in this window"];
	if (hasJevRows) scoreLines.push("  kind        answered/rows  unknown  overridden  override%  defaulted");
	for (const kind of jevKinds) {
		const k = s.kinds[kind];
		if (!hasJevRows || !k.rows) continue;
		scoreLines.push(
			`  ${kind.padEnd(11)} ${String(`${k.answered}/${k.rows}`).padEnd(14)} ${String(k.unknown).padEnd(8)} ${String(k.overridden).padEnd(11)} ${String(k.override_rate === null ? "—" : `${k.override_rate}%`).padEnd(10)} ${k.defaulted}`,
		);
	}
	if (cap.rows) {
		const split = Object.entries(cap.decisions)
			.sort((a, b) => b[1] - a[1])
			.map(([decision, n]) => `${n} ${decision}`)
			.join(", ");
		scoreLines.push(
			`in-flight: ${cap.rows} cap check${cap.rows === 1 ? "" : "s"} recorded (${split}) — decided from the branch diff`,
			`  (bin/delegate worker_paths vs task_paths), not by jev, so this row has no answered/rows. ${cap.blocked} of ${cap.rows} refused a spawn.`,
		);
	}
	// One line for the defaulted fields. Not one per kind: a spawn writes four rows and every row
	// of it carries the same `defaults` list, so a per-kind breakdown would print the same sentence
	// four times and count one defaulted field four times.
	const defByField = Object.entries(s.defaults.by_field)
		.sort((a, b) => b[1] - a[1])
		.map(([f, n]) => `${f} ${n}`)
		.join(", ");
	if (hasScore && s.defaults.rows)
		scoreLines.push(
			`defaults: jev filled in ${s.defaults.rows} decision rows (${defByField}) — a spawn writes four, so one default shows up four times`,
		);
	// The word this block used to print was "agreement", and it was a tautology. Naming it costs two
	// lines and stops the most-quoted number in the harness from being a lie told in good faith.
	scoreLines.push(
		"agreement: not measurable from this log — a spawn without --override-jev copies jev's answer",
		"  into `decision` (bin/delegate), so decision === jev on those rows by construction. The column",
		"  above is the override rate: how often a person overruled jev, out of rows of that kind.",
	);
	const pm = s.permit;
	scoreLines.push(
		pm.recorded
			? `permit: ${pm.rows} row${pm.rows === 1 ? "" : "s"} (${pct(pm.verdicts)}) — jev's own answers; no person's counter-answer is recorded, so nothing scores them yet`
			: "permit: 0 rows recorded — jev's permit answers never reached state/decisions.jsonl, so the highest-consequence calls have no score",
	);
	const o = s.overrides;
	if (o.rows) scoreLines.push(
		`override log: ${o.rows} of ${d.total} decision rows (${percent(o.rows, d.total)}%) over ${o.slugs} slug${o.slugs === 1 ? "" : "s"} — ` +
			`${o.with_report} ended with a report, ${o.without_report} with none (no report, no PR: jev was right there)`,
	);
	for (const e of o.entries) {
		const reason = (e.reason || "no reason").replace(/\s+/g, " ");
		const short = reason.length > 80 ? `${reason.slice(0, 77)}...` : reason;
		scoreLines.push(
			`  ${e.report_exists ? "report  " : "no report"}  ${e.slug} (${e.commands.join("+")}${e.jev_known ? "" : ", legacy flag"}) — ${short}`,
		);
	}
	const q = stats.review_queue;
	const queueLine = q.unread_reports
		? `review queue: ${q.unread_reports} unread report${q.unread_reports === 1 ? "" : "s"} (oldest ${age(q.oldest_age_seconds)}, ${q.oldest_slug})`
		: "review queue: 0 unread reports";
	// The learner's queue: how many requests still wait, how many the broker gave up on after its
	// budget (`queue/failed/`), and the age of the oldest of either — the number that says whether
	// an unpublished lesson is rotting. Printed always, like the review queue, so zero is a
	// reading and not a missing line.
	const lq = stats.learn_queue;
	const learnLine = `learn publish: ${lq.unpublished} queued, ${lq.failed ?? 0} failed (oldest ${lq.oldest ? lq.oldest.slice(0, 10) : "—"})`;

	out.push(`window: last ${stats.window.duration} (${stats.window.since} → ${stats.window.until})`);
	out.push("");
	out.push(...futuresLines);
	out.push("");
	out.push(...scoreLines);
	if (!d.total && !stats.usage.rows) {
		out.push("");
		out.push("no local model activity in this window");
		out.push(queueLine);
		out.push(learnLine);
		out.push(stats.local_work_path.summary);
		out.push(...renderSpaces(stats));
		return out.join("\n");
	}

	out.push("");
	out.push(
		`jev decisions: ${d.total} rows${d.unreadable ? ` (+${d.unreadable} unreadable)` : ""}` +
			(d.duplicates ? `, ${d.duplicates} duplicate${d.duplicates === 1 ? "" : "s"} removed` : ""),
	);
	const commands = Object.entries(d.by_command).sort((a, b) => b[1] - a[1]);
	for (const [cmd, n] of commands) out.push(`  ${cmd.padEnd(10)} ${n}`);
	out.push(`route:     ${pct(d.route)}`);
	out.push(`mode:      ${pct(d.mode)}`);
	out.push(`thinking:  ${pct(d.thinking)}`);
	out.push(`spawn attempts: ${d.spawn_attempts} (${d.spawn_attempts_with_slug} with a slug)`);
	out.push(
		`overridden spawn attempts: ${d.override.count} of ${d.spawn_attempts} spawn attempts (${d.override.rate}%)` +
			(d.override.legacy_rows ? ` — ${d.override.legacy_rows} legacy rows, spawn-wide flag` : "") +
			(d.override.legacy_route_remote ? `, ${d.override.legacy_route_remote} of them route→remote` : "") +
			(d.override.unlinked_rows ? `, ${d.override.unlinked_rows} override row${d.override.unlinked_rows === 1 ? "" : "s"} not linked to a spawn attempt` : ""),
	);
	out.push("");
	out.push(
		`local model calls: ${stats.local_model.jev_calls} (jev, ${stats.local_model.jev_loose_calls} loose call${stats.local_model.jev_loose_calls === 1 ? "" : "s"}, ${stats.local_model.jev_spawn_calls} spawn-plan call${stats.local_model.jev_spawn_calls === 1 ? "" : "s"}, ${stats.local_model.jev_failed} failed, median ${ms(stats.local_model.jev_median_latency_ms)})`,
	);
	out.push(
		`local-run:         ${stats.local_run.invocations} invocations, ${stats.local_run.ok} ok, ${stats.local_run.failed} failed — total ${ms(stats.local_run.total_latency_ms)}, median ${ms(stats.local_run.median_latency_ms)}`,
	);
	out.push("");
	out.push(queueLine);
	out.push(learnLine);
	out.push(stats.local_work_path.summary);
	out.push(...renderSpaces(stats));
	return out.join("\n");
}

let since = DEFAULT_WINDOW;
let json = false;
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i += 1) {
	const arg = argv[i];
	if (arg === "--json") json = true;
	else if (arg === "--since") since = argv[++i] ?? "";
	else if (arg.startsWith("--since=")) since = arg.slice("--since=".length);
	else die(`unknown argument '${arg}' (usage: delegate stats [--since DURATION] [--json])`);
}
if (since === "" || since === undefined) die("--since needs a duration like 24h or 7d");

const { ms: sinceMs, label } = parseSince(since);
const stats = await collect(sinceMs, label);
process.stdout.write(`${json ? JSON.stringify(stats, null, 2) : render(stats)}\n`);
