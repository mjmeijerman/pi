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
// Aggregate interface `kalibratie-a-aggregate/v1` (aggregated counts only, no raw events):
//   {
//     schema: "kalibratie-a-aggregate/v1",
//     generatedBy: "<safe source label: /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/>",
//     cases: [{
//       id: "<case id>",
//       maxIdenticalRepeat: <int >= 0>,        // max identical repeat count seen in this case
//       maxNoProgressStreak: <int >= 0>,       // max checks without progress seen in this case
//       blockedRepeatAttempts?: <int >= 0>,    // explicitly observed next attempts blocked
//       blockedReorientationAttempts?: <int>=0 // explicitly observed next attempts blocked
//     }]
//   }
// Reaching the limit (>=3 or >=8) is only threshold range; a proven block requires an explicit
// blocked next-attempt count AND the matching threshold must be reached (otherwise ONBEKEND).
// Missing, empty or invalid input/source metadata is ONBEKEND; generatedBy is never printed raw.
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

/** Plan the next event against a provisional state; nested codemode checks are sequential and atomic. */
function plan(state, event, policy = POLICY) {
	if (state.stopped) return { allow: false, reason: state.stopped.message };
	if (event.type === "progress") {
		if (!PROGRESS_KINDS.includes(event.kind)) {
			return { allow: false, invalid: true, reason: "invalid progress kind" };
		}
		return { allow: true, progress: true };
	}
	if (event.type !== "check") return { allow: true, progress: false };

	const checks = expandChecks(event);
	const repeats = new Map();
	for (const [key, value] of state.repeats) repeats.set(key, { ...value });
	let noProgress = state.noProgress;

	for (let batchIndex = 0; batchIndex < checks.length; batchIndex++) {
		const chk = checks[batchIndex];
		const key = checkKey(chk.toolName, chk.input);
		const prior = repeats.get(key);
		const descriptor = checkDescriptor(chk.toolName, chk.input, policy.descriptorChars);
		const provisional = batchIndex > 0 || checks.length > 1;
		if (prior && prior.count >= policy.repeatLimit) {
			const detail = provisional
				? `planned batch repeats check ${descriptor} identically (${prior.count}× provisional including unexecuted nested checks; ` +
					`${state.noProgress} checks actually executed with no progress): "${prior.snippet}". ` +
					"Whole batch stopped before execution, not retried automatically;"
				: `repeated check ${descriptor} already returned identical output ${prior.count}× with no progress: ` +
					`"${prior.snippet}". Stopped before execution, not retried automatically;`;
			return {
				allow: false,
				reason:
					`loop-brake: ${detail} change the input, fix the cause first, ` +
					"or report a concrete blocker.",
			};
		}
		if (noProgress >= policy.reorientationLimit) {
			const detail = provisional
				? `planned batch would exhaust bounded reorientation (${noProgress} provisional no-progress checks, ` +
					`${state.noProgress} actually executed). Whole batch stopped before execution, not retried automatically;`
				: `${policy.reorientationLimit} checks without new progress actually executed (bounded reorientation exhausted). ` +
					"Stopped before execution, not retried automatically;";
			return {
				allow: false,
				reason:
					`loop-brake: ${detail} ` +
					"record a new cause, excluded hypothesis, change, passing test, or concrete blocker.",
			};
		}
		const outcome = hash(
			`${key}\n${chk.isError === true ? "error" : "ok"}\n${String(chk.resultText ?? "")}`,
		);
		const snippet = clip(chk.resultText, policy.snippetChars);
		if (prior && prior.outcome === outcome) {
			prior.count += 1;
			prior.snippet = snippet;
			prior.descriptor = descriptor;
		} else {
			repeats.set(key, { outcome, count: 1, descriptor, snippet });
		}
		noProgress += 1;
	}
	return { allow: true, progress: false, repeats, noProgress };
}

/** Decide whether the next event may run. A stopped trace never executes another event. */
export function decide(state, event, policy = POLICY) {
	const p = plan(state, event, policy);
	return p.allow ? { allow: true } : { allow: false, reason: p.reason };
}

