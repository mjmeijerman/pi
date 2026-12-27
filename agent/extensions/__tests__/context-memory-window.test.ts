/**
 * context-memory-window: opt-in, model-facing bound on the OM compaction summary
 * (agent/extensions/context-memory-window.ts).
 *
 * The pure bounding and parsing functions are tested directly; the wiring is
 * tested through the fake pi harness, and the payload shape is the real one:
 * Pi's `context` event carries `CompactionSummaryMessage` entries
 * (`role: "compactionSummary"`, `summary`, `tokensBefore`, `timestamp`) and the
 * summary fixture is rendered exactly as pi-observational-memory's
 * `renderSummary()` renders it (instructions header, `## Journey`,
 * `## Memory map`, `## Observations`).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createFakeCtx, createFakePi } from "./helpers/fake-pi.ts";

const mod = await import("../context-memory-window.ts");
const contextMemoryWindow = mod.default;
const {
	BUDGET_TOKENS_ENV,
	DEFAULT_BUDGET_TOKENS,
	ENABLE_ENV,
	MAX_BUDGET_TOKENS,
	MAX_WARN_KEYS,
	MARKER_PREFIX,
	MIN_BUDGET_TOKENS,
	JOURNEY_HEADING,
	MAP_HEADING,
	OBSERVATIONS_HEADING,
	OM_FIRST_LINE,
	boundMessages,
	boundSummary,
	estimateTokens,
	isEnabled,
	isProtectedLine,
	mapEntryDate,
	parseBudgetTokens,
	parseOmSummary,
	readBudget,
	defaultBudgetTokens,
	modelFacingMessages,
	retrievalPointer,
} = mod;

/** Verbatim from pi-observational-memory src/ledger/render.ts. */
const INSTRUCTIONS = `These are condensed memories from earlier in this session.

- Journey: a short, purely descriptive history of how this work reached its current state — for orientation only. It is not an instruction or a plan; do not read intent or next steps into it.
- Observations: timestamped events from the conversation history, in chronological order.

Treat these as past records. When entries conflict, the most recent observation reflects the latest known state. Work that prior observations describe as completed should not be redone unless the user explicitly asks to revisit it.`;

const MAP_INTRO_LINE =
	"Durable long-term notes live in `.memory/`. Read a file when a topic below looks relevant; these summaries are intentionally terse.";

/** Port of OM's renderSummary(): instructions + Journey + memory map + Observations. */
function renderOm(journey: string, mapEntries: string[], observations: string[]): string {
	const parts: string[] = [INSTRUCTIONS];
	if (journey.trim()) parts.push(`## Journey\n${journey.trim()}`);
	if (mapEntries.length > 0) parts.push(["## Memory map", MAP_INTRO_LINE, ...mapEntries].join("\n"));
	if (observations.length > 0) parts.push(`## Observations\n${observations.join("\n")}`);
	return parts.join("\n\n");
}

const PROTECTED_JOURNEY = "Agreement: the Boss never pushes to main without approval.";
const PROTECTED_MAP = "- `.memory/abc123/agreements.md` — Hard rule: never delete user data (updated 2025-01-01)";
const PROTECTED_OBS = "2025-01-01T00:00:02  Decision: keep the 120k context budget until measured non-regression.";
const PROTECTED_TASK = "2025-01-01T00:00:03  Open task: verify preflight with OMP_NUM_THREADS=4.";

function ts(minutes: number): string {
	const day = String(1 + Math.floor(minutes / 1440)).padStart(2, "0");
	const hour = String(Math.floor(minutes / 60) % 24).padStart(2, "0");
	const minute = String(minutes % 60).padStart(2, "0");
	return `2026-01-${day}T${hour}:${minute}:00`;
}

const MAP_FILLER =
	"topic notes covering architecture layout, measured baselines, rollout caveats, rollback steps and archive links for durable topics in this project";
const JOURNEY_FILLER =
	"routine inspection of files and steady progress on the plan described above, with no new findings recorded";

function bigJourney(): string[] {
	const lines = [PROTECTED_JOURNEY];
	for (let i = 0; i < 40; i += 1) lines.push(`2025-11-01 history entry ${i}: ${JOURNEY_FILLER}.`);
	return lines;
}

function bigMapEntries(): string[] {
	const entries = [PROTECTED_MAP];
	for (let i = 0; i < 200; i += 1) {
		const day = String((i % 28) + 1).padStart(2, "0");
		entries.push(
			`- \`.memory/abc123/topic-${String(i).padStart(2, "0")}.md\` — Topic ${i} summary: ${MAP_FILLER} (updated 2026-02-${day})`,
		);
	}
	return entries;
}

function bigObservations(pad: number): string[] {
	const list: string[] = [
		"2025-01-01T00:00:00  plain old observation zero.",
		"2025-01-01T00:00:01  plain old observation one.",
	];
	list.push(`2025-01-01T00:00:01  ${"z".repeat(pad)}`);
	list.push(PROTECTED_OBS, PROTECTED_TASK, "2025-01-01T00:00:04  plain old observation four.");
	for (let i = 0; i < 520; i += 1) {
		list.push(`${ts(i)}  routine observation ${i} recording a small measured step.`);
	}
	return list;
}

/** The synthetic 93,895-character case: one identical summary of that exact length. */
function bigSummary(): { summary: string; journey: string[]; entries: string[]; observations: string[] } {
	const probe = renderOm(bigJourney().join("\n"), bigMapEntries(), bigObservations(1));
	const pad = 1 + (93_895 - probe.length);
	const journey = bigJourney();
	const entries = bigMapEntries();
	const observations = bigObservations(pad);
	const summary = renderOm(journey.join("\n"), entries, observations);
	return { summary, journey, entries, observations };
}

function transcript(summary: string) {
	return [
		{ role: "system", content: "prompt", timestamp: 1 },
		{ role: "user", content: "hello", timestamp: 2 },
		summaryMessage(summary),
		{ role: "assistant", content: "working", toolCalls: [{ id: "call_1" }], timestamp: 3 },
		{ role: "toolResult", toolCallId: "call_1", content: [{ type: "text", text: "big tool output" }], timestamp: 4 },
	];
}

const BIG = bigSummary();
assert.equal(BIG.summary.length, 93_895);

function budget(maxTokens = DEFAULT_BUDGET_TOKENS) {
	return { enabled: true, maxTokens, maxChars: maxTokens * 4 };
}

function summaryMessage(summary: string) {
	return {
		role: "compactionSummary",
		summary,
		tokensBefore: 120_000,
		timestamp: 1_767_225_600_000,
	};
}

function lastLineOf(lines: string[]): string {
	return lines[lines.length - 1];
}

/**
 * The measured production failure shape of 2026-12-24: an 89,546-character, 310-line OM
 * summary whose narrative lines mention task, todo, decision, approved and must without being
 * protected items, plus four real protected lines. Under the old word patterns 89 lines
 * matched (35,224 chars) and the budget fell back instead of bounding.
 */
const FAILURE_PROTECTED = [PROTECTED_JOURNEY, PROTECTED_MAP, PROTECTED_OBS, PROTECTED_TASK];

/** Narrative lines from the failure shape: they mention task/todo/decision/approved/must only in prose. */
const FAILURE_NARRATIVE = [
	"2025-11-01 history entry 0: the worker planned the todo list and reviewed each decided approach, approved by the reviewer who must stay on Astra.",
	"- `.memory/abc123/topic-00.md` — todo state UI, decision rows and approved fixes that must stay in the plan (updated 2026-01-01)",
	"2026-01-01T00:00:00  Assistant noted the todo-hooks task spec and the decided two-worker split: the approved three-layer plan must hold.",
];

function failureShapeSummary(): string {
	const journey = [PROTECTED_JOURNEY];
	for (let i = 0; i < 30; i += 1) {
		journey.push(
			`2025-11-01 history entry ${i}: the worker planned the todo list and reviewed each decided approach, approved by the reviewer who must stay on Astra.`,
		);
	}
	const entries = [PROTECTED_MAP];
	for (let i = 0; i < 170; i += 1) {
		const day = String((i % 28) + 1).padStart(2, "0");
		entries.push(
			`- \`.memory/abc123/topic-${String(i).padStart(2, "0")}.md\` — todo state UI, decision rows and approved fixes that must stay in the plan (updated 2026-02-${day})`,
		);
	}
	const observations = [PROTECTED_OBS, PROTECTED_TASK];
	for (let i = 0; i < 100; i += 1) {
		observations.push(
			`${ts(i)}  Assistant noted the todo-hooks task spec and the decided two-worker split: the approved three-layer plan must hold.`,
		);
	}
	const probe = renderOm(journey.join("\n"), entries, observations);
	const target = 89_546;
	const pad = target - probe.length - 1;
	assert.ok(pad > 0, `failure-shape probe is ${probe.length} chars, already past ${target}`);
	observations.push(`${ts(200)}  ${"z".repeat(pad - ts(200).length - 2)}`);
	const summary = renderOm(journey.join("\n"), entries, observations);
	assert.equal(summary.length, target);
	return summary;
}

describe("payload format and parsing", () => {
	test("parses OM's renderSummary sections", () => {
		const summary = renderOm(PROTECTED_JOURNEY, [PROTECTED_MAP], [PROTECTED_OBS]);
		const parsed = parseOmSummary(summary);
		assert.equal(parsed.ok, true);
		assert.ok(parsed.ok);
		assert.equal(parsed.sections.header, INSTRUCTIONS);
		assert.deepEqual(parsed.sections.journey, [PROTECTED_JOURNEY]);
		assert.deepEqual(parsed.sections.map, { intro: [MAP_INTRO_LINE], entries: [PROTECTED_MAP] });
		assert.deepEqual(parsed.sections.observations, [PROTECTED_OBS]);
	});

	test("tolerates leading blank lines (including whitespace-only) and CRLF line endings", () => {
		const summary = `\n  \n${renderOm(PROTECTED_JOURNEY, [PROTECTED_MAP], [PROTECTED_OBS]).replace(/\n/g, "\r\n")}`;
		const parsed = parseOmSummary(summary);
		assert.ok(parsed.ok);
		assert.equal(parsed.sections.header, INSTRUCTIONS);
		assert.deepEqual(parsed.sections.journey, [PROTECTED_JOURNEY]);
		assert.deepEqual(parsed.sections.observations, [PROTECTED_OBS]);
	});

	test("trims a whitespace-only line between the header and the first section", () => {
		const summary = `${INSTRUCTIONS}\n   \n\n## Journey\n${PROTECTED_JOURNEY}`;
		const parsed = parseOmSummary(summary);
		assert.ok(parsed.ok);
		assert.equal(parsed.sections.header, INSTRUCTIONS);
		assert.deepEqual(parsed.sections.journey, [PROTECTED_JOURNEY]);
	});

	test("rejects a summary without the OM instructions header", () => {
		const piSummary = "## Goal\nFix the bug\n\n## Progress\nDone";
		const parsed = parseOmSummary(piSummary);
		assert.equal(parsed.ok, false);
		assert.ok(!parsed.ok);
		assert.match(parsed.reason, /missing OM instructions header/);
	});

	test("rejects an empty string and an all-blank string", () => {
		for (const text of ["", "   \n  \n"]) {
			const parsed = parseOmSummary(text);
			assert.equal(parsed.ok, false);
		}
	});

	test("rejects a header with no OM sections", () => {
		const parsed = parseOmSummary(`${OM_FIRST_LINE}\n\nno sections here`);
		assert.equal(parsed.ok, false);
		assert.ok(!parsed.ok);
		assert.match(parsed.reason, /no OM sections/);
	});

	test("rejects a duplicated section", () => {
		const summary = `${INSTRUCTIONS}\n\n## Journey\none\n\n## Journey\ntwo`;
		const parsed = parseOmSummary(summary);
		assert.equal(parsed.ok, false);
		assert.ok(!parsed.ok);
		assert.match(parsed.reason, /out of order or duplicated/);
	});

	test("rejects sections out of canonical order", () => {
		const summary = `${INSTRUCTIONS}\n\n## Observations\nobs\n\n## Journey\nhistory`;
		const parsed = parseOmSummary(summary);
		assert.equal(parsed.ok, false);
		assert.ok(!parsed.ok);
	});

	test("keeps markdown headings inside Journey as content, not delimiters", () => {
		const journey = "## 2026-01-01\nsome history";
		const summary = renderOm(journey, [], [PROTECTED_OBS]);
		const parsed = parseOmSummary(summary);
		assert.ok(parsed.ok);
		assert.deepEqual(parsed.sections.journey, ["## 2026-01-01", "some history"]);
		assert.deepEqual(parsed.sections.observations, [PROTECTED_OBS]);
	});

	test("a map section with only the intro has no entries", () => {
		const summary = `${INSTRUCTIONS}\n\n## Memory map\n${MAP_INTRO_LINE}`;
		const parsed = parseOmSummary(summary);
		assert.ok(parsed.ok);
		assert.deepEqual(parsed.sections.map, { intro: [MAP_INTRO_LINE], entries: [] });
		assert.equal(parsed.sections.journey, null);
		assert.equal(parsed.sections.observations, null);
	});

	test("trims whitespace-only blank lines around section bodies", () => {
		const summary =
			`${INSTRUCTIONS}\n\n## Journey\n   \n${PROTECTED_JOURNEY}\n   \n\n## Observations\n  \n${PROTECTED_OBS}\n  `;
		const parsed = parseOmSummary(summary);
		assert.ok(parsed.ok);
		assert.deepEqual(parsed.sections.journey, [PROTECTED_JOURNEY]);
		assert.deepEqual(parsed.sections.observations, [PROTECTED_OBS]);
	});

	test("a section heading with an empty body parses to an empty line list", () => {
		const parsed = parseOmSummary(`${INSTRUCTIONS}\n\n## Journey\n\n## Observations\n`);
		assert.ok(parsed.ok);
		assert.deepEqual(parsed.sections.journey, []);
		assert.deepEqual(parsed.sections.observations, []);
		assert.equal(parsed.sections.map, null);
	});

	test("the 93895-character fixture parses", () => {
		const parsed = parseOmSummary(BIG.summary);
		assert.ok(parsed.ok);
		assert.equal(parsed.sections.header, INSTRUCTIONS);
		assert.equal(parsed.sections.journey?.length, BIG.journey.length);
		assert.equal(parsed.sections.map?.entries.length, BIG.entries.length);
		assert.equal(parsed.sections.observations?.length, BIG.observations.length);
	});

	test("mapEntryDate reads the updated date and reports missing as empty", () => {
		assert.equal(mapEntryDate("- `.memory/s/a.md` — x (updated 2026-02-03)"), "2026-02-03");
		assert.equal(mapEntryDate("- `.memory/s/a.md` — x (updated 2026-02-03)   "), "2026-02-03");
		assert.equal(mapEntryDate("- `.memory/s/a.md` — x"), "");
		assert.equal(mapEntryDate("- `.memory/s/a.md` — x (updated 2026-02-03) trailing text"), "");
	});
});

