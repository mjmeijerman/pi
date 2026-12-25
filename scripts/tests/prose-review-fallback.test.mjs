// Tests for the prose-review fallback: when the primary reviewer's own answer
// proves its budget is exhausted, an independent DeepSeek reviewer takes the
// official review over; nothing else falls back.
//
// Everything runs offline against a fake endpoint on 127.0.0.1, the same way
// scripts/tests/prose-review.test.mjs does: the rule under test is which
// condition switches reviewer and which one keeps its exit code, not a model's
// opinion. The four pinned behaviours:
//
//   1. the primary stays the reviewer whenever it answers (Astra is the default)
//   2. a proven budget-exhausted refusal falls back, and the comment names the
//      acting model and the reason
//   3. a content FAIL (exit 1) never falls back
//   4. an ordinary provider error (bad key, plain rate limit, model not found)
//      never falls back

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
	FALLBACK_ENDPOINT_DEFAULT,
	FALLBACK_MODEL_DEFAULT,
	QUESTIONS,
	fallbackConfig,
	fallbackNote,
	isBudgetExhausted,
	renderComment,
} from "../../.github/scripts/prose-review.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const SCRIPT = join(ROOT, ".github/scripts/prose-review.mjs");
const WORKFLOW = join(ROOT, ".github/workflows/prose-review.yml");

const DIFF = [
	"diff --git a/agent/AGENTS.md b/agent/AGENTS.md",
	"--- a/agent/AGENTS.md",
	"+++ b/agent/AGENTS.md",
	"@@ -1,3 +1,4 @@",
	" # Global rules",
	" ",
	"-Use `make pr-check` before the PR goes out.",
	"+Use `make pr-review` before the PR goes out.",
	"",
].join("\n");

const PRIMARY_MODEL = "openai/gpt-6.3-astra";
const PRIMARY_KEY = "sk-primary-" + "a".repeat(20);
const FALLBACK_KEY = "sk-fallback-" + "b".repeat(20);

const GOOD_ANSWER = JSON.stringify(QUESTIONS.map((_, i) => ({ question: i + 1, finding: "no finding" })));
const OK_JSON = { model: "test-model", choices: [{ message: { role: "assistant", content: GOOD_ANSWER }, finish_reason: "stop" }] };
const PROSE_ANSWER = { model: "test-model", choices: [{ message: { role: "assistant", content: "I could not review this." }, finish_reason: "stop" }] };

// Two endpoints on one fake server: /primary stands in for Astra, /fallback for
// DeepSeek. Each remembers every request it was handed, so "did it fall back"
// is a call count and not an inference from prose.
async function withTwoEndpoints(primaryReplies, fallbackReplies, fn) {
	const calls = { primary: [], fallback: [] };
	const server = createServer((req, res) => {
		let body = "";
		req.on("data", (chunk) => (body += chunk));
		req.on("end", () => {
			const which = req.url.startsWith("/fallback") ? "fallback" : "primary";
			calls[which].push({ authorization: req.headers.authorization, body });
			const replies = which === "fallback" ? fallbackReplies : primaryReplies;
			const reply = replies[Math.min(calls[which].length - 1, replies.length - 1)];
			const text = typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body);
			res.writeHead(reply.status, { "content-type": "application/json" });
			res.end(text);
		});
	});
	await new Promise((done) => server.listen(0, "127.0.0.1", done));
	const { port } = server.address();
	try {
		return await fn({
			primary: `http://127.0.0.1:${port}/primary/v1/chat/completions`,
			fallback: `http://127.0.0.1:${port}/fallback/v1/chat/completions`,
			calls,
		});
	} finally {
		await new Promise((done) => server.close(done));
	}
}