/** Record a finished event; nested batches commit only when every nested check passes. */
export function record(state, event, policy = POLICY) {
	const p = plan(state, event, policy);
	if (!p.allow) {
		if (!p.invalid) {
			state.blocked += 1;
			state.stopped = { reason: "brake", message: p.reason };
		}
		return { allowed: false, reason: p.reason };
	}
	if (p.progress) {
		state.repeats.clear();
		state.noProgress = 0;
		state.executed += 1;
		return { allowed: true, progress: true };
	}
	if (p.repeats) state.repeats = p.repeats;
	if (typeof p.noProgress === "number") state.noProgress = p.noProgress;
	state.executed += 1;
	return { allowed: true, progress: false };
}

function readEvent(path, text, extra = {}) {
	return { type: "check", toolName: "read", input: { path }, resultText: text, ...extra };
}

function isCount(value) {
	return Number.isInteger(value) && value >= 0;
}

/** Evaluate only the explicit aggregated interface from workstream A; never raw events/logs. */
const SAFE_SOURCE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function evaluateAggregate(doc) {
	if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
		return { status: "ONBEKEND", reason: "geen geldig document" };
	}
	if (doc.schema !== AGGREGATE_SCHEMA) {
		return { status: "ONBEKEND", reason: "schema ongeldig of niet ondersteund" };
	}
	if (typeof doc.generatedBy !== "string" || !SAFE_SOURCE_RE.test(doc.generatedBy)) {
		return { status: "ONBEKEND", reason: "bronmetadata generatedBy ontbreekt of heeft onveilige vorm" };
	}
	if (!Array.isArray(doc.cases) || doc.cases.length === 0) {
		return { status: "ONBEKEND", reason: "cases ontbreekt of is leeg" };
	}
	for (const c of doc.cases) {
		if (!c || typeof c !== "object" || Array.isArray(c)) {
			return { status: "ONBEKEND", reason: "aggregate case is geen object" };
		}
		if (typeof c.id !== "string" || c.id.trim() === "") {
			return { status: "ONBEKEND", reason: "aggregate case mist geldige id" };
		}
		if (!isCount(c.maxIdenticalRepeat) || !isCount(c.maxNoProgressStreak)) {
			return { status: "ONBEKEND", reason: "aggregate case mist niet-negatieve gehele aantallen" };
		}
		for (const key of ["blockedRepeatAttempts", "blockedReorientationAttempts"]) {
			if (c[key] !== undefined && !isCount(c[key])) {
				return { status: "ONBEKEND", reason: "aggregate case heeft ongeldig geblokkeerd-aantal" };
			}
		}
		if ((c.blockedRepeatAttempts ?? 0) > 0 && c.maxIdenticalRepeat < POLICY.repeatLimit) {
			return { status: "ONBEKEND", reason: "tegenstrijdige meting: repeat-blokkade zonder repeat-drempel" };
		}
		if ((c.blockedReorientationAttempts ?? 0) > 0 && c.maxNoProgressStreak < POLICY.reorientationLimit) {
			return { status: "ONBEKEND", reason: "tegenstrijdige meting: reorientatie-blokkade zonder reorientatie-drempel" };
		}
	}
	const rows = doc.cases;
	const repeatThresholdCases = rows.filter((c) => c.maxIdenticalRepeat >= POLICY.repeatLimit).length;
	const reorientationThresholdCases = rows.filter(
		(c) => c.maxNoProgressStreak >= POLICY.reorientationLimit,
	).length;
	const eitherThresholdCases = rows.filter(
		(c) =>
			c.maxIdenticalRepeat >= POLICY.repeatLimit || c.maxNoProgressStreak >= POLICY.reorientationLimit,
	).length;
	const provenRepeatBlockCases = rows.filter((c) => (c.blockedRepeatAttempts ?? 0) >= 1).length;
	const provenReorientationBlockCases = rows.filter((c) => (c.blockedReorientationAttempts ?? 0) >= 1).length;
	const provenBlockCases = rows.filter(
		(c) => (c.blockedRepeatAttempts ?? 0) >= 1 || (c.blockedReorientationAttempts ?? 0) >= 1,
	).length;
	return {
		status: "FEIT",
		cases: rows.length,
		repeatThresholdCases,
		reorientationThresholdCases,
		eitherThresholdCases,
		provenRepeatBlockCases,
		provenReorientationBlockCases,
		provenBlockCases,
	};
}

