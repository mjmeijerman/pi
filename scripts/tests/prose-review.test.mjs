// Tests for .github/scripts/prose-review.mjs and the workflow that calls it.
//
// The point: the review's prompt and its parsing are the thing under review
// here, not the model's opinion. Everything below runs offline — no secret, no
// endpoint, no network — so a broken prompt is red in a second instead of a
// silently different review on the next instruction PR.
//
// The last test reads the workflow's own `paths:` filter and compares it with
// the script's list: a trigger that fires for different files than the script
// reviews is a review that never sees what it was started for.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
	ATTEMPTS,
	INSTRUCTION_PATHS,
	MAX_BODY_CHARS,
	MAX_CHANGED_LINES,
	MAX_OUTPUT_TOKENS,
	MIN_OUTPUT_TOKENS,
	QUESTIONS,
	buildRequest,
	changedLineCount,
	diagnose,
	diffPaths,
	isInstructionPath,
	parseAnswer,
	parseMaxTokens,
	redact,
	renderComment,
	sameClaim,
	verifyFindings,
} from "../../.github/scripts/prose-review.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const SCRIPT = join(ROOT, ".github/scripts/prose-review.mjs");
const WORKFLOW = join(ROOT, ".github/workflows/prose-review.yml");

// A real-looking instruction diff: one AGENTS.md rule and one SKILL.md edit.
const DIFF = [
	"diff --git a/agent/AGENTS.md b/agent/AGENTS.md",
	"--- a/agent/AGENTS.md",
	"+++ b/agent/AGENTS.md",
	"@@ -1,3 +1,4 @@",
	" # Global rules",
	" ",
	"-Use `make pr-check` before the PR goes out.",
	"+Use `make pr-review` before the PR goes out.",
	"diff --git a/agent/skills/jev/SKILL.md b/agent/skills/jev/SKILL.md",
	"--- a/agent/skills/jev/SKILL.md",
	"+++ b/agent/skills/jev/SKILL.md",
	"@@ -1,2 +1,3 @@",
	" # jev",
	"+Ask jev before every tool call.",
	"",
].join("\n");