// Async, not spawnSync: the fake endpoint lives in this process.
function liveRun({ primary, fallback, env = {} }) {
	return new Promise((done) => {
		const child = spawn(process.execPath, [SCRIPT, "--root", ROOT], {
			cwd: ROOT,
			env: {
				...process.env,
				PROSE_REVIEW_API_KEY: PRIMARY_KEY,
				PROSE_REVIEW_ENDPOINT: primary,
				PROSE_REVIEW_MODEL: PRIMARY_MODEL,
				PROSE_REVIEW_FALLBACK_API_KEY: FALLBACK_KEY,
				PROSE_REVIEW_FALLBACK_ENDPOINT: fallback,
				PROSE_REVIEW_FALLBACK_MODEL: "",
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

// --- 1. the primary is the reviewer by default ------------------------------

test("Astra stays the default reviewer when its budget is available", async () => {
	await withTwoEndpoints([{ status: 200, body: OK_JSON }], [{ status: 200, body: OK_JSON }], async (endpoints) => {
		const { status, stdout, stderr } = await liveRun(endpoints);
		assert.equal(status, 0, stderr);
		assert.equal(endpoints.calls.primary.length, 1, "one request to the primary");
		assert.equal(endpoints.calls.fallback.length, 0, "the fallback is never called when the primary answers");
		assert.ok(stdout.includes(`\`${PRIMARY_MODEL}\``), stdout);
		assert.match(stdout, /five questions/);
		assert.ok(!/fallback/i.test(stdout), "a normal review does not mention a fallback");
		assert.ok(!/fallback/i.test(stderr), "a normal review does not log a fallback");
	});
});

// --- 2. a proven budget-exhausted refusal falls back ------------------------

test("an exhausted quota (429 insufficient_quota) hands the official review to the independent DeepSeek reviewer", async () => {
	const body = { error: { message: "You exceeded your current quota, please check your plan and billing details.", code: "insufficient_quota" } };
	await withTwoEndpoints([{ status: 429, body }], [{ status: 200, body: OK_JSON }], async (endpoints) => {
		const { status, stdout, stderr } = await liveRun(endpoints);
		assert.equal(status, 0, stderr);
		assert.equal(endpoints.calls.primary.length, 1, "a refused budget is not retried: the money is gone");
		assert.equal(endpoints.calls.fallback.length, 1, "the fallback reviewer ran once");
		const fallbackCall = endpoints.calls.fallback[0];
		assert.equal(JSON.parse(fallbackCall.body).model, FALLBACK_MODEL_DEFAULT, "the fallback request names the independent model");
		assert.equal(fallbackCall.authorization, `Bearer ${FALLBACK_KEY}`, "the fallback uses its own credential, not the primary's");
		assert.ok(stdout.includes(`\`${FALLBACK_MODEL_DEFAULT}\``), "the comment names the reviewer that acted");
		assert.match(stdout, /out of budget/, "the comment names the fallback reason");
		assert.match(stdout, /quota: the account has no credit left/);
		assert.ok(stdout.includes(`\`${PRIMARY_MODEL}\``), "the comment names the reviewer that was out of budget");
		assert.match(stderr, /budget exhausted .* falling back to the independent reviewer/);
	});
});

test("a 402 payment required is a proven exhausted budget and falls back", async () => {
	const body = { error: { message: "Insufficient Balance" } };
	await withTwoEndpoints([{ status: 402, body }], [{ status: 200, body: OK_JSON }], async (endpoints) => {
		const { status, stdout, stderr } = await liveRun(endpoints);
		assert.equal(status, 0, stderr);
		assert.equal(endpoints.calls.fallback.length, 1);
		assert.match(stdout, /out of budget/);
	});
});

test("an exhausted budget with no fallback key configured exits 5 and names the missing secret", async () => {
	const body = { error: { code: "insufficient_quota", message: "You exceeded your current quota." } };
	await withTwoEndpoints([{ status: 429, body }], [{ status: 200, body: OK_JSON }], async (endpoints) => {
		const { status, stdout, stderr } = await liveRun({ ...endpoints, env: { PROSE_REVIEW_FALLBACK_API_KEY: "" } });
		assert.equal(status, 5, "nothing was reviewed, so the check is not green");
		assert.equal(stdout, "", "no comment is printed for a review that did not run");
		assert.equal(endpoints.calls.fallback.length, 0);
		assert.match(stderr, /PROSE_REVIEW_FALLBACK_API_KEY is unset/);
	});
});

test("a fallback reviewer that fails too exits 5 and is never green", async () => {
	const body = { error: { code: "insufficient_quota", message: "You exceeded your current quota." } };
	await withTwoEndpoints(
		[{ status: 429, body }],
		[{ status: 500, body: { error: { message: "server error" } } }],
		async (endpoints) => {
			const { status, stdout, stderr } = await liveRun(endpoints);
			assert.equal(status, 5);
			assert.equal(stdout, "");
			assert.match(stderr, /fell back from/);
			assert.match(stderr, /failed too/);
		},
	);
});

// --- 3. a content FAIL never falls back -------------------------------------

test("a content FAIL (the answer is not five findings) stays exit 1 and never falls back", async () => {
	await withTwoEndpoints([{ status: 200, body: PROSE_ANSWER }], [{ status: 200, body: OK_JSON }], async (endpoints) => {
		const { status, stdout, stderr } = await liveRun(endpoints);
		assert.equal(status, 1, "a bad answer is the prose-question exit, not an infra one");
		assert.equal(stdout, "");
		assert.equal(endpoints.calls.primary.length, 1);
		assert.equal(endpoints.calls.fallback.length, 0, "a content FAIL is never handed to a second reviewer");
		assert.match(stderr, /no JSON array in the answer/);
	});
});

// --- 4. an ordinary provider error never falls back ------------------------

test("a bad key is an ordinary provider error: exit 5, no fallback", async () => {
	await withTwoEndpoints(
		[{ status: 401, body: { error: { message: "Incorrect API key provided" } } }],
		[{ status: 200, body: OK_JSON }],
		async (endpoints) => {
			const { status, stdout, stderr } = await liveRun(endpoints);
			assert.equal(status, 5);
			assert.equal(stdout, "");
			assert.equal(endpoints.calls.fallback.length, 0, "a broken credential is not a budget, and must not be hidden by a second model");
			assert.match(stderr, /bad key/);
		},
	);
});

test("a plain rate limit is retried, then exit 5, and never falls back", async () => {
	await withTwoEndpoints(
		[{ status: 429, body: { error: { message: "Rate limit reached for requests" } } }],
		[{ status: 200, body: OK_JSON }],
		async (endpoints) => {
			const { status, stdout, stderr } = await liveRun(endpoints);
			assert.equal(status, 5);
			assert.equal(stdout, "");
			assert.equal(endpoints.calls.primary.length, 2, "a plain 429 is still retried once");
			assert.equal(endpoints.calls.fallback.length, 0, "a rate limit is not an exhausted budget");
			assert.match(stderr, /rate limit/);
		},
	);
});

test("a model the endpoint does not have is not a budget: exit 5, no fallback", async () => {
	await withTwoEndpoints(
		[{ status: 404, body: { error: { message: "model_not_found" } } }],
		[{ status: 200, body: OK_JSON }],
		async (endpoints) => {
			const { status, stderr } = await liveRun(endpoints);
			assert.equal(status, 5);
			assert.equal(endpoints.calls.fallback.length, 0);
			assert.match(stderr, /model not found/);
		},
	);
});

// --- the condition itself, and what the comment says -----------------------

test("isBudgetExhausted names only a proven exhausted budget", () => {
	assert.equal(isBudgetExhausted({ status: 402, body: "" }), true, "402 payment required");
	assert.equal(isBudgetExhausted({ status: 429, body: '{"error":{"code":"insufficient_quota"}}' }), true);
	assert.equal(isBudgetExhausted({ status: 429, body: "You exceeded your current quota" }), true);
	assert.equal(isBudgetExhausted({ status: 400, body: "Insufficient Balance" }), true);

	assert.equal(isBudgetExhausted({ status: 429, body: "Rate limit reached for requests" }), false, "a plain rate limit is not a budget");
	assert.equal(isBudgetExhausted({ status: 401, body: "Incorrect API key" }), false);
	assert.equal(isBudgetExhausted({ status: 404, body: "model_not_found" }), false);
	assert.equal(isBudgetExhausted({ status: 500, body: "internal error" }), false);
	assert.equal(isBudgetExhausted({ status: 200, body: '{"choices":[]}' }), false);
	assert.equal(isBudgetExhausted({ status: 0, body: "connect ECONNREFUSED" }), false);
});

test("the comment carries the reviewer model and the fallback reason when one was used", () => {
	const answers = QUESTIONS.map((_, i) => ({ question: i + 1, label: `label ${i + 1}`, finding: "no finding" }));
	const comment = renderComment(answers, {
		model: FALLBACK_MODEL_DEFAULT,
		fallback: { from: PRIMARY_MODEL, reason: "quota: the account has no credit left" },
	});
	assert.ok(comment.startsWith("<!-- prose-review -->"), "the marker stays first, so the workflow still finds its one comment");
	assert.ok(comment.includes(`\`${FALLBACK_MODEL_DEFAULT}\``), comment);
	assert.ok(comment.includes(`\`${PRIMARY_MODEL}\``), comment);
	assert.match(comment, /out of budget \(quota: the account has no credit left\)/);
	assert.equal(comment.split("\n").filter((line) => /^\d\. /.test(line)).length, 5, "still one line per question, no sixth");

	const plain = renderComment(answers, { model: PRIMARY_MODEL });
	assert.ok(!/fallback/i.test(plain), "a primary review says nothing about a fallback");
	assert.equal(fallbackNote({ model: FALLBACK_MODEL_DEFAULT, from: PRIMARY_MODEL, reason: "quota: x" }).includes("independent fallback"), true);
});

test("the fallback reviewer's configuration is its own, never the primary's", () => {
	assert.equal(FALLBACK_ENDPOINT_DEFAULT.includes("deepseek"), true, "the default fallback endpoint is DeepSeek's, not OpenAI's");
	const cfg = fallbackConfig({ PROSE_REVIEW_FALLBACK_API_KEY: "sk-x" });
	assert.equal(cfg.model, FALLBACK_MODEL_DEFAULT);
	assert.equal(cfg.endpoint, FALLBACK_ENDPOINT_DEFAULT);
	assert.equal(cfg.apiKey, "sk-x");
	assert.equal(fallbackConfig({}).apiKey, "", "no fallback key means no fallback, not a borrowed one");
});

test("the workflow forwards the fallback variables and says only a proven budget falls back", () => {
	const workflow = readFileSync(WORKFLOW, "utf8");
	assert.match(workflow, /PROSE_REVIEW_FALLBACK_API_KEY: \$\{\{ secrets\.PROSE_REVIEW_FALLBACK_API_KEY \}\}/);
	assert.match(workflow, /PROSE_REVIEW_FALLBACK_ENDPOINT: \$\{\{ vars\.PROSE_REVIEW_FALLBACK_ENDPOINT \}\}/);
	assert.match(workflow, /PROSE_REVIEW_FALLBACK_MODEL: \$\{\{ vars\.PROSE_REVIEW_FALLBACK_MODEL \}\}/);
	assert.match(workflow, /budget-exhausted/i);
	assert.match(workflow, /never falls back/i);
});
