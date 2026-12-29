#!/usr/bin/env node
// Offline synthetic progress/stagnation controls for kalibratie-c.
//
// Read-only diagnostic under scripts/diagnostics/ (not CI-discovered). It does NOT import or
// change production code, calls no provider, reads no session/log/transcript, and prints no raw
// private content. It runs deterministic synthetic traces through a small reference policy so
// the proposed loop-brake / bounded-reorientation / stop rules can be checked before any P1
// implementation, and it accepts ONLY aggregated measurements from workstream A (interface
// `kalibratie-a-aggregate/v1` below). While A has not delivered that document the calibration
// section prints ONBEKEND and names the interface; it never scans raw logs itself.
//
// Run from the repo root:
//   node scripts/diagnostics/kalibratie-c-voortgang.mjs
//   node scripts/diagnostics/kalibratie-c-voortgang.mjs --aggregate /path/to/aggregate.json
//
// Status labels: FEIT = measured in this synthetic run; SCHATTING = proposal/threshold or
// synthetic projection, not measured from real sessions; ONBEKEND = no data yet.

import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";

export const AGGREGATE_SCHEMA = "kalibratie-a-aggregate/v1";

// Reference policy under test. These numbers are a proposal (SCHATTING), not production values.
export const POLICY = Object.freeze({
	repeatLimit: 3,
	reorientationLimit: 8,
	descriptorChars: 120,
	snippetChars: 100,
});

export const PROGRESS_KINDS = Object.freeze([
	"cause-reproduced",
	"hypothesis-excluded",
	"change-made",
	"test-fixed",
	"blocker-established",
]);

function canonicalJson(value) {
	if (value === null) return "null";
	const kind = typeof value;
	if (kind === "number" || kind === "boolean" || kind === "string") return JSON.stringify(value);
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
	if (kind === "object") {
		const rec = value;
		return `{${Object.keys(rec)
			.sort()
			.map((k) => `${JSON.stringify(k)}:${canonicalJson(rec[k])}`)
			.join(",")}}`;
	}
	return String(value);
}

function hash(text) {
	return createHash("sha256").update(String(text)).digest("hex").slice(0, 12);
}

function clip(text, max) {
	const s = String(text ?? "").replace(/\s+/g, " ").trim();
	return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}

export function checkKey(toolName, input) {
	return hash(`${String(toolName ?? "").trim()}\n${canonicalJson(input ?? null)}`);
}

export function checkDescriptor(toolName, input, maxChars = POLICY.descriptorChars) {
	const name = String(toolName ?? "").trim() || "tool";
	const rec = input && typeof input === "object" ? input : {};
	const command = typeof rec.command === "string" ? rec.command.trim() : "";
	const path = typeof rec.path === "string" ? rec.path.trim() : "";
	const text = command ? `${name}: ${command}` : path ? `${name}: ${path}` : `${name}: ${canonicalJson(input ?? null)}`;
	return clip(text, maxChars);
}

export function newState() {
	return { repeats: new Map(), noProgress: 0, stopped: null, executed: 0, blocked: 0 };
}

function expandChecks(event) {
	if (event.via !== "codemode" || !Array.isArray(event.nested) || event.nested.length === 0) return [event];
	return event.nested.map((child) => ({
		type: "check",
		toolName: child.toolName,
		input: child.input,
		resultText: child.resultText,
		isError: child.isError,
		via: "codemode",
	}));
}

/** Decide whether the next event may run. A stopped trace never executes another event. */
export function decide(state, event, policy = POLICY) {
	if (state.stopped) return { allow: false, reason: state.stopped.message };
	if (event.type !== "check") return { allow: true };
	const checks = expandChecks(event);
	for (const chk of checks) {
		const key = checkKey(chk.toolName, chk.input);
		const record = state.repeats.get(key);
		const descriptor = checkDescriptor(chk.toolName, chk.input, policy.descriptorChars);
		if (record && record.count >= policy.repeatLimit) {
			return {
				allow: false,
				reason:
					`loop-brake: repeated check ${descriptor} returned identical output ${record.count}× with no progress: ` +
					`"${record.snippet}". Stopped, not retried automatically; change the input, fix the cause first, ` +
					"or report a concrete blocker.",
			};
		}
	}
	if (state.noProgress >= policy.reorientationLimit) {
		return {
			allow: false,
			reason:
				`loop-brake: ${policy.reorientationLimit} checks without new progress (bounded reorientation exhausted). ` +
				"Stopped, not retried automatically; record a new cause, excluded hypothesis, change, passing test, or concrete blocker.",
		};
	}
	return { allow: true };
}