function run(args, input, env = {}) {
	const result = spawnSync(process.execPath, [SCRIPT, ...args], {
		cwd: ROOT,
		input,
		encoding: "utf8",
		env: { ...process.env, PROSE_REVIEW_API_KEY: "", PROSE_REVIEW_MAX_TOKENS: "", ...env },
	});
	return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

// A diff with an exact number of changed lines, so the cap can be tested from
// both sides instead of only "some big diff".
function diffWithChangedLines(n) {
	const lines = ["diff --git a/agent/AGENTS.md b/agent/AGENTS.md", "--- a/agent/AGENTS.md", "+++ b/agent/AGENTS.md", "@@ -1 +1 @@"];
	for (let i = 0; i < n; i += 1) lines.push(`+rule ${i}`);
	return `${lines.join("\n")}\n`;
}

test("--dry-run prints the request with all five questions, in order", () => {
	const { status, stdout, stderr } = run(["--dry-run", "--root", ROOT], DIFF);
	assert.equal(status, 0, stderr);
	const request = JSON.parse(stdout);

	assert.equal(request.messages.length, 2);
	const user = request.messages[1].content;
	for (const [i, question] of QUESTIONS.entries()) {
		assert.ok(user.includes(`${i + 1}. ${question}`), `question ${i + 1} missing from the request`);
	}
	assert.equal(QUESTIONS.length, 5);
});

test("the request caps the output tokens and sends temperature 0", () => {
	const request = buildRequest({ diff: DIFF, commands: [], files: [], contents: "" });
	assert.equal(request.max_tokens, MAX_OUTPUT_TOKENS);
	assert.equal(MAX_OUTPUT_TOKENS, 700);
	assert.equal(request.temperature, 0);
	assert.match(request.messages[0].content, /at most 700 output tokens/i);
});

test("the request names the commands that exist, so question 2 is answerable", () => {
	const { stdout } = run(["--dry-run", "--root", ROOT], DIFF);
	const user = JSON.parse(stdout).messages[1].content;
	assert.match(user, /Commands that exist in the tree/);
	assert.ok(user.includes("pr-gate.sh"), "scripts/pr-gate.sh should be in the command inventory");
	assert.ok(user.includes("make pr-check"), "the Makefile target should be in the command inventory");
	assert.ok(user.includes("agent/AGENTS.md"), "the instruction file list should be in the request");
});

test("the current text of the changed instruction files is in the request", () => {
	const request = buildRequest({
		diff: DIFF,
		commands: [],
		files: ["agent/AGENTS.md"],
		contents: "### agent/AGENTS.md\n\n```\nNever merge on main.\n```",
	});
	assert.match(request.messages[1].content, /Never merge on main/);
});

test(`a diff of exactly ${MAX_CHANGED_LINES} changed lines is reviewed`, () => {
	const { status, stdout, stderr } = run(["--dry-run", "--root", ROOT], diffWithChangedLines(MAX_CHANGED_LINES));
	assert.equal(status, 0, stderr);
	assert.ok(JSON.parse(stdout).messages);
});

test(`a diff of ${MAX_CHANGED_LINES + 1} changed lines is refused before any request`, () => {
	const { status, stdout, stderr } = run(["--dry-run", "--root", ROOT], diffWithChangedLines(MAX_CHANGED_LINES + 1));
	assert.equal(status, 3);
	assert.equal(stdout, "", "a refused review must not print a request");
	assert.match(stderr, /refused/);
	assert.match(stderr, /cap is 400/);
});

test("an empty diff is an error, not an empty review", () => {
	const { status, stderr } = run(["--dry-run", "--root", ROOT], "\n\n");
	assert.equal(status, 2);
	assert.match(stderr, /empty diff/);
});

test("live mode without an API key says not configured and exits 4", () => {
	const { status, stdout, stderr } = run(["--root", ROOT], DIFF);
	assert.equal(status, 4);
	assert.equal(stdout, "");
	assert.match(stderr, /not configured/);
	assert.match(stderr, /PROSE_REVIEW_API_KEY/);
});

test("changed lines count added and removed lines but not the file headers", () => {
	// One removed and one added line in AGENTS.md, one added line in the skill.
	assert.equal(changedLineCount(DIFF), 3);
	assert.equal(changedLineCount(diffWithChangedLines(7)), 7);
	assert.equal(changedLineCount(""), 0);
});

test("only instruction files are reviewed", () => {
	const paths = diffPaths(DIFF);
	assert.deepEqual(paths, ["agent/AGENTS.md", "agent/skills/jev/SKILL.md"]);
	assert.deepEqual(paths.filter(isInstructionPath), paths);
});

test("a parsed answer keeps every citation it was given", () => {
	const answer = JSON.stringify([
		{ question: 1, finding: "agent/AGENTS.md:12 contradicts agent/prompts/grill.md:4" },
		{ question: 2, finding: "agent/AGENTS.md:4 names `make pr-review`, which the Makefile does not have" },
		{ question: 3, finding: "no finding" },
		{ question: 4, finding: "no finding" },
		{ question: 5, finding: "agent/AGENTS.md:4 makes the old pr-check sentence false" },
	]);
	const parsed = parseAnswer(answer);
	assert.equal(parsed.length, 5);
	assert.match(parsed[1].finding, /agent\/AGENTS\.md:4/);
	assert.equal(parsed[2].finding, "no finding");
});

test("a fenced JSON answer is parsed, because models add fences", () => {
	const answers = QUESTIONS.map((_, i) => ({ question: i + 1, finding: "no finding" }));
	const fenced = "Here you go:\n```json\n" + JSON.stringify(answers) + "\n```\n";
	assert.equal(parseAnswer(fenced).length, 5);
});

test("an answer with the wrong number of findings is an error, not a green review", () => {
	assert.throws(() => parseAnswer(JSON.stringify([{ question: 1, finding: "no finding" }])), /expected 5 answers/);
	assert.throws(() => parseAnswer("I could not review this."), /no JSON array/);
	assert.throws(() => parseAnswer(JSON.stringify([{ question: 1, finding: "" }, { question: 2, finding: "x" }, { question: 3, finding: "x" }, { question: 4, finding: "x" }, { question: 5, finding: "x" }])), /has no finding/);
});

test("the comment is one line per question, with no score and no verdict", () => {
	const comment = renderComment(
		QUESTIONS.map((_, i) => ({ question: i + 1, label: `label ${i + 1}`, finding: "no finding" })),
		{ model: "test-model" },
	);
	const numbered = comment.split("\n").filter((line) => /^\d\. /.test(line));
	assert.equal(numbered.length, 5);
	assert.match(comment, /^<!-- prose-review -->$/m);
	assert.doesNotMatch(comment, /looks good|score|grade|approved/i);
});

// A fake endpoint on 127.0.0.1: a request that never leaves the machine, so
// the failure paths are tested as code instead of as a once-a-month surprise.
// `replies` is consumed in order; the last one repeats, so a retry sees it too.
async function withFakeEndpoint(replies, fn) {
	const calls = [];
	const server = createServer((req, res) => {
		let body = "";
		req.on("data", (chunk) => (body += chunk));
		req.on("end", () => {
			calls.push({ authorization: req.headers.authorization, body });
			const reply = replies[Math.min(calls.length - 1, replies.length - 1)];
			const text = typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body);
			res.writeHead(reply.status, { "content-type": "application/json" });
			res.end(text);
		});
	});
	await new Promise((done) => server.listen(0, "127.0.0.1", done));
	const { port } = server.address();
	try {
		return await fn({ endpoint: `http://127.0.0.1:${port}/v1/chat/completions`, calls });
	} finally {
		await new Promise((done) => server.close(done));
	}
}

