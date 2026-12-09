#!/usr/bin/env node
// Headless retro: `make retro` aggregates agent/suggestions.jsonl into a dated digest
// and writes agent/retro/last-run.txt, with no prompt, no UI and no model call.
//
// Why it exists: `/retro` in the pi session does the same aggregation, but only when a
// person types it. The suggestion box therefore grew to 207 entries nobody read
// (Radar Vol. 35 blips 25 and 11, harness quality evaluation blip 29). What runs this
// is a person: `make retro`, or `systemd/pi-retro.timer` where that unit is installed
// — this host has no user systemd bus, so no timer here. scripts/harness-check.sh warns
// when last-run.txt is more than RETRO_MAX_AGE_DAYS old (14), and
// agent/extensions/session-nudge.ts reads that same line to say at session start when
// the window has passed, because a machine that is not always on cannot be trusted to
// fire a schedule.
//
// Rules it keeps: it only reads the suggestion log (never deletes or rewrites an
// entry), it never touches the network, and when there is nothing to aggregate it says
// so in the run record instead of writing an empty digest.
//
// The per-signature table is still rendered by the extension that owns `/retro`, so the
// scheduled digest and the `/retro` digest cannot drift apart. What this file adds on
// top is the clustering: a signature is a hash of the whole message, so 2408 rows came
// out as 2013 signatures and the top rows were the least informative ones. Rows are
// normalised (paths, shas, durations, pids, sizes, quoted blobs, trailing exit codes)
// before they are grouped, so one failure keeps one line however it was worded; and a
// cluster that went silent gets the commits on `main` from its silent window as
// `possibly fixed by`, a join by time and never a claim of proof.
//
// Usage:
//   make retro
//   node scripts/retro.mjs [--agent-dir DIR] [--now ISO] [--since DATE] [--top N] [--json]
//   node scripts/retro.mjs [--out FILE]          # digest path instead of agent/retro/<day>.md
//   RETRO_SUGGESTIONS=<file> node scripts/retro.mjs   # read a fixture instead of the log
//   PI_RETRO_REPO=<dir> node scripts/retro.mjs        # git log the fixture repo, for tests

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
// The tests point this at a throwaway repository; the scheduled run uses the checkout.
const gitRoot = path.resolve(process.env.PI_RETRO_REPO || repoRoot);

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? "" : process.argv[i + 1] || "";
}
const has = (name) => process.argv.includes(`--${name}`);

const suggestionsOverride = process.env.RETRO_SUGGESTIONS || "";
const agentDir = path.resolve(
  arg("agent-dir") || process.env.PI_AGENT_DIR || (suggestionsOverride ? path.dirname(path.resolve(suggestionsOverride)) : path.join(repoRoot, "agent")),
);
const logPath = suggestionsOverride ? path.resolve(suggestionsOverride) : path.join(agentDir, "suggestions.jsonl");
const retroDir = path.join(agentDir, "retro");
const recordPath = path.join(retroDir, "last-run.txt");

const now = arg("now") ? new Date(arg("now")) : new Date();
if (Number.isNaN(now.getTime())) {
  console.error(`retro: --now is not a date: ${arg("now")}`);
  process.exit(2);
}

const since = arg("since") ? new Date(arg("since")) : null;
if (since && Number.isNaN(since.getTime())) {
  console.error(`retro: --since is not a date: ${arg("since")}`);
  process.exit(2);
}
const topN = Number(arg("top") || 15);
if (!Number.isInteger(topN) || topN < 1) {
  console.error(`retro: --top wants a positive whole number: ${arg("top")}`);
  process.exit(2);
}

// The extension reads PI_CODING_AGENT_DIR at import time for the digest's "Source log"
// line, so point it at the directory this run actually read before importing it.
process.env.PI_CODING_AGENT_DIR = agentDir;

const { aggregate, renderReport } = await import(
  new URL("../agent/extensions/feedback-flywheel.ts", import.meta.url).href
);

// The learner queue is swept by the same weekly timer, from the extension that owns
// the queue: `learn gc` archives the evidence files whose outcome row is older than a
// fortnight, keeps the ones still open or still recent, and never deletes a row. It is
// here and not in a second timer because this is the only sweep a fresh install gets,
// and a gc nobody schedules is the same as no gc.
const { learnGc } = await import(
  new URL("../agent/extensions/self-learn.ts", import.meta.url).href
).catch(() => ({ learnGc: null }));
let queueLine = "skipped: the learner extension could not be loaded";
try {
  if (learnGc) queueLine = (await learnGc({ now: now.getTime() })).line;
} catch (error) {
  // A queue that cannot be swept is never a reason to lose the retro record.
  queueLine = `skipped: ${error instanceof Error ? error.message : String(error)}`;
}

