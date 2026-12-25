#!/usr/bin/env node
/**
 * context-baseline — offline, read-only measurement over explicitly supplied Pi session JSONL.
 *
 * Radar basis: blip 29 (Harness quality evaluation) and blip 26 (Context profiling). This is the
 * baseline instrument for specs/areas/context-budget.md: it counts what a session actually used
 * and what tools actually returned, without changing a session, reading a live log, calling a
 * model or touching the network.
 *
 * Usage:
 *   bin/context-audit baseline [--json] [--help] <session.jsonl> [more.jsonl ...]
 *
 * What it reports (metadata only — never message text, summaries, tool output or credentials):
 *   - actual tokens per usage source: assistant messages, nested toolResult usage, `usage`
 *     entries, compaction summaries and branch summaries. Components are input, cacheRead,
 *     cacheWrite and output; total is the recorded totalTokens when present, otherwise the sum
 *     of those four components. Each entry counts once; a repeated entry `id` within one file is
 *     skipped. `reasoning` and `cacheWrite1h` are subsets and are never added again.
 *   - logged USD from `usage.cost` only, kept apart from unknown/missing cost. No price table,
 *     no token-rate estimate and no subscription quota is computed or inferred here.
 *   - tool sizes: call counts and argument characters per tool name, result text/image/other
 *     characters, the first result size, the largest result size and totals per tool name.
 *     `bashExecution` output is not a toolResult and is not counted as one.
 *   - compactions: count, summary characters, Pi's reported `tokensBefore` (labelled as reported,
 *     not added to actual tokens), repeated identical summaries grouped by SHA-256 with count,
 *     character length and time span in seconds, and the context size after each compaction
 *     (the first prompt-side usage after it: input + cacheRead + cacheWrite). Summary text is
 *     never printed.
 *   - cache use: cacheRead and cacheWrite tokens, prompt tokens and their shares (never added to
 *     new input); unknown values stay zero with the named missing counters.
 *   - retrieval: tool calls, duplicate tool calls (same tool name and argument hash) and calls
 *     after a compaction that repeat an argument signature seen before it (re-retrieval). Only
 *     counts and SHA-256 signatures are kept; argument text is never printed.
 *   - missing/malformed data: invalid JSON and non-object records are counted and skipped; absent
 *     fields become zero plus a named counter, never NaN or a crash.
 *
 * Limits: one JSON object per line as Pi writes it; a line is parsed whole in memory, the id set
 * for duplicate detection lives per file. Passing the same path twice counts that file twice.
 * Missing-id duplicate lines cannot be deduplicated and are documented by `entriesWithoutId`.
 * This is a measurement tool, not a quality score and not a claim of savings.
 */

import { createHash } from "node:crypto";
import { createReadStream, statSync } from "node:fs";
import { createInterface } from "node:readline";
import process from "node:process";

const TOOL = "context-baseline";
const VERSION = 1;
const SOURCES = ["assistant", "toolResult", "usage", "compaction", "branchSummary"];

const HELP = `Usage: bin/context-audit baseline [--json] [--help] <session.jsonl> [more.jsonl ...]

  Offline, read-only, streaming metadata report for explicitly supplied Pi session JSONL.
  It never scans directories, reads ~/.pi/agent/sessions implicitly, writes files, uses the
  network, calls a model or prints session content.

Flags:
  --json     one JSON document on stdout instead of the text report
  --help     this help

Reported:
  tokens     actual input/cacheRead/cacheWrite/output/total per source, counted once per entry
  cost       logged USD from usage.cost; unknown entries are counted, no estimates are made
  tools      call/result sizes and character counts, first and largest result, per tool name
  compactions count, summary characters and repeated identical summaries with time span
  missing    malformed lines, absent usage/cost/content/summary and other named counters

Limits:
  One JSON object per line, as Pi writes session JSONL. Only explicitly named files are read;
  passing the same file twice counts it twice. Missing-id duplicate lines cannot be deduplicated.
  tokensBefore is Pi's reported estimate, never added to actual token totals.`;

