import { test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createFakePi } from "./helpers/fake-pi.ts";

// Silent agents (blip 95): only the Overleg role may send pane.report_agent pings
// (working / blocked / idle). Werk-Boss, workers and learners send only
// pane.report_agent_session for resume/on-demand status.

async function startHarness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-agent-state-"));
  const sock = path.join(dir, "herdr.sock");
  const messages: any[] = [];
  const server = net.createServer((c) => {
    c.on("data", (buf) => {
      for (const line of buf.toString().split("\n").filter(Boolean)) {
        messages.push(JSON.parse(line));
        c.write('{"ok":true}\n');
      }
    });
  });
  await new Promise<void>((res) => server.listen(sock, res));
  const prev = {
    env: process.env.HERDR_ENV,
    sock: process.env.HERDR_SOCKET_PATH,
    pane: process.env.HERDR_PANE_ID,
    spaceRole: process.env.PI_SPACE_ROLE,
    contextRole: process.env.PI_CONTEXT_ROLE,
  };
  process.env.HERDR_ENV = "1";
  process.env.HERDR_SOCKET_PATH = sock;
  process.env.HERDR_PANE_ID = "pane-1";
  delete process.env.PI_SPACE_ROLE;
  delete process.env.PI_CONTEXT_ROLE;
  const restoreEnv = () => {
    for (const [k, v] of [
      ["HERDR_ENV", prev.env],
      ["HERDR_SOCKET_PATH", prev.sock],
      ["HERDR_PANE_ID", prev.pane],
      ["PI_SPACE_ROLE", prev.spaceRole],
      ["PI_CONTEXT_ROLE", prev.contextRole],
    ] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  return {
    messages,
    restoreEnv,
    close: () =>
      new Promise<void>((res) => {
        restoreEnv();
        server.close(() => res());
      }),
  };
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(msgs: any[], pred: (m: any) => boolean) {
  const end = Date.now() + 2500;
  while (!msgs.some(pred) && Date.now() < end) await wait(10);
  assert.ok(msgs.some(pred), `expected a matching message, got ${msgs.length}`);
}

const ctx = (file = "/tmp/session.jsonl", id = "sid-1", mode = "tui") => ({
  mode,
  hasUI: true,
  isIdle: () => true,
  sessionManager: { getSessionFile: () => file, getSessionId: () => id },
});

async function load(pi: any, tag: string) {
  const stamp = `${tag}-${Date.now()}-${Math.random()}`;
  const mod = await import(`../herdr-agent-state.ts?tag=${stamp}`);
  mod.default(pi);
  // Role policy lives beside the unmodified stock integration; load both as pi does.
  const role = await import(`../herdr-role-state.ts?tag=role-${stamp}`);
  role.default(pi);
  return mod;
}

test("Werk-Boss stays silent: only report_agent_session, never report_agent", async () => {
  const h = await startHarness();
  try {
    process.env.PI_CONTEXT_ROLE = "boss";
    const fake = createFakePi();
    await load(fake.pi, "boss");
    await fake.emit("session_start", { reason: "startup" }, ctx("/tmp/boss.jsonl"));
    await waitFor(h.messages, (m) => m.method === "pane.report_agent_session");
    await fake.emit("agent_start", {}, ctx("/tmp/boss.jsonl"));
    await fake.emitBus("herdr:blocked", { active: true, label: "prompt" });
    await fake.emitBus("herdr:blocked", { active: false });
    await fake.emit("agent_end", {}, ctx("/tmp/boss.jsonl"));
    await fake.emit("agent_settled", { aborted: false }, ctx("/tmp/boss.jsonl"));
    await fake.emit("error", { error: "boom" }, ctx("/tmp/boss.jsonl"));
    await wait(80);
    assert.equal(h.messages.some((m) => m.method === "pane.report_agent"), false);
    assert.ok(h.messages.filter((m) => m.method === "pane.report_agent_session").length >= 2);
  } finally {
    await h.close();
  }
});

test("workers and learners stay silent by role, never by space or terminal name", async () => {
  for (const role of ["worker", "learner"]) {
    const h = await startHarness();
    try {
      process.env.PI_CONTEXT_ROLE = role;
      const fake = createFakePi();
      await load(fake.pi, role);
      const c = { ...ctx(`/tmp/${role}.jsonl`), terminal: "overleg" };
      await fake.emit("session_start", { reason: "startup" }, c);
      await waitFor(h.messages, (m) => m.method === "pane.report_agent_session");
      await fake.emit("agent_start", {}, c);
      await fake.emit("agent_settled", {}, c);
      await wait(60);
      assert.equal(h.messages.some((m) => m.method === "pane.report_agent"), false, `${role} must not ping`);
    } finally {
      await h.close();
    }
  }
});

test("Overleg role pings: idle/work/idle and blocked on its role env", async () => {
  const h = await startHarness();
  try {
    process.env.PI_CONTEXT_ROLE = "overleg";
    const fake = createFakePi();
    await load(fake.pi, "overleg");
    // An unrelated session/terminal name proves the exception is role-bound.
    const c = { ...ctx("/tmp/not-overleg.jsonl", "sid-2"), terminal: "boss" };
    await fake.emit("session_start", { reason: "startup" }, c);
    await waitFor(h.messages, (m) => m.method === "pane.report_agent");
    await fake.emit("agent_start", {}, c);
    await waitFor(h.messages, (m) => m.method === "pane.report_agent" && m.params.state === "working");
    await fake.emitBus("herdr:blocked", { active: true, label: "confirm" });
    await waitFor(h.messages, (m) => m.method === "pane.report_agent" && m.params.state === "blocked");
    await fake.emitBus("herdr:blocked", { active: false });
    await fake.emit("agent_settled", { aborted: false }, c);
    const stateMsgs = () => h.messages.filter((m) => m.method === "pane.report_agent");
    const end = Date.now() + 2500;
    while (stateMsgs().length < 5 && Date.now() < end) await wait(10);
    const states = stateMsgs().map((m) => m.params.state);
    assert.deepEqual(states, ["idle", "working", "blocked", "working", "idle"]);
    assert.ok(h.messages.some((m) => m.method === "pane.report_agent_session"));
  } finally {
    await h.close();
  }
});

test("Overleg role via PI_SPACE_ROLE and boss via PI_SPACE_ROLE", async () => {
  for (const [role, expectPing] of [["overleg", true], ["boss", false]] as const) {
    const h = await startHarness();
    try {
      process.env.PI_SPACE_ROLE = role;
      const fake = createFakePi();
      await load(fake.pi, `space-${role}`);
      const c = ctx("/tmp/overleg.jsonl");
      await fake.emit("session_start", { reason: "startup" }, c);
      await fake.emit("agent_start", {}, c);
      await wait(80);
      assert.equal(h.messages.some((m) => m.method === "pane.report_agent"), expectPing, role);
    } finally {
      await h.close();
    }
  }
});

test("non-overleg session fallbacks and malformed contexts fail closed", async () => {
  const h = await startHarness();
  try {
    const fake = createFakePi();
    await load(fake.pi, "fallbacks");
    const contexts: any[] = [
      ctx("/tmp/boss.jsonl"),
      { mode: "tui" },
      { mode: "tui", sessionManager: {} },
      { mode: "tui", sessionManager: { getSessionFile: () => 42 } },
      { mode: "tui", sessionManager: { getSessionFile: () => undefined } },
    ];
    for (const c of contexts) {
      await fake.emit("session_start", { reason: "startup" }, c);
      await fake.emit("agent_start", {}, c);
    }
    await wait(80);
    assert.equal(h.messages.some((m) => m.method === "pane.report_agent"), false);
  } finally {
    await h.close();
  }
});

test("throwing session path fails closed: no report_agent ping", async () => {
  const h = await startHarness();
  try {
    const fake = createFakePi();
    await load(fake.pi, "throw-path");
    const broken = {
      mode: "tui",
      sessionManager: {
        getSessionFile() {
          throw new Error("no session file");
        },
        getSessionId: () => "sid-x",
      },
    };
    await fake.emit("session_start", { reason: "startup" }, broken);
    await fake.emit("agent_start", {}, broken);
    await wait(80);
    assert.equal(h.messages.some((m) => m.method === "pane.report_agent"), false);
  } finally {
    await h.close();
  }
});

test("Overleg role is also recognised by its own overleg.jsonl session when no role env is set", async () => {
  const h = await startHarness();
  try {
    const fake = createFakePi();
    await load(fake.pi, "overleg-file");
    const c = ctx("/tmp/spaces/harness/overleg.jsonl");
    await fake.emit("session_start", { reason: "startup" }, c);
    await waitFor(h.messages, (m) => m.method === "pane.report_agent" && m.params.state === "idle");
    await fake.emit("agent_start", {}, c);
    await waitFor(h.messages, (m) => m.method === "pane.report_agent" && m.params.state === "working");
  } finally {
    await h.close();
  }
});

test("non-TUI sessions and non-absolute files do not report session; session id fallback still reports", async () => {
  const h = await startHarness();
  try {
    const fake = createFakePi();
    await load(fake.pi, "rpc");
    const rpc = ctx("/tmp/boss.jsonl", "sid-1", "rpc");
    await fake.emit("session_start", { reason: "startup" }, rpc);
    await fake.emit("agent_start", {}, rpc);
    await wait(50);
    assert.equal(h.messages.length, 0);

    const fake2 = createFakePi();
    await load(fake2.pi, "fallback");
    await fake2.emit("session_start", { reason: "startup" }, ctx("rel/file.jsonl", "sid-fallback"));
    await waitFor(h.messages, (m) => m.method === "pane.report_agent_session");
    const session = h.messages.find((m) => m.method === "pane.report_agent_session");
    assert.equal(session.params.agent_session_id, "sid-fallback");
    assert.equal("agent_session_path" in session.params, false);
  } finally {
    await h.close();
  }
});