function readEntries() {
  let raw;
  try {
    raw = fs.readFileSync(logPath, "utf8");
  } catch {
    return [];
  }
  const out = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line);
      if (entry && typeof entry.ts === "string" && typeof entry.signature === "string") out.push(entry);
    } catch {
      // A malformed line is not a reason to lose the rest; `/retro` skips it too.
    }
  }
  return out;
}

// ---- clustering -----------------------------------------------------------

const ABS_PATH = /\/(?:home|Users|tmp|var|private|mnt|opt)\/[^\s"'`)]*/g;
const SHA = /\b[0-9a-f]{7,40}\b/g;
const PID = /\bpid[ =:#]*\d+\b/gi;
const DURATION = /\b\d+(?:\.\d+)?\s?(?:ms|s|secs?|seconds?|mins?|minutes?|hours?|hrs?)\b/g;
const SIZE = /\b\d+(?:\.\d+)?\s?(?:bytes|byte|KB|MB|GB|KiB|MiB|GiB)\b/g;
const LINE_NO = /\bline \d+/gi;
const LONG_QUOTED = /"[^"]{41,}"|'[^']{41,}'/g;
const EXIT_STATUS = /\s*command exited with code (\d+)\.?\s*$/i;

/**
 * The part of a message that makes two identical failures identical.
 *
 * Returns the normalised text, or `<tool> exit <n>` when the message carried nothing
 * but a trailing exit status: those cluster by status, which is all they say. When
 * there is text as well, the status is kept after it as `exit <n>` — stripping it
 * would merge a timeout (143) into a failed command (1).
 */
export function clusterOf(message, tool) {
  const name = tool || "-";
  let text = String(message ?? "");
  const status = text.match(EXIT_STATUS);
  if (status) text = text.slice(0, status.index);
  text = text
    .replace(ABS_PATH, "<path>")
    .replace(LONG_QUOTED, "<quoted>")
    .replace(PID, "pid <n>")
    .replace(SHA, "<sha>")
    .replace(DURATION, "<duration>")
    .replace(SIZE, "<size>")
    .replace(LINE_NO, "line <n>")
    .replace(/\s+/g, " ")
    .trim();
  // The status stays, as `exit <n>`: stripping it outright would merge exit 1 and
  // exit 143 into one row, and a 143 is a timeout, not a failed command.
  if (!text) return status ? `${name} exit ${status[1]}` : `${name} (no message)`;
  return status ? `${text} exit ${status[1]}` : text;
}

function flat(text) {
  return String(text ?? "").replace(/\s+/g, " ").trim();
}

function clip(text, max) {
  const s = flat(text);
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

function buildClusters(entries) {
  const clusters = new Map();
  for (const entry of entries) {
    const tool = entry.tool ?? "-";
    const label = clusterOf(entry.message, tool);
    const key = `${entry.kind}|${tool}|${label}`;
    let c = clusters.get(key);
    if (!c) {
      c = {
        key,
        label,
        kind: entry.kind,
        tool,
        count: 0,
        first: entry.ts,
        last: entry.ts,
        signatures: new Set(),
        example: flat(entry.message),
      };
      clusters.set(key, c);
    }
    c.count += 1;
    if (entry.ts < c.first) c.first = entry.ts;
    if (entry.ts > c.last) c.last = entry.ts;
    c.signatures.add(entry.signature);
    const message = flat(entry.message);
    if (message && (!c.example || message.length < c.example.length)) c.example = message;
  }
  const rows = [...clusters.values()]
    .map((c) => ({ ...c, signatures: c.signatures.size }))
    .sort((a, b) => b.count - a.count || b.last.localeCompare(a.last));
  return rows;
}

// ---- possibly fixed by ----------------------------------------------------

const AREAS = ["bin/", "agent/extensions/", "scripts/", "git-hooks/"];

function git(args) {
  const out = spawnSync("git", ["-C", gitRoot, ...args], { encoding: "utf8" });
  return out.status === 0 ? out.stdout : "";
}

/**
 * The commits in a cluster's silent window that touch the tool's own area.
 *
 * A join by time, not a proof: nothing here knows which commit fixed what, so the
 * digest labels it `possibly fixed by` and prints nothing when the window is empty.
 */
function commitsSince(iso) {
  const ref = git(["rev-parse", "--verify", "--quiet", "main"]) ? "main" : "HEAD";
  const out = git(["log", ref, `--since=${iso}`, "--format=%h %s", "--", ...AREAS]);
  return out
    .split("\n")
    .filter(Boolean)
    .slice(0, 3)
    .map((line) => ({ sha: line.slice(0, line.indexOf(" ")), subject: line.slice(line.indexOf(" ") + 1) }));
}

function withFixes(rows) {
  const cutoff = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString();
  return rows.map((c) => {
    if (c.count < 3 || c.last >= cutoff) return { ...c, possiblyFixedBy: [] };
    return { ...c, possiblyFixedBy: commitsSince(c.last) };
  });
}

// ---- digest ---------------------------------------------------------------

function renderClusters(rows, total) {
  const lines = [
    `# Harness retro — ${now.toISOString().slice(0, 10)}`,
    "",
    `${total} recorded problems in ${signatures} distinct signatures.`,
    "",
    `## Top ${Math.min(rows.length, topN)} clusters`,
    "",
    "| # | count | kind | tool | first seen | last seen | signatures | cluster | example |",
    "| - | ----- | ---- | ---- | ---------- | --------- | ---------- | ------- | ------- |",
  ];
  rows.slice(0, topN).forEach((c, i) => {
    lines.push(
      `| ${i + 1} | ${c.count} | ${c.kind} | ${c.tool} | ${c.first.slice(0, 10)} | ${c.last.slice(0, 10)} | ${c.signatures} | ${clip(c.label, 80).replace(/\|/g, "\\|")} | ${clip(c.example, 120).replace(/\|/g, "\\|")} |`,
    );
  });
  const fixed = [];
  rows.slice(0, topN).forEach((c, i) => {
    if (!c.possiblyFixedBy.length) return;
    fixed.push(
      `- ${i + 1}. \`${clip(c.label, 60)}\` (${c.count} rows, last seen ${c.last.slice(0, 10)}): ` +
        c.possiblyFixedBy.map((commit) => `${commit.sha} ${commit.subject}`).join(" · "),
    );
  });
  if (fixed.length) lines.push("", "## Possibly fixed by", "", "A join by time, not a proof: these commits landed after the cluster went quiet.", "", ...fixed);
  return lines.join("\n");
}

// ---- run ------------------------------------------------------------------

const allEntries = readEntries();
const entries = since ? allEntries.filter((entry) => Date.parse(entry.ts) >= since.getTime()) : allEntries;

// The previous run's epoch is the only watermark that survives between runs, so "new"
// means "recorded after the last retro ran" and not "new signature".
function previousRunEpoch() {
  try {
    const raw = fs.readFileSync(recordPath, "utf8");
    const value = (raw.match(/^ran_epoch=(\d+)$/m) || [])[1];
    return value ? Number(value) : null;
  } catch {
    return null;
  }
}

const previous = previousRunEpoch();
const entriesNew = entries.filter((entry) => {
  const ts = Date.parse(entry.ts);
  return Number.isNaN(ts) ? false : previous === null || ts / 1000 > previous;
}).length;

const groups = aggregate(entries);
const signatures = groups.length;
const clusters = withFixes(buildClusters(entries));

if (has("json")) {
  console.log(
    JSON.stringify(
      {
        day: now.toISOString().slice(0, 10),
        total: entries.length,
        signatures,
        since: since ? since.toISOString() : null,
        clusters,
      },
      null,
      2,
    ),
  );
  process.exit(0);
}

fs.mkdirSync(retroDir, { recursive: true });

let digest = "none";
let note = "no digest written";

if (entries.length === 0) {
  note = "no suggestions recorded yet — nothing to aggregate, no digest written";
} else {
  digest = arg("out") ? path.resolve(arg("out")) : path.join(retroDir, `${now.toISOString().slice(0, 10)}.md`);
  // The per-signature table comes from the extension, minus its title and count line:
  // the digest's first line and its per-signature section stay what they always were.
  const legacy = renderReport(groups, entries.length, now.toISOString().slice(0, 10)).split("\n").slice(4).join("\n");
  const body = [renderClusters(clusters, entries.length), "", "## Signatures (top 40)", "", legacy].join("\n");
  fs.mkdirSync(path.dirname(digest), { recursive: true });
  fs.writeFileSync(digest, `${body}\n`, "utf8");
  note = `${signatures} signatures, ${entries.length} entries${previous === null ? " (first recorded run)" : `, ${entriesNew} since the last run`}`;
}

const lines = [
  "# written by `make retro` via scripts/retro.mjs — local state, gitignored",
  `ran_at=${now.toISOString()}`,
  `ran_epoch=${Math.floor(now.getTime() / 1000)}`,
  `entries_seen=${entries.length}`,
  `entries_new=${entriesNew}`,
  `digest=${digest}`,
  `note=${note}`,
  // The queue half of the same weekly sweep: `agent/proposals/queue/` holds the
  // evidence file a learner read and, after the run, a finished log that nothing
  // pruned (97 files on 2026-12-08). Archive, never delete.
  `queue=${queueLine}`,
];
fs.writeFileSync(recordPath, `${lines.join("\n")}\n`);
console.log(`retro: ${note} → ${path.relative(process.cwd(), recordPath)}`);
if (digest !== "none") console.log(`retro: digest ${path.relative(process.cwd(), digest)}`);
console.log(`retro: proposal queue — ${queueLine}`);