export function emptyAggregate() {
	return {
		schema: AGGREGATE_SCHEMA,
		generatedBy: "workstream-a-pending",
		cases: [],
	};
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

	const nestedReads = (text) => ({
		type: "check",
		via: "codemode",
		nested: [
			{ toolName: "read", input: { path: "spec.md" }, resultText: text },
			{ toolName: "read", input: { path: "spec.md" }, resultText: text },
		],
	});

	control("C08 codemode geneste batch is atomair begrensd: 2 identical toegestaan, volgende batch vóór uitvoering geblokkeerd", () => {
		const s = newState();
		const first = record(s, nestedReads("zelfde"));
		assert(first.allowed, `first codemode batch unexpectedly blocked: ${first.reason}`);
		assert(s.executed === 1 && s.noProgress === 2, `after batch counts ${s.executed}/${s.noProgress}`);
		const second = record(s, nestedReads("zelfde"));
		assert(!second.allowed, "second codemode batch with 4th identical read was allowed");
		assert(second.reason.includes("read: spec.md"), "codemode message lacks nested descriptor");
		assert(second.reason.includes("provisional"), "codemode message must distinguish provisional from executed reads");
		assert(second.reason.includes("2 checks actually executed"), "codemode message must report actual executed no-progress count");
		assert(s.executed === 1 && s.noProgress === 2 && s.blocked === 1 && s.repeats.get(checkKey("read", { path: "spec.md" })).count === 2, `final state ${s.executed}/${s.noProgress}/${s.blocked}`);
		return "first batch executed=1 noProgress=2; second batch atomically blocked; final executed=1 noProgress=2 blocked=1 repeatCount=2; message onderscheidt provisional van werkelijk uitgevoerd";
	});

	control("C09 positieve codemode-batch met verschillende geneste reads wordt toegestaan", () => {
		const s = newState();
		const batch = (prefix) => ({
			type: "check",
			via: "codemode",
			nested: ["a", "b", "c", "d"].map((name) => ({
				toolName: "read",
				input: { path: `${prefix}-${name}.md` },
				resultText: `${prefix} ${name}`,
			})),
		});
		const first = record(s, batch("eerste"));
		assert(first.allowed && s.executed === 1 && s.noProgress === 4, "first distinct nested batch blocked");
		const progress = record(s, { type: "progress", kind: "cause-reproduced" });
		assert(progress.allowed && progress.progress, "progress after nested batch rejected");
		const second = record(s, batch("tweede"));
		assert(second.allowed, `second distinct nested batch blocked: ${second.reason}`);
		assert(s.executed === 3 && s.noProgress === 4 && s.blocked === 0, `counts ${s.executed}/${s.noProgress}/${s.blocked}`);
		return "two verschillende batches + progress toegestaan; executed=3 noProgress=4 blocked=0";
	});

	control("C10 voortgangskind-validatie accepteert de vijf soorten en weigert onbekend", () => {
		for (const kind of PROGRESS_KINDS) {
			const s = newState();
			const r = record(s, { type: "progress", kind });
			assert(r.allowed && r.progress, `kind ${kind} rejected`);
		}
		const bad = record(newState(), { type: "progress", kind: "status-only" });
		assert(!bad.allowed, "unknown progress kind was accepted");
		return `accepted=${PROGRESS_KINDS.join(",")} rejected=onbekend`;
	});

	control("C11 negatieve tegenproef: ontbrekende, lege en ongeldige aggregate is altijd ONBEKEND", () => {
		const invalid = [
			null,
			{},
			{ schema: "verkeerd", cases: [{ id: "x", maxIdenticalRepeat: 0, maxNoProgressStreak: 0 }] },
			{ schema: AGGREGATE_SCHEMA, cases: [] },
			emptyAggregate(),
			{ schema: AGGREGATE_SCHEMA, cases: [{ id: "x", maxIdenticalRepeat: -1, maxNoProgressStreak: 0 }] },
			{ schema: AGGREGATE_SCHEMA, cases: [{ id: "x", maxIdenticalRepeat: 1.5, maxNoProgressStreak: 0 }] },
			{ schema: AGGREGATE_SCHEMA, cases: [{ id: "", maxIdenticalRepeat: 0, maxNoProgressStreak: 0 }] },
			{ schema: AGGREGATE_SCHEMA, cases: [{ id: "x", maxIdenticalRepeat: 0, maxNoProgressStreak: 0, blockedRepeatAttempts: -2 }] },
			{ schema: AGGREGATE_SCHEMA, cases: [{ id: "x", maxIdenticalRepeat: 0, maxNoProgressStreak: 0, blockedReorientationAttempts: 0.5 }] },
		];
		for (const doc of invalid) {
			const out = evaluateAggregate(doc);
			assert(out.status === "ONBEKEND", `invalid aggregate was not ONBEKEND: ${JSON.stringify(out)}`);
		}
		return `invalid variants=${invalid.length} all ONBEKEND`;
	});

	control("C12 negatieve tegenproef: drempelbereik is geen bewezen blokkade", () => {
		const out = evaluateAggregate({
			schema: AGGREGATE_SCHEMA,
			generatedBy: "synthetisch",
			cases: [
				{ id: "range-repeat", maxIdenticalRepeat: 3, maxNoProgressStreak: 0 },
				{ id: "range-reorient", maxIdenticalRepeat: 0, maxNoProgressStreak: 8 },
				{ id: "below", maxIdenticalRepeat: 2, maxNoProgressStreak: 7 },
			],
		});
		assert(out.status === "FEIT", "valid range aggregate not FEIT");
		assert(out.repeatThresholdCases === 1 && out.reorientationThresholdCases === 1, "threshold counts wrong");
		assert(out.eitherThresholdCases === 2, "either threshold count wrong");
		assert(out.provenBlockCases === 0 && out.provenRepeatBlockCases === 0 && out.provenReorientationBlockCases === 0, "threshold range was falsely reported as proven block");
		return "thresholdCases(repeat=1,reorient=1,either=2) provenBlockCases=0";
	});

	control("C13 expliciet geblokkeerde volgende poging telt wel als bewezen blokkade", () => {
		const out = evaluateAggregate({
			schema: AGGREGATE_SCHEMA,
			generatedBy: "synthetisch",
			cases: [
				{ id: "proven-repeat", maxIdenticalRepeat: 3, maxNoProgressStreak: 0, blockedRepeatAttempts: 1 },
				{ id: "proven-reorient", maxIdenticalRepeat: 0, maxNoProgressStreak: 8, blockedReorientationAttempts: 2 },
				{ id: "none", maxIdenticalRepeat: 1, maxNoProgressStreak: 1 },
			],
		});
		assert(out.status === "FEIT", "valid proven aggregate not FEIT");
		assert(out.provenRepeatBlockCases === 1 && out.provenReorientationBlockCases === 1 && out.provenBlockCases === 2, "proven block counts wrong");
		return "provenRepeatBlockCases=1 provenReorientationBlockCases=1 provenBlockCases=2";
	});

	control("C14 foutuitvoer en geldige bronmetadata zijn inhoudsvrij: marker nooit ruw getoond", () => {
		const marker = "GEHEIM-MARKER-123";
		const valid = evaluateAggregate({
			schema: AGGREGATE_SCHEMA,
			generatedBy: marker,
			cases: [{ id: "x", maxIdenticalRepeat: 0, maxNoProgressStreak: 0 }],
		});
		assert(valid.status === "FEIT" && !JSON.stringify(valid).includes(marker), "valid source label leaked into output");
		const invalid = evaluateAggregate({ schema: AGGREGATE_SCHEMA, generatedBy: `${marker}\nruw`, cases: [{ id: "x", maxIdenticalRepeat: 0, maxNoProgressStreak: 0 }] });
		assert(invalid.status === "ONBEKEND" && !JSON.stringify(invalid).includes(marker), "invalid generatedBy leaked into error");
		const agg = evaluateAggregate({ schema: marker, generatedBy: marker, cases: [] });
		assert(agg.status === "ONBEKEND" && !JSON.stringify(agg).includes(marker), "aggregate error leaked input content");
		const r = record(newState(), { type: "progress", kind: marker });
		assert(!r.allowed && !String(r.reason).includes(marker), "progress error leaked input content");
		return "geldige bron niet getoond; ONBEKEND/error zonder marker";
	});

	control("C15 negatieve tegenproef: blokkade-aantal zonder bereikte drempel is tegenstrijdig en ONBEKEND", () => {
		const cases = [
			[{ id: "x", maxIdenticalRepeat: 0, maxNoProgressStreak: 0, blockedRepeatAttempts: 1 }],
			[{ id: "x", maxIdenticalRepeat: 0, maxNoProgressStreak: 0, blockedReorientationAttempts: 1 }],
			[{ id: "x", maxIdenticalRepeat: 2, maxNoProgressStreak: 7, blockedRepeatAttempts: 1, blockedReorientationAttempts: 1 }],
		];
		for (const cs of cases) {
			const out = evaluateAggregate({ schema: AGGREGATE_SCHEMA, generatedBy: "synthetic-fixture", cases: cs });
			assert(out.status === "ONBEKEND", `inconsistent block count accepted: ${JSON.stringify(out)}`);
		}
		return "3 tegenstrijdige blokkade/zonder-drempel varianten ONBEKEND";
	});

	control("C16 negatieve tegenproef: ontbrekende of ongeldige generatedBy bij verder geldig document is ONBEKEND", () => {
		const base = { schema: AGGREGATE_SCHEMA, cases: [{ id: "x", maxIdenticalRepeat: 1, maxNoProgressStreak: 1 }] };
		const invalidSources = [
			undefined,
			"",
			"   ",
			123,
			"has space",
			"line\nbreak",
			"slash/pad",
			"<script>",
			"a".repeat(65),
		];
		for (const generatedBy of invalidSources) {
			const doc = { ...base };
			if (generatedBy !== undefined) doc.generatedBy = generatedBy;
			const out = evaluateAggregate(doc);
			assert(out.status === "ONBEKEND", `invalid generatedBy accepted: ${String(generatedBy)}`);
		}
		const ok = evaluateAggregate({ ...base, generatedBy: "workstream-a-2026" });
		assert(ok.status === "FEIT", "valid generatedBy rejected");
		return `ongeldige/ontbrekende bronvarianten=${invalidSources.length} ONBEKEND; geldige bron FEIT`;
	});

	return results;
}