function fail(message) {
	process.stderr.write(`${TOOL}: ${message}\n`);
	process.exit(2);
}

function parseArgs(argv) {
	const opts = { json: false, files: [] };
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--json") {
			opts.json = true;
		} else if (arg === "--help" || arg === "-h") {
			process.stdout.write(`${HELP}\n`);
			process.exit(0);
		} else if (arg === "--") {
			opts.files.push(...argv.slice(i + 1));
			break;
		} else if (arg.startsWith("-")) {
			fail(`unknown option: ${arg} (try --help)`);
		} else {
			opts.files.push(arg);
		}
	}
	if (opts.files.length === 0) fail("needs at least one explicitly supplied session JSONL path (try --help)");
	return opts;
}

function finiteNumber(value) {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function round6(value) {
	const rounded = Math.round(value * 1e6) / 1e6;
	return Object.is(rounded, -0) ? 0 : rounded;
}

function emptyTokens() {
	return { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0 };
}

function emptyBucket() {
	return { ...emptyTokens(), entries: 0, costLoggedUsd: 0, costLoggedEntries: 0, costUnknownEntries: 0 };
}

function emptyToolBucket() {
	return { calls: 0, callArgChars: 0, results: 0, textChars: 0, imageChars: 0, otherChars: 0, totalChars: 0 };
}

function newAccumulator() {
	return {
		files: [],
		byType: new Map(),
		messagesByRole: new Map(),
		sources: Object.fromEntries(SOURCES.map((name) => [name, emptyBucket()])),
		tool: {
			calls: 0,
			callArgChars: 0,
			results: 0,
			textChars: 0,
			imageChars: 0,
			otherChars: 0,
			totalChars: 0,
			firstResultChars: null,
			maxResultChars: 0,
			byName: new Map(),
		},
		compaction: {
			count: 0,
			summaryChars: 0,
			reportedTokensBeforeEntries: 0,
			reportedTokensBeforeTotal: 0,
			groups: new Map(),
			afterContextSamples: 0,
			afterContextTotal: 0,
			afterContextMax: null,
			afterContextLast: null,
			pendingAfterContext: 0,
		},
		retrieval: {
			toolCalls: 0,
			duplicateCalls: 0,
			reRetrievedAfterCompaction: 0,
			compactionsSeen: 0,
			seenAll: new Set(),
			seenBeforeCompaction: new Set(),
		},
		missing: {
			malformedLines: 0,
			entriesWithoutType: 0,
			entriesWithoutId: 0,
			messagesWithoutBody: 0,
			assistantWithoutUsage: 0,
			toolResultWithoutContent: 0,
			usageEntryWithoutUsage: 0,
			usageWithoutNumericTokens: 0,
			usageTotalDerived: 0,
			usageWithoutCost: 0,
			compactionWithoutSummary: 0,
			compactionWithoutTokensBefore: 0,
			compactionWithoutTimestamp: 0,
			compactionWithoutAfterContext: 0,
			missingSessionHeaderFiles: 0,
		},
		records: 0,
		malformedLines: 0,
		duplicatesSkipped: 0,
	};
}

function bump(map, key) {
	map.set(key, (map.get(key) || 0) + 1);
}

function sortedMapObject(map) {
	const out = {};
	for (const key of [...map.keys()].sort()) out[key] = map.get(key);
	return out;
}

/** addUsage — count one usage object exactly once under a named source. */
function addUsage(acc, source, usage) {
	const bucket = acc.sources[source];
	const missing = acc.missing;
	if (!usage || typeof usage !== "object" || Array.isArray(usage)) {
		if (source === "assistant") missing.assistantWithoutUsage++;
		else if (source === "usage") missing.usageEntryWithoutUsage++;
		else missing.usageWithoutNumericTokens++;
		return;
	}

	const input = finiteNumber(usage.input);
	const cacheRead = finiteNumber(usage.cacheRead);
	const cacheWrite = finiteNumber(usage.cacheWrite);
	const output = finiteNumber(usage.output);
	const recordedTotal = finiteNumber(usage.totalTokens);
	if (input === null && cacheRead === null && cacheWrite === null && output === null && recordedTotal === null) {
		missing.usageWithoutNumericTokens++;
	} else {
		bucket.input += input || 0;
		bucket.cacheRead += cacheRead || 0;
		bucket.cacheWrite += cacheWrite || 0;
		bucket.output += output || 0;
		if (recordedTotal === null) {
			missing.usageTotalDerived++;
			bucket.total += (input || 0) + (cacheRead || 0) + (cacheWrite || 0) + (output || 0);
		} else {
			bucket.total += recordedTotal;
		}
		bucket.entries++;
	}

	const cost = usage.cost && typeof usage.cost === "object" && !Array.isArray(usage.cost) ? usage.cost : null;
	let costUsd = null;
	if (cost) {
		const total = finiteNumber(cost.total);
		if (total !== null) {
			costUsd = total;
		} else {
			const parts = [cost.input, cost.output, cost.cacheRead, cost.cacheWrite].map(finiteNumber);
			if (parts.some((part) => part !== null)) costUsd = parts.reduce((sum, part) => sum + (part || 0), 0);
		}
	}
	if (costUsd === null) {
		missing.usageWithoutCost++;
		bucket.costUnknownEntries++;
	} else {
		bucket.costLoggedUsd += costUsd;
		bucket.costLoggedEntries++;
	}
}

function toolBucket(acc, name) {
	if (!acc.tool.byName.has(name)) acc.tool.byName.set(name, emptyToolBucket());
	return acc.tool.byName.get(name);
}

function jsonChars(value) {
	if (value === undefined) return 0;
	try {
		const text = JSON.stringify(value);
		return typeof text === "string" ? text.length : 0;
	} catch {
		return 0;
	}
}

/** contentChars — sizes of toolResult content blocks; never returns or prints the content. */
function contentChars(content) {
	if (typeof content === "string") return { text: content.length, image: 0, other: 0 };
	if (!Array.isArray(content)) return null;
	let text = 0;
	let image = 0;
	let other = 0;
	for (const block of content) {
		if (typeof block === "string") {
			text += block.length;
		} else if (block && typeof block === "object") {
			if (block.type === "text" && typeof block.text === "string") text += block.text.length;
			else if (block.type === "image" && typeof block.data === "string") image += block.data.length;
			else other += jsonChars(block);
		} else if (block !== undefined && block !== null) {
			other += jsonChars(block);
		}
	}
	return { text, image, other };
}

/** argumentSignature — SHA-256 of a tool call's name + JSON arguments; never the text itself. */
function argumentSignature(name, args) {
	let text = "";
	try {
		text = JSON.stringify(args ?? null) ?? "";
	} catch {
		text = "";
	}
	return `${name}:${createHash("sha256").update(text).digest("hex")}`;
}

/** noteToolCall — counts calls, duplicates and post-compaction repeats; never argument text. */
function noteToolCall(acc, name, args) {
	const r = acc.retrieval;
	r.toolCalls++;
	const signature = argumentSignature(name, args);
	if (r.seenAll.has(signature)) r.duplicateCalls++;
	if (r.compactionsSeen > 0 && r.seenBeforeCompaction.has(signature)) r.reRetrievedAfterCompaction++;
	r.seenAll.add(signature);
}

/** promptTokens — prompt-side context size of one usage object: input + cacheRead + cacheWrite. */
function promptTokens(usage) {
	if (!usage || typeof usage !== "object" || Array.isArray(usage)) return null;
	const input = finiteNumber(usage.input);
	const cacheRead = finiteNumber(usage.cacheRead);
	const cacheWrite = finiteNumber(usage.cacheWrite);
	if (input === null && cacheRead === null && cacheWrite === null) return null;
	return (input || 0) + (cacheRead || 0) + (cacheWrite || 0);
}

/** noteContextAfter — attribute the first prompt-side usage after a compaction to it. */
function noteContextAfter(acc, usage) {
	const comp = acc.compaction;
	if (comp.pendingAfterContext === 0) return;
	const tokens = promptTokens(usage);
	if (tokens === null) return;
	comp.afterContextSamples += comp.pendingAfterContext;
	comp.afterContextTotal += tokens * comp.pendingAfterContext;
	comp.afterContextMax = comp.afterContextMax === null ? tokens : Math.max(comp.afterContextMax, tokens);
	comp.afterContextLast = tokens;
	comp.pendingAfterContext = 0;
}

function processMessage(acc, entry) {
	const message = entry.message;
	const missing = acc.missing;
	if (!message || typeof message !== "object" || Array.isArray(message)) {
		missing.messagesWithoutBody++;
		return;
	}
	const role = typeof message.role === "string" && message.role ? message.role : "unknown";
	bump(acc.messagesByRole, role);

	if (role === "assistant") {
		if (message.usage === undefined || message.usage === null) {
			missing.assistantWithoutUsage++;
		} else {
			addUsage(acc, "assistant", message.usage);
			noteContextAfter(acc, message.usage);
		}
		const blocks = Array.isArray(message.content) ? message.content : [];
		for (const block of blocks) {
			if (!block || typeof block !== "object" || block.type !== "toolCall") continue;
			const name = typeof block.name === "string" && block.name ? block.name : "unknown";
			const chars = jsonChars(block.arguments);
			acc.tool.calls++;
			acc.tool.callArgChars += chars;
			const bucket = toolBucket(acc, name);
			bucket.calls++;
			bucket.callArgChars += chars;
			noteToolCall(acc, name, block.arguments);
		}
		return;
	}

	if (role === "toolResult") {
		const name = typeof message.toolName === "string" && message.toolName ? message.toolName : "unknown";
		const sizes = contentChars(message.content);
		if (sizes === null) {
			missing.toolResultWithoutContent++;
		} else {
			const total = sizes.text + sizes.image + sizes.other;
			acc.tool.results++;
			acc.tool.textChars += sizes.text;
			acc.tool.imageChars += sizes.image;
			acc.tool.otherChars += sizes.other;
			acc.tool.totalChars += total;
			if (acc.tool.firstResultChars === null) acc.tool.firstResultChars = total;
			if (total > acc.tool.maxResultChars) acc.tool.maxResultChars = total;
			const bucket = toolBucket(acc, name);
			bucket.results++;
			bucket.textChars += sizes.text;
			bucket.imageChars += sizes.image;
			bucket.otherChars += sizes.other;
			bucket.totalChars += total;
		}
		if (message.usage !== undefined && message.usage !== null) {
			addUsage(acc, "toolResult", message.usage);
			noteContextAfter(acc, message.usage);
		}
	}
}

function processCompaction(acc, entry) {
	const comp = acc.compaction;
	const missing = acc.missing;
	comp.count++;
	if (comp.pendingAfterContext > 0) {
		missing.compactionWithoutAfterContext += comp.pendingAfterContext;
		comp.pendingAfterContext = 0;
	}
	comp.pendingAfterContext = 1;
	acc.retrieval.compactionsSeen++;
	acc.retrieval.seenBeforeCompaction = new Set(acc.retrieval.seenAll);
	const summary = typeof entry.summary === "string" ? entry.summary : null;
	if (summary === null) {
		missing.compactionWithoutSummary++;
	} else {
		const chars = summary.length;
		comp.summaryChars += chars;
		const hash = createHash("sha256").update(summary).digest("hex");
		let group = comp.groups.get(hash);
		if (!group) {
			group = { count: 0, summaryChars: chars, firstAt: null, lastAt: null };
			comp.groups.set(hash, group);
		}
		group.count++;
		let at = null;
		if (typeof entry.timestamp === "string" && entry.timestamp) {
			const parsed = Date.parse(entry.timestamp);
			if (Number.isFinite(parsed)) at = parsed;
		}
		if (at === null) {
			missing.compactionWithoutTimestamp++;
		} else {
			if (group.firstAt === null || at < group.firstAt) group.firstAt = at;
			if (group.lastAt === null || at > group.lastAt) group.lastAt = at;
		}
	}
	const tokensBefore = finiteNumber(entry.tokensBefore);
	if (tokensBefore === null) {
		missing.compactionWithoutTokensBefore++;
	} else {
		comp.reportedTokensBeforeEntries++;
		comp.reportedTokensBeforeTotal += tokensBefore;
	}
	if (entry.usage !== undefined && entry.usage !== null) addUsage(acc, "compaction", entry.usage);
}

function processEntry(acc, entry) {
	const missing = acc.missing;
	let type = typeof entry.type === "string" && entry.type ? entry.type : null;
	if (type === null) {
		missing.entriesWithoutType++;
		type = "unknown";
	}
	if (typeof entry.id !== "string" || entry.id.length === 0) missing.entriesWithoutId++;
	bump(acc.byType, type);

	switch (type) {
		case "session":
			break;
		case "message":
			processMessage(acc, entry);
			break;
		case "usage":
			if (entry.usage === undefined || entry.usage === null) missing.usageEntryWithoutUsage++;
			else addUsage(acc, "usage", entry.usage);
			break;
		case "compaction":
			processCompaction(acc, entry);
			break;
		case "branch_summary":
			if (entry.usage !== undefined && entry.usage !== null) addUsage(acc, "branchSummary", entry.usage);
			break;
		default:
			break;
	}
}

async function processFile(acc, filePath) {
	let stats;
	try {
		stats = statSync(filePath);
	} catch (err) {
		throw new Error(`cannot read ${filePath}: ${err.code || err.message}`);
	}
	if (!stats.isFile()) throw new Error(`not a regular file: ${filePath}`);

	const record = {
		path: filePath,
		bytes: stats.size,
		records: 0,
		malformedLines: 0,
		duplicatesSkipped: 0,
		sessionHeader: false,
		sessionVersion: null,
	};
	acc.files.push(record);
	const seenIds = new Set();
	let firstLine = true;
	acc.retrieval.compactionsSeen = 0;
	acc.retrieval.seenAll = new Set();
	acc.retrieval.seenBeforeCompaction = new Set();
	acc.compaction.pendingAfterContext = 0;

	const stream = createReadStream(filePath, { encoding: "utf8" });
	const rl = createInterface({ input: stream, crlfDelay: Infinity });
	try {
		for await (const rawLine of rl) {
			let line = rawLine;
			if (firstLine) {
				line = line.replace(/^\uFEFF/, "");
				firstLine = false;
			}
			if (!line.trim()) continue;
			let entry;
			try {
				entry = JSON.parse(line);
			} catch {
				record.malformedLines++;
				acc.malformedLines++;
				acc.missing.malformedLines++;
				continue;
			}
			if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
				record.malformedLines++;
				acc.malformedLines++;
				acc.missing.malformedLines++;
				continue;
			}
			if (typeof entry.id === "string" && entry.id.length > 0) {
				if (seenIds.has(entry.id)) {
					record.duplicatesSkipped++;
					acc.duplicatesSkipped++;
					continue;
				}
				seenIds.add(entry.id);
			}
			if (entry.type === "session") {
				record.sessionHeader = true;
				if (finiteNumber(entry.version) !== null) record.sessionVersion = entry.version;
			}
			record.records++;
			acc.records++;
			processEntry(acc, entry);
		}
	} catch (err) {
		throw new Error(`cannot read ${filePath}: ${err.message}`);
	} finally {
		rl.close();
		stream.destroy();
	}

	if (!record.sessionHeader) acc.missing.missingSessionHeaderFiles++;
	if (acc.compaction.pendingAfterContext > 0) {
		acc.missing.compactionWithoutAfterContext += acc.compaction.pendingAfterContext;
		acc.compaction.pendingAfterContext = 0;
	}
}