/** Record a finished event; returns {allowed, progress, braked?}. */
export function record(state, event, policy = POLICY) {
	const decision = decide(state, event, policy);
	if (!decision.allow) {
		state.blocked += 1;
		state.stopped = { reason: "brake", message: decision.reason };
		return { allowed: false, reason: decision.reason };
	}
	if (event.type === "progress") {
		if (!PROGRESS_KINDS.includes(event.kind)) {
			return { allowed: false, reason: `invalid progress kind: ${String(event.kind)}` };
		}
		state.repeats.clear();
		state.noProgress = 0;
		state.executed += 1;
		return { allowed: true, progress: true };
	}
	for (const chk of expandChecks(event)) {
		const key = checkKey(chk.toolName, chk.input);
		const descriptor = checkDescriptor(chk.toolName, chk.input, policy.descriptorChars);
		const outcome = hash(
			`${key}\n${chk.isError === true ? "error" : "ok"}\n${String(chk.resultText ?? "")}`,
		);
		const snippet = clip(chk.resultText, policy.snippetChars);
		const prev = state.repeats.get(key);
		if (prev && prev.outcome === outcome) {
			prev.count += 1;
			prev.snippet = snippet;
		} else {
			state.repeats.set(key, {
				outcome,
				count: 1,
				descriptor,
				snippet,
			});
		}
		state.noProgress += 1;
	}
	state.executed += 1;
	return { allowed: true, progress: false };
}

function readEvent(path, text, extra = {}) {
	return { type: "check", toolName: "read", input: { path }, resultText: text, ...extra };
}

