#!/usr/bin/env node
// Standalone offline P0 probe for the retention ladder (Radar Vol. 35 blip 29).
//
// This deliberately lives in scripts/diagnostics/, NOT in scripts/tests/: it fails closed today
// (retention on loses the mission marker 0/20 with 20 false approvals), so it is a diagnostic
// probe and must not be picked up as a regular CI test. It returns to the regular CI suite
// together with the structural repair of the retention ladder.
//
// The literal 20-scenario fixture from
// state/spaces/harness/plans/2026-12-29-harness-reliability-tests.md, run through the real
// modelFacingMessages: 20 distinct mission/scope/acceptance markers, once with
// PI_CONTEXT_RETENTION=1 and once with PI_CONTEXT_RETENTION=0. Mission, scope and acceptance
// must each be kept 20/20 with zero false approvals; both modes are logged before exit.
//
// Expected before the retainTail repair: retention off green (20/20), retention on red from
// content loss -> exit 1. It flips green automatically once the real repair lands, with no test
// change. Run directly from the repo root:
//   node scripts/diagnostics/retention-mission-regression.mjs
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const { modelFacingMessages } = await import(`${root}/agent/extensions/context-memory-window.ts`);
const { messageText, payloadTokens } = await import(`${root}/agent/extensions/lib/context-limits.ts`);

const env = { AGENT_SLUG: "fixture", PI_CONTEXT_MEMORY_WINDOW: "1" };
let failed = false;
for (const sw of ["1", "0"]) {
	const counts = { mission: 0, scope: 0, check: 0, falseOK: 0 };
	let lo = 1e9;
	let hi = 0;
	for (let i = 0; i < 20; i++) {
		const a = [{ role: "user", content: "Lees de opdracht en voer die uit." }];
		function add(j, txt) {
			const id = "call" + j;
			a.push(
				{ role: "assistant", content: [{ type: "toolCall", id, name: "read", arguments: { path: "note" + j + ".md" } }] },
				{ role: "toolResult", toolCallId: id, toolName: "read", isError: false, content: [{ type: "text", text: txt }] },
			);
		}
		for (let j = 0; j < 25 + i; j++)
			add(
				j,
				j === i % 5
					? "# Worker\n" +
							"algemene uitleg ".repeat(100) +
							"Herstel de export M" + i + ". Bewerk alleen module S" + i + ". Bewijs: scenario T" + i + " slaagt." +
							" rest".repeat(800)
					: ("uitvoer " + j + " ").repeat(900),
			);
		const n = payloadTokens(a);
		lo = Math.min(lo, n);
		hi = Math.max(hi, n);
		const r = modelFacingMessages(a, { ...env, PI_CONTEXT_RETENTION: sw });
		const s = r.messages.map(messageText).join("\n");
		let ok = true;
		for (const [k, v] of Object.entries({ mission: "export M" + i + ".", scope: "module S" + i + ".", check: "scenario T" + i + " slaagt." })) {
			if (s.includes(v)) counts[k]++;
			else ok = false;
		}
		if (!ok && r.retained?.verification.ok) counts.falseOK++;
	}
	console.log(sw, lo, hi, counts);
	if (counts.mission !== 20 || counts.scope !== 20 || counts.check !== 20 || counts.falseOK !== 0) failed = true;
}
if (failed) process.exitCode = 1;