describe("budget parsing", () => {
	test("default when absent, blank, non-integer or below the minimum", () => {
		assert.equal(parseBudgetTokens(undefined), DEFAULT_BUDGET_TOKENS);
		assert.equal(parseBudgetTokens(""), DEFAULT_BUDGET_TOKENS);
		assert.equal(parseBudgetTokens("  "), DEFAULT_BUDGET_TOKENS);
		assert.equal(parseBudgetTokens("abc"), DEFAULT_BUDGET_TOKENS);
		assert.equal(parseBudgetTokens("8000.5"), DEFAULT_BUDGET_TOKENS);
		assert.equal(parseBudgetTokens(String(MIN_BUDGET_TOKENS - 1)), DEFAULT_BUDGET_TOKENS);
	});

	test("accepts in-range integers and caps above the ceiling", () => {
		assert.equal(parseBudgetTokens(String(MIN_BUDGET_TOKENS)), MIN_BUDGET_TOKENS);
		assert.equal(parseBudgetTokens("8000"), 8000);
		assert.equal(parseBudgetTokens(String(MAX_BUDGET_TOKENS)), MAX_BUDGET_TOKENS);
		assert.equal(parseBudgetTokens(String(MAX_BUDGET_TOKENS + 1)), MAX_BUDGET_TOKENS);
		assert.equal(parseBudgetTokens("100000"), MAX_BUDGET_TOKENS);
	});

	test("the env names and marker prefix are the documented literals", () => {
		assert.equal(ENABLE_ENV, "PI_CONTEXT_MEMORY_WINDOW");
		assert.equal(BUDGET_TOKENS_ENV, "PI_CONTEXT_MEMORY_WINDOW_TOKENS");
		assert.equal(MARKER_PREFIX, "[pi context-memory-window]");
		assert.equal(isEnabled({ PI_CONTEXT_MEMORY_WINDOW: "1" }), true);
		assert.equal(readBudget({ PI_CONTEXT_MEMORY_WINDOW: "1", PI_CONTEXT_MEMORY_WINDOW_TOKENS: "2000" }).maxChars, 8000);
	});

	test("only the literal 1 enables the hook", () => {
		assert.equal(isEnabled({ [ENABLE_ENV]: "1" }), true);
		assert.equal(isEnabled({ [ENABLE_ENV]: "true" }), false);
		assert.equal(isEnabled({ [ENABLE_ENV]: "0" }), false);
		assert.equal(isEnabled({}), false);
	});

	test("PI_CONTEXT_MAX_TOKENS bounds the default budget, explicit budget wins", () => {
		assert.equal(defaultBudgetTokens({}), DEFAULT_BUDGET_TOKENS);
		assert.equal(defaultBudgetTokens({ PI_CONTEXT_MAX_TOKENS: "40000" }), 4000);
		assert.equal(defaultBudgetTokens({ PI_CONTEXT_MAX_TOKENS: "120000" }), DEFAULT_BUDGET_TOKENS);
		assert.equal(defaultBudgetTokens({ PI_CONTEXT_MAX_TOKENS: "2000" }), MIN_BUDGET_TOKENS);
		assert.equal(defaultBudgetTokens({ PI_CONTEXT_MAX_TOKENS: "bogus" }), DEFAULT_BUDGET_TOKENS);
		assert.equal(readBudget({ [ENABLE_ENV]: "1", PI_CONTEXT_MAX_TOKENS: "40000" }).maxTokens, 4000);
		assert.equal(
			readBudget({ [ENABLE_ENV]: "1", PI_CONTEXT_MAX_TOKENS: "40000", [BUDGET_TOKENS_ENV]: "7000" }).maxTokens,
			7000,
		);
	});

	test("readBudget carries tokens and the exact char budget", () => {
		assert.deepEqual(readBudget({}), { enabled: false, maxTokens: 8000, maxChars: 32_000 });
		assert.deepEqual(readBudget({ [ENABLE_ENV]: "1", [BUDGET_TOKENS_ENV]: "2000" }), {
			enabled: true,
			maxTokens: 2000,
			maxChars: 8000,
		});
	});

	test("estimateTokens is OM's ceil(chars/4)", () => {
		assert.equal(estimateTokens(0), 0);
		assert.equal(estimateTokens(1), 1);
		assert.equal(estimateTokens(4), 1);
		assert.equal(estimateTokens(5), 2);
		assert.equal(estimateTokens(93_895), 23_474);
	});
});

describe("protected lines", () => {
	test("matches agreements, decisions, tasks and Dutch rule words", () => {
		for (const line of [
			"Agreement: the Boss must never push to main",
			"Hard rule: keep 120k",
			"hard-rule: keep 120k",
			"this is non-negotiable",
			"this is non negotiable",
			"you must not delete it",
			"you mustn't delete it",
			"you shall not delete it",
			"you do not delete it",
			"you don't delete it",
			"you never delete it",
			"you must keep it",
			"you shall keep it",
			"you always keep it",
			"it is required here",
			"it is forbidden here",
			"it is prohibited here",
			"Decision: ship the hook",
			"decisions: ship the hook",
			"We decided to keep it",
			"we chose this path",
			"it was chosen",
			"dit is gekozen",
			"Approved: yes",
			"het is goedgekeurd",
			"beslissing: ja",
			"beslissingen: ja",
			"we hebben besloten",
			"het besluit staat",
			"nooit doen",
			"altijd doen",
			"mag niet",
			"verboden hier",
			"TODO: finish",
			"todo: finish",
			"Open task: verify",
			"Open tasks: verify",
			"Next step: preflight",
			"Next steps: preflight",
			"work in progress",
		]) {
			assert.equal(isProtectedLine(line), true, line);
		}
	});

	test("leaves ordinary summary lines unprotected", () => {
		for (const line of [
			"2026-01-01T00:00:00  routine observation recording a small measured step",
			"- `.memory/abc123/topic.md` — Terse summary of topic",
			"history entry 4: steady progress on the plan",
			"mustard on the table",
			"nevermore said the raven",
			"the undecided voter",
			"the taskbar is full",
			"todos los dias",
			"a shallot for the soup",
			"the todoist app",
			"reordering the arrows",
		]) {
			assert.equal(isProtectedLine(line), false, line);
		}
	});

	test("narrative lines that only mention task, todo, decision, approved or must stay unprotected", () => {
		for (const line of FAILURE_NARRATIVE) assert.equal(isProtectedLine(line), false, line);
	});

	test("structural labels, checkboxes, DECISION NEEDED and strong rule phrases protect the line", () => {
		for (const line of [
			"Decision: keep the 120k budget",
			"2026-01-01T00:00:02  Decision: keep the 120k context budget until measured non-regression.",
			"- **Hard rule:** never delete user data",
			"- [ ] verify preflight before publishing",
			"- [x] ship the bound",
			"DECISION NEEDED: may this test change?",
			"Beslissing nodig: kies een budget",
			"2025-01-01T00:00:03  Open task: verify preflight with OMP_NUM_THREADS=4.",
			"2025-01-01T00:00:04  Next step: run bin/preflight",
			"Agreement must keep the 8000-token default",
			"2026-12-24T21:08:00  Overleg (t3cy) relayed a hard requirement from Mark for phase 2: Qwen must be used exclusively locally and NEVER via OpenRouter.",
		]) {
			assert.equal(isProtectedLine(line), true, line);
		}
	});
});

