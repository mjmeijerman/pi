#!/usr/bin/env bash
# The Qwen local pin, proven at the CLI boundary with a stubbed fetch and a real loopback server.
#
# Paths under test: bin/local-model.mjs, bin/local-run.mjs, bin/local-run.
#
# Why these cases: a local-only pin is only worth its line if every escape fails closed with zero
# request attempts. Each rejection runs with a fetch stub that records every URL, so "no external
# request" is an assertion on the log, not an assumption; the offline and missing-model paths must
# write a durable queue row and a visible notice; the normal and 400-retry paths must hit only
# loopback and never follow a redirect to an external host. No network, no model, temp dirs only.
set -uo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
WORK="$(mktemp -d)"
SERVER_PID=""
cleanup() {
	[ -n "$SERVER_PID" ] && kill "$SERVER_PID" 2>/dev/null
	rm -rf -- "$WORK"
}
trap cleanup EXIT
chmod +x "$ROOT_DIR/bin/local-run" 2>/dev/null || true

PASS_N=0
FAIL_N=0
CASE=""
OUT_FILE="$WORK/out.txt"
ERR_FILE="$WORK/err.txt"
pass() { PASS_N=$((PASS_N + 1)); printf 'ok   %s: %s\n' "$CASE" "$1"; }
fail() {
	FAIL_N=$((FAIL_N + 1))
	printf 'FAIL %s: %s\n' "$CASE" "$1"
	shift
	while [ "$#" -gt 0 ]; do printf '       %s\n' "$1"; shift; done
}

mkdir -p "$WORK/root" "$WORK/home"
export PI_MASTER_ROOT="$WORK/root"
export PI_HOME="$WORK/home/pi"
export HOME="$WORK/home"

# A fetch stub preloaded with --import: records every URL and option, then answers by mode.
cat >"$WORK/fetch-stub.mjs" <<'JS'
import { appendFileSync } from "node:fs";
const mode = process.env.STUB_MODE || "offline";
globalThis.fetch = async (url, opts = {}) => {
	appendFileSync(process.env.STUB_LOG, `${JSON.stringify({ url: String(url), redirect: opts.redirect ?? null })}\n`);
	if (mode === "offline") throw new Error("connect ECONNREFUSED 127.0.0.1:11434");
	throw new Error(`unexpected stub mode ${mode}`);
};
JS

# A real loopback server for the allowed, retry, redirect and missing-model paths.
cat >"$WORK/server.mjs" <<'JS'
import http from "node:http";
import fs from "node:fs";
const [portFile, logFile] = process.argv.slice(2);
let retrySeen = 0;
const server = http.createServer((req, res) => {
	let body = "";
	req.on("data", (chunk) => (body += chunk));
	req.on("end", () => {
		fs.appendFileSync(logFile, `${JSON.stringify({ url: req.url, body })}\n`);
		if (req.url === "/api/chat") {
			const parsed = JSON.parse(body || "{}");
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ message: { content: `local answer for ${parsed.model}` } }));
			return;
		}
		if (req.url === "/retry400") {
			retrySeen += 1;
			if (retrySeen === 1) {
				res.writeHead(400, { "content-type": "application/json" });
				res.end(JSON.stringify({ error: "unknown field keep_alive" }));
				return;
			}
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ message: { content: "retried locally" } }));
			return;
		}
		if (req.url === "/redirect") {
			res.writeHead(302, { location: "https://openrouter.ai/api/chat" });
			res.end();
			return;
		}
		if (req.url === "/missing") {
			res.writeHead(404, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: "model 'qwen3.8:27b' not found, try pulling it first" }));
			return;
		}
		res.writeHead(500, { "content-type": "text/plain" });
		res.end("boom");
	});
});
server.listen(0, "127.0.0.1", () => fs.writeFileSync(portFile, String(server.address().port)));
JS
node "$WORK/server.mjs" "$WORK/port" "$WORK/server.log" &
SERVER_PID=$!
for _ in $(seq 1 100); do
	[ -s "$WORK/port" ] && break
	sleep 0.05
done
PORT="$(cat "$WORK/port" 2>/dev/null)"
if [ -z "$PORT" ]; then
	printf 'FAIL setup: stub server did not start\n'
	exit 1
fi