const GOOD_ANSWER = JSON.stringify(QUESTIONS.map((_, i) => ({ question: i + 1, finding: "no finding" })));
const OK_JSON = { model: "test-model", choices: [{ message: { role: "assistant", content: GOOD_ANSWER }, finish_reason: "stop" }] };

const FAKE_KEY = "sk-fake-" + "z".repeat(20); // 28 bytes, known, and never real.

// Async, not spawnSync: the fake endpoint lives in this process, so a blocking
// spawn would deadlock the server that has to answer the child.
function liveRun(endpoint, env = {}) {
	return new Promise((done) => {
		const child = spawn(process.execPath, [SCRIPT, "--root", ROOT], {
			cwd: ROOT,
			env: {
				...process.env,
				PROSE_REVIEW_API_KEY: FAKE_KEY,
				PROSE_REVIEW_ENDPOINT: endpoint,
				PROSE_REVIEW_MODEL: "deepseek-v4-flash",
				PROSE_REVIEW_RETRY_DELAY_MS: "0",
				PROSE_REVIEW_MAX_TOKENS: "",
				...env,
			},
		});
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk) => (stdout += chunk));
		child.stderr.on("data", (chunk) => (stderr += chunk));
		child.on("close", (status) => done({ status, stdout, stderr }));
		child.stdin.end(DIFF);
	});
}

test("a non-2xx names the status, the model and the body snippet, and exits 5", async () => {
	const body = { error: { message: "Model deepseek-v4-flash does not exist", type: "invalid_request_error" } };
	await withFakeEndpoint([{ status: 404, body }], async ({ endpoint, calls }) => {
		const { status, stdout, stderr } = await liveRun(endpoint);
		assert.equal(status, 5, stderr);
		assert.equal(stdout, "", "an API failure must not print a comment");
		assert.match(stderr, /the review did not run/);
		assert.match(stderr, /status: 404/);
		assert.match(stderr, /model: deepseek-v4-flash/);
		assert.match(stderr, /model not found/);
		assert.match(stderr, /does not exist/, "the body snippet must reach the reader");
		assert.equal(calls.length, 1, "a 4xx that names the request is not retried");
	});
});

test("an empty answer names the model, the token cap and the attempts", async () => {
	const body = {
		model: "deepseek-flash",
		choices: [{ message: { role: "assistant", content: "", reasoning_content: "thinking" }, finish_reason: "length" }],
		usage: { completion_tokens: MAX_OUTPUT_TOKENS, completion_tokens_details: { reasoning_tokens: MAX_OUTPUT_TOKENS } },
	};
	await withFakeEndpoint([{ status: 200, body }], async ({ endpoint, calls }) => {
		const { status, stdout, stderr } = await liveRun(endpoint);
		assert.equal(status, 5, stderr);
		assert.equal(stdout, "");
		assert.match(stderr, /the review did not run/);
		assert.match(stderr, /model: deepseek-v4-flash/);
		assert.match(stderr, /token cap/);
		assert.match(stderr, /status: 200/);
		assert.match(stderr, /attempts: 2\/2/);
		assert.equal(calls.length, ATTEMPTS, "an empty answer is retried once");
	});
});