describe("boundSummary", () => {
	test("disabled leaves the summary untouched", () => {
		const result = boundSummary(BIG.summary, { enabled: false, maxTokens: 8000, maxChars: 32_000 });
		assert.equal(result.status, "unchanged");
		assert.equal(result.changed, false);
		assert.equal(result.text, BIG.summary);
		assert.equal("reason" in result, false);
		assert.equal("requiredChars" in result, false);
	});

	test("a summary at exactly the cap is unchanged", () => {
		const small = renderOm(PROTECTED_JOURNEY, [], [PROTECTED_OBS]);
		const capChars = small.length;
		const result = boundSummary(small, { enabled: true, maxTokens: Math.ceil(capChars / 4), maxChars: capChars });
		assert.equal(result.status, "unchanged");
		assert.equal(result.changed, false);
		assert.equal(result.text, small);
		assert.equal(result.shownChars, capChars);
	});

	test("the 93895-character case is bounded under the 8000 est.-token budget", () => {
		const result = boundSummary(BIG.summary, budget(8000));
		assert.equal(result.status, "bounded");
		assert.equal(result.changed, true);
		assert.ok(result.text.length <= 32_000, `shown ${result.text.length} chars`);
		assert.equal(result.shownChars, result.text.length);
		assert.equal(result.originalChars, 93_895);
		assert.equal(result.estimatedOriginalTokens, 23_474);
		assert.ok(result.estimatedShownTokens <= 8000);
		assert.ok(result.text.startsWith(MARKER_PREFIX));
		assert.ok(result.text.includes(INSTRUCTIONS));
		assert.ok(result.text.includes("original=93895 chars"));
		assert.ok(result.text.includes("OM ceil(chars/4) heuristic"));
		assert.ok(result.text.includes("char counts exact"));
		assert.ok(result.text.includes("protected lines kept=4"));
		assert.ok(result.text.includes("within 8000 est.-token budget"));
	});

	test("the marker separates measured chars from estimated tokens and names the pointers", () => {
		const result = boundSummary(BIG.summary, budget(8000));
		assert.ok(result.text.includes("est. tokens"));
		assert.ok(result.text.includes(`kept=${result.shownChars - result.text.indexOf("\n") - 1} content chars`));
		assert.ok(result.text.includes("omitted: journey="));
		assert.ok(result.text.includes("map="));
		assert.ok(result.text.includes("observations="));
		assert.ok(result.text.includes(".memory/abc123/JOURNEY.md"));
		assert.ok(result.text.includes(".memory/abc123/INDEX.md"));
		assert.ok(result.text.includes("session ledger compaction entry"));
	});

	test("keeps every protected agreement, decision and task verbatim", () => {
		const result = boundSummary(BIG.summary, budget(8000));
		for (const line of [PROTECTED_JOURNEY, PROTECTED_MAP, PROTECTED_OBS, PROTECTED_TASK]) {
			assert.ok(result.text.includes(line), `missing protected line: ${line}`);
		}
		assert.equal(result.keptProtectedLines, 4);
	});

	test("the 89546-char failure shape bounds to the budget with only the true protected lines kept", () => {
		const summary = failureShapeSummary();
		assert.equal(summary.length, 89_546);
		const result = boundSummary(summary, budget(8000));
		assert.equal(result.status, "bounded", result.reason);
		assert.equal(result.changed, true);
		assert.equal(result.reason, undefined);
		assert.ok(result.text.length <= 32_000, `shown ${result.text.length} chars`);
		assert.ok(result.estimatedShownTokens <= 8000);
		assert.equal(result.keptProtectedLines, FAILURE_PROTECTED.length);
		assert.ok(result.text.includes(`protected lines kept=${FAILURE_PROTECTED.length}`));
		const outLines = result.text.split("\n");
		for (const line of FAILURE_PROTECTED) {
			assert.ok(outLines.includes(line), `protected line missing or truncated: ${line}`);
		}
		for (const line of FAILURE_NARRATIVE) {
			assert.equal(isProtectedLine(line), false, `narrative line was protected: ${line}`);
		}
		const protectedChars = FAILURE_PROTECTED.reduce((n, line) => n + line.length + 1, 0);
		const markerEnd = result.text.indexOf("\n");
		assert.ok(markerEnd > 0 && protectedChars + markerEnd <= 32_000);
	});

	test("keeps the newest observation and journey facts, drops the oldest plain lines", () => {
		const result = boundSummary(BIG.summary, budget(8000));
		assert.ok(result.text.includes(lastLineOf(BIG.observations)), "newest observation kept");
		assert.equal(result.text.includes("2025-01-01T00:00:04  plain old observation four."), false);
		assert.equal(result.text.includes("2025-01-01T00:00:00  plain old observation zero."), false);
		assert.equal(result.text.includes(BIG.journey[5]), false, "old plain journey line dropped");
		assert.equal(result.text.includes(BIG.entries[9]), false, "old map entry dropped");
		assert.ok(result.droppedJourneyLines > 0);
		assert.ok(result.droppedMapEntries > 0);
		assert.ok(result.droppedObservationLines > 0);
	});

	test("emits an omission pointer per truncated section and keeps all three headings", () => {
		const result = boundSummary(BIG.summary, budget(8000));
		assert.ok(result.text.includes(`## Journey`));
		assert.ok(result.text.includes("## Memory map"));
		assert.ok(result.text.includes(OBSERVATIONS_HEADING));
		assert.ok(result.text.includes(`[... ${result.droppedJourneyLines} Journey line(s) omitted by context-memory-window`));
		assert.ok(
			result.text.includes(`[... ${result.droppedMapEntries} memory-map line(s) omitted by context-memory-window`),
		);
		assert.ok(
			result.text.includes(
				`[... ${result.droppedObservationLines} observation line(s) omitted by context-memory-window`,
			),
		);
	});

	test("a smaller budget yields a smaller summary that still holds the protected lines", () => {
		const tighter = boundSummary(BIG.summary, budget(2000));
		const wider = boundSummary(BIG.summary, budget(8000));
		assert.ok(tighter.text.length <= 8000, `shown ${tighter.text.length}`);
		assert.ok(tighter.text.length <= wider.text.length);
		for (const line of [PROTECTED_JOURNEY, PROTECTED_MAP, PROTECTED_OBS, PROTECTED_TASK]) {
			assert.ok(tighter.text.includes(line), `missing protected line: ${line}`);
		}
	});

	test("omits oversized protected lines instead of falling back to the full summary", () => {
		const giantProtected = `Agreement: it must never be dropped ${"z".repeat(3500)}`;
		const summary = renderOm(giantProtected, [PROTECTED_MAP], [PROTECTED_OBS]);
		const result = boundSummary(summary, budget(MIN_BUDGET_TOKENS));
		assert.equal(result.status, "bounded");
		assert.equal(result.changed, true);
		assert.ok(result.text.length <= MIN_BUDGET_TOKENS * 4);
		assert.equal(result.text.includes(giantProtected), false, "the oversized protected line is omitted");
		assert.ok(result.droppedJourneyLines > 0);
		assert.ok(result.text.includes(`[... ${result.droppedJourneyLines} Journey line(s) omitted by context-memory-window`));
		assert.ok(result.text.includes(`original=${summary.length} chars`));
		assert.ok(result.text.includes("Full original: the session ledger compaction entry"));
		assert.ok(result.keptProtectedLines < 3);
	});

	test("falls back only when even the header and marker cannot fit; a slightly larger budget bounds", () => {
		const protectedLine = `Agreement must keep ${"z".repeat(2000)}`;
		const summary = renderOm(
			`${protectedLine}\nplain older journey line`,
			["- `.memory/abc123/plain.md` — plain topic line", PROTECTED_MAP],
			["2026-01-01T00:00:00  plain older observation", `2026-01-02T00:00:00  ${"q".repeat(6000)}`, PROTECTED_OBS],
		);
		let first: number | undefined;
		for (let chars = 100; chars <= 4000; chars += 1) {
			const r = boundSummary(summary, { enabled: true, maxTokens: Math.ceil(chars / 4), maxChars: chars });
			if (r.status === "bounded") {
				first = chars;
				assert.equal(r.text.length, r.shownChars);
				assert.ok(r.text.length <= chars);
				assert.ok(r.text.includes(INSTRUCTIONS));
				assert.ok(r.droppedJourneyLines > 0 && r.droppedMapEntries > 0 && r.droppedObservationLines > 0);
				break;
			}
		}
		assert.ok(first !== undefined, "a finite budget bounds every protected line case");
		const below = boundSummary(summary, { enabled: true, maxTokens: Math.ceil((first! - 1) / 4), maxChars: first! - 1 });
		assert.equal(below.status, "fallback");
		assert.equal(below.changed, false);
		assert.equal(below.text, summary);
		assert.ok(below.requiredChars !== undefined && below.requiredChars > first! - 1);
		assert.match(below.reason ?? "", /budget too small to keep the OM header and marker: needs \d+ chars, budget is \d+/);
	});

	test("keeps a protected line at the exact remaining budget boundary and drops it one char below", () => {
		const summary = renderOm("", [], [PROTECTED_OBS, `2026-01-01T00:00:00  ${"q".repeat(4000)}`]);
		let firstBounded: number | undefined;
		let boundary: number | undefined;
		for (let chars = 400; chars <= 4000; chars += 1) {
			const r = boundSummary(summary, { enabled: true, maxTokens: Math.ceil(chars / 4), maxChars: chars });
			if (r.status === "bounded" && firstBounded === undefined) firstBounded = chars;
			if (r.status === "bounded" && r.keptProtectedLines === 1) {
				boundary = chars;
				assert.ok(r.text.includes(PROTECTED_OBS));
				assert.ok(r.text.length <= chars);
				break;
			}
		}
		assert.ok(boundary !== undefined && firstBounded !== undefined);
		assert.equal(boundary, firstBounded + PROTECTED_OBS.length + 1, "kept exactly at remaining === protected line cost + newline");
		const below = boundSummary(summary, { enabled: true, maxTokens: Math.ceil((boundary! - 1) / 4), maxChars: boundary! - 1 });
		assert.equal(below.status, "bounded");
		assert.equal(below.keptProtectedLines, 0);
		assert.equal(below.text.includes(PROTECTED_OBS), false);
		assert.ok(below.text.includes("omitted by context-memory-window"));
	});

	test("a non-OM summary falls back unchanged with the parse reason", () => {
		const piSummary = `## Goal\n${"work ".repeat(8000)}`;
		const result = boundSummary(piSummary, budget(8000));
		assert.equal(result.status, "fallback");
		assert.equal(result.changed, false);
		assert.equal(result.text, piSummary);
		assert.match(result.reason ?? "", /missing OM instructions header/);
	});

	test("is deterministic across repeated runs", () => {
		const first = boundSummary(BIG.summary, budget(8000));
		const second = boundSummary(BIG.summary, budget(8000));
		assert.equal(first.text, second.text);
		assert.equal(first.shownChars, second.shownChars);
	});

	test("a bounded summary is not re-bounded into another shape", () => {
		const first = boundSummary(BIG.summary, budget(8000));
		assert.equal(parseOmSummary(first.text).ok, false);
		const second = boundSummary(first.text, budget(8000));
		assert.equal(second.status, "unchanged");
		assert.equal(second.text, first.text);
	});

	test("the oldest observation (index 0) is still eligible when it fits", () => {
		const observations = [
			"2025-01-01T00:00:00  oldest plain line at index zero",
			`2026-01-01T00:00:00  Decision: keep the budget ${"d".repeat(5000)}`,
		];
		const summary = renderOm("j".repeat(10_000), [], observations);
		let found = false;
		for (let chars = 6000; chars <= 8000; chars += 1) {
			const r = boundSummary(summary, { enabled: true, maxTokens: Math.ceil(chars / 4), maxChars: chars });
			if (r.status === "bounded" && r.text.includes("oldest plain line at index zero")) {
				found = true;
				break;
			}
		}
		assert.equal(found, true, "index 0 is reachable once it fits");
	});

	test("observations newest-first: a too-large newest line stops older plain lines too", () => {
		const observations = [
			"2026-01-01T00:00:00  small older plain line",
			`2026-01-02T00:00:00  ${"y".repeat(4000)}`,
		];
		const summary = renderOm("", [], observations);
		const result = boundSummary(summary, budget(MIN_BUDGET_TOKENS));
		assert.equal(result.status, "bounded");
		assert.equal(result.text.includes("small older plain line"), false, "older plain line dropped after the break");
		assert.ok(result.text.includes(`[... ${2} observation line(s) omitted`));
	});

	test("journey newest-first: a too-large newest line stops older plain lines too", () => {
		const journey = ["small older plain line", `huge newest ${"y".repeat(4000)}`];
		const summary = renderOm(journey.join("\n"), [], ["2026-01-01T00:00:00  plain"]);
		const result = boundSummary(summary, budget(MIN_BUDGET_TOKENS));
		assert.equal(result.status, "bounded");
		assert.equal(result.text.includes("small older plain line"), false);
		assert.ok(result.droppedJourneyLines >= 1);
	});

	test("map entries are kept newest-updated first when only one fits", () => {
		const entries = [
			"- `.memory/s/old.md` — OLDMARKER (updated 2024-01-01)",
			"- `.memory/s/new.md` — NEWMARKER (updated 2026-01-01)",
		];
		const summary = renderOm("", entries, [`2026-01-01T00:00:00  ${"q".repeat(3000)}`]);
		let firstEntryBudget: number | undefined;
		for (let chars = 1200; chars <= 6000; chars += 4) {
			const result = boundSummary(summary, { enabled: true, maxTokens: chars / 4, maxChars: chars });
			if (result.status !== "bounded") continue;
			if (result.text.includes("NEWMARKER") || result.text.includes("OLDMARKER")) {
				firstEntryBudget = chars;
				break;
			}
		}
		assert.ok(firstEntryBudget !== undefined, "some budget keeps a map entry");
		const at = boundSummary(summary, { enabled: true, maxTokens: firstEntryBudget / 4, maxChars: firstEntryBudget });
		assert.ok(at.text.includes("NEWMARKER"), "newest updated entry kept first");
		assert.equal(at.text.includes("OLDMARKER"), false, "oldest entry dropped");
	});

	test("equal or missing updated dates keep the earlier original index first", () => {
		const entries = [
			"- `.memory/s/first.md` — FIRSTMARKER",
			"- `.memory/s/second.md` — SECONDMARKER",
		];
		const summary = renderOm("", entries, [`2026-01-01T00:00:00  ${"q".repeat(3000)}`]);
		let firstMarkerBudget: number | undefined;
		for (let chars = 1200; chars <= 6000; chars += 4) {
			const result = boundSummary(summary, { enabled: true, maxTokens: chars / 4, maxChars: chars });
			if (result.status !== "bounded") continue;
			if (result.text.includes("FIRSTMARKER") || result.text.includes("SECONDMARKER")) {
				firstMarkerBudget = chars;
				break;
			}
		}
		assert.ok(firstMarkerBudget !== undefined);
		const at = boundSummary(summary, { enabled: true, maxTokens: firstMarkerBudget / 4, maxChars: firstMarkerBudget });
		assert.ok(at.text.includes("FIRSTMARKER"));
		assert.equal(at.text.includes("SECONDMARKER"), false);
	});

	test("a map entry that does not fit is skipped so a smaller entry still fits", () => {
		const entries = [
			`- \`.memory/s/big.md\` — ${"w".repeat(3500)}`,
			"- `.memory/s/small.md` — SMALLMARKER (updated 2020-01-01)",
		];
		const summary = renderOm("", entries, [`2026-01-01T00:00:00  ${"q".repeat(3000)}`]);
		let found = false;
		for (let chars = 1200; chars <= 6000; chars += 4) {
			const result = boundSummary(summary, { enabled: true, maxTokens: chars / 4, maxChars: chars });
			if (result.status === "bounded" && result.text.includes("SMALLMARKER")) {
				found = true;
				assert.equal(result.text.includes("w".repeat(3500)), false, "big entry was dropped");
				break;
			}
		}
		assert.equal(found, true, "the small entry fits where the big one does not");
	});

	test("a summary with no Observations section bounds without throwing", () => {
		const longJourney = Array.from(
			{ length: 60 },
			(_, i) => `2025-11-01 history entry ${i}: ${JOURNEY_FILLER}.`,
		).join("\n");
		const summary = renderOm(longJourney, ["- `.memory/abc123/t.md` — topic (updated 2026-01-01)"], []);
		const result = boundSummary(summary, budget(MIN_BUDGET_TOKENS));
		assert.equal(result.status, "bounded");
		assert.equal(result.text.includes(OBSERVATIONS_HEADING), false);
		assert.equal(result.droppedObservationLines, 0);
		assert.equal(result.droppedMapEntries, 0);
	});

	test("keeps the newest plain Journey lines and separates them with newlines", () => {
		const journey = [
			PROTECTED_JOURNEY,
			"2025-11-01 plain journey line one",
			"2025-11-02 plain journey line two",
			"2025-11-03 plain journey line three",
		];
		const summary = renderOm(journey.join("\n"), [], [`2026-01-01T00:00:00  ${"q".repeat(4000)}`]);
		let found:
			| { text: string; droppedJourneyLines: number }
			| undefined;
		for (let chars = 900; chars <= 3000; chars += 1) {
			const r = boundSummary(summary, { enabled: true, maxTokens: Math.ceil(chars / 4), maxChars: chars });
			if (r.status !== "bounded") continue;
			if (r.text.includes("plain journey line two") && !r.text.includes("plain journey line one")) {
				found = { text: r.text, droppedJourneyLines: r.droppedJourneyLines };
				break;
			}
		}
		assert.ok(found, "a budget keeps the two newest plain Journey lines and drops the oldest");
		assert.equal(found.droppedJourneyLines, 1);
		assert.ok(
			found.text.includes(
				`${JOURNEY_HEADING}\n[... 1 Journey line(s) omitted by context-memory-window; see the full original pointer above]\n` +
					`${PROTECTED_JOURNEY}\n2025-11-02 plain journey line two\n2025-11-03 plain journey line three`,
			),
		);
	});

	test("keeps the newest map entry after the intro on its own line", () => {
		const entries = [
			"- `.memory/s/one.md` — One (updated 2026-01-01)",
			"- `.memory/s/two.md` — Two (updated 2026-02-01)",
		];
		const summary = renderOm("", entries, [`2026-01-01T00:00:00  ${"q".repeat(4000)}`]);
		let found: { text: string; droppedMapEntries: number } | undefined;
		for (let chars = 900; chars <= 3000; chars += 1) {
			const r = boundSummary(summary, { enabled: true, maxTokens: Math.ceil(chars / 4), maxChars: chars });
			if (r.status !== "bounded") continue;
			if (r.text.includes("Two (updated") && !r.text.includes("One (updated")) {
				found = { text: r.text, droppedMapEntries: r.droppedMapEntries };
				break;
			}
		}
		assert.ok(found, "a budget keeps the newer map entry and drops the older one");
		assert.equal(found.droppedMapEntries, 1);
		assert.ok(
			found.text.includes(
				MAP_HEADING + "\n" + MAP_INTRO_LINE + "\n- \x60.memory/s/two.md\x60 — Two (updated 2026-02-01)\n" +
					"[... 1 memory-map line(s) omitted by context-memory-window; see the full original pointer above]",
			),
		);
	});

	test("a protected Journey line is not charged twice against the budget", () => {
		const protectedJourney = `Agreement: must never drop the 120k budget ${"p".repeat(120)}`;
		const plain = `2025-11-05 newest plain journey line ${"x".repeat(40)}`;
		const summary = renderOm(`${protectedJourney}\n${plain}`, [], [`2026-01-01T00:00:00  ${"q".repeat(4000)}`]);
		let found: string | undefined;
		for (let chars = 900; chars <= 3000; chars += 1) {
			const r = boundSummary(summary, { enabled: true, maxTokens: Math.ceil(chars / 4), maxChars: chars });
			if (r.status !== "bounded") continue;
			if (r.text.includes("newest plain journey line") && r.text.includes(protectedJourney)) {
				found = r.text;
				break;
			}
		}
		assert.ok(found, "at the tightest budget both protected and plain line fit");
		assert.ok(found.includes(protectedJourney));
	});

	test("a protected Observation line is not charged twice against the budget", () => {
		const protectedObs = `2025-01-01T00:00:00  Decision: keep the budget ${"d".repeat(80)}`;
		const observations = [
			`2024-01-01T00:00:00  ${"q".repeat(4000)}`,
			"2025-01-01T00:00:01  oldest plain observation line",
			protectedObs,
			"2026-01-01T00:00:00  newest plain observation line",
		];
		const summary = renderOm("", [], observations);
		let found: string | undefined;
		for (let chars = 900; chars <= 3000; chars += 1) {
			const r = boundSummary(summary, { enabled: true, maxTokens: Math.ceil(chars / 4), maxChars: chars });
			if (r.status !== "bounded") continue;
			if (r.text.includes("oldest plain observation line") && r.text.includes(protectedObs)) {
				found = r.text;
				break;
			}
		}
		assert.ok(found, "at the tightest budget both plain lines and the protected line fit");
		assert.ok(found.includes(protectedObs));
	});

	test("a protected map entry is not charged twice against the budget", () => {
		const protectedEntry = "- `.memory/s/rules.md` — Hard rule: keep this " + "r".repeat(80) + " (updated 2026-03-01)";
		const plainEntry = "- `.memory/s/plain.md` — plain topic (updated 2026-01-01)";
		const summary = renderOm("", [plainEntry, protectedEntry], [`2026-01-01T00:00:00  ${"q".repeat(4000)}`]);
		let found: string | undefined;
		for (let chars = 900; chars <= 3000; chars += 1) {
			const r = boundSummary(summary, { enabled: true, maxTokens: Math.ceil(chars / 4), maxChars: chars });
			if (r.status !== "bounded") continue;
			if (r.text.includes("plain topic") && r.text.includes(protectedEntry)) {
				found = r.text;
				break;
			}
		}
		assert.ok(found, "at the tightest budget the plain map entry and protected entry fit");
		assert.ok(found.includes(protectedEntry));
	});

	test("a summary with only observations has no Journey or Memory map heading", () => {
		const summary = renderOm("", [], [`2026-01-01T00:00:00  ${"n".repeat(4000)}`]);
		const result = boundSummary(summary, budget(MIN_BUDGET_TOKENS));
		assert.equal(result.status, "bounded");
		assert.ok(result.text.includes(OBSERVATIONS_HEADING));
		assert.equal(result.text.includes("## Journey"), false);
		assert.equal(result.text.includes("## Memory map"), false);
		assert.equal(result.droppedJourneyLines, 0);
		assert.equal(result.droppedMapEntries, 0);
	});

	test("an empty journey section still renders its heading only", () => {
		const summary = `${INSTRUCTIONS}\n\n## Journey\n\n## Observations\n2026-01-01T00:00:00  ${"n".repeat(4000)}`;
		const result = boundSummary(summary, budget(MIN_BUDGET_TOKENS));
		assert.equal(result.status, "bounded");
		assert.ok(result.text.includes("## Journey\n\n## Observations"));
		assert.equal(result.droppedJourneyLines, 0);
	});

	test("an empty observations section still renders its heading only", () => {
		const summary = `${INSTRUCTIONS}\n\n## Journey\n${"h".repeat(4000)}\n\n## Observations`;
		const result = boundSummary(summary, budget(MIN_BUDGET_TOKENS));
		assert.equal(result.status, "bounded");
		assert.ok(result.text.endsWith("## Observations"));
		assert.equal(result.droppedObservationLines, 0);
	});

	test("a map section with only intro keeps the intro and its heading", () => {
		const summary = `${INSTRUCTIONS}\n\n## Memory map\n${MAP_INTRO_LINE}\n\n## Observations\n${"n".repeat(4000)}`;
		const result = boundSummary(summary, budget(MIN_BUDGET_TOKENS));
		assert.equal(result.status, "bounded");
		assert.ok(result.text.includes("## Memory map"));
		assert.ok(result.text.includes(MAP_INTRO_LINE));
		assert.equal(result.text.includes("memory-map line(s) omitted"), false);
		assert.equal(result.droppedMapEntries, 0);
	});
});