function finalize(acc) {
	const sources = {};
	const actual = emptyTokens();
	let loggedUsd = 0;
	let loggedEntries = 0;
	let unknownEntries = 0;
	for (const source of SOURCES) {
		const bucket = acc.sources[source];
		sources[source] = {
			entries: bucket.entries,
			input: bucket.input,
			cacheRead: bucket.cacheRead,
			cacheWrite: bucket.cacheWrite,
			output: bucket.output,
			total: bucket.total,
			costLoggedUsd: bucket.costLoggedUsd,
			costLoggedEntries: bucket.costLoggedEntries,
			costUnknownEntries: bucket.costUnknownEntries,
		};
		actual.input += bucket.input;
		actual.cacheRead += bucket.cacheRead;
		actual.cacheWrite += bucket.cacheWrite;
		actual.output += bucket.output;
		actual.total += bucket.total;
		loggedUsd += bucket.costLoggedUsd;
		loggedEntries += bucket.costLoggedEntries;
		unknownEntries += bucket.costUnknownEntries;
	}

	const repeated = [];
	for (const group of acc.compaction.groups.values()) {
		if (group.count < 2) continue;
		let spanSeconds = null;
		if (group.firstAt !== null && group.lastAt !== null) {
			spanSeconds = Math.round(((group.lastAt - group.firstAt) / 1000) * 1000) / 1000;
		}
		repeated.push({ count: group.count, summaryChars: group.summaryChars, spanSeconds });
	}
	repeated.sort((a, b) => b.count - a.count || b.summaryChars - a.summaryChars);

	const byName = {};
	for (const [name, bucket] of [...acc.tool.byName.entries()].sort(([a], [b]) => a.localeCompare(b))) {
		byName[name] = bucket;
	}

	const promptTotal = actual.input + actual.cacheRead + actual.cacheWrite;
	const retrieval = acc.retrieval;
	return {
		tool: TOOL,
		version: VERSION,
		files: acc.files,
		records: {
			total: acc.records,
			byType: sortedMapObject(acc.byType),
			messagesByRole: sortedMapObject(acc.messagesByRole),
			malformedLines: acc.malformedLines,
			duplicatesSkipped: acc.duplicatesSkipped,
		},
		tokens: { actual, bySource: sources },
		cache: {
			readTokens: actual.cacheRead,
			writeTokens: actual.cacheWrite,
			promptTokens: promptTotal,
			readShare: promptTotal > 0 ? round6(actual.cacheRead / promptTotal) : null,
			writeShare: promptTotal > 0 ? round6(actual.cacheWrite / promptTotal) : null,
		},
		cost: {
			loggedUsd,
			loggedEntries,
			unknownEntries,
			estimatedUsd: null,
			estimate: "not computed",
		},
		tools: {
			calls: acc.tool.calls,
			callArgChars: acc.tool.callArgChars,
			results: acc.tool.results,
			textChars: acc.tool.textChars,
			imageChars: acc.tool.imageChars,
			otherChars: acc.tool.otherChars,
			totalChars: acc.tool.totalChars,
			firstResultChars: acc.tool.firstResultChars,
			maxResultChars: acc.tool.maxResultChars,
			byName,
		},
		compactions: {
			count: acc.compaction.count,
			summaryChars: acc.compaction.summaryChars,
			reportedTokensBeforeEntries: acc.compaction.reportedTokensBeforeEntries,
			reportedTokensBeforeTotal: acc.compaction.reportedTokensBeforeTotal,
			repeated,
			contextAfter: {
				samples: acc.compaction.afterContextSamples,
				totalTokens: acc.compaction.afterContextTotal,
				maxTokens: acc.compaction.afterContextMax,
				lastTokens: acc.compaction.afterContextLast,
				meanTokens:
					acc.compaction.afterContextSamples > 0
						? round6(acc.compaction.afterContextTotal / acc.compaction.afterContextSamples)
						: null,
			},
		},
		retrieval: {
			toolCalls: retrieval.toolCalls,
			duplicateCalls: retrieval.duplicateCalls,
			reRetrievedAfterCompaction: retrieval.reRetrievedAfterCompaction,
			reRetrievedShare:
				retrieval.toolCalls > 0 ? round6(retrieval.reRetrievedAfterCompaction / retrieval.toolCalls) : null,
		},
		missing: { ...acc.missing },
	};
}