test("a 5xx is retried once and the second answer is used", async () => {
	await withFakeEndpoint([{ status: 503, body: { error: "upstream is down" } }, { status: 200, body: OK_JSON }], async ({ endpoint, calls }) => {
		const { status, stdout, stderr } = await liveRun(endpoint);
		assert.equal(status, 0, stderr);
		assert.equal(calls.length, 2, "one retry, not two");
		assert.match(stderr, /attempt 1\/2/);
		assert.match(stderr, /server error/);
		assert.equal(stdout.split("\n").filter((line) => /^\d\. /.test(line)).length, 5);
	});
});

test("a 400 is not retried: a config error does not improve on a second call", async () => {
	await withFakeEndpoint([{ status: 400, body: { error: { message: "unknown model: nope" } } }], async ({ endpoint, calls }) => {
		const { status, stderr } = await liveRun(endpoint);
		assert.equal(status, 5);
		assert.equal(calls.length, 1);
		assert.match(stderr, /attempts: 1\/2/);
		assert.match(stderr, /model not found/);
	});
});

test("an answer that is prose is a review failure (exit 1), not an infra one", async () => {
	const body = { model: "test-model", choices: [{ message: { role: "assistant", content: "I could not review this." }, finish_reason: "stop" }] };
	await withFakeEndpoint([{ status: 200, body }], async ({ endpoint }) => {
		const { status, stderr } = await liveRun(endpoint);
		assert.equal(status, 1, "a parse failure keeps exit 1, the prose-review title");
		assert.match(stderr, /no JSON array in the answer/);
		assert.match(stderr, /I could not review this/);
	});
});

test("the key never reaches the output, and its length is what a reader sees", async () => {
	const body = { error: { message: `Incorrect API key provided: ${FAKE_KEY}` } };
	await withFakeEndpoint([{ status: 401, body }], async ({ endpoint, calls }) => {
		const { status, stdout, stderr } = await liveRun(endpoint);
		assert.equal(status, 5);
		assert.equal(calls[0].authorization, `Bearer ${FAKE_KEY}`, "the header is where the key belongs");
		for (const out of [stdout, stderr]) {
			assert.ok(!out.includes(FAKE_KEY), "the key must never appear in the output");
		}
		assert.ok(stderr.includes(`<redacted ${FAKE_KEY.length}-byte key>`), stderr);
		assert.match(stderr, /bad key/);
	});
});

test("the body snippet is capped, so an HTML error page cannot flood the log", () => {
	assert.equal(MAX_BODY_CHARS, 400);
	assert.equal(diagnose({ status: 500 }), "server error: the endpoint failed on its side");
	assert.match(diagnose({ status: 200, payload: null, body: "<html>" }), /not JSON/);
	assert.match(diagnose({ status: 429, body: "" }), /rate limit/);
	assert.match(diagnose({ status: 429, body: "insufficient quota" }), /quota/);
});

test("redact replaces every occurrence and leaves the text alone without a secret", () => {
	assert.equal(
		redact(`a ${FAKE_KEY} b ${FAKE_KEY}`, FAKE_KEY),
		`a <redacted ${FAKE_KEY.length}-byte key> b <redacted ${FAKE_KEY.length}-byte key>`,
	);
	assert.equal(redact("no secret here", FAKE_KEY), "no secret here");
});

test("a 2xx diagnosis reads the shape of the answer, not words inside it", () => {
	// The reasoning text of a real answer can contain "does not exist" while
	// discussing the diff. Only a >=400 body is a verdict on the request.
	const payload = {
		choices: [{ message: { content: "", reasoning_content: "agent/prompts/x.md does not exist" }, finish_reason: "length" }],
		usage: { completion_tokens: 700 },
	};
	const body = JSON.stringify(payload);
	assert.match(diagnose({ status: 200, body, payload, text: "", maxTokens: 700 }), /token cap/);
	assert.match(diagnose({ status: 400, body, payload: null }), /model not found/);
});