describe("budget sweep invariants", () => {
	function sweep(label: string, summary: string, from: number, to: number, protectedLines: string[] = []) {
		for (let chars = from; chars <= to; chars += 1) {
			const at = { enabled: true, maxTokens: Math.ceil(chars / 4), maxChars: chars };
			const result = boundSummary(summary, at);
			if (result.status !== "bounded") continue;
			assert.ok(result.text.length <= chars, `${label} budget ${chars}: shown ${result.text.length} chars`);
			assert.equal(result.shownChars, result.text.length);
			assert.ok(result.shownChars <= result.estimatedShownTokens * 4);
			for (const line of protectedLines) {
				if (result.text.includes(line)) continue;
				assert.ok(result.status === "bounded");
				assert.ok(
					result.text.includes("see the full original pointer above"),
					`${label} budget ${chars}: omitted protected line must leave the original pointer`,
				);
				assert.ok(
					result.droppedJourneyLines + result.droppedMapEntries + result.droppedObservationLines > 0,
					`${label} budget ${chars}: omitted protected line must be counted`,
				);
			}
		}
	}

	const filler = `2026-01-01T00:00:00  ${"q".repeat(4000)}`;
	const mapEntries = [
		"- `.memory/s/a.md` — Alpha topic (updated 2026-01-01)",
		"- `.memory/s/b.md` — Beta topic (updated 2026-02-01)",
		"- `.memory/s/c.md` — Gamma topic (updated 2026-03-01)",
		"- `.memory/s/d.md` — Delta topic (updated 2026-04-01)",
	];
	const journeyLines = [
		PROTECTED_JOURNEY,
		"2025-11-01 history entry a: plain journey line",
		"2025-11-02 history entry b: another plain line",
		"2025-11-03 history entry c: a third plain line",
	];
	const observationLines = [
		PROTECTED_OBS,
		"2026-01-01T00:00:01  plain line one",
		"2026-01-01T00:00:05  plain line two",
		"2026-01-01T00:00:06  plain line three",
		"2026-01-01T00:00:07  plain line four",
	];

	test("map-heavy sweep never overflows the budget", () => {
		sweep("map", renderOm("", mapEntries, [filler]), 200, 3000);
	});

	test("journey-heavy sweep never overflows and keeps the agreement", () => {
		sweep("journey", renderOm(journeyLines.join("\n"), [], [filler]), 200, 3000, [PROTECTED_JOURNEY]);
	});

	test("observations-heavy sweep never overflows and keeps the decision", () => {
		sweep("observations", renderOm("", [], [filler, ...observationLines]), 200, 3000, [PROTECTED_OBS]);
	});

	test("map-plus-journey sweep never overflows and keeps both protected lines", () => {
		sweep("map+journey", renderOm(journeyLines.join("\n"), [...mapEntries, PROTECTED_MAP], [filler]), 200, 3000, [
			PROTECTED_JOURNEY,
			PROTECTED_MAP,
		]);
	});
});

/** Realistic 101,734-char OM summary with 25 protected rule lines (the live failure shape). */
function protected101734(target = 101_734): string {
	const rules = Array.from(
		{ length: 25 },
		(_, i) => `2026-01-01T00:00:${String(i).padStart(2, "0")}  Agreement: must never drop rule ${i} ${"p".repeat(400)}`,
	);
	const base = renderOm("", [], rules);
	const prefix = "\n2026-01-01T00:01:00  filler ";
	return `${base}${prefix}${"z".repeat(target - base.length - prefix.length)}`;
}

describe("1500-token Overleg OM view with oversized protected lines", () => {
	test("the 101,734-char / 25-protected-line summary is bounded to 6,000 chars, not sent whole", () => {
		const summary = protected101734();
		assert.equal(summary.length, 101_734);
		const protectedLines = summary.split("\n").filter((line) => line.includes("Agreement: must never drop rule"));
		assert.equal(protectedLines.length, 25);
		assert.ok(protectedLines.every((line) => isProtectedLine(line)));
		assert.ok(protectedLines.reduce((n, line) => n + line.length + 1, 0) > 6000, "protected lines alone exceed the budget");

		const result = boundSummary(summary, { enabled: true, maxTokens: 1500, maxChars: 6000 });
		assert.equal(result.status, "bounded");
		assert.ok(result.text.length <= 6000, `shown ${result.text.length} chars`);
		assert.equal(result.estimatedShownTokens <= 1500, true);
		assert.ok(result.keptProtectedLines < 25, `kept ${result.keptProtectedLines} of 25`);
		assert.ok(result.droppedObservationLines > 0);
		assert.ok(result.text.includes("original=101734 chars"));
		assert.ok(result.text.includes("Full original: the session ledger compaction entry"));
		assert.ok(result.text.includes("omitted by context-memory-window"));
		assert.equal(result.text.includes(summary), false);

		const messages = [{ role: "compactionSummary", summary, tokensBefore: 50000, timestamp: 1 }, { role: "user", content: "hi" }];
		const facing = modelFacingMessages(messages, { PI_CONTEXT_RETENTION: "1", PI_SPACE_ROLE: "overleg" });
		const shown = facing.messages.find((m: any) => m.role === "compactionSummary").summary as string;
		assert.ok(shown.length <= 6000, `model-facing summary ${shown.length} chars`);
		assert.notEqual(shown, summary);
		assert.equal(messages[0].summary, summary, "the session copy keeps the full original summary");
	});
});

describe("retrieval pointers", () => {
	function sectionsOf(mapEntries: string[] | null) {
		const parsed = parseOmSummary(`${INSTRUCTIONS}\n\n## Memory map\n${MAP_INTRO_LINE}${mapEntries ? `\n${mapEntries.join("\n")}` : ""}`);
		assert.ok(parsed.ok);
		return parsed.sections;
	}

	test("names JOURNEY.md and INDEX.md from the first usable map pointer", () => {
		const pointer = retrievalPointer(sectionsOf(["- `.memory/abc123/auth.md` — x (updated 2026-01-01)"]));
		assert.equal(
			pointer,
			"Full original: the session ledger compaction entry and the .memory files (.memory/abc123/JOURNEY.md, .memory/abc123/INDEX.md).",
		);
	});

	test("ignores slashes in the summary text after the pointer", () => {
		const pointer = retrievalPointer(
			sectionsOf(["- `.memory/abc123/auth.md` — see docs/guide.md and other/files.md (updated 2026-01-01)"]),
		);
		assert.ok(pointer.includes("(.memory/abc123/JOURNEY.md, .memory/abc123/INDEX.md)"));
	});

	test("a root-at-slash pointer like /x.md is rejected as unusable", () => {
		const pointer = retrievalPointer(sectionsOf(["- `/x.md` — x"]));
		assert.ok(pointer.includes("the .memory files referenced by the memory map"));
	});

	test("an entry with no closing backtick is rejected instead of reading past the end", () => {
		const parsed = parseOmSummary(INSTRUCTIONS + "\n\n## Memory map\n" + MAP_INTRO_LINE + "\n- " + "\x60" + ".memory/abc/x.md");
		assert.ok(parsed.ok);
		assert.deepEqual(parsed.sections.map?.entries, ["- `.memory/abc/x.md"]);
		assert.ok(retrievalPointer(parsed.sections).includes("the .memory files referenced by the memory map"));
	});

	test("falls back to the generic .memory pointer without usable entry paths", () => {
		const generic = "the .memory files referenced by the memory map";
		const noMap = parseOmSummary(`${INSTRUCTIONS}\n\n## Observations\n2026-01-01T00:00:00  plain`);
		assert.ok(noMap.ok);
		assert.equal(retrievalPointer(noMap.sections), `Full original: the session ledger compaction entry and ${generic}.`);
		assert.ok(retrievalPointer(sectionsOf([])).includes(generic));
		assert.ok(retrievalPointer(sectionsOf([])).includes(generic));
		assert.ok(retrievalPointer(sectionsOf(["- `noclosing` — x"])).includes(generic));
		assert.ok(retrievalPointer(sectionsOf(["- `noslash` — x"])).includes(generic));
	});

	test("a map pointer with a relative .memory root is named", () => {
		const pointer = retrievalPointer(sectionsOf(["- `.memory/s1/t.md` — x"]));
		assert.ok(pointer.includes(".memory/s1/JOURNEY.md"));
	});
});

describe("boundMessages", () => {
	test("disabled returns the same array and changes nothing", () => {
		const messages = transcript(BIG.summary);
		const result = boundMessages(messages, { enabled: false, maxTokens: 8000, maxChars: 32_000 });
		assert.equal(result.messages, messages);
		assert.equal(result.changed, false);
		assert.equal(result.boundedCount, 0);
		assert.deepEqual(result.fallbacks, []);
	});

	test("bounds only the compaction summary and leaves tool pairs untouched by reference", () => {
		const messages = transcript(BIG.summary);
		const snapshot = structuredClone(messages);
		const result = boundMessages(messages, budget(8000));
		assert.equal(result.changed, true);
		assert.equal(result.boundedCount, 1);
		assert.equal(result.messages.length, messages.length);
		assert.equal(result.messages[0], messages[0]);
		assert.equal(result.messages[1], messages[1]);
		assert.equal(result.messages[3], messages[3]);
		assert.equal(result.messages[4], messages[4]);
		const bounded = result.messages[2];
		assert.notEqual(bounded, messages[2]);
		assert.equal(bounded.role, "compactionSummary");
		assert.equal(bounded.tokensBefore, 120_000);
		assert.equal(bounded.timestamp, 1_767_225_600_000);
		assert.ok(bounded.summary.length <= 32_000);
		assert.ok(bounded.summary.startsWith(MARKER_PREFIX));
		assert.deepEqual(messages, snapshot, "the input transcript is not mutated");
	});

	test("a fitting summary leaves the array untouched", () => {
		const messages = transcript(renderOm(PROTECTED_JOURNEY, [], [PROTECTED_OBS]));
		const result = boundMessages(messages, budget(8000));
		assert.equal(result.changed, false);
		assert.equal(result.boundedCount, 0);
		assert.equal(result.messages, messages);
	});

	test("a fallback summary stays byte-identical and reports the reason", () => {
		const messages = transcript(`## Goal\n${"w".repeat(40_000)}`);
		const result = boundMessages(messages, budget(8000));
		assert.equal(result.changed, false);
		assert.equal(result.messages, messages);
		assert.equal(result.boundedCount, 0);
		assert.equal(result.fallbacks.length, 1);
		assert.equal(result.fallbacks[0].originalChars, 40_008);
		assert.match(result.fallbacks[0].reason, /missing OM instructions header/);
	});

	test("bounds every compactionSummary message in one transcript", () => {
		const messages = [summaryMessage(BIG.summary), { role: "user", content: "x" }, summaryMessage(BIG.summary)];
		const result = boundMessages(messages, budget(2000));
		assert.equal(result.boundedCount, 2);
		assert.equal(result.changed, true);
		assert.ok(result.messages[0].summary.startsWith(MARKER_PREFIX));
		assert.ok(result.messages[2].summary.startsWith(MARKER_PREFIX));
		assert.equal(result.messages[1], messages[1]);
	});

	test("ignores non-compaction messages and non-string summaries", () => {
		const messages = [
			null,
			{ role: "compactionSummary", summary: 42 },
			{ role: "user", content: BIG.summary },
		];
		const result = boundMessages(messages as any[], budget(2000));
		assert.equal(result.changed, false);
		assert.equal(result.messages, messages);
	});
});

describe("extension wiring", () => {
	test("registers one context handler", () => {
		const fake = createFakePi();
		contextMemoryWindow(fake.pi);
		assert.equal(fake.handlers.get("context")?.length, 1);
	});

	test("stays silent without the flag", async () => {
		const fake = createFakePi();
		contextMemoryWindow(fake.pi, { env: {} });
		const messages = transcript(BIG.summary);
		const results = await fake.emit("context", { messages }, createFakeCtx().ctx);
		assert.equal(results[0], undefined);
	});

	test("with options.env flag it returns bounded messages and leaves the input intact", async () => {
		const fake = createFakePi();
		contextMemoryWindow(fake.pi, { env: { [ENABLE_ENV]: "1" } });
		const messages = transcript(BIG.summary);
		const results = await fake.emit("context", { messages }, createFakeCtx().ctx);
		assert.ok(results[0]?.messages);
		assert.ok(results[0].messages[2].summary.startsWith(MARKER_PREFIX));
		assert.ok(results[0].messages[2].summary.length <= 32_000);
		assert.equal(messages[2].summary, BIG.summary);
		assert.equal(results[0].messages[4], messages[4]);
	});

	test("honours an explicit budget env", async () => {
		const fake = createFakePi();
		contextMemoryWindow(fake.pi, { env: { [ENABLE_ENV]: "1", [BUDGET_TOKENS_ENV]: "2000" } });
		const messages = transcript(BIG.summary);
		const results = await fake.emit("context", { messages }, createFakeCtx().ctx);
		assert.ok(results[0].messages[2].summary.length <= 8000);
		assert.ok(results[0].messages[2].summary.includes("within 2000 est.-token budget"));
	});

	test("with the flag but a fitting summary it returns undefined", async () => {
		const fake = createFakePi();
		contextMemoryWindow(fake.pi, { env: { [ENABLE_ENV]: "1" } });
		const messages = transcript(renderOm(PROTECTED_JOURNEY, [], [PROTECTED_OBS]));
		const results = await fake.emit("context", { messages }, createFakeCtx().ctx);
		assert.equal(results[0], undefined);
	});

	test("a fallback warns once with a warning level and keeps the messages unchanged", async () => {
		const fake = createFakePi();
		contextMemoryWindow(fake.pi, { env: { [ENABLE_ENV]: "1" } });
		const context = createFakeCtx();
		const messages = transcript(`## Goal\n${"w".repeat(40_000)}`);
		const first = await fake.emit("context", { messages }, context.ctx);
		const second = await fake.emit("context", { messages }, context.ctx);
		assert.equal(first[0], undefined);
		assert.equal(second[0], undefined);
		assert.equal(context.notices.length, 1);
		assert.equal(context.notices[0].level, "warning");
		assert.ok(context.notices[0].message.startsWith(MARKER_PREFIX));
		assert.ok(context.notices[0].message.includes("left OM summary unchanged (40008 chars)"));
		assert.ok(context.notices[0].message.includes("missing OM instructions header"));
	});

	test("distinct fallbacks warn separately and the warning set is bounded", async () => {
		const fake = createFakePi();
		contextMemoryWindow(fake.pi, { env: { [ENABLE_ENV]: "1" } });
		const context = createFakeCtx();
		for (let i = 0; i < MAX_WARN_KEYS; i += 1) {
			const messages = transcript(`not om ${"w".repeat(40_000 + i)}`);
			await fake.emit("context", { messages }, context.ctx);
		}
		assert.equal(context.notices.length, MAX_WARN_KEYS);
		const extra = transcript(`not om ${"w".repeat(40_000 + MAX_WARN_KEYS)}`);
		await fake.emit("context", { messages: extra }, context.ctx);
		assert.equal(context.notices.length, MAX_WARN_KEYS + 1);
		const evicted = transcript(`not om ${"w".repeat(40_000)}`);
		await fake.emit("context", { messages: evicted }, context.ctx);
		assert.equal(context.notices.length, MAX_WARN_KEYS + 2);
	});

	test("a missing context or one without ui never throws on fallback", async () => {
		const fake = createFakePi();
		contextMemoryWindow(fake.pi, { env: { [ENABLE_ENV]: "1" } });
		const messages = transcript(`## Goal\n${"w".repeat(40_000)}`);
		const noUi = await fake.emit("context", { messages }, {});
		assert.equal(noUi[0], undefined);
		const other = transcript(`## Goal\n${"w".repeat(40_001)}`);
		const noCtx = await fake.emit("context", { messages: other }, undefined);
		assert.equal(noCtx[0], undefined);
	});

	test("no context handler is added for any other event", () => {
		const fake = createFakePi();
		contextMemoryWindow(fake.pi, { env: { [ENABLE_ENV]: "1" } });
		assert.deepEqual([...fake.handlers.keys()], ["context"]);
	});
});