function main(argv) {
	const idx = argv.indexOf("--aggregate");
	let doc = null;
	let loadFailed = false;
	if (idx !== -1) {
		const file = argv[idx + 1];
		if (!file) {
			console.error("gebruik: node scripts/diagnostics/kalibratie-c-voortgang.mjs [--aggregate <aggregate.json>]");
			process.exitCode = 2;
			return;
		}
		try {
			doc = JSON.parse(readFileSync(file, "utf8"));
		} catch {
			loadFailed = true;
		}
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
	if (loadFailed) {
		console.log(
			`aggregate A (${AGGREGATE_SCHEMA}): ONBEKEND — aggregate-document ontbreekt, is leeg, ongeldig of niet leesbaar (inhoud niet weergegeven).`,
		);
	} else if (doc !== null) {
		const agg = evaluateAggregate(doc);
		console.log(`aggregate A (${AGGREGATE_SCHEMA}): ${agg.status} ${JSON.stringify(agg)}`);
		console.log(
			"let op: repeatThresholdCases/reorientationThresholdCases zijn alleen drempelbereik (>=3/>=8), " +
				"geen bewezen blokkade; alleen proven*BlockCases tellen expliciet geblokkeerde volgende pogingen.",
		);
	} else {
		console.log(
			`aggregate A (${AGGREGATE_SCHEMA}): ONBEKEND — werkstroom A heeft nog geen geaggregeerd document ` +
				"geleverd; interface verwacht {schema, generatedBy, cases:[{id,maxIdenticalRepeat,maxNoProgressStreak," +
				"blockedRepeatAttempts?,blockedReorientationAttempts?}]}. Geen tweede logscan uitgevoerd.",
		);
	}
	console.log("scheiding: FEIT = hier gemeten synthetische controle; SCHATTING = voorgestelde drempel; ONBEKEND = echte sessie-incidentie/afstelling zonder A-data.");
	if (failed > 0) process.exitCode = 1;
}

if (import.meta.url === `file://${process.argv[1]}`) {
	main(process.argv.slice(2));
}
