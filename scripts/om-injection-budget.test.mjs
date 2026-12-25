// Tests for bin/context-audit om-injection-budget — the offline, read-only audit/plan for the full OM
// injected summary (JOURNEY.md + rendered memory map), requirements 6, 9 and 10 of
// specs/areas/context-budget.md.
//
// Radar basis: blip 29 (Harness quality evaluation) and blip 26 (Context profiling). Every
// case runs the real CLI over synthetic temp fixtures only — nothing reads ~/.pi, a live
// .memory tree, a session file or a settings file. Credential-looking strings are assembled
// at runtime so no secret pattern sits in this file.

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CLI = join(ROOT, "bin/context/om-injection-budget.mjs");
const LAUNCHER = join(ROOT, "bin/context-audit");
const MAX_FILE_BYTES = 512 * 1024;
const tmp = mkdtempSync(join(tmpdir(), "om-injection-budget-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));

let counter = 0;

function newProject() {
	const project = join(tmp, `project-${counter++}`);
	mkdirSync(project, { recursive: true });
	return project;
}

function sessionRoot(project, id = "sess-1") {
	const root = join(project, ".memory", id);
	mkdirSync(root, { recursive: true });
	return root;
}

/** topic — write a topic file in OM layout; `stem` is the bare filename without `.md`. */
function topic(root, stem, opts = {}) {
	const { title = stem, summary = "A summary", updated = "2026-12-01", body = "Body." } = opts;
	const lines = ["---", `id: ${stem}`, `title: ${title}`, `summary: ${summary}`];
	if (updated !== null) lines.push(`updated: ${updated}`);
	lines.push("---", "", body);
	const path = join(root, `${stem}.md`);
	writeFileSync(path, `${lines.join("\n")}\n`);
	return path;
}

function journey(root, text) {
	const path = join(root, "JOURNEY.md");
	writeFileSync(path, text);
	return path;
}

function run(args, options = {}) {
	return spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", ...options });
}

function assertFinite(value, path = "$") {
	if (typeof value === "number") assert.ok(Number.isFinite(value), `${path} is not finite: ${value}`);
	else if (Array.isArray(value)) value.forEach((item, i) => assertFinite(item, `${path}[${i}]`));
	else if (value && typeof value === "object") {
		for (const [key, item] of Object.entries(value)) assertFinite(item, `${path}.${key}`);
	}
}

function runJson(args, options = {}) {
	const result = run(["--json", ...args], options);
	assert.ok(result.stdout.trim().startsWith("{"), `expected JSON on stdout, got: ${result.stdout}\n${result.stderr}`);
	const doc = JSON.parse(result.stdout);
	assertFinite(doc);
	return { result, doc };
}

/** sha256 of every path under dir, so a run that writes or deletes anything is visible. */
function snapshot(dir) {
	const out = {};
	const walk = (current) => {
		for (const name of readdirSync(current).sort()) {
			const abs = join(current, name);
			const rel = abs.slice(dir.length + 1);
			const st = lstatSync(abs);
			if (st.isSymbolicLink()) out[rel] = "symlink";
			else if (st.isDirectory()) {
				out[rel] = "dir";
				walk(abs);
			} else out[rel] = createHash("sha256").update(readFileSync(abs)).digest("hex");
		}
	};
	walk(dir);
	return out;
}

function daysBetween(fromDate, toDate) {
	return Math.round((Date.parse(`${toDate}T00:00:00Z`) - Date.parse(`${fromDate}T00:00:00Z`)) / 86_400_000);
}

describe("usage and input validation", () => {
	test("--help prints usage, budget and exit codes", () => {
		const result = run(["--help"]);
		assert.equal(result.status, 0);
		assert.match(result.stdout, /Usage:/);
		assert.match(result.stdout, /8000/);
		assert.match(result.stdout, /read-only/);
		assert.equal(result.stderr, "");
	});

	test("unknown option and positional arguments exit 2 with a named error", () => {
		const unknown = run(["--bogus"]);
		assert.equal(unknown.status, 2);
		assert.match(unknown.stderr, /unknown option --bogus/);
		assert.equal(unknown.stdout, "");

		const positional = run(["some.jsonl"]);
		assert.equal(positional.status, 2);
		assert.match(positional.stderr, /unexpected argument/);
		assert.equal(positional.stdout, "");
	});

	test("bad numeric and date options exit 2", () => {
		for (const args of [
			["--budget", "0"],
			["--budget", "abc"],
			["--stale-days", "-1"],
			["--stale-days", "x"],
			["--as-of", "2026-02-30"],
			["--as-of", "yesterday"],
			["--root"],
		]) {
			const result = run(args);
			assert.equal(result.status, 2, `expected exit 2 for ${args.join(" ")}`);
			assert.match(result.stderr, /^om-injection-budget: /);
			assert.equal(result.stdout, "");
		}
	});

	test("a missing explicit root fails closed and names the path", () => {
		const missing = join(tmp, "no-such-root");
		const result = run(["--root", missing]);
		assert.equal(result.status, 2);
		assert.match(result.stderr, /does not exist/);
		assert.ok(result.stderr.includes(missing));
		assert.equal(result.stdout, "");
	});

	test("a cwd without .memory reports no roots and exits 0", () => {
		const project = newProject();
		const text = run(["--cwd", project]);
		assert.equal(text.status, 0);
		assert.match(text.stdout, /no \.memory session roots under/);
		const { result, doc } = runJson(["--cwd", project]);
		assert.equal(result.status, 0);
		assert.deepEqual(doc.roots, []);
		assert.equal(doc.budget, 8000);
	});

	test("a missing --cwd exits 2", () => {
		const result = run(["--cwd", join(tmp, "not-a-dir")]);
		assert.equal(result.status, 2);
		assert.match(result.stderr, /cwd does not exist/);
	});
});

describe("injected summary budget (requirement 6)", () => {
	test("an empty root injects nothing and costs 0 tokens", () => {
		const project = newProject();
		const root = sessionRoot(project);
		const { result, doc } = runJson(["--root", root]);
		assert.equal(result.status, 0);
		const report = doc.roots[0];
		assert.equal(report.empty, true);
		assert.equal(report.status, "ok");
		assert.equal(report.tokens, 0);
		assert.equal(report.components.totalChars, 0);
		assert.equal(report.components.instructions.chars, 0);
		assert.equal(report.components.journey.present, false);
		assert.equal(report.components.map.topics, 0);
		const text = run(["--root", root]);
		assert.equal(text.status, 0);
		assert.match(text.stdout, /no durable memory/);
		assert.match(text.stdout, /read-only: nothing was written/);
	});

	test("JOURNEY.md and the rendered memory map are counted together", () => {
		const project = newProject();
		const root = sessionRoot(project);
		journey(root, "History line one.\nHistory line two.");
		topic(root, "alpha", { summary: "Alpha summary", updated: "2026-12-01" });
		topic(root, "beta", { summary: "Beta summary", updated: "2026-12-02" });
		const { result, doc } = runJson(["--root", root]);
		assert.equal(result.status, 0);
		const report = doc.roots[0];
		assert.equal(report.empty, false);
		// The fixed instruction header is quoted byte-for-byte from OM's renderSummary().
		assert.equal(report.components.instructions.chars, 574);
		assert.equal(report.components.instructions.tokens, 144);
		assert.equal(report.components.journey.present, true);
		assert.equal(report.components.journey.chars, "## Journey\nHistory line one.\nHistory line two.".length);
		assert.equal(report.components.journey.tokens, Math.ceil(report.components.journey.chars / 4));
		assert.equal(report.components.map.topics, 2);
		assert.ok(report.components.map.chars > 0);
		assert.ok(
			report.components.map.chars > report.components.journey.chars,
			"map with two topics should be larger than this short journey",
		);
		assert.equal(report.tokens, Math.ceil(report.components.totalChars / 4));
		assert.equal(report.status, "ok");
	});

	test("the 8000/8001 token boundary decides ok versus over-budget", () => {
		const project = newProject();
		const root = sessionRoot(project);
		topic(root, "alpha", { summary: "x".repeat(100), updated: "2026-12-01" });
		journey(root, "History line.");
		const base = runJson(["--root", root]).doc.roots[0];
		const baseChars = base.components.totalChars;

		// Exactly 32000 chars -> ceil(32000/4) = 8000 tokens: within budget, exit 0.
		const padTo = (chars) => chars - baseChars + 100;
		topic(root, "alpha", { summary: "x".repeat(padTo(32000)), updated: "2026-12-01" });
		const exact = runJson(["--root", root]);
		assert.equal(exact.result.status, 0);
		const exactReport = exact.doc.roots[0];
		assert.equal(exactReport.components.totalChars, 32000);
		assert.equal(exactReport.tokens, 8000);
		assert.equal(exactReport.status, "ok");
		assert.equal(exactReport.overBy, 0);

		// One char more -> 8001 tokens: over budget by 1, exit 1.
		topic(root, "alpha", { summary: "x".repeat(padTo(32001)), updated: "2026-12-01" });
		const over = runJson(["--root", root]);
		assert.equal(over.result.status, 1);
		const overReport = over.doc.roots[0];
		assert.equal(overReport.components.totalChars, 32001);
		assert.equal(overReport.tokens, 8001);
		assert.equal(overReport.status, "over-budget");
		assert.equal(overReport.overBy, 1);
		assert.ok(overReport.plan.some((step) => step.startsWith("over budget by 1 estimated tokens")));

		// A raised budget accepts the same tree.
		const relaxed = runJson(["--root", root, "--budget", "9000"]);
		assert.equal(relaxed.result.status, 0);
		assert.equal(relaxed.doc.roots[0].status, "ok");
	});

	test("unicode counts UTF-16 characters exactly as OM's ceil(chars/4) does", () => {
		const project = newProject();
		const root = sessionRoot(project);
		topic(root, "alpha", { summary: "plain", updated: "2026-12-01" });
		const plain = runJson(["--root", root]).doc.roots[0];
		// An emoji is two UTF-16 code units in JS string length, so the rendered char count grows by 2.
		topic(root, "alpha", { summary: "plain🧠", updated: "2026-12-01" });
		const withEmoji = runJson(["--root", root]).doc.roots[0];
		assert.equal(withEmoji.components.totalChars - plain.components.totalChars, 2);
		assert.equal(withEmoji.tokens, Math.ceil(withEmoji.components.totalChars / 4));
		// CJK, accents and an emoji in the body do not break scanning or JSON.
		topic(root, "beta", { summary: "記憶 eëel", updated: "2026-12-01", body: "Nooit 🚫 sleutels delen." });
		const mixed = runJson(["--root", root]);
		assert.equal(mixed.result.status, 0);
		assert.equal(mixed.doc.roots[0].topics.length, 2);
		assert.ok(mixed.doc.roots[0].protected.items.some((item) => item.kind === "rule" && item.markers.includes("nooit")));
	});
});

describe("protected hard rules and decisions (requirement 9)", () => {
	test("detects rules and decisions with path:line and markers, never body text", () => {
		const project = newProject();
		const root = sessionRoot(project);
		const rulesBody = [
			"Hard rule: never rotate session ids.",
			"Plain descriptive line with a unique token quokka.",
			"Decision: ship on Tuesdays.",
			"Nooit sleutels delen.",
			"Beslissing: blijf bij 120k.",
			"Decision: must keep this line outside compression.",
		].join("\n");
		topic(root, "rules", { summary: "Project rules", updated: "2026-12-01", body: rulesBody });
		journey(root, "Hard rule: keep history short.\nPlain history.");

		const { result, doc } = runJson(["--root", root]);
		assert.equal(result.status, 0);
		const report = doc.roots[0];
		// Front-matter (lines 1-5), closing --- (6), blank (7), body starts at line 8.
		const items = report.protected.items;
		assert.deepEqual(
			items.map((item) => [item.path, item.line, item.kind]),
			[
				[".memory/sess-1/JOURNEY.md", 1, "rule"],
				[".memory/sess-1/rules.md", 8, "rule"],
				[".memory/sess-1/rules.md", 10, "decision"],
				[".memory/sess-1/rules.md", 11, "rule"],
				[".memory/sess-1/rules.md", 12, "decision"],
				[".memory/sess-1/rules.md", 13, "both"],
			],
		);
		assert.ok(items[1].markers.includes("hard rule"));
		assert.ok(items[1].markers.includes("never"));
		assert.ok(items[3].markers.includes("nooit"));
		assert.ok(items[4].markers.includes("beslissing"));
		assert.equal(report.protected.rules, 4);
		assert.equal(report.protected.decisions, 3);
		// Every item carries only location and markers — no line text.
		for (const item of items) {
			assert.deepEqual(Object.keys(item).sort(), ["kind", "line", "markers", "path"]);
		}

		const text = run(["--root", root]);
		assert.equal(text.status, 0);
		for (const output of [text.stdout, JSON.stringify(doc)]) {
			assert.ok(!output.includes("quokka"), "plain body text must not be printed");
			assert.ok(!output.includes("rotate session ids"), "protected line text must not be printed");
			assert.match(text.stdout, /read-only: nothing was written/);
		}
	});

	test("INDEX.md and .runs are ignored even when they contain rule-looking lines", () => {
		const project = newProject();
		const root = sessionRoot(project);
		topic(root, "rule", { summary: "One rule", body: "Never touch live sessions." });
		writeFileSync(join(root, "INDEX.md"), "Hard rule: this render is not injected by the summary renderer.\n");
		mkdirSync(join(root, ".runs"), { recursive: true });
		writeFileSync(join(root, ".runs", "run-1.request.json"), '{"text":"Never read transient runs."}\n');
		const { doc } = runJson(["--root", root]);
		const report = doc.roots[0];
		assert.equal(report.protected.items.length, 1);
		assert.equal(report.protected.items[0].path, ".memory/sess-1/rule.md");
		assert.deepEqual(report.skipped, []);
		assert.equal(report.components.map.topics, 1);
	});
});

describe("contradictions and stale topics (requirement 10)", () => {
	test("opposite polarity on the same subject is reported with both sources", () => {
		const project = newProject();
		const root = sessionRoot(project);
		topic(root, "alpha", { body: "Always use spaces in Makefiles." });
		topic(root, "beta", { body: "Never use spaces in Makefiles." });
		const { result, doc } = runJson(["--root", root, "--as-of", "2026-12-01"]);
		assert.equal(result.status, 0);
		const contradictions = doc.roots[0].contradictions;
		assert.equal(contradictions.count, 1);
		const item = contradictions.items[0];
		assert.equal(item.subject, "use spaces in makefiles");
		assert.deepEqual(
			{ path: item.positive.path, line: item.positive.line, marker: item.positive.marker },
			{ path: ".memory/sess-1/alpha.md", line: 8, marker: "always" },
		);
		assert.deepEqual(
			{ path: item.negative.path, line: item.negative.line, marker: item.negative.marker },
			{ path: ".memory/sess-1/beta.md", line: 8, marker: "never" },
		);
		const text = run(["--root", root, "--as-of", "2026-12-01"]);
		assert.match(text.stdout, /resolve by hand: "use spaces in makefiles"/);
		assert.match(text.stdout, /alpha\.md:8 \(always\) vs \.memory\/sess-1\/beta\.md:8 \(never\)/);
	});

	test("must never and always contradict; same polarity does not; output is deterministic", () => {
		const project = newProject();
		const root = sessionRoot(project);
		topic(root, "keys", { body: "Must never rotate keys.\nAlways rotate keys." });
		topic(root, "same", { body: "Always keep backups.\nAlways keep backups nightly." });
		const first = runJson(["--root", root, "--as-of", "2026-12-01"]);
		const second = runJson(["--root", root, "--as-of", "2026-12-01"]);
		assert.equal(JSON.stringify(first.doc), JSON.stringify(second.doc));
		const contradictions = first.doc.roots[0].contradictions;
		assert.equal(contradictions.count, 1);
		assert.equal(contradictions.items[0].subject, "rotate keys");
		assert.equal(contradictions.items[0].negative.marker, "must never");
		assert.equal(contradictions.items[0].positive.marker, "always");
	});

	test("decisions stay decisions and their opposite is a contradiction", () => {
		const project = newProject();
		const root = sessionRoot(project);
		topic(root, "decided", { body: "We decided to enable telemetry.\nWe decided not to enable telemetry." });
		const { doc } = runJson(["--root", root, "--as-of", "2026-12-01"]);
		const report = doc.roots[0];
		assert.equal(report.protected.decisions, 2);
		assert.equal(report.contradictions.count, 1);
		assert.equal(report.contradictions.items[0].negative.marker, "decided not to");
	});

	test("stale topics use --as-of, --stale-days and report days; undated is separate", () => {
		const project = newProject();
		const root = sessionRoot(project);
		topic(root, "old", { updated: "2025-01-01" });
		topic(root, "fresh", { updated: "2026-12-20" });
		topic(root, "vague", { updated: "today" });
		topic(root, "missing", { updated: null });
		topic(root, "stamped", { updated: "2026-12-11 14:00" });

		const explicit = runJson(["--root", root, "--as-of", "2027-01-01", "--stale-days", "90"]).doc.roots[0];
		assert.equal(explicit.stale.asOf, "2027-01-01");
		assert.equal(explicit.stale.asOfSource, "--as-of");
		assert.equal(explicit.stale.count, 1);
		assert.deepEqual(explicit.stale.items[0], {
			path: ".memory/sess-1/old.md",
			updated: "2025-01-01",
			date: "2025-01-01",
			days: daysBetween("2025-01-01", "2027-01-01"),
		});
		assert.deepEqual(
			explicit.stale.undated.map((item) => [item.path, item.reason]),
			[
				[".memory/sess-1/missing.md", "missing-updated"],
				[".memory/sess-1/vague.md", "unparseable-updated"],
			],
		);
		const stamped = explicit.topics.find((row) => row.filename === "stamped.md");
		assert.equal(stamped.updatedDate, "2026-12-11");
		assert.equal(stamped.stale, false);

		// Default reference is the newest parseable updated date in the same root: deterministic.
		const implicit = runJson(["--root", root]).doc.roots[0];
		assert.equal(implicit.stale.asOf, "2026-12-20");
		assert.equal(implicit.stale.asOfSource, "newest-updated");
		assert.ok(implicit.stale.items.some((item) => item.path === ".memory/sess-1/old.md"));
		assert.ok(!implicit.stale.items.some((item) => item.path === ".memory/sess-1/fresh.md"));

		// Fresh at as-of is not stale at 0 days; one day later it is.
		const zero = runJson(["--root", root, "--as-of", "2026-12-20", "--stale-days", "0"]).doc.roots[0];
		assert.ok(!zero.stale.items.some((item) => item.path === ".memory/sess-1/fresh.md"));
		const nextDay = runJson(["--root", root, "--as-of", "2026-12-21", "--stale-days", "0"]).doc.roots[0];
		assert.ok(nextDay.stale.items.some((item) => item.path === ".memory/sess-1/fresh.md" && item.days === 1));
	});
});

describe("archive references", () => {
	test("lists memory-relative and project-relative references, existing archive dirs and no deletion", () => {
		const project = newProject();
		const root = sessionRoot(project);
		const archiveDir = join(root, "archive", "2026-abc-12345678");
		mkdirSync(archiveDir, { recursive: true });
		writeFileSync(join(archiveDir, "manifest.json"), "{}\n");
		writeFileSync(join(archiveDir, "old-topic.md"), "original bytes\n");
		mkdirSync(join(project, "specs", "archive"), { recursive: true });
		writeFileSync(join(project, "specs", "archive", "old.md"), "spec original\n");
		topic(root, "notes", {
			body: [
				"Originals live in archive/2026-abc-12345678/old-topic.md",
				"Also see specs/archive/old.md and archive/not-there.md",
				"Escaping ref ../../../../etc/archive/passwd must not be followed",
			].join("\n"),
		});
		const before = snapshot(project);
		const { result, doc } = runJson(["--root", root, "--as-of", "2026-12-01"]);
		assert.equal(result.status, 0);
		const archive = doc.roots[0].archive;
		const byRef = Object.fromEntries(archive.refs.map((item) => [item.ref, item]));
		assert.equal(archive.refs.length, 4);
		assert.equal(byRef["archive/2026-abc-12345678/old-topic.md"].exists, true);
		assert.equal(byRef["archive/2026-abc-12345678/old-topic.md"].resolvedFrom, "root");
		assert.equal(byRef["specs/archive/old.md"].exists, true);
		assert.equal(byRef["specs/archive/old.md"].resolvedFrom, "project");
		assert.equal(byRef["archive/not-there.md"].exists, false);
		assert.equal(byRef["../../../../etc/archive/passwd"].exists, null);
		assert.equal(byRef["../../../../etc/archive/passwd"].note, "outside-project");
		assert.deepEqual(
			archive.dirs.map((item) => [item.path, item.files]),
			[[".memory/sess-1/archive/2026-abc-12345678", 2]],
		);
		assert.ok(doc.roots[0].plan.some((step) => step.startsWith("preserve archives:")));
		assert.deepEqual(snapshot(project), before, "an audit must not write, rename or delete anything");
	});
});

describe("secret lines and safety", () => {
	test("credential-looking lines are counted, skipped and never echoed", () => {
		const fakeKey = "sk-" + "A1b2C3d4".repeat(3);
		const fakeHeader = "-----BEGIN RSA " + "PRIVATE KEY-----";
		const fakeToken = "tok" + "9".repeat(24);
		const project = newProject();
		const root = sessionRoot(project);
		topic(root, "notes", {
			body: [
				`must never echo ${fakeKey}`,
				"Never rotate keys without approval.",
				`api_key: ${fakeToken}`,
				fakeHeader,
			].join("\n"),
		});
		const text = run(["--root", root, "--as-of", "2026-12-01"]);
		const json = run(["--root", root, "--as-of", "2026-12-01", "--json"]);
		assert.equal(json.status, 0, json.stderr);
		for (const output of [text.stdout, text.stderr, json.stdout, json.stderr]) {
			assert.ok(!output.includes(fakeKey), "credential value leaked");
			assert.ok(!output.includes(fakeToken), "credential value leaked");
			assert.ok(!output.includes("BEGIN RSA"), "private key header leaked");
		}
		const report = JSON.parse(json.stdout).roots[0];
		assert.equal(report.secretLines.count, 3);
		assert.deepEqual(
			report.secretLines.lines.map((item) => item.line),
			[8, 10, 11],
		);
		assert.equal(report.protected.items.length, 1, "the secret rule line is skipped, the plain rule line remains");
		assert.equal(report.protected.items[0].line, 9);
		assert.match(text.stdout, /secret-looking lines skipped: 3/);
	});
});

describe("missing, oversized, invalid and linked files", () => {
	test("a file over the 512 KiB OM limit fails closed, naming the file and size", () => {
		const project = newProject();
		const root = sessionRoot(project);
		const oversized = join(root, "huge.md");
		writeFileSync(oversized, "x".repeat(MAX_FILE_BYTES + 1));
		const result = run(["--root", root]);
		assert.equal(result.status, 2);
		assert.equal(result.stdout, "");
		assert.match(result.stderr, /huge\.md is 524289 bytes/);
		assert.match(result.stderr, /512 KiB/);
	});

	test("a file exactly at the 512 KiB limit is read, not refused", () => {
		const project = newProject();
		const root = sessionRoot(project);
		const head = "---\nid: exact\ntitle: Exact\nsummary: S\nupdated: 2026-12-01\n---\n\n";
		const body = "a".repeat(MAX_FILE_BYTES - Buffer.byteLength(head));
		const path = join(root, "exact.md");
		writeFileSync(path, head + body);
		assert.equal(lstatSync(path).size, MAX_FILE_BYTES);
		const { result, doc } = runJson(["--root", root, "--as-of", "2026-12-01"]);
		assert.notEqual(result.status, 2);
		assert.equal(doc.roots[0].topics.length, 1);
		// A topic body is not injected; only its front-matter summary and the map line are.
		assert.equal(doc.roots[0].status, "ok");
	});

	test("a non-UTF-8 topic fails closed with a named error", () => {
		const project = newProject();
		const root = sessionRoot(project);
		writeFileSync(join(root, "binary.md"), Buffer.from([0x2d, 0x2d, 0x2d, 0x0a, 0xff, 0xfe, 0x0a]));
		const result = run(["--root", root]);
		assert.equal(result.status, 2);
		assert.equal(result.stdout, "");
		assert.match(result.stderr, /binary\.md is not valid UTF-8/);
	});

	test("a symlinked topic or JOURNEY.md is skipped by name, never followed", () => {
		const project = newProject();
		const root = sessionRoot(project);
		topic(root, "real", { body: "Never follow links." });
		const outside = join(project, "outside.md");
		writeFileSync(outside, "---\nid: linked\ntitle: Linked\nsummary: Should not count\nupdated: 2026-12-01\n---\n\nMust never load symlinks.\n");
		symlinkSync(outside, join(root, "linked.md"));
		symlinkSync(outside, join(root, "JOURNEY.md"));
		const { result, doc } = runJson(["--root", root, "--as-of", "2026-12-01"]);
		assert.equal(result.status, 0);
		const report = doc.roots[0];
		assert.equal(report.components.map.topics, 1);
		assert.equal(report.components.journey.present, false);
		assert.deepEqual(
			report.skipped.map((item) => [item.path, item.reason]),
			[
				[".memory/sess-1/JOURNEY.md", "symlink"],
				[".memory/sess-1/linked.md", "symlink"],
			],
		);
		assert.deepEqual(report.protected.items.map((item) => item.path), [".memory/sess-1/real.md"]);
	});

	test("a symlinked root is refused", () => {
		const project = newProject();
		const real = sessionRoot(project, "real-session");
		topic(real, "alpha");
		const link = join(project, ".memory", "link-session");
		symlinkSync(real, link);
		const result = run(["--root", link]);
		assert.equal(result.status, 2);
		assert.match(result.stderr, /is a symlink/);
		assert.equal(result.stdout, "");
	});
});

describe("cwd scanning, multiple roots and read-only offline behaviour", () => {
	test("--cwd scans sorted .memory/<session-id> roots and one over-budget root exits 1", () => {
		const project = newProject();
		const small = sessionRoot(project, "sess-a");
		topic(small, "tiny", { summary: "small", updated: "2026-12-01" });
		const big = sessionRoot(project, "sess-b");
		topic(big, "large", { summary: "y".repeat(4000), updated: "2026-12-01" });
		mkdirSync(join(project, ".memory", "not a session"), { recursive: true });
		mkdirSync(join(project, ".memory", ".hidden"), { recursive: true });
		const { result, doc } = runJson(["--cwd", project, "--budget", "200", "--as-of", "2026-12-01"]);
		assert.equal(result.status, 1);
		assert.deepEqual(
			doc.roots.map((report) => report.root),
			[small, big],
		);
		assert.equal(doc.roots[0].status, "ok");
		assert.equal(doc.roots[1].status, "over-budget");
		const text = run(["--cwd", project, "--budget", "200", "--as-of", "2026-12-01"]);
		assert.equal(text.status, 1);
		assert.match(text.stdout, /OVER by/);
		assert.match(text.stdout, /read-only: nothing was written/);
	});

	test("explicit --root wins over --cwd scanning and can be repeated", () => {
		const project = newProject();
		const first = sessionRoot(project, "sess-a");
		const second = sessionRoot(project, "sess-b");
		topic(first, "alpha");
		topic(second, "beta");
		const single = runJson(["--cwd", project, "--root", first]).doc;
		assert.deepEqual(single.roots.map((report) => report.root), [first]);
		const both = runJson(["--root", second, "--root", first]).doc;
		assert.deepEqual(both.roots.map((report) => report.root).sort(), [first, second].sort());
	});

	test("the audit writes nothing and runs in an emptied environment", () => {
		const project = newProject();
		const root = sessionRoot(project);
		journey(root, "History mentions archive/2026-abc/originals.md");
		topic(root, "rules", { body: "Never rotate session ids.\nAlways keep the 120k setting." });
		mkdirSync(join(root, "archive", "2026-abc"), { recursive: true });
		writeFileSync(join(root, "archive", "2026-abc", "originals.md"), "original\n");
		const before = snapshot(project);
		const home = join(tmp, "empty-home");
		mkdirSync(home, { recursive: true });
		const result = spawnSync(process.execPath, [CLI, "--root", root, "--as-of", "2026-12-01"], {
			encoding: "utf8",
			env: { PATH: "/usr/bin:/bin", HOME: home },
		});
		assert.equal(result.status, 0, result.stderr);
		assert.match(result.stdout, /read-only: nothing was written/);
		assert.deepEqual(snapshot(project), before);
	});

	test("the bash launcher exists, is executable and runs the CLI", () => {
		assert.ok((lstatSync(LAUNCHER).mode & 0o111) !== 0, "bin/context-audit must be executable");
		assert.ok((lstatSync(CLI).mode & 0o111) !== 0, "bin/context/om-injection-budget.mjs must be executable");
		const help = spawnSync("bash", [LAUNCHER, "om-injection-budget", "--help"], {
			encoding: "utf8",
			env: { PATH: "/usr/bin:/bin", HOME: tmp },
		});
		assert.equal(help.status, 0, help.stderr);
		assert.match(help.stdout, /offline, read-only audit\/plan/);
		const project = newProject();
		const root = sessionRoot(project);
		topic(root, "alpha", { updated: "2026-12-01" });
		const audit = spawnSync("bash", [LAUNCHER, "om-injection-budget", "--root", root, "--as-of", "2026-12-01"], {
			encoding: "utf8",
			env: { PATH: "/usr/bin:/bin", HOME: tmp },
		});
		assert.equal(audit.status, 0, audit.stderr);
		assert.match(audit.stdout, /within budget/);
	});
});