test("the workflow titles the two failures differently", () => {
	const workflow = readFileSync(WORKFLOW, "utf8");
	assert.match(workflow, /::error title=prose-review-infra::the review did not run/);
	assert.match(workflow, /::error title=prose-review::the review ran/);
	assert.match(workflow, /^ {12}5\)$/m, "the workflow branches on exit 5");
	assert.match(workflow, /### prose-review-infra: the review did not run/);
	// A `*)` before `5)` swallows it: bash case takes the first match, so the
	// infra branch has to come first or exit 5 reports as a parse failure.
	assert.ok(
		workflow.indexOf("            5)") < workflow.indexOf("            *)"),
		"the exit-5 branch must be read before the catch-all",
	);
});

test("the workflow triggers on exactly the paths the script reviews", () => {
	const workflow = readFileSync(WORKFLOW, "utf8");
	const block = /^ {4}paths:\n((?: {6}- .*\n)+)/m.exec(workflow);
	assert.ok(block, "the workflow has no pull_request paths block");
	const paths = block[1]
		.split("\n")
		.filter(Boolean)
		.map((line) => line.replace(/^ {6}- /, ""));
	assert.deepEqual(paths, INSTRUCTION_PATHS);

	const workflowGlobs = paths.map((p) => p.replace(/\*\*\/\*?/g, "").replace(/\*\*$/g, ""));
	for (const sample of ["agent/AGENTS.md", "agent/prompts/grill.md", "agent/skills/jev/SKILL.md"]) {
		assert.ok(isInstructionPath(sample), `${sample} should be reviewed`);
		assert.ok(
			workflowGlobs.some((glob) => sample.replace(/\/[^/]+$/, "/").startsWith(glob.replace(/\/[^/]+$/, "/"))),
			`${sample} should trigger the workflow`,
		);
	}
	assert.match(workflow, /\.github\/scripts\/prose-review\.mjs/);
	assert.match(workflow, /not configured/);
	assert.match(workflow, /refused/);
});

// --- the output-token cap is a variable ------------------------------------
//
// A DeepSeek reasoning model spends max_tokens on hidden reasoning before it
// writes a word: 700 tokens of reasoning_content, finish_reason "length", and
// an empty answer. The cap that fits gpt-4.1-mini therefore cannot fit the
// review at all, and the answer is a number a human sets, not a constant.

test("PROSE_REVIEW_MAX_TOKENS reaches the request body and the prompt", () => {
	const { status, stdout, stderr } = run(["--dry-run", "--root", ROOT], DIFF, { PROSE_REVIEW_MAX_TOKENS: "4000" });
	assert.equal(status, 0, stderr);
	const request = JSON.parse(stdout);
	assert.equal(request.max_tokens, 4000, "--dry-run prints the cap it would send");
	assert.match(request.messages[0].content, /at most 4000 output tokens/i);
});

test("an unset cap keeps the default", () => {
	assert.equal(parseMaxTokens(undefined), MAX_OUTPUT_TOKENS);
	assert.equal(parseMaxTokens(""), MAX_OUTPUT_TOKENS);
	assert.equal(MAX_OUTPUT_TOKENS, 700);
	const { status, stdout, stderr } = run(["--dry-run", "--root", ROOT], DIFF, { PROSE_REVIEW_MAX_TOKENS: "" });
	assert.equal(status, 0, stderr);
	assert.equal(JSON.parse(stdout).max_tokens, MAX_OUTPUT_TOKENS);
});

test("a non-integer cap is a usage error, not a silent fallback", () => {
	for (const bad of ["four thousand", "4000.5", "-4000", "4e3", "4000 tokens"]) {
		const { status, stdout, stderr } = run(["--dry-run", "--root", ROOT], DIFF, { PROSE_REVIEW_MAX_TOKENS: bad });
		assert.equal(status, 5, `"${bad}" should be refused`);
		assert.equal(stdout, "", "a refused cap must not print a request");
		assert.match(stderr, /PROSE_REVIEW_MAX_TOKENS/);
		assert.match(stderr, /not a positive integer/);
	}
});

