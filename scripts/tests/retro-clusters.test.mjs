// The retro digest clusters its rows, and names what may have fixed the ones that went quiet.
//
// Why this exists: a signature is a hash of the whole message, so one failure worded two ways
// became two rows — 2408 rows came out as 2013 signatures and the top of the table was the least
// informative part of it. `scripts/retro.mjs` now normalises (paths, shas, durations, pids, sizes,
// quoted blobs, trailing exit codes) before grouping, and joins a cluster that went silent to the
// commits on `main` from its silent window as `possibly fixed by` — by time, never by proof.
//
// The cases pinned here, one per behaviour the spec promised:
//
//   1. rows differing only in a path, a sha and a duration are one cluster of 3 signatures;
//   2. exit-status-only rows cluster by status (`bash exit 1`), not by command;
//   3. a cluster silent for 8 days gets the commits that touch `bin/` in its window, and a
//      cluster still occurring yesterday gets no such line;
//   4. `--json` is one object whose first cluster is the biggest;
//   5. an empty window prints no `possibly fixed by` and still renders the digest;
//   6. the suggestion log is untouched byte-for-byte, and no digest is written when it is empty.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const RETRO = path.join(REPO, "scripts/retro.mjs");

const DAY = 24 * 60 * 60 * 1000;
const ago = (days) => new Date(Date.now() - days * DAY).toISOString();

function tmp(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `retro-clusters-${name}-`));
}

function writeLog(dir, rows) {
  const file = path.join(dir, "suggestions.jsonl");
  fs.writeFileSync(file, rows.map((row) => `${JSON.stringify(row)}\n`).join(""), "utf8");
  return file;
}

function row(ts, message, extra = {}) {
  return { ts, kind: "tool-error", tool: "bash", message, ...extra };
}

