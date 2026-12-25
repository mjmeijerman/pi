// retro-lib.mjs — the per-signature aggregation and table shared by `scripts/retro.mjs`
// and the tests that read a suggestion log back. Extracted from the retired
// feedback-flywheel extension so headless retro keeps producing the same table.
import { homedir } from "node:os";
import { join } from "node:path";

const DIR = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
const LOG = join(DIR, "suggestions.jsonl");

function clip(text, max) {
	const flat = String(text ?? "").replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/** Group by signature, most frequent first. */
export function aggregate(entries) {
	const groups = new Map();
	for (const entry of entries) {
		const existing = groups.get(entry.signature);
		if (existing) {
			existing.count += 1;
			if (entry.ts < existing.first) existing.first = entry.ts;
			if (entry.ts > existing.last) existing.last = entry.ts;
			continue;
		}
		groups.set(entry.signature, {
			signature: entry.signature,
			kind: entry.kind,
			tool: entry.tool ?? "-",
			message: entry.message,
			count: 1,
			first: entry.ts,
			last: entry.ts,
		});
	}
	return [...groups.values()].sort((a, b) => b.count - a.count || b.last.localeCompare(a.last));
}

/** The digest body. */
export function renderReport(
	groups,
	total,
	day = new Date().toISOString().slice(0, 10),
) {
	const lines = [
		`# Harness retro — ${day}`,
		"",
		`${total} recorded problems in ${groups.length} distinct signatures.`,
		"",
		"| # | count | kind | tool | first seen | last seen | problem |",
		"| - | ----- | ---- | ---- | ---------- | --------- | ------- |",
	];
	groups.slice(0, 40).forEach((g, i) => {
		lines.push(
			`| ${i + 1} | ${g.count} | ${g.kind} | ${g.tool} | ${g.first.slice(0, 10)} | ${g.last.slice(0, 10)} | ${clip(g.message, 120).replace(/\|/g, "\\|")} |`,
		);
	});
	lines.push(
		"",
		"## How to use this",
		"",
		"1. Fix the environment problem when it is a missing tool or dependency; do not teach the agent a workaround.",
		"2. Turn repeated advice into a deterministic hook or check instead of more prose.",
		"3. Delete rules this report shows are never relevant. Adding is cheap, pruning is what keeps the harness fast.",
		"",
		`Source log: ${LOG}`,
	);
	return lines.join("\n");
}