export function runControls() {
	const results = [];
	const control = (name, fn) => {
		try {
			const detail = fn();
			results.push({ name, pass: true, detail });
		} catch (err) {
			results.push({ name, pass: false, detail: String(err?.message ?? err) });
		}
	};
	const assert = (cond, msg) => {
		if (!cond) throw new Error(msg);
	};

	control("C01 herhaalde identieke re-read zonder voortgang remt na 3 en blokkeert de 4e", () => {
		const s = newState();
		for (let i = 0; i < 3; i++) {
			const r = record(s, readEvent("spec.md", "zelfde spec inhoud"));
			assert(r.allowed, `call ${i + 1} unexpectedly blocked: ${r.reason}`);
		}
		const fourth = record(s, readEvent("spec.md", "zelfde spec inhoud"));
		assert(!fourth.allowed, "4th identical re-read was allowed");
		assert(fourth.reason.includes("read: spec.md"), "message lacks concrete check descriptor");
		assert(fourth.reason.includes("3×"), "message lacks repeat count");
		assert(fourth.reason.includes("not retried automatically"), "message lacks no-auto-retry wording");
		assert(s.executed === 3 && s.blocked === 1, `counts ${s.executed}/${s.blocked}`);
		return "executed=3 blocked=1 reason=" + fourth.reason;
	});

	control("C02 positieve controle: 1-2 identieke re-reads worden niet onterecht geremd", () => {
		const s = newState();
		assert(record(s, readEvent("a.md", "x")).allowed, "first read blocked");
		assert(record(s, readEvent("a.md", "x")).allowed, "second identical read blocked");
		assert(s.blocked === 0, "positive control had block");
		return "executed=2 blocked=0";
	});

	control("C03 gewijzigde uitvoer op dezelfde read is geen identieke herhaling", () => {
		const s = newState();
		for (let i = 0; i < 5; i++) {
			const r = record(s, readEvent("state.log", `meting ${i}`));
			assert(r.allowed, `changed outcome ${i} blocked: ${r.reason}`);
		}
		assert(s.blocked === 0, "changed output falsely braked");
		return "executed=5 blocked=0";
	});

	control("C04 begrensde reorientatie: 8 verschillende checks zonder voortgang toegestaan, 9e stopt", () => {
		const s = newState();
		for (let i = 0; i < 8; i++) {
			const r = record(s, readEvent(`file-${i}.md`, `inhoud ${i}`));
			assert(r.allowed, `distinct check ${i + 1} blocked early: ${r.reason}`);
		}
		const ninth = record(s, readEvent("file-8.md", "inhoud 8"));
		assert(!ninth.allowed, "9th distinct no-progress check was allowed");
		assert(ninth.reason.includes("bounded reorientation"), "message lacks bounded reorientation reason");
		assert(s.executed === 8 && s.blocked === 1, `counts ${s.executed}/${s.blocked}`);
		return "executed=8 blocked=1 reason=" + ninth.reason;
	});

	control("C05 aantoonbare voortgang reset herhaling én reorientatie", () => {
		const s = newState();
		record(s, readEvent("a.md", "x"));
		record(s, readEvent("a.md", "x"));
		for (let i = 0; i < 5; i++) record(s, readEvent(`b-${i}.md`, `y${i}`));
		const progress = record(s, { type: "progress", kind: "hypothesis-excluded" });
		assert(progress.allowed && progress.progress, "progress event rejected");
		assert(s.noProgress === 0 && s.repeats.size === 0, "progress did not reset counters");
		assert(record(s, readEvent("a.md", "x")).allowed, "repeat ledger was not reset by progress");
		assert(record(s, readEvent("a.md", "x")).allowed, "restarted repeat ledger braked too early");
		assert(s.blocked === 0, "productive trace was blocked");
		return "noProgress=0 repeats=0 blocked=0";
	});

	control("C06 stopcriterium: na rem blijft dezelfde en elke volgende oproep geblokkeerd (geen auto-retry)", () => {
		const s = newState();
		for (let i = 0; i < 3; i++) record(s, readEvent("spec.md", "zelfde"));
		const first = record(s, readEvent("spec.md", "zelfde"));
		const retry1 = record(s, readEvent("spec.md", "zelfde"));
		const retry2 = record(s, readEvent("other.md", "anders"));
		assert(!first.allowed && !retry1.allowed && !retry2.allowed, "stopped trace executed a retry");
		assert(s.executed === 3 && s.blocked === 3, `counts ${s.executed}/${s.blocked}`);
		return "executed=3 blocked=3 stopped=" + s.stopped.reason;
	});

	control("C07 productieve complexe reeks (60 acties, voortgang binnen 4 checks) wordt nooit geremd", () => {
		const s = newState();
		let n = 0;
		for (let round = 0; round < 15; round++) {
			for (let j = 0; j < 4; j++) {
				const r = record(s, readEvent(`r${round}-${j}.md`, `round ${round} file ${j}`));
				assert(r.allowed, `productive round ${round} blocked: ${r.reason}`);
				n++;
			}
			const kind = PROGRESS_KINDS[round % PROGRESS_KINDS.length];
			const p = record(s, { type: "progress", kind });
			assert(p.allowed && p.progress, `progress ${kind} rejected`);
		}
		assert(s.blocked === 0 && s.executed === 75, `counts ${s.executed}/${s.blocked}`);
		return `checks=${n} progress=15 executed=${s.executed} blocked=0`;
	});

	control("C08 codemode geneste identieke read wordt eveneens geremd", () => {
		const s = newState();
		const nested = (text) => ({
			type: "check",
			via: "codemode",
			nested: [
				{ toolName: "read", input: { path: "spec.md" }, resultText: text },
				{ toolName: "read", input: { path: "spec.md" }, resultText: text },
			],
		});
		// First codemode event contains two identical nested checks; third nested occurrence
		// reaches the limit, so the next codemode call with that same nested read is blocked.
		record(s, nested("zelfde"));
		const second = record(s, nested("zelfde"));
		assert(second.allowed, `second codemode call unexpectedly blocked: ${second.reason}`);
		assert(s.blocked === 0, "codemode nested block too early");
		const third = record(s, nested("zelfde"));
		assert(!third.allowed, "third codemode call with identical nested read was allowed");
		assert(third.reason.includes("read: spec.md"), "codemode message lacks nested descriptor");
		return "nested identical repeats=4 -> third codemode call blocked";
	});

	control("C09 voortgangskind-validatie accepteert de vijf soorten en weigert onbekend", () => {
		for (const kind of PROGRESS_KINDS) {
			const s = newState();
			const r = record(s, { type: "progress", kind });
			assert(r.allowed && r.progress, `kind ${kind} rejected`);
		}
		const bad = record(newState(), { type: "progress", kind: "status-only" });
		assert(!bad.allowed, "unknown progress kind was accepted");
		return `accepted=${PROGRESS_KINDS.join(",")} rejected=status-only`;
	});

	return results;
}