function run(args, env = {}) {
  const out = spawnSync(process.execPath, [RETRO, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
  return out;
}

function digestOf(dir, env = {}) {
  const file = path.join(dir, "digest.md");
  const out = run(["--out", file], env);
  assert.equal(out.status, 0, `retro failed: ${out.stderr}`);
  return fs.readFileSync(file, "utf8");
}

function gitFixture(dir, { commitPaths = ["bin/x"], daysAgo = 6 } = {}) {
  const git = (args, env = {}) =>
    spawnSync("git", ["-C", dir, ...args], {
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@example.invalid",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@example.invalid",
        ...env,
      },
    });
  assert.equal(spawnSync("git", ["init", "-q", dir]).status, 0);
  for (const p of commitPaths) {
    fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
    fs.writeFileSync(path.join(dir, p), `${p}\n`);
  }
  const date = new Date(Date.now() - daysAgo * DAY).toISOString();
  git(["add", "-A"]);
  const commit = git(["commit", "-qm", "touch the tool's own area"], {
    GIT_AUTHOR_DATE: date,
    GIT_COMMITTER_DATE: date,
  });
  assert.equal(commit.status, 0, commit.stderr);
  return dir;
}

test("rows differing only in a path, a sha and a duration are one cluster", () => {
  const dir = tmp("normalise");
  const log = writeLog(dir, [
    row(ago(3), "cd /home/alice/proj && run failed at 4a1b2c3 after 12s", { signature: "sig1" }),
    row(ago(2), "cd /home/bob/app && run failed at 9f8e7d6 after 7s", { signature: "sig2" }),
    row(ago(1), "cd /tmp/zz9 && run failed at 1a2b3c4d5e after 1.5s", { signature: "sig3" }),
  ]);
  const digest = digestOf(dir, { RETRO_SUGGESTIONS: log });
  assert.match(digest, /\| 1 \| 3 \| tool-error \| bash \| [^|]+ \| [^|]+ \| 3 \| /);
  assert.match(digest, /3 recorded problems in 3 distinct signatures\./);
});

test("exit-status-only rows cluster by status, not by command", () => {
  const dir = tmp("status");
  const log = writeLog(dir, [
    row(ago(2), "Command exited with code 1", { signature: "a" }),
    row(ago(1), "Command exited with code 1", { signature: "b" }),
    row(ago(1), "Command exited with code 143", { signature: "c" }),
  ]);
  const digest = digestOf(dir, { RETRO_SUGGESTIONS: log });
  assert.match(digest, /bash exit 1/);
  assert.match(digest, /bash exit 143/);
  assert.match(digest, /\| 2 \| tool-error \| bash /);
});

test("a silent cluster gets the commits from its window; a live one does not", () => {
  const dir = tmp("fixed");
  const repo = gitFixture(tmp("gitrepo"));
  const log = writeLog(dir, [
    row(ago(8), "spawn refused: dirty tree", { signature: "s1" }),
    row(ago(8), "spawn refused: dirty tree", { signature: "s2" }),
    row(ago(8), "spawn refused: dirty tree", { signature: "s3" }),
    row(ago(8), "spawn refused: dirty tree", { signature: "s4" }),
    row(ago(1), "guard said no", { signature: "g1" }),
    row(ago(1), "guard said no", { signature: "g2" }),
  ]);
  const digest = digestOf(dir, { RETRO_SUGGESTIONS: log, PI_RETRO_REPO: repo });
  assert.match(digest, /## Possibly fixed by/);
  const section = digest.split("## Possibly fixed by")[1].split("## Signatures")[0];
  assert.match(section, /spawn refused: dirty tree/);
  assert.doesNotMatch(section, /guard said no/);
});

test("--json is one object whose first cluster is the biggest", () => {
  const dir = tmp("json");
  const log = writeLog(dir, [
    row(ago(2), "one", { signature: "a" }),
    row(ago(2), "one", { signature: "b" }),
    row(ago(2), "one", { signature: "c" }),
    row(ago(1), "two", { signature: "d" }),
  ]);
  const out = run(["--json"], { RETRO_SUGGESTIONS: log });
  assert.equal(out.status, 0, out.stderr);
  const parsed = JSON.parse(out.stdout);
  assert.equal(parsed.clusters[0].count, 3);
  assert.equal(parsed.total, 4);
});

test("an empty window prints no possibly-fixed-by and still renders", () => {
  const dir = tmp("emptywindow");
  const repo = gitFixture(tmp("gitquiet"), { commitPaths: ["docs/readme.md"] });
  const log = writeLog(dir, [
    row(ago(8), "spawn refused: dirty tree", { signature: "s1" }),
    row(ago(8), "spawn refused: dirty tree", { signature: "s2" }),
    row(ago(8), "spawn refused: dirty tree", { signature: "s3" }),
  ]);
  const digest = digestOf(dir, { RETRO_SUGGESTIONS: log, PI_RETRO_REPO: repo });
  assert.doesNotMatch(digest, /Possibly fixed by/);
  assert.match(digest, /^# Harness retro — \d{4}-\d{2}-\d{2}$/m);
  assert.match(digest, /3 recorded problems in 3 distinct signatures\./);
});

test("the log is untouched, and an empty log writes no digest", () => {
  const dir = tmp("readonly");
  const real = path.join(REPO, "agent/suggestions.jsonl");
  const fixture = [
    row(ago(2), "one", { signature: "a" }),
    row(ago(2), "one", { signature: "b" }),
  ];
  const source = fs.existsSync(real) ? path.join(dir, "copy.jsonl") : path.join(dir, "suggestions.jsonl");
  fs.writeFileSync(source, fs.existsSync(real) ? fs.readFileSync(real) : fixture.map((r) => `${JSON.stringify(r)}\n`).join(""));
  const before = fs.readFileSync(source);

  const out = path.join(dir, "digest.md");
  const result = run(["--out", out], { RETRO_SUGGESTIONS: source });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(fs.existsSync(out));
  assert.equal(Buffer.compare(before, fs.readFileSync(source)), 0, "the suggestion log was rewritten");

  const emptyDir = tmp("emptylog");
  const empty = writeLog(emptyDir, []);
  const noDigest = path.join(emptyDir, "digest.md");
  const silent = run(["--out", noDigest], { RETRO_SUGGESTIONS: empty });
  assert.equal(silent.status, 0, silent.stderr);
  assert.equal(fs.existsSync(noDigest), false, "an empty log wrote a digest");
});