run_local() { # <label> <mode|server-url> <log> <env args...>
	CASE=$1
	local endpoint=$2 log=$3
	shift 3
	OUT_FILE="$WORK/out.txt"
	ERR_FILE="$WORK/err.txt"
	if [ "$endpoint" = "stub" ]; then
		env -u LOCAL_MODEL -u PI_OLLAMA_URL -u HTTP_PROXY -u HTTPS_PROXY -u ALL_PROXY -u http_proxy -u https_proxy -u all_proxy \
			STUB_MODE=offline STUB_LOG="$log" NODE_OPTIONS="" \
			"$@" node --import "$WORK/fetch-stub.mjs" "$ROOT_DIR/bin/local-run.mjs" "pin test task" \
			>"$OUT_FILE" 2>"$ERR_FILE"
	else
		env -u LOCAL_MODEL -u PI_OLLAMA_URL -u HTTP_PROXY -u HTTPS_PROXY -u ALL_PROXY -u http_proxy -u https_proxy -u all_proxy \
			LOCAL_ENDPOINT="$endpoint" "$@" "$ROOT_DIR/bin/local-run" "pin test task" \
			>"$OUT_FILE" 2>"$ERR_FILE"
	fi
	STATUS=$?
	OUT="$(cat "$OUT_FILE")"
	ERR="$(cat "$ERR_FILE")"
}

# ---------------------------------------------- model pin functions ----------
CASE="local-model.mjs pin helpers"
cat >"$WORK/model-check.mjs" <<JS
import assert from "node:assert/strict";
import {
	isQwenModelId,
	isLoopbackEndpoint,
	stripThinkingSuffix,
	localTargetError,
	queuePath,
	deferLocalJob,
	deferredNotice,
} from "$ROOT_DIR/bin/local-model.mjs";
assert.equal(stripThinkingSuffix("qwen3.8:27b:high"), "qwen3.8:27b");
assert.equal(stripThinkingSuffix("qwen3.8:27b:batch"), "qwen3.8:27b:batch");
assert.equal(stripThinkingSuffix(":high"), ":high");
assert.equal(stripThinkingSuffix("plain"), "plain");
for (const id of ["qwen3.8:27b", "qwen3.8:27b:high", "openrouter/qwen/qwen3.8:27b", "qwen3.8", "local-qwen", "qwen-local", "Qwen3-Coder"]) {
	assert.equal(isQwenModelId(id), true, id);
}
for (const id of ["deepseek-v4-flash", "llama3.2", "", "myqwenvariant", undefined]) {
	assert.equal(isQwenModelId(id), false, String(id));
}
for (const url of ["http://localhost:11434/api/chat", "http://127.0.0.1:11434/v1", "http://[::1]:11434/v1", "https://localhost:11434"]) {
	assert.equal(isLoopbackEndpoint(url), true, url);
}
for (const url of ["https://openrouter.ai/api/chat", "http://192.168.1.9:11434", "http://user@localhost:11434", "http://user:pass@localhost:11434", "http://localhost.evil.test", "ftp://localhost", "", undefined, 7]) {
	assert.equal(isLoopbackEndpoint(url), false, String(url));
}
assert.equal(localTargetError({ model: "qwen3.8:27b", endpoint: "http://localhost:11434/api/chat", env: {} }), undefined);
assert.match(localTargetError({ model: "qwen3.8:27b", endpoint: "https://openrouter.ai/api/chat", env: {} }), /loopback/);
assert.match(localTargetError({ model: "qwen3.8:27b", endpoint: "http://localhost:11434", env: { HTTPS_PROXY: "http://p:1" } }), /proxy/);
assert.match(localTargetError({ model: "openrouter/qwen3.8:27b", endpoint: "http://localhost:11434", env: {} }), /provider prefix/);
assert.equal(queuePath({ PI_LOCAL_QUEUE: "/tmp/q.jsonl" }), "/tmp/q.jsonl");
assert.equal(queuePath({ PI_LOCAL_QUEUE: " ", PI_HOME: "/tmp/pi" }), "/tmp/pi/state/local-qwen-queue.jsonl");
assert.equal(queuePath({ PI_HOME: "", HOME: "/tmp/home" }), "/tmp/home/.pi/state/local-qwen-queue.jsonl");
const q = queuePath({ PI_LOCAL_QUEUE: process.env.QUEUE_PATH });
const first = deferLocalJob({ kind: "local-run", model: "qwen3.8:27b", endpoint: "http://localhost:11434/api/chat", reason: "offline", task: "one" }, { PI_LOCAL_QUEUE: q });
const second = deferLocalJob({ kind: "local-run", model: "qwen3.8:27b", endpoint: "http://localhost:11434/api/chat", reason: "offline", task: "two" }, { PI_LOCAL_QUEUE: q });
assert.equal(first.path, q);
assert.equal(second.path, q);
assert.notEqual(first.entry.id, second.entry.id);
assert.match(deferredNotice(q, "offline"), /job deferred to /);
assert.match(deferredNotice(q, "offline"), /no cloud fallback/);
JS
if QUEUE_PATH="$WORK/helper-queue.jsonl" node "$WORK/model-check.mjs" >"$OUT_FILE" 2>"$ERR_FILE"; then
	pass "qwen ids, loopback, proxy, provider prefix, queue path and append all hold"