test("a cap under the floor is refused: one token cannot fit five findings", () => {
	for (const small of ["1", String(MIN_OUTPUT_TOKENS - 1)]) {
		const { status, stderr } = run(["--dry-run", "--root", ROOT], DIFF, { PROSE_REVIEW_MAX_TOKENS: small });
		assert.equal(status, 5, `${small} should be refused`);
		assert.match(stderr, /below the floor/);
		assert.ok(stderr.includes(`floor of ${MIN_OUTPUT_TOKENS}`), stderr);
	}
	assert.equal(parseMaxTokens(String(MIN_OUTPUT_TOKENS)), MIN_OUTPUT_TOKENS);
	assert.equal(MIN_OUTPUT_TOKENS, 700, "the floor is the default that was measured as too small");
});

test("an empty answer at the new cap is still the token-cap diagnosis", async () => {
	const body = {
		model: "deepseek-v4-flash",
		choices: [{ message: { role: "assistant", content: "", reasoning_content: "thinking" }, finish_reason: "length" }],
		usage: { completion_tokens: 4000, completion_tokens_details: { reasoning_tokens: 4000 } },
	};
	await withFakeEndpoint([{ status: 200, body }], async ({ endpoint, calls }) => {
		const { status, stderr } = await liveRun(endpoint, { PROSE_REVIEW_MAX_TOKENS: "4000" });
		assert.equal(status, 5, stderr);
		assert.match(stderr, /token cap: the model used all 4000 output tokens/);
		assert.equal(JSON.parse(calls[0].body).max_tokens, 4000, "the cap in the request is the cap in the diagnosis");
	});
});

test("the workflow forwards the cap variable and says why a reasoning model needs it", () => {
	const workflow = readFileSync(WORKFLOW, "utf8");
	assert.match(workflow, /PROSE_REVIEW_MAX_TOKENS: \$\{\{ vars\.PROSE_REVIEW_MAX_TOKENS \}\}/);
	assert.match(workflow, /reasoning/i);
	assert.match(workflow, /billed/);
});

// --- a finding cites two lines, or it is not a finding ---------------------
//
// Measured on #302 and #303: three review rounds on one 38-line skill file, and
// two of the three findings were false — one called `bin/publish` missing (it is
// in the tree, 59 kB) and one called two unrelated rules duplicated. A finding
// nobody can check costs a round trip, so every kept finding now carries a
// citation that resolves against the tree, and the absences it asserts are
// checked. Dropped findings are named, never silently rewritten to "no finding".

const AGENTS_MD = [
	"# Global rules",
	"Never merge without permission.",
	"Keep the docs under the budget.",
	...Array.from({ length: 37 }, (_, i) => `rule ${i + 4}`),
].join("\n");

const SKILL_MD = ["# a skill", "Never push to main without permission.", "Then stop."].join("\n");
const GRILL_MD = ["# grill", "Run preflight before a PR.", "Ask one question at a time."].join("\n");
const OTHER_MD = ["# other", "Run preflight with --ci in CI.", "Nothing else."].join("\n");
const PUBLISH = "#!/bin/sh\n# publish: the boss's job\necho publish\n";

// A checkout with four instruction files and one bin/ entry: the tree a finding
// has to make sense against.
function fixtureTree() {
	const root = mkdtempSync(join(tmpdir(), "prose-cites-"));
	const write = (path, body) => {
		mkdirSync(dirname(join(root, path)), { recursive: true });
		writeFileSync(join(root, path), body);
	};
	write("agent/AGENTS.md", AGENTS_MD);
	write("agent/skills/demo/SKILL.md", SKILL_MD);
	write("agent/prompts/grill.md", GRILL_MD);
	write("agent/prompts/other.md", OTHER_MD);
	write("bin/publish", PUBLISH);
	return root;
}

const FIXTURE = fixtureTree();
const FILES = ["agent/AGENTS.md", "agent/skills/demo/SKILL.md", "agent/prompts/grill.md", "agent/prompts/other.md", "bin/publish"];
const COMMANDS = ["make pr-check", "publish", "delegate"];

function answersFrom(findings) {
	return findings.map((finding, i) => ({ question: i + 1, label: `label ${i + 1}`, finding }));
}

function verify(findings) {
	return verifyFindings(answersFrom(findings), { root: FIXTURE, files: FILES, commands: COMMANDS });
}