function formatText(report) {
	const lines = [];
	lines.push(
		`${TOOL}: ${report.files.length} file(s), ${report.records.total} record(s), ` +
			`${report.records.malformedLines} malformed line(s), ${report.records.duplicatesSkipped} duplicate(s) skipped`,
	);
	const t = report.tokens.actual;
	lines.push(
		`tokens actual: input=${t.input} cacheRead=${t.cacheRead} cacheWrite=${t.cacheWrite} ` +
			`output=${t.output} total=${t.total}`,
	);
	const sourceLine = SOURCES.map((name) => {
		const bucket = report.tokens.bySource[name];
		return `${name}=${bucket.total}/${bucket.entries}`;
	}).join(" ");
	lines.push(`tokens by source (total/entries): ${sourceLine}`);
	const cacheLine = report.cache;
	lines.push(
		`cache: readTokens=${cacheLine.readTokens} writeTokens=${cacheLine.writeTokens} ` +
			`promptTokens=${cacheLine.promptTokens} readShare=${cacheLine.readShare ?? "n/a"} writeShare=${cacheLine.writeShare ?? "n/a"}`,
	);
	lines.push(
		`cost: logged USD ${report.cost.loggedUsd.toFixed(6)} (${report.cost.loggedEntries} entries), ` +
			`unknown ${report.cost.unknownEntries} entries, estimates not computed`,
	);
	const tools = report.tools;
	lines.push(
		`tools: calls=${tools.calls} argChars=${tools.callArgChars} results=${tools.results} ` +
			`textChars=${tools.textChars} imageChars=${tools.imageChars} otherChars=${tools.otherChars} ` +
			`totalChars=${tools.totalChars} firstResultChars=${tools.firstResultChars ?? "none"} ` +
			`maxResultChars=${tools.maxResultChars}`,
	);
	for (const [name, bucket] of Object.entries(tools.byName)) {
		lines.push(
			`  tool ${name}: calls=${bucket.calls} argChars=${bucket.callArgChars} results=${bucket.results} ` +
				`chars=${bucket.totalChars}`,
		);
	}
	const comp = report.compactions;
	lines.push(
		`compactions: count=${comp.count} summaryChars=${comp.summaryChars} ` +
			`reportedTokensBefore=${comp.reportedTokensBeforeTotal} repeated=${comp.repeated.length}`,
	);
	for (const group of comp.repeated) {
		lines.push(
			`  repeated: ${group.count}x ${group.summaryChars} chars, span=${group.spanSeconds === null ? "unknown" : `${group.spanSeconds}s`}`,
		);
	}
	const afterCompaction = comp.contextAfter;
	lines.push(
		`compaction context after: samples=${afterCompaction.samples} meanTokens=${afterCompaction.meanTokens ?? "n/a"} ` +
			`maxTokens=${afterCompaction.maxTokens ?? "n/a"} lastTokens=${afterCompaction.lastTokens ?? "n/a"}`,
	);
	const retrieval = report.retrieval;
	lines.push(
		`retrieval: toolCalls=${retrieval.toolCalls} duplicateCalls=${retrieval.duplicateCalls} ` +
			`reRetrievedAfterCompaction=${retrieval.reRetrievedAfterCompaction} reRetrievedShare=${retrieval.reRetrievedShare ?? "n/a"}`,
	);
	const missing = report.missing;
	const missingLine = Object.entries(missing)
		.filter(([, value]) => value > 0)
		.map(([key, value]) => `${key}=${value}`)
		.join(" ");
	lines.push(`missing: ${missingLine || "none"}`);
	return lines.join("\n");
}

async function main() {
	const opts = parseArgs(process.argv.slice(2));
	const acc = newAccumulator();
	for (const file of opts.files) await processFile(acc, file);
	const report = finalize(acc);
	if (opts.json) process.stdout.write(`${JSON.stringify(report)}\n`);
	else process.stdout.write(`${formatText(report)}\n`);
}

main().catch((err) => {
	fail(err && err.message ? err.message : String(err));
});