describe("non-destructive guarantees", () => {
	const source = readFileSync(fileURLToPath(new URL("../context-memory-window.ts", import.meta.url)), "utf8");

	test("the extension touches no disk, network, process or timers", () => {
		assert.equal(/from "node:(fs|child_process|net|http|https|dns)"/.test(source), false);
		assert.equal(/\b(writeFileSync|writeFile|appendFileSync|renameSync|rmSync|mkdirSync|unlinkSync)\b/.test(source), false);
		assert.equal(/\bfetch\s*\(/.test(source), false);
		assert.equal(/\b(setTimeout|setInterval)\b/.test(source), false);
	});

	test("it reads no clock and no randomness, so repeated runs are stable", () => {
		assert.equal(/\bDate\b/.test(source), false);
		assert.equal(/\bMath\.random\b/.test(source), false);
	});

	test("it never edits a session entry, tool result or original ledger path", () => {
		assert.equal(/\b(role === "toolResult"|toolCallId|isError)\b/.test(source), false);
		assert.equal(/\b(readFileSync|readdirSync|existsSync)\b/.test(source), false);
	});

	test("preserves the 120k compaction policy: the extension never names or changes it", () => {
		assert.equal(/120_?000|120k/.test(source), false);
	});
});

/* -------------------------------------------------------------------------- *
 * Compaction retention (PI_CONTEXT_RETENTION=1): same session and worker, a
 * short relevant retained tail. Pure policy in lib/context-limits.ts, wired on
 * the same `context` hook; the measured payload is the exact messages array Pi
 * serializes for the provider (prompt/tools are Pi's own head).
 * -------------------------------------------------------------------------- */
const retention = await import("../lib/context-limits.ts");
const {
	AFTER_COMPACTION_BUDGETS,
	RETENTION_ENV,
	RETENTION_LADDER,
	RETENTION_MARKER_PREFIX,
	ROLE_LIMITS,
	RETENTION_LADDERS,
	retentionLevelFor,
	payloadComponents,
	payloadTokens,
	extractCommands,
	extractPaths,
	readRetentionOptions,
	retainTail,
	retentionEnabled,
	retentionLevel,
	retentionRole,
	toolResultChars,
	toolStubText,
	verifyRetention,
	clipText,
	messageText,
} = retention;

const RETENTION_ON = { [ENABLE_ENV]: "1", [RETENTION_ENV]: "1" };

/** An OM summary that already fits the Overleg OM component budget (<= 6,000 chars). */
function smallSummary() {
	const observations = [`2026-01-01T00:00:01  ${"o".repeat(1200)}`, "2026-01-01T00:00:02  Decision: keep the 120k context budget until measured non-regression."];
	return renderOm("Agreement: the Boss never pushes to main without approval.", [PROTECTED_MAP], observations);
}

/** A realistic post-compaction payload: OM summary + retained tail of tool turns. */
function postCompactionPayload(turns = 7, summary: string = BIG.summary) {
	const sizes = [46_593, 12_000, 8_000, 6_000, 30_000, 4_000, 9_000, 50_000, 20_000];
	const tail: any[] = [];
	for (let i = 0; i < turns; i += 1) {
		tail.push({
			role: "user",
			content: `turn ${i}: continue the retention work on agent/extensions/context-memory-window.ts; run \`bin/test-changed --base main\` when done`,
			timestamp: 10 + i * 3,
		});
		tail.push({
			role: "assistant",
			content: [
				{
					type: "text",
					text: `Hard rule: never merge without a yes from Mark. Decision: keep the same session and worker after compaction. Open task: verify the ladder. Do: run \`bin/preflight --slug compaction-retention --cwd /home/mark/.pi\``,
				},
				{ type: "toolCall", id: `call_${i}`, name: "read", arguments: { path: "agent/extensions/context-memory-window.ts" } },
			],
			timestamp: 11 + i * 3,
		});
		const size = sizes[i % sizes.length];
		tail.push({
			role: "toolResult",
			toolCallId: `call_${i}`,
			toolName: "read",
			isError: false,
			content: [{ type: "text", text: `agent/extensions/context-memory-window.ts:1: ${"line ".repeat(size / 5)}` }],
			timestamp: 12 + i * 3,
		});
	}
	return [{ role: "system", content: "prompt", timestamp: 1 }, summaryMessage(summary), ...tail];
}

describe("compaction retention policy (lib/context-limits)", () => {
	test("retention is on when a launcher names the role; 0 turns it off, 1 forces it on", () => {
		assert.equal(retentionEnabled({}), false, "a plain run is untouched");
		assert.equal(retentionEnabled({ PI_CONTEXT_ROLE: "boss" }), true);
		assert.equal(retentionEnabled({ PI_SPACE_ROLE: "overleg" }), true);
		assert.equal(retentionEnabled({ AGENT_SLUG: "compaction-retention" }), true);
		assert.equal(retentionEnabled({ PI_CONTEXT_ROLE: "boss", [RETENTION_ENV]: "0" }), false);
		assert.equal(retentionEnabled({ AGENT_SLUG: "w", [RETENTION_ENV]: "false" }), false);
		assert.equal(retentionEnabled({ [RETENTION_ENV]: "1" }), true);
		assert.equal(retentionEnabled({ [RETENTION_ENV]: "true" }), true);
		assert.equal(retentionRole({ PI_SPACE_ROLE: "overleg" }), "overleg");
		assert.equal(retentionRole({ PI_CONTEXT_ROLE: "boss" }), "boss");
		assert.equal(retentionRole({ PI_CONTEXT_ROLE: "worker" }), "worker");
		assert.equal(retentionRole({ AGENT_SLUG: "compaction-retention", PI_CONTEXT_ROLE: "boss" }), "worker", "AGENT_SLUG wins");
		assert.equal(retentionRole({}), "boss");
	});

	test("the ladder is 8k / 12k / 16k and fails open on a non-number", () => {
		assert.equal(retentionLevel(8000), "normal");
		assert.equal(retentionLevel(8001), "replace-tools");
		assert.equal(retentionLevel(12000), "replace-tools");
		assert.equal(retentionLevel(12001), "compact");
		assert.equal(retentionLevel(16000), "compact");
		assert.equal(retentionLevel(16001), "block");
		assert.equal(retentionLevel(Number.NaN), "normal");
		assert.equal(RETENTION_LADDER.normalMaxTokens, 8000);
		assert.equal(RETENTION_LADDER.replaceToolsMaxTokens, 12000);
		assert.equal(RETENTION_LADDER.pauseStartsAtTokens, 16001);
		assert.equal(RETENTION_LADDER.blockMaxTokens, 16001);
	});

	test("the approved worker ladder is 32/48/64/80k: pause and auto-resume at 64k, no call from 80k", () => {
		const worker = RETENTION_LADDERS.worker;
		assert.equal(worker.normalMaxTokens, 32000);
		assert.equal(worker.replaceToolsMaxTokens, 48000);
		assert.equal(worker.pauseStartsAtTokens, 64000);
		assert.equal(worker.blockMaxTokens, 80000);
		assert.equal(retentionLevelFor("worker", 32000), "normal");
		assert.equal(retentionLevelFor("worker", 40000), "replace-tools");
		assert.equal(retentionLevelFor("worker", 50000), "compact");
		assert.equal(retentionLevelFor("worker", 64000), "pause");
		assert.equal(retentionLevelFor("worker", 79999), "pause");
		assert.equal(retentionLevelFor("worker", 80000), "block");
		assert.equal(retentionLevelFor("boss", 32000), "normal");
		assert.equal(retentionLevelFor("boss", 80000), "block");
	});

	test("post-compaction budgets sum to 7,500 (Overleg) and 11,000/11,500 (worker/Boss) in band", () => {
		const o = AFTER_COMPACTION_BUDGETS.overleg;
		assert.deepEqual(
			[o.lines, o.tools, o.om, o.recent, o.status],
			[1500, 1500, 1500, 2000, 1000],
		);
		assert.equal(o.lines + o.tools + o.om + o.recent + o.status, o.total);
		assert.equal(o.total, 7500);
		// Overleg/Boss state is short (1.5k tokens, inside ~1-2k); a worker's state is ~1k.
		assert.equal(AFTER_COMPACTION_BUDGETS.boss.lines, 1500);
		assert.equal(AFTER_COMPACTION_BUDGETS.worker.lines, 1000);
		for (const [role, expected] of [["boss", 11500], ["worker", 11000]] as const) {
			const b = AFTER_COMPACTION_BUDGETS[role];
			assert.equal(b.lines + b.tools + b.om + b.recent + b.status, b.total);
			assert.equal(b.total, expected);
			assert.ok(b.total >= ROLE_LIMITS[role].afterCompactionMinTokens);
			assert.ok(b.total <= ROLE_LIMITS[role].afterCompactionMaxTokens);
		}
		assert.ok(o.total >= ROLE_LIMITS.overleg.afterCompactionMinTokens);
		assert.ok(o.total <= ROLE_LIMITS.overleg.afterCompactionMaxTokens);
	});

	test("role tool caps are 1,500 / 3,000 / 6,000 chars and the trial triggers 32/48/64k", () => {
		assert.equal(toolResultChars("overleg"), 1500);
		assert.equal(toolResultChars("boss"), 3000);
		assert.equal(toolResultChars("worker"), 6000);
		assert.equal(ROLE_LIMITS.overleg.trialMaxTokens, 32000);
		assert.equal(ROLE_LIMITS.boss.trialMaxTokens, 48000);
		assert.equal(ROLE_LIMITS.worker.trialMaxTokens, 64000);
		assert.deepEqual(readRetentionOptions({ [RETENTION_ENV]: "1", PI_SPACE_ROLE: "worker" }), {
			enabled: true,
			role: "worker",
			budget: AFTER_COMPACTION_BUDGETS.worker,
			toolChars: 6000,
		});
	});

	test("command extraction needs a real command head at the start of the span", () => {
		// A command head must start the backticked span; a mention inside prose is not a command.
		assert.deepEqual(extractCommands("run bin/preflight --slug x"), []);
		assert.deepEqual(extractCommands("`run bin/preflight --slug x`"), []);
		assert.deepEqual(extractCommands("`bin/delegate spawn x`"), ["bin/delegate spawn x"]);
		assert.deepEqual(extractCommands("`./bin/local-run --help`"), ["./bin/local-run --help"]);
		assert.deepEqual(extractCommands("`python foo.py`"), ["python foo.py"]);
		assert.deepEqual(extractCommands("`python3 foo.py`"), ["python3 foo.py"]);
		assert.deepEqual(extractCommands("`the delegate did it`"), [], "a word that merely contains a head is not a command");
	});

	test("path extraction takes whole tokens with at least one slash and no trailing punctuation", () => {
		assert.deepEqual(extractPaths("see agent/extensions/lib/context-limits.ts, and /home/mark/.pi/state."), [
			"agent/extensions/lib/context-limits.ts",
			"/home/mark/.pi/state",
		]);
		assert.deepEqual(extractPaths("`bin/delegate` (x/y)"), ["bin/delegate"]);
		assert.deepEqual(extractPaths("no slash here, 1/2 is not a path"), []);
		assert.deepEqual(extractPaths("a/b"), [], "too short to be a path");
		assert.deepEqual(extractPaths("https://example.com/x"), [], "a URL scheme is not a path");
		assert.deepEqual(extractPaths("agent/x.ts agent/x.ts"), ["agent/x.ts"], "deduplicated");
	});

	test("verifyRetention names every lost category and passes when all survive", () => {
		const before = [
			"Mission: ship the retention change in agent/extensions/lib/context-limits.ts",
			"Agreement: keep the same session after compaction",
			"Hard rule: never merge without a yes",
			"- [ ] open task: run `bin/preflight --slug compaction-retention --cwd /home/mark/.pi`",
			"Do: run `bin/test-changed --base main`",
		].join("\n");
		assert.deepEqual(verifyRetention(before, before), { ok: true, missing: [] });
		const after = "Mission: ship the retention change in agent/extensions/lib/context-limits.ts";
		const verdict = verifyRetention(before, after);
		assert.equal(verdict.ok, false);
		const categories = new Set(verdict.missing.map((m) => m.category));
		for (const expected of ["agreements", "constraints", "open-work", "commands", "follow-up"]) {
			assert.ok(categories.has(expected as any), `expected ${expected} to be reported missing`);
		}
		const noPath = verifyRetention(before, before.replaceAll("agent/extensions/lib/context-limits.ts", "x"));
		assert.ok(noPath.missing.some((m) => m.category === "paths" && m.value === "/context-limits.ts".replace("/", "agent/extensions/lib/")));
		// Deterministic and deduplicated: the same verdict twice, a repeated line reported once.
		assert.deepEqual(verifyRetention(before, after), verifyRetention(before, after));
		const twice = verifyRetention("Do: run `make test`\nDo: run `make test`", "nothing");
		assert.equal(twice.missing.filter((m) => m.category === "follow-up" && m.value === "Do: run `make test`").length, 1);
	});
});

describe("retainTail: same session, short relevant tail", () => {
	test("disabled returns the same array by reference and changes nothing", () => {
		const messages = postCompactionPayload(2);
		const result = retainTail(messages, { ...readRetentionOptions({ [RETENTION_ENV]: "1" }), enabled: false });
		assert.equal(result.messages, messages);
		assert.equal(result.changed, false);
		assert.equal(result.level, "replace-tools", "the default role is the Boss: 32/48/64/80k, ~38k is in the 32-48k band");
	});

	test("a pre-compaction normal payload (no summary, <= 8k) is returned untouched", () => {
		const messages = [
			{ role: "system", content: "prompt", timestamp: 1 },
			{ role: "user", content: "hello", timestamp: 2 },
			{ role: "assistant", content: "working", timestamp: 3 },
		];
		const result = retainTail(messages, readRetentionOptions({ [RETENTION_ENV]: "1" }));
		assert.equal(result.messages, messages);
		assert.equal(result.changed, false);
		assert.equal(result.level, "normal");
	});

	test("after compaction the retained tail fits the 7.5k Overleg budget and keeps the state", () => {
		const messages = postCompactionPayload(7, smallSummary());
		const options = readRetentionOptions({ [RETENTION_ENV]: "1", PI_SPACE_ROLE: "overleg" });
		const result = retainTail(messages, options);
		assert.equal(result.changed, true);
		assert.equal(result.role, "overleg");
		assert.equal(result.blocked, false);
		assert.equal(result.verification.ok, true);
		assert.equal(result.tokensAfter, result.after.total);
		assert.ok(result.tokensAfter <= 7500 + 100, `after ${result.tokensAfter} tokens`);
		assert.ok(result.after.summary <= 1500, `summary ${result.after.summary}`);
		assert.ok(result.after.tools <= 1500, `tools ${result.after.tools}`);
		assert.ok(result.after.recent <= 2000, `recent ${result.after.recent}`);
		assert.ok(result.after.lines <= 1500, `lines ${result.after.lines}`);
		assert.ok(result.after.status <= 1000, `status ${result.after.status}`);
		// The state message carries intent, agreements, constraints, open work, paths and commands.
		const state = result.messages.find((m) => messageText(m).startsWith(`${RETENTION_MARKER_PREFIX} retained state`));
		assert.ok(state, "a retained-state message was appended");
		const stateText = messageText(state);
		assert.ok(stateText.includes("Hard rule: never merge without a yes from Mark"));
		assert.ok(stateText.includes("Decision: keep the same session and worker after compaction"));
		assert.ok(stateText.includes("Paths:"));
		assert.ok(stateText.includes("Commands:"));
		// The dynamic status sits at the very bottom and names the ladder and the new numbers.
		const status = messageText(result.messages[result.messages.length - 1]);
		assert.ok(status.startsWith(`${RETENTION_MARKER_PREFIX} status: level=block role=overleg session=same`));
		assert.ok(status.includes("target<=7500"));
		assert.ok(status.includes("8k/12k/16k") === false, "the ladder prints as numbers");
		assert.ok(status.includes("ladder 8000/12000/16000"));
		assert.equal(result.droppedUnits, 12);
		assert.equal(result.keptUnits, 2, "the current turn (newest user message and its tool turn) is kept");
	});

	test("the cache prefix up to the compaction summary is kept byte-identical and by reference", () => {
		const messages = postCompactionPayload(3, smallSummary());
		const result = retainTail(messages, readRetentionOptions({ [RETENTION_ENV]: "1", PI_SPACE_ROLE: "overleg" }));
		assert.equal(result.messages[0], messages[0], "system message passes through by reference");
		assert.equal(result.messages[1], messages[1], "the compaction summary passes through by reference");
		assert.equal(messageText(result.messages[1]), messageText(messages[1]));
	});

	test("repeated runs are deterministic and never duplicate the state/status messages", () => {
		const messages = postCompactionPayload(3, smallSummary());
		const options = readRetentionOptions({ [RETENTION_ENV]: "1", PI_SPACE_ROLE: "boss" });
		const first = retainTail(messages, options);
		const second = retainTail(messages, options);
		assert.deepEqual(first.messages, second.messages);
		const again = retainTail(first.messages, options);
		assert.equal(again.messages.filter((m) => messageText(m).startsWith(`${RETENTION_MARKER_PREFIX} status`)).length, 1);
		assert.equal(again.messages.filter((m) => messageText(m).startsWith(`${RETENTION_MARKER_PREFIX} retained state`)).length, 1);
		assert.equal(again.messages.length, first.messages.length);
		assert.equal(again.changed, true);
	});

	test("Boss and worker use their 12.5k budget and their own tool cap", () => {
		for (const role of ["boss", "worker"] as const) {
			const messages = postCompactionPayload(7, smallSummary());
			const result = retainTail(messages, readRetentionOptions({ [RETENTION_ENV]: "1", PI_SPACE_ROLE: role }));
			assert.equal(result.role, role);
			assert.equal(result.blocked, false);
			assert.ok(result.tokensAfter <= 12500 + 100, `${role} after ${result.tokensAfter}`);
			assert.ok(result.after.tools <= 2500, `${role} tools ${result.after.tools}`);
		}
		// Overleg caps a 4,000-char tool result at 1,500 chars; worker keeps up to 6,000.
		const one = [
			{ role: "system", content: "prompt" },
			summaryMessage(smallSummary()),
			{ role: "user", content: "run it" },
			{ role: "assistant", content: [{ type: "text", text: "running" }, { type: "toolCall", id: "c1", name: "bash", arguments: {} }] },
			{ role: "toolResult", toolCallId: "c1", toolName: "bash", isError: false, content: [{ type: "text", text: "y".repeat(4000) }] },
		];
		const overleg = retainTail(one, readRetentionOptions({ [RETENTION_ENV]: "1", PI_SPACE_ROLE: "overleg" }));
		const worker = retainTail(one, readRetentionOptions({ [RETENTION_ENV]: "1", PI_SPACE_ROLE: "worker" }));
		const keptText = (r: any) => messageText(r.messages.find((m: any) => m.role === "toolResult"));
		assert.ok(keptText(overleg).length <= 1500, `overleg tool result ${keptText(overleg).length}`);
		assert.equal(keptText(worker), "y".repeat(4000), "worker cap 6,000 keeps 4,000 chars");
	});

	test("replace-tools (8-12k, no summary) keeps messages and stubs old tool results instead of dropping", () => {
		const tail: any[] = [{ role: "user", content: "run the checks" }];
		const sizes = [7000, 7000, 7000, 7000, 5000];
		for (let i = 0; i < sizes.length; i += 1) {
			tail.push({
				role: "assistant",
				content: [
					{ type: "text", text: `step ${i}` },
					{ type: "toolCall", id: `c${i + 1}`, name: "bash", arguments: {} },
				],
			});
			tail.push({
				role: "toolResult",
				toolCallId: `c${i + 1}`,
				toolName: "read",
				isError: false,
				content: [{ type: "text", text: `${i === 0 ? "agent/extensions/x.ts " : ""}${"abcde"[i].repeat(sizes[i])}` }],
			});
		}
		const messages = [{ role: "system", content: "prompt" }, ...tail];
		const result = retainTail(messages, readRetentionOptions({ [RETENTION_ENV]: "1", PI_SPACE_ROLE: "overleg" }));
		assert.equal(result.level, "replace-tools");
		assert.equal(result.droppedUnits, 0, "no message group was dropped at replace-tools");
		// tools budget 1,500 tokens = 6,000 chars: five results bounded to 1,500 chars each, the
		// oldest one no longer fits and is replaced by a stub.
		assert.equal(result.stubbedToolResults, 1, "the oldest result no longer fits and is stubbed");
		assert.equal(result.messages.length, messages.length + 1, "plus the dynamic status message at the bottom");
		const stubs = result.messages.filter(
			(m) => m.role === "toolResult" && messageText(m).startsWith("[pi context-retention] old tool result replaced"),
		);
		assert.equal(stubs.length, 1);
		assert.equal(stubs[0].toolCallId, "c1", "pairing fields stay on the stub");
		assert.ok(messageText(stubs[0]).includes("path=agent/extensions/x.ts"), "the stub names the path");
		const kept = result.messages.filter((m) => m.role === "toolResult" && !messageText(m).startsWith("[pi context-retention] old"));
		assert.equal(kept.length, 4);
		for (const msg of kept) assert.ok(messageText(msg).length <= 1500, `bounded to the Overleg cap, got ${messageText(msg).length}`);
		assert.equal(result.verification.ok, true);
		assert.equal(result.blocked, false);
	});

	test("error tool results are never truncated or replaced", () => {
		const messages = [
			{ role: "user", content: "run" },
			{ role: "assistant", content: [{ type: "toolCall", id: "e1", name: "bash", arguments: {} }] },
			{ role: "toolResult", toolCallId: "e1", toolName: "bash", isError: true, content: [{ type: "text", text: `Error: ${"e".repeat(3000)}` }] },
		];
		const result = retainTail(messages, readRetentionOptions({ [RETENTION_ENV]: "1", PI_SPACE_ROLE: "overleg" }));
		const kept = result.messages.find((m) => m.toolCallId === "e1");
		assert.equal(kept, messages[2], "the error result passes through by reference");
		assert.equal(result.stubbedToolResults, 0);
	});

	test("unicode-safe clipping never leaves a lone surrogate", () => {
		const emoji = "\u{1F600}".repeat(500);
		const clipped = clipText(emoji, 1001);
		assert.ok(clipped.length <= 1001);
		for (let i = 0; i < clipped.length; i += 1) {
			const code = clipped.charCodeAt(i);
			if (code >= 0xd800 && code <= 0xdbff) {
				const next = clipped.charCodeAt(i + 1);
				assert.ok(next >= 0xdc00 && next <= 0xdfff, `lone high surrogate at ${i}`);
				i += 1;
			} else assert.ok(code < 0xdc00 || code > 0xdfff, `lone low surrogate at ${i}`);
		}
	});

	test("toolStubText names tool, call, path and where the original lives", () => {
		const stub = toolStubText(
			{ toolName: "read", toolCallId: "call_9", content: [{ type: "text", text: "agent/extensions/lib/context-limits.ts:12: x" }] },
			50_000,
		);
		assert.ok(stub.includes("tool=read"));
		assert.ok(stub.includes("call=call_9"));
		assert.ok(stub.includes("path=agent/extensions/lib/context-limits.ts"));
		assert.ok(stub.includes("original=50000 chars"));
		assert.ok(stub.includes("session history"));
		assert.ok(stub.includes("offset/limit"));
	});
});

describe("retainTail upper bound and error path", () => {
	test("state lines over the lines budget fail open: the tail is unchanged and the loss is named", () => {
		const tail: any[] = [];
		for (let i = 0; i < 400; i += 1) {
			tail.push({ role: "assistant", content: `Agreement ${i}: must never drop agreement ${i} ${"z".repeat(700)}` });
			tail.push({ role: "user", content: `continue step ${i} on agent/extensions/lib/context-limits.ts` });
		}
		const messages = [{ role: "system", content: "prompt" }, summaryMessage(BIG.summary), ...tail];
		const result = retainTail(messages, readRetentionOptions({ [RETENTION_ENV]: "1", PI_SPACE_ROLE: "overleg" }));
		assert.equal(result.verification.ok, false);
		assert.ok(result.verification.missing.length > 0);
		assert.equal(result.changed, false, "fail open: the tail is left as it was");
		assert.equal(result.messages, messages);
		assert.match(result.reason ?? "", /would drop \d+ retained state item\(s\)/);
		assert.equal(result.blocked, true, "over 16k and not shortened: blocked/deferred");
	});

	test("a non-OM summary that cannot be bounded is blocked/deferred with an explicit reason", () => {
		const options = readRetentionOptions({ [RETENTION_ENV]: "1", PI_SPACE_ROLE: "overleg" });
		const messages = transcript(`## Goal\n${"w".repeat(80_000)}`);
		const result = retainTail(messages, options);
		assert.equal(result.blocked, true);
		assert.match(result.reason ?? "", /still \d+ est\. tokens >= 16001/);
		const status = messageText(result.messages[result.messages.length - 1]);
		assert.ok(status.includes("BLOCKED/DEFERRED:"));
		assert.ok(status.includes("same session and worker"));
	});

	test("a single newest message larger than the recent budget is clipped with an explicit marker", () => {
		const messages = [
			{ role: "system", content: "prompt" },
			summaryMessage(renderOm(PROTECTED_JOURNEY, [], [PROTECTED_OBS])),
			{ role: "user", content: `Mission: keep this. ${"u".repeat(40_000)}` },
		];
		const result = retainTail(messages, readRetentionOptions({ [RETENTION_ENV]: "1", PI_SPACE_ROLE: "overleg" }));
		assert.equal(result.changed, true);
		assert.equal(result.blocked, false);
		const newest = result.messages.find((m) => m.role === "user" && messageText(m).startsWith("Mission: keep this."));
		assert.ok(newest, "newest user message is kept");
		const text = messageText(newest);
		assert.ok(text.length <= 8000 + 200, `clipped to the recent budget, got ${text.length}`);
		assert.ok(text.includes("[clipped by context-retention: original="));
		assert.ok(result.after.recent <= 2000);
	});
});

describe("compaction retention wiring and provider-payload measurement", () => {
	test("with retention on, the context hook bounds the summary to 1500 tokens and appends the status", async () => {
		const fake = createFakePi();
		contextMemoryWindow(fake.pi, { env: { ...RETENTION_ON, PI_SPACE_ROLE: "overleg" } });
		const messages = postCompactionPayload(3);
		const snapshot = structuredClone(messages);
		const results = await fake.emit("context", { messages }, createFakeCtx().ctx);
		const out = results[0]?.messages;
		assert.ok(Array.isArray(out));
		assert.deepEqual(messages, snapshot, "the input transcript is never mutated");
		assert.equal(out[0], messages[0], "system message by reference");
		assert.ok(messageText(out[1]).startsWith("[pi context-memory-window] bounded OM summary"), "summary bounded");
		assert.ok(messageText(out[1]).length <= 6000, `summary chars ${messageText(out[1]).length}`);
		assert.ok(messageText(out[out.length - 1]).startsWith(`${RETENTION_MARKER_PREFIX} status`));
		assert.ok(payloadTokens(out) <= 7500 + 100, `payload ${payloadTokens(out)} tokens`);
	});

	test("with retention off the hook keeps the old behaviour (bounded summary, tail untouched)", async () => {
		const fake = createFakePi();
		contextMemoryWindow(fake.pi, { env: { [ENABLE_ENV]: "1", [RETENTION_ENV]: "0" } });
		const messages = postCompactionPayload(3);
		const results = await fake.emit("context", { messages }, createFakeCtx().ctx);
		const out = results[0]?.messages;
		assert.equal(out.length, messages.length);
		assert.equal(out[2], messages[2], "retained tail messages pass through by reference");
		assert.equal(out.some((m: any) => messageText(m).startsWith(RETENTION_MARKER_PREFIX)), false);
	});

	test("blocked payloads warn once with an explicit level and never throw without a ctx", async () => {
		const fake = createFakePi();
		contextMemoryWindow(fake.pi, { env: { ...RETENTION_ON, PI_SPACE_ROLE: "overleg" } });
		const context = createFakeCtx();
		const messages = transcript(`## Goal\n${"w".repeat(80_000)}`);
		await fake.emit("context", { messages }, context.ctx);
		await fake.emit("context", { messages }, context.ctx);
		assert.equal(context.notices.filter((n) => n.message.includes("blocked/deferred")).length, 1);
		const noCtx = await fake.emit("context", { messages }, undefined);
		assert.ok(noCtx[0]?.messages);
	});

	test("provider-payload before/after: ~50k retained after compaction -> 7.5k Overleg budget", async () => {
		const messages = postCompactionPayload(9);
		// Before: what the provider receives today (memory window on, no retention).
		const beforeFake = createFakePi();
		contextMemoryWindow(beforeFake.pi, {
			env: { [ENABLE_ENV]: "1", PI_SPACE_ROLE: "overleg", [RETENTION_ENV]: "0" },
		});
		const beforeOut = (await beforeFake.emit("context", { messages }, createFakeCtx().ctx))[0].messages;
		const before = payloadComponents(beforeOut);
		// The measured shape: ~50k retained tokens, dominated by tool output + the OM summary.
		assert.ok(before.total >= 40_000 && before.total <= 60_000, `expected roughly 50k before, got ${before.total}`);
		assert.ok(before.tools > 10_000, `tool output dominates: ${before.tools}`);
		assert.ok(before.summary > 4_000, `OM summary is the second component: ${before.summary}`);
		assert.ok(before.lines === 0 && before.status === 0, "nothing distilled or status before retention");
		// After: same session, same input, retention on.
		const afterFake = createFakePi();
		contextMemoryWindow(afterFake.pi, { env: { ...RETENTION_ON, PI_SPACE_ROLE: "overleg" } });
		const afterOut = (await afterFake.emit("context", { messages }, createFakeCtx().ctx))[0].messages;
		const after = payloadComponents(afterOut);
		assert.ok(after.total <= 7600, `expected <= 7.6k after (7500 budget + system), got ${after.total}`);
		assert.ok(after.summary <= 1500, `summary ${after.summary}`);
		assert.ok(after.tools <= 1500, `tools ${after.tools}`);
		assert.ok(after.recent <= 2000, `recent ${after.recent}`);
		assert.ok(after.lines <= 1500, `lines ${after.lines}`);
		assert.ok(after.status <= 1000, `status ${after.status}`);
		assert.ok(after.total * 5 < before.total, `${before.total} -> ${after.total} is at least a 5x cut`);
		assert.equal(afterOut[0], messages[0], "system prompt untouched");
		assert.equal(afterOut.filter((m: any) => m.role === "user" && messageText(m).includes("turn 8:")).length, 1, "newest user turn kept once");
	});
});

describe("compaction retention: Mark's 15:25:11 baseline (summary 75,741 chars, tail 47,581 chars)", () => {
	/** A stored OM summary of exactly 75,741 chars with an agreement and an open task inside. */
	function baselineSummary() {
		const head = renderOm(
			"- started the retention work\n- read context-memory-window.ts",
			["- `.memory/s1/retention.md` — active task notes (updated 2026-01-02)"],
			[
				"2026-01-02T00:00:01  route first: jev route said remote",
				"2026-01-02T00:00:02  Agreement: keep the same session and worker after compaction",
				"2026-01-02T00:00:03  Open task: run `bin/preflight --slug compaction-retention --cwd /home/mark/.pi`",
			],
		);
		return head + "\n" + "-".repeat(75_741 - head.length - 1);
	}

	/** A retained tail of exactly 47,581 chars: the same agreement/open task repeated chronologically. */
	function baselineTail() {
		const agreement =
			"Agreement: keep the same session and worker after compaction. Open task: run `bin/preflight --slug compaction-retention --cwd /home/mark/.pi`";
		const tail: any[] = [
			{ role: "user", content: "Mission: shorten the retained tail after compaction without losing agreements or open work." },
			{ role: "assistant", content: [{ type: "text", text: agreement }, { type: "toolCall", id: "call_1", name: "read", arguments: { path: "agent/extensions/context-memory-window.ts" } }] },
		];
		const prefix = "agent/extensions/context-memory-window.ts:1: ";
		const overhead = messageText(tail[0]).length + messageText(tail[1]).length;
		const toolText = prefix + "l".repeat(47_581 - overhead - prefix.length);
		tail.push({ role: "toolResult", toolCallId: "call_1", toolName: "read", isError: false, content: [{ type: "text", text: toolText }] });
		return tail;
	}

	test("summary and tail are measured separately, before and after, on the real payload", async () => {
		const summary = baselineSummary();
		assert.equal(summary.length, 75_741);
		const tail = baselineTail();
		const tailChars = tail.reduce((n: number, m: any) => n + messageText(m).length, 0);
		assert.equal(tailChars, 47_581, "tail fixture is the measured 47,581 chars");
		const messages = [
			{ role: "system", content: "You are pi, a coding agent.", timestamp: 1 },
			summaryMessage(summary),
			...tail,
		];
		// Before: stored summary + retained tail as they are (no compaction extension on).
		const raw = payloadComponents(messages);
		assert.equal(raw.summary, Math.ceil(75_741 / 4), "model-facing summary before: 18,935 est. tokens");
		const tailBefore = raw.tools + raw.recent;
		assert.equal(tailBefore, Math.ceil(47_581 / 4), "model-facing tail before: 12,021 est. tokens");
		// After: same session, same input, retention on for Overleg.
		const fake = createFakePi();
		contextMemoryWindow(fake.pi, { env: { ...RETENTION_ON, PI_SPACE_ROLE: "overleg" } });
		const out = (await fake.emit("context", { messages }, createFakeCtx().ctx))[0].messages;
		const after = payloadComponents(out);
		assert.ok(after.summary <= 1500, `model-facing summary after ${after.summary} est. tokens`);
		const tailAfter = after.tools + after.recent + after.lines + after.status;
		assert.ok(tailAfter <= 6000, `model-facing tail after ${tailAfter} est. tokens`);
		assert.ok(after.total <= 7600, `total ${after.total}`);
		assert.ok(after.total * 4 < raw.total, `${raw.total} -> ${after.total}`);
		// The agreement and the open task still reach the model (from the summary, not repeated).
		const text = out.map(messageText).join("\n");
		assert.ok(text.includes("Agreement: keep the same session and worker after compaction"));
		assert.ok(text.includes("Open task: run `bin/preflight --slug compaction-retention --cwd /home/mark/.pi`"));
		assert.equal(retainTail(messages, readRetentionOptions({ [RETENTION_ENV]: "1", PI_SPACE_ROLE: "overleg" })).verification.ok, true);
	});

	test("duplicate chronology between the OM summary and the current turn is dropped from the model-facing summary", async () => {
		const decision = "Decision: keep the same session and worker after compaction";
		const filler = Array.from({ length: 12 }, (_, i) => `2026-01-01T00:00:${String(i).padStart(2, "0")}  ${"history ".repeat(120)}`);
		const summary = renderOm("- started", [], [decision, ...filler]);
		assert.ok(summary.length > 6000, "the summary is over the Overleg OM component budget");
		const messages = [
			{ role: "system", content: "prompt" },
			summaryMessage(summary),
			{ role: "user", content: `${decision}\nOpen task: run \`bin/preflight --slug compaction-retention --cwd /home/mark/.pi\`` },
			{ role: "assistant", content: "acknowledged" },
		];
		const fake = createFakePi();
		contextMemoryWindow(fake.pi, { env: { ...RETENTION_ON, PI_SPACE_ROLE: "overleg" } });
		const out = (await fake.emit("context", { messages }, createFakeCtx().ctx))[0].messages;
		const summaryAfter = messageText(out.find((m: any) => m.role === "compactionSummary"));
		assert.ok(summaryAfter.startsWith("[pi context-memory-window] bounded OM summary"));
		assert.equal(summaryAfter.includes(decision), false, "the current turn already carries this line");
		const all = out.map(messageText).join("\n");
		assert.equal(all.split(decision).length - 1, 1, "the decision reaches the model exactly once");
		assert.ok(all.includes("Open task: run `bin/preflight --slug compaction-retention --cwd /home/mark/.pi`"));
	});

	test("duplicate chronology is removed: state lines the OM summary already carries are not repeated", () => {
		const messages = [
			{ role: "system", content: "prompt" },
			summaryMessage(baselineSummary()),
			...baselineTail(),
		];
		const result = retainTail(messages, readRetentionOptions({ [RETENTION_ENV]: "1", PI_SPACE_ROLE: "overleg" }));
		assert.equal(result.changed, true);
		assert.equal(result.verification.ok, true);
		const state = result.messages.find((m) => messageText(m).startsWith(`${RETENTION_MARKER_PREFIX} retained state`));
		const stateText = state === undefined ? "" : messageText(state);
		// The agreement and open task live in the summary prefix; the distilled state does not repeat them.
		assert.equal(stateText.includes("Agreement: keep the same session and worker after compaction"), false);
		assert.equal(stateText.includes("Open task: run `bin/preflight"), false);
		// The summary itself is still in the payload, once.
		assert.equal(result.messages.filter((m) => m.role === "compactionSummary").length, 1);
		// The paths and commands the summary already names are not repeated in the state footer.
		assert.equal(stateText.includes("agent/extensions/context-memory-window.ts"), false);
		assert.equal(stateText.includes("Commands:"), false);
		// The dropped older turn's chronology is the only new state line, and it appears once.
		const all = result.messages.map(messageText).join("\n");
		assert.equal(all.split("Mission: shorten the retained tail").length - 1, 1);
	});
});

describe("tool-text clipping and messageText details", () => {
	test("kept tool results are head-clipped with a marker naming the path, without a path when there is none", () => {
		const withPath = [
			{ role: "system", content: "prompt" },
			summaryMessage(smallSummary()),
			{ role: "user", content: "read it" },
			{ role: "assistant", content: [{ type: "toolCall", id: "t1", name: "read", arguments: {} }] },
			{ role: "toolResult", toolCallId: "t1", toolName: "read", isError: false, content: [{ type: "text", text: `agent/extensions/lib/context-limits.ts:1: ${"a".repeat(4000)}` }] },
		];
		const r1 = retainTail(withPath, readRetentionOptions({ [RETENTION_ENV]: "1", PI_SPACE_ROLE: "overleg" }));
		const t1 = messageText(r1.messages.find((m) => m.toolCallId === "t1")!);
		assert.ok(t1.length <= 1500, `got ${t1.length}`);
		assert.ok(t1.startsWith("agent/extensions/lib/context-limits.ts:1: aaaa"), "keeps the head of the original");
		assert.ok(t1.includes("[clipped by context-retention: original=4042 chars"));
		assert.ok(t1.includes(" path=agent/extensions/lib/context-limits.ts;"));
		assert.ok(t1.includes("read with offset/limit or context_retrieval"));
		const withoutPath = [
			withPath[0],
			withPath[1],
			withPath[2],
			withPath[3],
			{ role: "toolResult", toolCallId: "t1", toolName: "read", isError: false, content: [{ type: "text", text: "b".repeat(4000) }] },
		];
		const r2 = retainTail(withoutPath, readRetentionOptions({ [RETENTION_ENV]: "1", PI_SPACE_ROLE: "overleg" }));
		const t2 = messageText(r2.messages.find((m) => m.toolCallId === "t1")!);
		assert.ok(t2.length <= 1500);
		assert.ok(t2.includes("original=4000 chars;"));
		assert.equal(t2.includes(" path="), false, "no path= when the result names no path");
	});

	test("a cap smaller than the clipping marker never produces an over-long string", () => {
		const messages = [
			{ role: "system", content: "prompt" },
			summaryMessage(smallSummary()),
			{ role: "user", content: "read it" },
			{ role: "assistant", content: [{ type: "toolCall", id: "t1", name: "read", arguments: {} }] },
			{ role: "toolResult", toolCallId: "t1", toolName: "read", isError: false, content: [{ type: "text", text: "z".repeat(2000) }] },
		];
		const options = { ...readRetentionOptions({ [RETENTION_ENV]: "1", PI_SPACE_ROLE: "overleg" }), toolChars: 100 };
		const result = retainTail(messages, options);
		const kept = messageText(result.messages.find((m) => m.toolCallId === "t1")!);
		assert.equal(kept.length, 100, "the cap holds even below the marker length");
	});

	test("messageText covers strings, text/thinking/toolCall blocks and legacy toolCalls", () => {
		assert.equal(messageText({ role: "user", content: "plain" }), "plain");
		assert.equal(messageText({ role: "compactionSummary", summary: "sum" }), "sum");
		const assistant = {
			role: "assistant",
			content: [
				{ type: "text", text: "say" },
				{ type: "thinking", thinking: "think" },
				{ type: "toolCall", name: "bash", arguments: { command: "ls" } },
			],
		};
		const text = messageText(assistant);
		assert.ok(text.includes("say"));
		assert.ok(text.includes("think"));
		assert.ok(text.includes("bash"));
		assert.ok(text.includes('{"command":"ls"}'));
		const noName = messageText({ role: "assistant", content: [{ type: "toolCall", arguments: { a: 1 } }] });
		assert.equal(noName.includes("undefined"), false);
		assert.ok(noName.includes('{"a":1}'));
		assert.ok(messageText({ role: "assistant", content: [], toolCalls: [{ id: "call_1" }] }).includes('"call_1"'));
		assert.equal(messageText({ role: "assistant", content: [{ type: "toolCall", name: "read" }] }), "read");
	});
});

const toolContextBudget = (await import("../tool-context-budget.ts")).default;

describe("worker ladder (approved 32/48/64/80k) and the long uninterrupted tool chain", () => {

	/** A pre-compaction payload of roughly `totalChars` of tool output across `turns` tool calls. */
	function chainPayload(turns: number, perResultChars = 32_000) {
		const messages: any[] = [
			{ role: "system", content: "You are pi, a coding agent." },
			{ role: "user", content: "Mission: finish the retention change without losing work; Agreement: never merge without a yes; Do: run `bin/test-changed --base main`." },
		];
		for (let i = 0; i < turns; i += 1) {
			messages.push({
				role: "assistant",
				content: [
					{ type: "text", text: `step ${i}: working on agent/extensions/lib/context-limits.ts` },
					{ type: "toolCall", id: `call_${i}`, name: "read", arguments: { path: "agent/extensions/lib/context-limits.ts" } },
				],
			});
			messages.push({
				role: "toolResult",
				toolCallId: `call_${i}`,
				toolName: "read",
				isError: false,
				content: [{ type: "text", text: `agent/extensions/lib/context-limits.ts:${i}: ${"code ".repeat(perResultChars / 5)}` }],
			});
		}
		return messages;
	}

	const workerOptions = () => readRetentionOptions({ AGENT_SLUG: "chain-worker" });

	test("the level follows the worker ladder: replace-tools 32-48k, compact 48-64k, pause at 64k, block from 80k", () => {
		const cases: [number, string][] = [
			[2, "normal"],
			[5, "replace-tools"],
			[7, "compact"],
			[9, "pause"],
			[11, "block"],
		];
		for (const [turns, expected] of cases) {
			const messages = chainPayload(turns);
			const tokens = payloadTokens(messages);
			const expectedTokens = (turns * 32_100) / 4;
			assert.ok(Math.abs(tokens - expectedTokens) < 2000, `${turns} turns: ${tokens} vs ~${expectedTokens}`);
			const result = retainTail(messages, workerOptions());
			assert.equal(result.role, "worker");
			assert.equal(result.level, expected, `${turns} turns at ${tokens} est. tokens`);
		}
	});

	test("replace-tools keeps every turn and stubs only the old tool results", () => {
		const messages = chainPayload(5);
		const result = retainTail(messages, workerOptions());
		assert.equal(result.level, "replace-tools");
		assert.equal(result.droppedUnits, 0);
		assert.ok(result.stubbedToolResults > 0);
		assert.ok(result.verification.ok);
		assert.equal(result.blocked, false);
		assert.ok(result.tokensAfter <= 48_000);
		const status = messageText(result.messages[result.messages.length - 1]);
		assert.ok(status.startsWith(`${RETENTION_MARKER_PREFIX} status: level=replace-tools role=worker session=same`));
		assert.ok(status.includes("ladder 32000/48000/64000"));
	});

	test("at 48-64k the tail is compacted (old turns distilled, mission/agreement/path/command kept)", () => {
		const messages = chainPayload(7);
		const result = retainTail(messages, workerOptions());
		assert.equal(result.level, "compact");
		assert.ok(result.droppedUnits > 0);
		assert.ok(result.verification.ok);
		assert.equal(result.blocked, false);
		assert.ok(result.tokensAfter <= 12_500 + 100, `after ${result.tokensAfter}`);
		assert.ok(result.after.recent <= 3500 && result.after.tools <= 2500 && result.after.lines <= 2500 && result.after.status <= 1500);
		const all = result.messages.map(messageText).join("\n");
		assert.ok(all.includes("Mission: finish the retention change without losing work"));
		assert.ok(all.includes("Agreement: never merge without a yes"));
		assert.ok(all.includes("Do: run `bin/test-changed --base main`"));
		assert.equal(result.messages.filter((m) => m.role === "toolResult" && !messageText(m).startsWith(RETENTION_MARKER_PREFIX)).length <= 2, true);
	});

	test("at 64k it pauses, compacts to 10-15k and says it auto-resumes in the same session", () => {
		const messages = chainPayload(9);
		const result = retainTail(messages, workerOptions());
		assert.equal(result.level, "pause");
		assert.equal(result.blocked, false, "after compaction to 10-15k the call may proceed: no abort, no work loss");
		assert.ok(result.tokensAfter >= 1000 && result.tokensAfter <= 12_500 + 100, `after ${result.tokensAfter}`);
		const status = messageText(result.messages[result.messages.length - 1]);
		assert.ok(status.includes("PAUSED/COMPACTED:"));
		assert.ok(status.includes("resumes automatically in this same session"));
		assert.ok(status.includes("no abort, no work lost"));
		assert.ok(status.includes("no cloud fallback"));
		assert.equal(status.includes("BLOCKED/DEFERRED"), false);
	});

	test("from 80k, a payload that cannot be reduced is blocked/deferred with a named reason", () => {
		const tail: any[] = [];
		for (let i = 0; i < 400; i += 1) {
			tail.push({ role: "assistant", content: `Agreement ${i}: must never drop agreement ${i} ${"z".repeat(700)}` });
			tail.push({ role: "user", content: `continue step ${i} on agent/extensions/lib/context-limits.ts` });
		}
		const messages = [{ role: "system", content: "prompt" }, ...tail];
		assert.ok(payloadTokens(messages) >= 80_000, `fixture ${payloadTokens(messages)} est. tokens`);
		const result = retainTail(messages, workerOptions());
		assert.equal(result.level, "block");
		assert.equal(result.verification.ok, false);
		assert.equal(result.changed, false, "fail open: never drop agreements");
		assert.equal(result.blocked, true);
		assert.match(result.reason ?? "", /would drop \d+ retained state item\(s\)/);
	});

	test("live om-stall t3mz shape: thinking prose with never/agreement/approved no longer blocks a ~145k worker compaction", () => {
		const prose = [
			'Wait, the injected instruction says "never wait for it" (t35q) ... and the earlier agreement still stands',
			"Let me gather the key evidence before I decide whether the approved plan is still valid ...",
			"I need to reconstruct the final deliverable and check whether never pushing to main is required ...",
		];
		const tail: any[] = [
			{ role: "user", content: "Mission: fix the retention classification\nSpec: /home/mark/.pi/state/spaces/harness/specs/context-retention-fix.spawn.md\nAcceptance criteria: bin/test-changed exits 0" },
		];
		for (let i = 0; i < 34; i += 1) {
			tail.push({ role: "assistant", content: `${prose[i % prose.length]}\n${"old research detail ".repeat(800)}` });
			tail.push({ role: "user", content: `continue step ${i}` });
		}
		tail.push({ role: "assistant", content: "Agreement: keep the same session after compaction" });
		tail.push({ role: "user", content: "Do: run `bin/test-changed --base main`" });
		tail.push({ role: "assistant", content: "ack" });
		const messages = [{ role: "system", content: "prompt" }, summaryMessage("S"), ...tail];
		const tokensBefore = payloadTokens(messages);
		assert.ok(tokensBefore >= 130_000, `fixture ${tokensBefore} est. tokens`);
		const result = retainTail(messages, readRetentionOptions({ [RETENTION_ENV]: "1", AGENT_SLUG: "om-stall" }));
		assert.equal(result.verification.ok, true, JSON.stringify(result.verification.missing));
		assert.equal(result.changed, true, "the tail is shortened instead of left unchanged");
		assert.equal(result.blocked, false, "the ~145k payload shrinks below the 80k worker ceiling");
		assert.ok(result.tokensAfter <= 11_000 + 200, `after ${result.tokensAfter} est. tokens`);
		const text = result.messages.map(messageText).join("\n");
		assert.ok(text.includes("Agreement: keep the same session after compaction"), "the real agreement survives");
		assert.ok(text.includes("Acceptance criteria: bin/test-changed exits 0"), "the acceptance criterion survives");
		assert.equal(text.includes("injected instruction"), false, "thinking prose is not retained state");
	});

	test("a long uninterrupted tool chain stays bounded through the real context hooks (no compaction, no agent_settled)", async () => {
		const fake = createFakePi();
		toolContextBudget(fake.pi);
		contextMemoryWindow(fake.pi, { env: { ...RETENTION_ON, AGENT_SLUG: "chain-worker" } });
		const saved = { ...process.env };
		Object.assign(process.env, { PI_TOOL_CONTEXT_BUDGET: "1", AGENT_SLUG: "chain-worker" });
		delete process.env.PI_CONTEXT_ROLE;
		delete process.env.PI_SPACE_ROLE;
		try {
			const session: any[] = [
				{ role: "system", content: "You are pi, a coding agent." },
				{ role: "user", content: "Mission: keep the same session; Hard rule: never merge without a yes; Do: run `bin/preflight --slug compaction-retention --cwd /home/mark/.pi`." },
			];
			let peak = 0;
			const seen: number[] = [];
			for (let turn = 0; turn < 80; turn += 1) {
				session.push({
					role: "assistant",
					content: [
						{ type: "text", text: `step ${turn}` },
						{ type: "toolCall", id: `call_${turn}`, name: "read", arguments: { path: "agent/extensions/lib/context-limits.ts" } },
					],
				});
				// A source read of 9,000 chars each turn: the worker cap is 6,000 per result.
				session.push({
					role: "toolResult",
					toolCallId: `call_${turn}`,
					toolName: "read",
					isError: false,
					content: [{ type: "text", text: `agent/extensions/lib/context-limits.ts:${turn}: ${"c".repeat(9000)}` }],
				});
				// Every turn's model call: the two hooks run on the whole session, like Pi does.
				let payload = session;
				for (const handler of ["context"]) {
					for (const result of await fake.emit(handler, { messages: payload }, createFakeCtx().ctx)) {
						if (result?.messages) payload = result.messages;
					}
				}
				const tokens = payloadTokens(payload);
				peak = Math.max(peak, tokens);
				seen.push(tokens);
				// Never a payload at or above the 80k no-call line.
				assert.ok(tokens < 80_000, `turn ${turn}: ${tokens} est. tokens is at or above the 80k worker line`);
				// No single tool result is bigger than the worker source cap (6,000 chars).
				for (const msg of payload) {
					if (msg?.role !== "toolResult") continue;
					assert.ok(messageText(msg).length <= 6000, `turn ${turn}: tool result ${messageText(msg).length} chars`);
				}
				if (turn === 79) {
					const all = payload.map(messageText).join("\n");
					assert.ok(all.includes("Mission: keep the same session"), "task survives the chain");
					assert.ok(all.includes("never merge without a yes"), "agreement survives the chain");
					assert.ok(all.includes("bin/preflight --slug compaction-retention"), "command survives the chain");
					assert.ok(tokens <= 12_500 + 200, `final payload ${tokens} est. tokens`);
					const status = messageText(payload[payload.length - 1]);
					assert.ok(status.startsWith(`${RETENTION_MARKER_PREFIX} status:`));
				}
			}
			// The chain grew and was cut back: the payload is not monotonic in token growth.
			assert.ok(Math.min(...seen) < 40_000, "the chain was reduced along the way");
		} finally {
			for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
			Object.assign(process.env, saved);
		}
	});
});

describe("compaction retention wiring: dedupe guards and warnings", () => {
	const RETENTION_ON = { PI_CONTEXT_RETENTION: "1", PI_SPACE_ROLE: "overleg" };

	test("dedupe keeps unique and empty-key lines and skips a null section", async () => {
		const decision = "Decision: keep the same session and worker after compaction";
		const unique = `2026-01-01T00:00:50  unique observation ${"u".repeat(60)}`;
		const emptyKey = "2026-01-01T00:00:51  ";
		const filler = Array.from({ length: 12 }, (_, i) => `2026-01-01T00:00:${String(i).padStart(2, "0")}  ${"history ".repeat(120)}`);
		const mapFiller = Array.from({ length: 8 }, (_, i) => `- \`.memory/abc${i}/notes.md\` — topic ${i} ${"m".repeat(300)}`);
		const summary = renderOm("", mapFiller, [...filler, unique, emptyKey, decision]);
		assert.ok(summary.length > 6000);
		const messages = [
			{ role: "system", content: "prompt" },
			summaryMessage(summary),
			{ role: "user", content: `${decision}\ncontinue` },
			{ role: "assistant", content: "acknowledged" },
		];
		const fake = createFakePi();
		contextMemoryWindow(fake.pi, { env: RETENTION_ON });
		const out = (await fake.emit("context", { messages }, createFakeCtx().ctx))[0].messages;
		const summaryAfter = messageText(out.find((m: any) => m.role === "compactionSummary"));
		assert.ok(summaryAfter.startsWith(MARKER_PREFIX));
		assert.equal(summaryAfter.includes(decision), false, "the duplicated decision is dropped");
		assert.ok(summaryAfter.includes("unique observation"), "a unique observation survives");
		assert.ok(summaryAfter.includes("2026-01-01T00:00:51"), "a line that stateHead reduces to empty survives");
	});

	test("with retention off a synthetic state message is left in place", async () => {
		const fake = createFakePi();
		contextMemoryWindow(fake.pi, { env: { PI_CONTEXT_RETENTION: "0", PI_SPACE_ROLE: "overleg" } });
		const state = { role: "user", content: `${RETENTION_MARKER_PREFIX} retained state: old pass` };
		const messages = [{ role: "system", content: "prompt" }, summaryMessage("S"), state, { role: "user", content: "task" }];
		const out = await fake.emit("context", { messages }, createFakeCtx().ctx);
		assert.equal(out[0], undefined, "nothing changed");
		assert.equal(state.content.includes("retained state"), true);
	});

	test("a successful compaction emits no warning", async () => {
		const decision = "Decision: keep the same session and worker after compaction";
		const filler = Array.from({ length: 12 }, (_, i) => `2026-01-01T00:00:${String(i).padStart(2, "0")}  ${"history ".repeat(120)}`);
		const summary = renderOm("- started", [], [decision, ...filler]);
		const messages = [{ role: "system", content: "prompt" }, summaryMessage(summary), { role: "user", content: "task" }, { role: "assistant", content: "ack" }];
		const fake = createFakePi();
		contextMemoryWindow(fake.pi, { env: RETENTION_ON });
		const ctx = createFakeCtx();
		await fake.emit("context", { messages }, ctx.ctx);
		assert.equal(ctx.notices.length, 0);
	});

	test("a fail-open retention warns once with the exact reason", async () => {
		const prev = { role: "user", content: `${RETENTION_MARKER_PREFIX} retained state: distilled from 0 dropped message(s) of this same session; full text stays in the session history (fetch on demand with read offset/limit or context_retrieval).\n- ${"Z".repeat(5780)}` };
		const filler = Array.from({ length: 12 }, (_, i) => ({ role: "assistant", content: `filler ${String(i).padStart(2, "0")} ` + "f".repeat(987) }));
		const messages = [
			{ role: "system", content: "prompt" },
			summaryMessage("S"),
			prev,
			{ role: "assistant", content: "Mission: keep the required thing" },
			{ role: "assistant", content: "Hard rule: never drop the state" },
			...filler,
			{ role: "user", content: "Do: end" },
			{ role: "assistant", content: "ack" },
		];
		const fake = createFakePi();
		contextMemoryWindow(fake.pi, { env: RETENTION_ON });
		const ctx = createFakeCtx();
		await fake.emit("context", { messages }, ctx.ctx);
		const reason = "context-retention would drop 2 retained state item(s): intent: Mission: keep the required thing; constraints: Hard rule: never drop the state";
		assert.equal(ctx.notices.length, 1, JSON.stringify(ctx.notices));
		assert.equal(ctx.notices[0].level, "warning");
		assert.equal(ctx.notices[0].message, `${RETENTION_MARKER_PREFIX} left the retained tail unchanged: ${reason}`);
	});

	test("a payload still over the worker ceiling warns blocked/deferred with the measured reason", async () => {
		const messages = [
			{ role: "system", content: "s".repeat(400000) },
			summaryMessage("S"),
			{ role: "user", content: "Mission: keep x" },
		];
		const fake = createFakePi();
		contextMemoryWindow(fake.pi, { env: { PI_CONTEXT_RETENTION: "1", AGENT_SLUG: "w" } });
		const ctx = createFakeCtx();
		const out = await fake.emit("context", { messages }, ctx.ctx);
		assert.ok(Array.isArray(out[0]?.messages));
		assert.equal(ctx.notices.length, 1, JSON.stringify(ctx.notices));
		assert.match(ctx.notices[0].message, /^\[pi context-retention\] blocked\/deferred: payload is still \d+ est\. tokens >= 80000 after retention$/);
	});
});

describe("modelFacingMessages (shared by the context hook and the budget gate)", () => {
	const longPlainSummary = () =>
		renderOm(
			"2026-01-01T00:00:01  journey line about the budget work",
			["- `.memory/abc123/topic.md` — plain topic line"],
			Array.from(
				{ length: 220 },
				(_, i) => `2026-01-01T00:${String(i % 60).padStart(2, "0")}:00  plain observation item ${i} about routine progress`,
			),
		);

	test("bounds the OM summary and retains the Overleg tail, pure copy, role from overleg.jsonl", () => {
		const summary = longPlainSummary();
		const tool = { role: "toolResult", toolName: "bash", content: [{ type: "text", text: "t".repeat(30_000) }] };
		const user = { role: "user", content: "Mission: keep the gate honest" };
		const messages = [{ role: "compactionSummary", summary, tokensBefore: 5, timestamp: 1 }, tool, user];
		const result = modelFacingMessages(messages, {}, "/sessions/--proj--/overleg.jsonl");
		assert.equal(result.changed, true);
		const keptSummary = (result.messages[0] as any).summary as string;
		assert.ok(keptSummary.length < summary.length, "the summary is bounded");
		assert.notEqual(keptSummary, summary);
		assert.equal(messages[0].summary, summary, "the original summary is untouched");
		assert.equal(tool.content[0].text.length, 30_000, "the stored tool result is untouched");
		assert.equal(result.bound.changed, true);
		assert.ok(result.retained);
		assert.equal(result.retained!.role, "overleg");
		const text = result.messages.map((m: any) => JSON.stringify(m.content ?? "")).join("");
		assert.ok(text.length < 30_000, "the model-facing tool result is clipped to the Overleg cap");
	});

	test("the env role wins over the session file, and a small unchanged transcript returns as-is", () => {
		const summary = longPlainSummary();
		const messages = [{ role: "compactionSummary", summary, tokensBefore: 5, timestamp: 1 }];
		const boss = modelFacingMessages(messages, { PI_CONTEXT_ROLE: "boss" }, "/sessions/--proj--/overleg.jsonl");
		assert.equal(boss.retained!.role, "boss");
		const small = [{ role: "user", content: "hi" }];
		const unchanged = modelFacingMessages(small, { PI_CONTEXT_RETENTION: "0" }, "/sessions/--proj--/boss.jsonl");
		assert.equal(unchanged.changed, false);
		assert.equal(unchanged.messages, small);
		assert.equal(unchanged.retained, null);
	});

	test("the context hook derives the Overleg role from the session manager file too", async () => {
		const summary = longPlainSummary();
		const messages = [{ role: "compactionSummary", summary, tokensBefore: 5, timestamp: 1 }];
		const fake = createFakePi();
		contextMemoryWindow(fake.pi, { env: {} });
		const ctx = createFakeCtx({ sessionManager: { getSessionFile: () => "/sessions/--proj--/overleg.jsonl" } });
		const out = await fake.emit("context", { messages }, ctx.ctx);
		const bounded = out[0].messages[0].summary as string;
		assert.ok(bounded.length < summary.length);
		assert.equal(messages[0].summary, summary);
	});

	test("a throwing session file lookup is treated as no session file (env only, unchanged transcript)", async () => {
		const fake = createFakePi();
		contextMemoryWindow(fake.pi, { env: {} });
		const ctx = createFakeCtx({
			sessionManager: {
				getSessionFile: () => {
					throw new Error("boom");
				},
			},
		});
		const messages = [{ role: "user", content: "hi" }];
		const out = await fake.emit("context", { messages }, ctx.ctx);
		assert.deepEqual(out, [undefined]);
	});

	test("a non-array transcript becomes an empty list, never a Stryker sentinel", () => {
		const result = modelFacingMessages(undefined as any, {}, "/sessions/--proj--/boss.jsonl");
		assert.deepEqual(result.messages, []);
		assert.equal(result.changed, false);
		assert.equal(result.retained, null);
	});
});
