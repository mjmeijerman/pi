#!/usr/bin/env node
/**
 * om-memory-budget — measure every OM memory map in a project and compress the ones over 10,000
 * OM-estimated tokens (ceil(chars/4), OM's own estimate — not exact model tokens) with one
 * DeepSeek-pinned maintenance pass. The automatic Boss scheduler lives in the extension.
 *
 *   om-memory-budget [--cwd DIR] [--root DIR] [--dry-run] [--json]
 *
 *   --cwd DIR    project whose `.memory/<session-id>/` roots are scanned (default: $PWD)
 *   --root DIR   one session memory root (`.memory/<session-id>/`) instead of scanning
 *   --dry-run    measure and print; no model call, no writes
 *   --json       machine-readable results on stdout
 *
 * Exit: 0 every over-threshold root was cleaned or cleanly deferred, 1 a pass failed closed
 * (no changes), 2 bad usage or unreadable options. The rules live in
 * `agent/extensions/om-memory-budget.ts`, which the `/om-memory-budget` command runs too: fail
 * closed on an unavailable or invalid DeepSeek answer, archive originals before atomic rewrites,
 * never touch `.runs/` or the OM ledger, and defer while OM workers or the session can race.
 */
import path from "node:path";
import process from "node:process";
import { THRESHOLD_TOKENS, listSessionRoots, measureMemoryMap, runCleanup } from "../../agent/extensions/om-memory-budget.ts";

const USAGE =
	"usage: om-memory-budget [--cwd DIR] [--root DIR] [--dry-run] [--json]\n" +
	"  --cwd DIR    project to scan for .memory/<session-id>/ roots (default $PWD)\n" +
	"  --root DIR   one session memory root, instead of scanning\n" +
	"  --dry-run    measure only: no model call, no writes\n" +
	"  --json       print results as JSON\n";

function usage(message) {
	process.stderr.write(`om-memory-budget: ${message}\n${USAGE}`);
	process.exit(2);
}

function parseArgs(argv) {
	const opts = { cwd: process.cwd(), root: "", dryRun: false, json: false };
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--cwd" || arg === "--root") {
			const value = argv[++i];
			if (!value) usage(`${arg} needs a directory`);
			if (arg === "--cwd") opts.cwd = value;
			else opts.root = value;
		} else if (arg === "--dry-run") opts.dryRun = true;
		else if (arg === "--json") opts.json = true;
		else if (arg === "--help" || arg === "-h") {
			process.stdout.write(USAGE);
			process.exit(0);
		} else usage(`unknown option ${arg}`);
	}
	return opts;
}

function line(result) {
	const where = result.root;
	switch (result.status) {
		case "below-threshold":
			return `below-threshold ${result.tokens} tokens (OM estimate, <= ${THRESHOLD_TOKENS}) ${where}`;
		case "would-clean":
			return `would-clean ${result.tokens} tokens (OM estimate, > ${THRESHOLD_TOKENS}) ${where}`;
		case "cleaned":
			return `cleaned ${result.tokensBefore} -> ${result.tokensAfter} tokens (OM estimate), topics ${result.topicsBefore} -> ${result.topicsAfter}, archive ${result.archiveDir} ${where}`;
		default:
			return `${result.status} ${result.tokens} tokens (OM estimate): ${result.reason} ${where}`;
	}
}

const opts = parseArgs(process.argv.slice(2));
const roots = opts.root ? [path.resolve(opts.root)] : listSessionRoots(path.resolve(opts.cwd));
const results = [];
for (const root of roots) {
	if (opts.dryRun) {
		const measured = measureMemoryMap(root);
		results.push(
			measured.tokens > THRESHOLD_TOKENS
				? { root, status: "would-clean", tokens: measured.tokens }
				: { root, status: "below-threshold", tokens: measured.tokens },
		);
	} else {
		const outcome = await runCleanup(root);
		results.push({ root, ...outcome });
	}
}

if (opts.json) {
	process.stdout.write(`${JSON.stringify(results, null, 2)}\n`);
} else if (results.length === 0) {
	process.stdout.write(`om-memory-budget: no .memory session roots under ${path.resolve(opts.cwd)}\n`);
} else {
	for (const result of results) process.stdout.write(`${line(result)}\n`);
}
process.exit(results.some((r) => r.status === "failed") ? 1 : 0);