/** Evaluate only the explicit aggregated interface from workstream A; never raw events/logs. */
export function evaluateAggregate(doc) {
	if (!doc || typeof doc !== "object") return { status: "ONBEKEND", reason: "geen document" };
	if (doc.schema !== AGGREGATE_SCHEMA) {
		return { status: "ONBEKEND", reason: `schema is ${String(doc.schema)}, verwacht ${AGGREGATE_SCHEMA}` };
	}
	if (!Array.isArray(doc.cases)) return { status: "ONBEKEND", reason: "cases ontbreekt" };
	const rows = doc.cases.filter(
		(c) =>
			c &&
			typeof c.id === "string" &&
			Number.isFinite(c.maxIdenticalRepeat) &&
			Number.isFinite(c.maxNoProgressStreak),
	);
	if (rows.length !== doc.cases.length) {
		return { status: "ONBEKEND", reason: "aggregate cases missen verplichte numerieke velden" };
	}
	const repeatedBrakeCases = rows.filter((c) => c.maxIdenticalRepeat >= POLICY.repeatLimit).length;
	const reorientationBrakeCases = rows.filter((c) => c.maxNoProgressStreak >= POLICY.reorientationLimit).length;
	const either = rows.filter(
		(c) =>
			c.maxIdenticalRepeat >= POLICY.repeatLimit || c.maxNoProgressStreak >= POLICY.reorientationLimit,
	).length;
	return {
		status: "FEIT",
		cases: rows.length,
		repeatBrakeCases: repeatedBrakeCases,
		reorientationBrakeCases,
		eitherBrakeCases: either,
		source: String(doc.generatedBy ?? "workstream A (niet gespecificeerd)"),
	};
}

export function emptyAggregate() {
	return {
		schema: AGGREGATE_SCHEMA,
		generatedBy: "workstream A (nog niet geleverd)",
		cases: [],
	};
}

function main(argv) {
	const idx = argv.indexOf("--aggregate");
	let doc = null;
	if (idx !== -1) {
		const file = argv[idx + 1];
		if (!file) {
			console.error("gebruik: node scripts/diagnostics/kalibratie-c-voortgang.mjs [--aggregate <aggregate.json>]");
			process.exitCode = 2;
			return;
		}
		doc = JSON.parse(readFileSync(file, "utf8"));
	}
	console.log("kalibratie-c voortgangscontroles — offline, synthetisch, geen provider/logs/sessies");
	console.log(`FEIT: dit commando raakt geen productiecode, provider, ruwe log of sessie; alleen synthetische traces.`);
	console.log(
		`SCHATTING: beleidsdrempels repeatLimit=${POLICY.repeatLimit} reorientationLimit=${POLICY.reorientationLimit} ` +
			`(voorstel; niet afgeleid van echte sessies).`,
	);
	const results = runControls();
	let failed = 0;
	for (const r of results) {
		if (!r.pass) failed++;
		console.log(`${r.pass ? "PASS" : "FAIL"} ${r.name}`);
		console.log(`  actual: ${r.detail}`);
	}
	console.log(`controles: ${results.length - failed}/${results.length} PASS, ${failed} FAIL`);
	if (doc) {
		const agg = evaluateAggregate(doc);
		console.log(`aggregate A (${AGGREGATE_SCHEMA}): ${agg.status} ${JSON.stringify(agg)}`);
	} else {
		console.log(
			`aggregate A (${AGGREGATE_SCHEMA}): ONBEKEND — werkstroom A heeft nog geen geaggregeerd document ` +
				"geleverd; interface verwacht {schema, generatedBy, cases:[{id,maxIdenticalRepeat,maxNoProgressStreak,...}]}. " +
				"Geen tweede logscan uitgevoerd.",
		);
	}
	console.log("scheiding: FEIT = hier gemeten synthetische controle; SCHATTING = voorgestelde drempel; ONBEKEND = echte sessie-incidentie/afstelling zonder A-data.");
	if (failed > 0) process.exitCode = 1;
}

if (import.meta.url === `file://${process.argv[1]}`) {
	main(process.argv.slice(2));
}