const NO_FINDING = ["no finding", "no finding", "no finding", "no finding", "no finding"];

test("1. a finding citing a path outside the tree becomes no finding, and the diagnosis names it", () => {
	const { answers, warnings } = verify(["agent/nope.md:3 contradicts agent/AGENTS.md:2", ...NO_FINDING.slice(1)]);
	assert.equal(answers[0].finding, "no finding");
	assert.equal(warnings.length, 1, warnings.join("\n"));
	assert.match(warnings[0], /dropped 1 finding whose citation does not resolve/);
	assert.match(warnings[0], /agent\/nope\.md is not a path in the tree/);
});

test("2. a citation past the end of the file is dropped with the same diagnosis shape", () => {
	const { answers, warnings } = verify(["agent/AGENTS.md:9999 makes the budget rule false", ...NO_FINDING.slice(1)]);
	assert.equal(answers[0].finding, "no finding");
	assert.match(warnings[0], /dropped 1 finding whose citation does not resolve/);
	assert.match(warnings[0], /agent\/AGENTS\.md:9999 is past the end of the file/);
});

test("3. a missing-command finding with one citation only becomes no finding", () => {
	const finding = 'agent/AGENTS.md:2 names `make gone-target`, which the Makefile does not have';
	const { answers, warnings } = verify(['no finding', finding, ...NO_FINDING.slice(2)]);
	assert.equal(answers[1].finding, "no finding");
	assert.match(warnings[0], /needs two citations/);
});

test("4. a missing-command finding that calls an existing path absent is dropped as false", () => {
	const finding = 'bin/publish:12 does not exist in the tree, so agent/AGENTS.md:2 is uncheckable';
	const { answers, warnings } = verify(["no finding", finding, ...NO_FINDING.slice(2)]);
	assert.equal(answers[1].finding, "no finding");
	assert.match(warnings[0], /dropped 1 false finding — bin\/publish exists in the tree/);
});

test("5. a duplicated rule quoting two files that state the same claim survives", () => {
	const finding =
		'agent/AGENTS.md:2 duplicates agent/skills/demo/SKILL.md:2 — "Never merge without permission." and "Never push to main without permission." forbid the same act without the same permission';
	const { answers, warnings } = verify([...NO_FINDING.slice(0, 3), finding, ...NO_FINDING.slice(4)]);
	assert.deepEqual(warnings, []);
	assert.equal(answers[3].finding, finding);
});

test("6. a duplicated rule quoting two files that share only a topic becomes no finding", () => {
	const finding =
		'agent/prompts/grill.md:2 duplicates agent/prompts/other.md:2 — "Run preflight before a PR." and "Run preflight with --ci in CI." say the same thing';
	const { answers, warnings } = verify([...NO_FINDING.slice(0, 3), finding, ...NO_FINDING.slice(4)]);
	assert.equal(answers[3].finding, "no finding");
	assert.match(warnings[0], /share a topic, not a claim/);
});

test("sameClaim reads the obligation, not the topic", () => {
	assert.equal(sameClaim("Never merge without permission.", "Never push to main without permission."), true);
	assert.equal(sameClaim("Run preflight before a PR.", "Run preflight with --ci in CI."), false);
	assert.equal(sameClaim("Never merge without permission.", "Run preflight before a PR."), false);
});

test("the request asks for a citation the gate can check", () => {
	const { stdout } = run(["--dry-run", "--root", ROOT], DIFF);
	const system = JSON.parse(stdout).messages[0].content;
	assert.match(system, /citation is the first token/);
	assert.match(system, /must resolve/);
	assert.match(system, /Question 2 needs two citations/);
	assert.match(system, /Question 4 needs two citations/);
	assert.match(system, /dropped as false/);
});

test("the comment says what it dropped, so a drop never reads as a clean review", () => {
	const { answers, warnings } = verify(["agent/nope.md:3 contradicts agent/AGENTS.md:2", ...NO_FINDING.slice(1)]);
	const comment = renderComment(answers, { warnings });
	assert.equal(comment.split("\n").filter((line) => /^\d\. /.test(line)).length, 5);
	assert.match(comment, /dropped 1 finding whose citation does not resolve/);
});