else
	fail "pin helper assertions failed" "$(tail -n 5 "$ERR_FILE")"
fi

# ---------------------------------------------- rejected before any fetch ----
for spec in \
	"non-loopback LOCAL_ENDPOINT|LOCAL_ENDPOINT=https://openrouter.ai/api/chat|loopback" \
	"userinfo endpoint|LOCAL_ENDPOINT=http://user@localhost:11434/api/chat|loopback" \
	"proxy variable|HTTP_PROXY=http://proxy.example:8080|proxy" \
	"provider-prefixed qwen|LOCAL_MODEL=openrouter/qwen3.8:27b|provider prefix"; do
	label=${spec%%|*}
	rest=${spec#*|}
	setter=${rest%%|*}
	needle=${rest##*|}
	CASE="pin rejects $label with zero fetch attempts"
	LOG="$WORK/reject-$PASS_N-$FAIL_N.log"
	QUEUE="$WORK/reject-queue-$PASS_N-$FAIL_N.jsonl"
	SET_NAME=${setter%%=*}
	SET_VAL=${setter#*=}
	run_local "$CASE" stub "$LOG" PI_LOCAL_QUEUE="$QUEUE" "$SET_NAME=$SET_VAL"
	if [ "$STATUS" -ne 1 ]; then
		fail "expected exit 1, got $STATUS" "$ERR"
	elif [ -s "$LOG" ]; then
		fail "fetch was called despite the pin" "$(cat "$LOG")"
	elif ! printf '%s' "$ERR" | grep -qF "refused"; then
		fail "stderr does not say refused" "$ERR"
	elif ! printf '%s' "$ERR" | grep -qF "$needle"; then
		fail "stderr does not name '$needle'" "$ERR"
	elif [ -f "$QUEUE" ]; then
		fail "a pin rejection must not queue a job" "$(cat "$QUEUE")"
	else
		pass "exit 1, no fetch call, no queue row, stderr names $needle"
	fi
done

# ---------------------------------------------- offline defer ----------------
CASE="offline local model defers durably with a visible notice and no external request"
OFFLINE_LOG="$WORK/offline.log"
OFFLINE_QUEUE="$WORK/offline-queue.jsonl"
run_local "$CASE" stub "$OFFLINE_LOG" PI_LOCAL_QUEUE="$OFFLINE_QUEUE" LOCAL_ENDPOINT="http://localhost:11434/api/chat"
if [ "$STATUS" -ne 1 ]; then
	fail "expected exit 1, got $STATUS" "$ERR"
elif ! printf '%s' "$ERR" | grep -qF "job deferred to $OFFLINE_QUEUE"; then
	fail "stderr notice does not name the queue" "$ERR"
elif ! printf '%s' "$ERR" | grep -qF "no cloud fallback"; then
	fail "stderr notice does not say no cloud fallback" "$ERR"
elif [ "$(wc -l <"$OFFLINE_LOG")" -ne 1 ]; then
	fail "expected exactly one (loopback) fetch attempt, got $(cat "$OFFLINE_LOG")"
elif ! grep -q '"url":"http://localhost:11434/api/chat"' "$OFFLINE_LOG"; then
	fail "the fetch attempt was not the verified loopback endpoint" "$(cat "$OFFLINE_LOG")"
elif [ ! -s "$OFFLINE_QUEUE" ]; then
	fail "queue file was not written" "$OFFLINE_QUEUE"
else
	ROW="$(node -e 'const fs=require("fs");const r=JSON.parse(fs.readFileSync(process.argv[1],"utf8").trim().split("\n")[0]);console.log([r.kind,r.status,r.model,r.endpoint,r.reason,r.task].join("|"))' "$OFFLINE_QUEUE")"
	case "$ROW" in
	local-run\|deferred\|qwen3.8:27b\|http://localhost:11434/api/chat\|offline:*\|pin\ test\ task) pass "durable row: $ROW" ;;
	*) fail "queue row shape is wrong" "$ROW" ;;
	esac
fi

# ---------------------------------------------- normal local call ------------
CASE="normal local call is allowed on a real loopback server"
rm -f "$WORK/server.log"
run_local "$CASE" "http://127.0.0.1:$PORT/api/chat" "" PI_LOCAL_QUEUE="$WORK/ok-queue.jsonl"
if [ "$STATUS" -ne 0 ]; then
	fail "expected exit 0, got $STATUS" "$ERR"
elif [ "$OUT" != "local answer for qwen3.8:27b" ]; then
	fail "unexpected stdout" "$OUT"
elif [ "$(wc -l <"$WORK/server.log")" -ne 1 ]; then
	fail "expected one server request, got $(cat "$WORK/server.log")"
elif ! grep -q '"url":"/api/chat"' "$WORK/server.log"; then
	fail "the request path was not /api/chat" "$(cat "$WORK/server.log")"
elif ! grep -q 'keep_alive.*30m' "$WORK/server.log"; then
	fail "the request lost keep_alive" "$(cat "$WORK/server.log")"
else
	pass "exit 0, stdout is the local answer, one loopback request with keep_alive"
fi

# ---------------------------------------------- 400 keep_alive retry stays local
CASE="keep_alive 400 retry stays on the same loopback endpoint"
rm -f "$WORK/server.log"
run_local "$CASE" "http://127.0.0.1:$PORT/retry400" ""
if [ "$STATUS" -ne 0 ]; then
	fail "expected exit 0, got $STATUS" "$ERR"
elif [ "$OUT" != "retried locally" ]; then
	fail "unexpected stdout" "$OUT"
elif ! printf '%s' "$ERR" | grep -qF "retrying without it"; then
	fail "stderr does not announce the retry" "$ERR"
elif [ "$(wc -l <"$WORK/server.log")" -ne 2 ]; then
	fail "expected two loopback requests, got $(cat "$WORK/server.log")"
fi
SECOND_BODY="$(tail -n 1 "$WORK/server.log")"
if printf '%s' "$SECOND_BODY" | grep -q 'keep_alive'; then
	fail "the retry still carried keep_alive" "$SECOND_BODY"
elif printf '%s' "$WORK/server.log" | grep -q 'openrouter\|https://'; then
	fail "the retry left loopback" "$(cat "$WORK/server.log")"
else
	pass "exit 0, two requests both on loopback, retry without keep_alive"
fi

# ---------------------------------------------- redirect never followed ------
CASE="redirect response is refused and never followed"
rm -f "$WORK/server.log"
REDIRECT_QUEUE="$WORK/redirect-queue.jsonl"
run_local "$CASE" "http://127.0.0.1:$PORT/redirect" "" PI_LOCAL_QUEUE="$REDIRECT_QUEUE"
if [ "$STATUS" -ne 1 ]; then
	fail "expected exit 1, got $STATUS" "$ERR"
elif ! printf '%s' "$ERR" | grep -qF "refusing to follow"; then
	fail "stderr does not refuse the redirect" "$ERR"
elif [ "$(wc -l <"$WORK/server.log")" -ne 1 ]; then
	fail "redirect was followed; requests: $(cat "$WORK/server.log")"
elif [ -f "$REDIRECT_QUEUE" ]; then
	fail "a redirect rejection must not queue a job" "$(cat "$REDIRECT_QUEUE")"
else
	pass "exit 1, one loopback request, redirect refused, no queue row"
fi

# ---------------------------------------------- missing model defers ---------
CASE="missing local model defers durably with a visible notice"
rm -f "$WORK/server.log"
MISSING_QUEUE="$WORK/missing-queue.jsonl"
run_local "$CASE" "http://127.0.0.1:$PORT/missing" "" PI_LOCAL_QUEUE="$MISSING_QUEUE"
if [ "$STATUS" -ne 1 ]; then
	fail "expected exit 1, got $STATUS" "$ERR"
elif ! printf '%s' "$ERR" | grep -qF "job deferred to $MISSING_QUEUE"; then
	fail "stderr notice does not name the queue" "$ERR"
elif ! printf '%s' "$ERR" | grep -qF "missing model"; then
	fail "stderr does not say the model is missing" "$ERR"
elif [ "$(wc -l <"$WORK/server.log")" -ne 1 ]; then
	fail "expected one loopback request, got $(cat "$WORK/server.log")"
elif [ ! -s "$MISSING_QUEUE" ]; then
	fail "queue file was not written" "$MISSING_QUEUE"
elif ! grep -q '"reason":"missing model: HTTP 404' "$MISSING_QUEUE"; then
	fail "queue row does not record the missing-model reason" "$(cat "$MISSING_QUEUE")"
else
	pass "exit 1, one loopback request, deferred row with missing-model reason"
fi

# ---------------------------------------------- queue appends, not overwrites -
CASE="deferred queue appends across invocations"
COUNT="$(wc -l <"$MISSING_QUEUE" 2>/dev/null || echo 0)"
run_local "$CASE" stub "$WORK/offline2.log" PI_LOCAL_QUEUE="$MISSING_QUEUE" LOCAL_ENDPOINT="http://localhost:11434/api/chat"
AFTER="$(wc -l <"$MISSING_QUEUE" 2>/dev/null || echo 0)"
if [ "$AFTER" -ne $((COUNT + 1)) ]; then
	fail "queue line count went from $COUNT to $AFTER" "$(cat "$MISSING_QUEUE")"
else
	pass "queue grew from $COUNT to $AFTER lines"
fi

printf 'test-local-qwen-pin: %d passed, %d failed\n' "$PASS_N" "$FAIL_N"
[ "$FAIL_N" -eq 0 ]
