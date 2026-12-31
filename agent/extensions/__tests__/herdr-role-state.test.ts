// Exercises agent/extensions/herdr-role-state.ts beside agent/extensions/herdr-agent-state.ts:
// stock v9 stays byte-for-byte untouched and the role extension owns status-ping policy.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createFakePi } from "./helpers/fake-pi.ts";
import { detectOverlegRole, namedRole } from "../herdr-role-state.ts";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const GUARD_SYMBOL = Symbol.for("herdr-role-state.netGuard");
const NATIVE_CREATE_CONNECTION = net.createConnection;

class FakeSocket extends EventEmitter {
  endpoint: string;
  destroyed = false;
  destroyCalls = 0;
  writeCalls: { chunk: any; encoding: any }[] = [];
  constructor(endpoint: string) {
    super();
    this.endpoint = endpoint;
  }
  write(chunk: any, encoding?: any, cb?: any) {
    this.writeCalls.push({ chunk, encoding });
    if (typeof encoding === "function") encoding();
    else if (typeof cb === "function") cb();
    return true;
  }
  destroy() {
    this.destroyed = true;
    this.destroyCalls++;
    return this;
  }
}

function resetNetGuard() {
  delete (globalThis as any)[GUARD_SYMBOL];
  (net as any).createConnection = NATIVE_CREATE_CONNECTION;
}

function installFakeNet(handler?: (socket: FakeSocket, index: number) => void) {
  resetNetGuard();
  const sockets: FakeSocket[] = [];
  const fakeCreate = (endpoint: string) => {
    const socket = new FakeSocket(endpoint);
    sockets.push(socket);
    handler?.(socket, sockets.length - 1);
    return socket;
  };
  (net as any).createConnection = fakeCreate;
  return { sockets, fakeCreate };
}

function autoAckSuccess(socket: FakeSocket) {
  queueMicrotask(() => {
    socket.emit("connect");
    queueMicrotask(() => socket.emit("data", Buffer.from('{"ok":true}\n')));
  });
}

function writtenRequests(sockets: FakeSocket[]) {
  return sockets.flatMap((socket) => socket.writeCalls.map((call) => JSON.parse(String(call.chunk))));
}

function writtenStates(sockets: FakeSocket[]) {
  return writtenRequests(sockets)
    .filter((request) => request.method === "pane.report_agent")
    .map((request) => request.params.state);
}

async function loadRoleOnly(pi: any, tag: string) {
  const mod = await import(`../herdr-role-state.ts?tag=${tag}-${Date.now()}-${Math.random()}`);
  mod.default(pi);
  return mod;
}

async function waitForCondition(pred: () => boolean, timeoutMs = 2500, label = "condition") {
  const end = Date.now() + timeoutMs;
  while (!pred() && Date.now() < end) await wait(10);
  assert.ok(pred(), `timed out waiting for ${label}`);
}

async function waitFor(msgs: any[], pred: (m: any) => boolean) {
  const end = Date.now() + 2500;
  while (!msgs.some(pred) && Date.now() < end) await wait(10);
  assert.ok(msgs.some(pred), `expected a matching message, got ${msgs.length}`);
}

async function startHarness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-role-state-"));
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
    sock,
    restoreEnv,
    close: () =>
      new Promise<void>((res) => {
        restoreEnv();
        server.close(() => res());
      }),
  };
}

const ctx = (file = "/tmp/session.jsonl", id = "sid-1", mode = "tui") => ({
  mode,
  hasUI: true,
  isIdle: () => true,
  sessionManager: { getSessionFile: () => file, getSessionId: () => id },
});

async function loadStockAndRole(pi: any, tag: string, stockFile?: string) {
  const stamp = `${tag}-${Date.now()}-${Math.random()}`;
  const stockSpecifier = stockFile ? `${pathToFileURL(stockFile).href}?tag=${stamp}` : `../herdr-agent-state.ts?tag=${stamp}`;
  const stock = await import(stockSpecifier);
  stock.default(pi);
  const role = await import(`../herdr-role-state.ts?tag=role-${stamp}`);
  role.default(pi);
  return { stock, role };
}

test("role detection prefers role env, trims/lowercases, and fails closed", () => {
  assert.equal(namedRole({ PI_SPACE_ROLE: " OVERLEG ", PI_CONTEXT_ROLE: "boss" }), "overleg");
  assert.equal(namedRole({ PI_CONTEXT_ROLE: " Worker " }), "worker");
  assert.equal(namedRole({}), "");

  const overlegCtx = ctx("/tmp/spaces/harness/overleg.jsonl");
  assert.equal(detectOverlegRole(overlegCtx, {}), true);
  // A named non-Overleg role wins over an overleg.jsonl file: fail closed.
  assert.equal(detectOverlegRole(overlegCtx, { PI_SPACE_ROLE: "boss" }), false);
  assert.equal(detectOverlegRole(overlegCtx, { PI_CONTEXT_ROLE: "unknown" }), false);
  assert.equal(detectOverlegRole(overlegCtx, { PI_CONTEXT_ROLE: "overleg" }), true);
  assert.equal(detectOverlegRole(undefined, {}), false);
  assert.equal(detectOverlegRole({ mode: "tui" }, {}), false);
  assert.equal(detectOverlegRole({ sessionManager: {} }, {}), false);
  assert.equal(detectOverlegRole({ sessionManager: { getSessionFile: () => 42 } }, {}), false);
  assert.equal(detectOverlegRole({ sessionManager: { getSessionFile: () => undefined } }, {}), false);
  assert.equal(
    detectOverlegRole(
      {
        sessionManager: {
          getSessionFile() {
            throw new Error("no session file");
          },
        },
      },
      {},
    ),
    false,
  );
});

test("unmodified stock v9 alone still pings; the side extension is what owns role policy", async () => {
  const h = await startHarness();
  try {
    process.env.PI_CONTEXT_ROLE = "boss";
    const fake = createFakePi();
    const stock = await import(`../herdr-agent-state.ts?tag=stock-alone-${Date.now()}-${Math.random()}`);
    stock.default(fake.pi);
    const c = ctx("/tmp/boss.jsonl");
    await fake.emit("session_start", { reason: "startup" }, c);
    await fake.emit("agent_start", {}, c);
    await waitFor(h.messages, (m) => m.method === "pane.report_agent" && m.params.state === "working");
    assert.deepEqual(
      h.messages.filter((m) => m.method === "pane.report_agent").map((m) => m.params.state),
      ["idle", "working"],
    );
  } finally {
    await h.close();
  }
});

test("stock integration plus role extension: silent non-Overleg roles, exact Overleg states, no duplicates", async () => {
  for (const role of ["boss", "worker", "learner", "overleg"]) {
    const h = await startHarness();
    try {
      process.env.PI_CONTEXT_ROLE = role;
      const fake = createFakePi();
      await loadStockAndRole(fake.pi, `combined-${role}`);
      const c = ctx(role === "overleg" ? "/tmp/overleg.jsonl" : `/tmp/${role}.jsonl`);
      await fake.emit("session_start", { reason: "startup" }, c);
      await waitFor(h.messages, (m) => m.method === "pane.report_agent_session");
      if (role === "overleg") {
        await waitFor(h.messages, (m) => m.method === "pane.report_agent" && m.params.state === "idle");
      }
      await fake.emit("agent_start", {}, c);
      if (role === "overleg") {
        await waitFor(h.messages, (m) => m.method === "pane.report_agent" && m.params.state === "working");
      }
      await fake.emitBus("herdr:blocked", { active: true, label: "confirm" });
      if (role === "overleg") {
        await waitFor(h.messages, (m) => m.method === "pane.report_agent" && m.params.state === "blocked");
      }
      await fake.emitBus("herdr:blocked", { active: false });
      if (role === "overleg") {
        await waitFor(
          h.messages,
          (m) => m.method === "pane.report_agent" && m.params.state === "working" && h.messages.filter((x) => x.method === "pane.report_agent").length >= 4,
        );
      }
      await fake.emit("agent_settled", { aborted: false }, c);
      if (role === "overleg") {
        const stateMsgs = () => h.messages.filter((m) => m.method === "pane.report_agent");
        const end = Date.now() + 2500;
        while (stateMsgs().length < 5 && Date.now() < end) await wait(10);
        assert.deepEqual(
          stateMsgs().map((m) => m.params.state),
          ["idle", "working", "blocked", "working", "idle"],
        );
      } else {
        await wait(80);
        assert.equal(
          h.messages.some((m) => m.method === "pane.report_agent"),
          false,
          `${role} must not send pane.report_agent`,
        );
      }
      assert.ok(
        h.messages.filter((m) => m.method === "pane.report_agent_session").length >= 2,
        `${role} keeps reporting sessions`,
      );
    } finally {
      await h.close();
    }
  }
});

test("non-TUI/rpc and ropeless sessions never send status pings, even for Overleg", async () => {
  const h = await startHarness();
  try {
    process.env.PI_CONTEXT_ROLE = "overleg";
    const fake = createFakePi();
    await loadStockAndRole(fake.pi, "rpc-overleg");
    const rpc = ctx("/tmp/overleg.jsonl", "sid-rpc", "rpc");
    await fake.emit("session_start", { reason: "startup" }, rpc);
    await fake.emit("agent_start", {}, rpc);
    await fake.emitBus("herdr:blocked", { active: true, label: "confirm" });
    await fake.emit("agent_settled", { aborted: false }, rpc);
    await wait(80);
    assert.equal(h.messages.filter((m) => m.method === "pane.report_agent").length, 0);
  } finally {
    await h.close();
  }
});

test("isolated temp-HOME herdr install gives stock v9 that pairs safely with the role extension", async (t) => {
  const probe = spawnSync("herdr", ["--version"], { encoding: "utf8" });
  if (probe.error || probe.status !== 0) {
    t.skip("herdr is not installed in this environment");
    return;
  }

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-temp-home-"));
  const home = path.join(root, "home");
  fs.mkdirSync(path.join(home, ".pi", "agent", "extensions"), { recursive: true });
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: path.join(root, "config"),
    XDG_DATA_HOME: path.join(root, "data"),
    XDG_STATE_HOME: path.join(root, "state"),
    XDG_CACHE_HOME: path.join(root, "cache"),
  };
  for (const key of ["HERDR_ENV", "HERDR_SOCKET_PATH", "HERDR_PANE_ID", "PI_SPACE_ROLE", "PI_CONTEXT_ROLE"]) {
    delete env[key];
  }
  let installedFile = "";
  try {
    const installed = spawnSync("herdr", ["integration", "install", "pi"], { env, encoding: "utf8" });
    assert.equal(installed.status, 0, installed.stderr || installed.stdout);
    installedFile = path.join(home, ".pi", "agent", "extensions", "herdr-agent-state.ts");
    const freshStock = fs.readFileSync(installedFile, "utf8");
    const repoStockPath = path.resolve(import.meta.dirname, "../herdr-agent-state.ts");
    // Stryker instruments the changed source file inside its sandbox, which adds a prelude to the
    // working copy; compare the committed blob there so the stock identity proof stays byte-exact.
    const repoStock = repoStockPath.includes(`${path.sep}.stryker-tmp${path.sep}`)
      ? execFileSync("git", ["show", "HEAD:agent/extensions/herdr-agent-state.ts"], {
          cwd: path.resolve(import.meta.dirname, "../.."),
          encoding: "utf8",
        })
      : fs.readFileSync(repoStockPath, "utf8");
    assert.equal(freshStock, repoStock, "repo herdr-agent-state.ts must equal a fresh stock v9 install");
    assert.match(freshStock, /HERDR_INTEGRATION_VERSION=9/);

    // Import the freshly installed stock file from the isolated temp HOME with the repo side extension.
    fs.writeFileSync(path.join(root, "package.json"), '{"type":"module"}');
    for (const role of ["boss", "overleg"]) {
      const h = await startHarness();
      try {
        process.env.PI_CONTEXT_ROLE = role;
        const fake = createFakePi();
        await loadStockAndRole(fake.pi, `temp-install-${role}`, installedFile);
        const c = ctx(role === "overleg" ? "/tmp/overleg.jsonl" : "/tmp/boss.jsonl");
        await fake.emit("session_start", { reason: "startup" }, c);
        await waitFor(h.messages, (m) => m.method === "pane.report_agent_session");
        if (role === "overleg") {
          await waitFor(h.messages, (m) => m.method === "pane.report_agent" && m.params.state === "idle");
        }
        await fake.emit("agent_start", {}, c);
        if (role === "overleg") {
          await waitFor(h.messages, (m) => m.method === "pane.report_agent" && m.params.state === "working");
        }
        await fake.emit("agent_settled", { aborted: false }, c);
        if (role === "overleg") {
          await waitFor(
            h.messages,
            (m) => m.method === "pane.report_agent" && m.params.state === "idle" && h.messages.filter((x) => x.method === "pane.report_agent").length >= 3,
          );
          const states = h.messages.filter((m) => m.method === "pane.report_agent").map((m) => m.params.state);
          assert.deepEqual(states, ["idle", "working", "idle"]);
        } else {
          await wait(80);
          assert.equal(h.messages.filter((m) => m.method === "pane.report_agent").length, 0);
        }
        assert.ok(h.messages.some((m) => m.method === "pane.report_agent_session"));
      } finally {
        await h.close();
      }
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("stock v9 alone settles only when ctx.isIdle() returns true", async () => {
  const h = await startHarness();
  try {
    process.env.PI_SPACE_ROLE = "boss";
    resetNetGuard();
    const fake = createFakePi();
    const stock = await import(`../herdr-agent-state.ts?tag=stock-settle-${Date.now()}-${Math.random()}`);
    stock.default(fake.pi);
    const c = ctx("/tmp/boss.jsonl");
    const states = () => h.messages.filter((m) => m.method === "pane.report_agent").map((m) => m.params.state);

    await fake.emit("agent_settled", { aborted: false }, c);
    await wait(50);
    assert.deepEqual(states(), []);

    await fake.emit("session_start", { reason: "startup" }, c);
    await waitFor(h.messages, (m) => m.method === "pane.report_agent" && m.params.state === "idle");
    await fake.emit("agent_start", {}, c);
    await waitFor(h.messages, (m) => m.method === "pane.report_agent" && m.params.state === "working");

    await fake.emit("agent_settled", { aborted: false }, { ...c, isIdle: () => false });
    await wait(60);
    assert.deepEqual(states(), ["idle", "working"]);

    await fake.emit("agent_settled", { aborted: false }, { ...c, isIdle: undefined });
    await wait(40);
    await fake.emit("agent_settled", { aborted: false }, undefined);
    await wait(40);
    assert.deepEqual(states(), ["idle", "working"]);

    await fake.emit("agent_settled", { aborted: false }, c);
    await waitForCondition(() => states().length >= 3, 2500, "third stock ping");
    assert.deepEqual(states(), ["idle", "working", "idle"]);
  } finally {
    resetNetGuard();
    await h.close();
  }
});

test("net guard blocks only stock status pings across string, Buffer, callback and malformed writes", async () => {
  const h = await startHarness();
  try {
    process.env.PI_CONTEXT_ROLE = "overleg";
    const { sockets, fakeCreate } = installFakeNet();
    const fake = createFakePi();
    await loadRoleOnly(fake.pi, "guard");

    const guard = (globalThis as any)[GUARD_SYMBOL];
    assert.equal(guard?.originalCreateConnection, fakeCreate);

    const sock = (net as any).createConnection("/x") as FakeSocket;
    assert.equal(sockets.length, 1);
    const acks: string[] = [];
    sock.on("data", (buf: Buffer) => acks.push(buf.toString()));
    let cbCalls = 0;
    const cb = () => {
      cbCalls++;
    };

    const stockPing = JSON.stringify({ method: "pane.report_agent", params: { source: "herdr:pi", state: "idle" } });
    assert.equal(sock.write(stockPing, cb), true);
    await wait(20);
    assert.equal(sock.writeCalls.length, 0);
    assert.equal(cbCalls, 1);
    assert.deepEqual(acks, ['{"ok":true}\n']);

    let bufferCbCalls = 0;
    assert.equal(sock.write(Buffer.from(stockPing)), true);
    assert.equal(sock.write(Buffer.from(stockPing, "utf16le"), "utf16le"), true);
    assert.equal(
      sock.write(Buffer.from(stockPing), () => {
        bufferCbCalls++;
      }),
      true,
    );
    assert.equal(sock.write(stockPing, "utf8", cb), true);
    await wait(20);
    assert.equal(sock.writeCalls.length, 0);
    assert.equal(cbCalls, 2);
    assert.equal(bufferCbCalls, 1);
    assert.equal(acks.length, 5);

    const allowed = JSON.stringify({ method: "pane.report_agent_session", params: { source: "herdr:pi" } });
    const otherSource = JSON.stringify({ method: "pane.report_agent", params: { source: "other" } });
    const stringish = { toString: () => stockPing };
    for (const forwarded of [allowed, otherSource, "not json", "null", JSON.stringify({ method: "pane.report_agent" }), {}, stringish]) {
      assert.equal(sock.write(forwarded), true);
    }
    assert.equal(sock.writeCalls.length, 7);
  } finally {
    resetNetGuard();
    await h.close();
  }
});

test("extension enables only with HERDR_ENV=1, socket path and pane id", async () => {
  const h = await startHarness();
  try {
    const combos = [
      { env: undefined, sock: h.sock, pane: "pane-1" },
      { env: "1", sock: undefined, pane: "pane-1" },
      { env: "1", sock: h.sock, pane: undefined },
    ];
    for (const combo of combos) {
      resetNetGuard();
      if (combo.env === undefined) delete process.env.HERDR_ENV;
      else process.env.HERDR_ENV = combo.env;
      if (combo.sock === undefined) delete process.env.HERDR_SOCKET_PATH;
      else process.env.HERDR_SOCKET_PATH = combo.sock;
      if (combo.pane === undefined) delete process.env.HERDR_PANE_ID;
      else process.env.HERDR_PANE_ID = combo.pane;
      const fake = createFakePi();
      await loadRoleOnly(fake.pi, "disabled");
      assert.equal(fake.handlers.size, 0);
      assert.equal(fake.busListeners.size, 0);
      assert.equal((globalThis as any)[GUARD_SYMBOL], undefined);
    }
  } finally {
    resetNetGuard();
    await h.close();
  }
});

test("payload shape, seq increment and session refs update on session_start and agent_start", async () => {
  const h = await startHarness();
  try {
    process.env.PI_CONTEXT_ROLE = "overleg";
    resetNetGuard();
    const fake = createFakePi();
    await loadRoleOnly(fake.pi, "payload");
    const pings = () => h.messages.filter((m) => m.method === "pane.report_agent");
    const lastPing = () => pings()[pings().length - 1];

    await fake.emit("session_start", { reason: "startup" }, ctx("/tmp/a.jsonl", "id-a"));
    await waitFor(h.messages, (m) => m.method === "pane.report_agent" && m.params.state === "idle");
    let ping = lastPing();
    assert.match(ping.id, /^herdr:pi:\d+:[a-z0-9]+$/);
    assert.equal(ping.params.pane_id, "pane-1");
    assert.equal(ping.params.source, "herdr:pi");
    assert.equal(ping.params.agent, "pi");
    assert.equal(ping.params.agent_session_path, "/tmp/a.jsonl");
    assert.equal("agent_session_id" in ping.params, false);
    assert.ok(ping.params.seq > 1e12);
    const firstSeq = ping.params.seq;

    await fake.emit("agent_start", {}, ctx("C:\\Users\\me\\b.jsonl", "id-b"));
    await waitFor(h.messages, (m) => m.method === "pane.report_agent" && m.params.state === "working");
    ping = lastPing();
    assert.equal(ping.params.seq, firstSeq + 1);
    assert.equal(ping.params.agent_session_path, "C:\\Users\\me\\b.jsonl");
    assert.equal("agent_session_id" in ping.params, false);

    await fake.emit("session_start", { reason: "reload" }, ctx("relative.jsonl", "id-c"));
    await waitForCondition(() => pings().length >= 3, 2500, "reload idle ping");
    ping = lastPing();
    assert.equal("agent_session_path" in ping.params, false);
    assert.equal(ping.params.agent_session_id, "id-c");

    await fake.emit("session_start", { reason: "reload" }, ctx("relative.jsonl", ""));
    await waitForCondition(() => pings().length >= 4, 2500, "empty id ping");
    ping = lastPing();
    assert.equal("agent_session_path" in ping.params, false);
    assert.equal("agent_session_id" in ping.params, false);

    await fake.emit("session_start", { reason: "reload" }, { ...ctx("relative.jsonl", "id"), sessionManager: { getSessionFile: () => 42, getSessionId: () => 123 } });
    await waitForCondition(() => pings().length >= 5, 2500, "non-string refs ping");
    ping = lastPing();
    assert.equal("agent_session_path" in ping.params, false);
    assert.equal("agent_session_id" in ping.params, false);

    await fake.emit("session_start", { reason: "reload" }, { mode: "tui", hasUI: true, isIdle: () => true });
    await waitForCondition(() => pings().length >= 6, 2500, "missing manager ping");
    ping = lastPing();
    assert.equal("agent_session_path" in ping.params, false);
    assert.equal("agent_session_id" in ping.params, false);

    await fake.emit("session_start", { reason: "reload" }, {
      mode: "tui",
      hasUI: true,
      isIdle: () => true,
      sessionManager: {
        getSessionFile() {
          throw new Error("no file");
        },
        getSessionId() {
          throw new Error("no id");
        },
      },
    });
    await waitForCondition(() => pings().length >= 7, 2500, "throwing manager ping");
    ping = lastPing();
    assert.equal("agent_session_path" in ping.params, false);
    assert.equal("agent_session_id" in ping.params, false);
  } finally {
    resetNetGuard();
    await h.close();
  }
});

test("send attempt clears timeout, destroys once, and ignores late socket events", async () => {
  const { sockets } = installFakeNet((socket) => {
    queueMicrotask(() => {
      socket.emit("connect");
      queueMicrotask(() => {
        socket.emit("data", Buffer.from('{"ok":true}\n'));
        socket.emit("data", Buffer.from('{"ok":true}\n'));
        socket.emit("end");
      });
    });
  });
  const realClearTimeout = globalThis.clearTimeout;
  let clearCalls = 0;
  (globalThis as any).clearTimeout = (handle: any) => {
    clearCalls++;
    return realClearTimeout(handle);
  };
  try {
    const h = await startHarness();
    try {
      process.env.PI_CONTEXT_ROLE = "overleg";
      const fake = createFakePi();
      await loadRoleOnly(fake.pi, "success-once");
      await fake.emit("session_start", { reason: "startup" }, ctx());
      await waitForCondition(() => sockets.length === 1 && sockets[0].writeCalls.length === 1, 2500, "written ping");
      await wait(20);
      assert.deepEqual(writtenStates(sockets), ["idle"]);
      assert.equal(sockets[0].destroyCalls, 1);
      assert.ok(clearCalls >= 1);
      assert.equal(sockets[0].writeCalls.length, 1);
    } finally {
      await h.close();
    }
  } finally {
    (globalThis as any).clearTimeout = realClearTimeout;
    resetNetGuard();
  }
});

test("send attempt retries after error, end and timeout", async () => {
  const h = await startHarness();
  try {
    process.env.PI_CONTEXT_ROLE = "overleg";

    const errorRun = installFakeNet((socket, index) => {
      if (index === 0) queueMicrotask(() => socket.emit("error", new Error("boom")));
      else autoAckSuccess(socket);
    });
    let fake = createFakePi();
    await loadRoleOnly(fake.pi, "retry-error");
    await fake.emit("session_start", { reason: "startup" }, ctx());
    await waitForCondition(() => errorRun.sockets.length === 2, 300, "error retry within 300ms");
    await waitForCondition(() => writtenStates(errorRun.sockets).includes("idle"), 2500, "error retry written");
    assert.equal(errorRun.sockets.length, 2);
    assert.equal(errorRun.sockets[1].writeCalls.length, 1);

    resetNetGuard();
    h.messages.length = 0;
    const endRun = installFakeNet((socket, index) => {
      if (index === 0) {
        queueMicrotask(() => {
          socket.emit("connect");
          socket.emit("end");
        });
      } else autoAckSuccess(socket);
    });
    fake = createFakePi();
    await loadRoleOnly(fake.pi, "retry-end");
    await fake.emit("session_start", { reason: "startup" }, ctx());
    await waitForCondition(() => endRun.sockets.length === 2, 300, "end retry within 300ms");
    await waitForCondition(() => endRun.sockets[1]?.writeCalls.length === 1, 2500, "end retry written");
    assert.deepEqual(writtenStates(endRun.sockets), ["idle", "idle"]);

    resetNetGuard();
    h.messages.length = 0;
    const timeoutRun = installFakeNet((socket, index) => {
      if (index === 0) queueMicrotask(() => socket.emit("connect"));
      else autoAckSuccess(socket);
    });
    fake = createFakePi();
    await loadRoleOnly(fake.pi, "retry-timeout");
    await fake.emit("session_start", { reason: "startup" }, ctx());
    await waitForCondition(() => timeoutRun.sockets.length === 2, 900, "timeout retry");
    await waitForCondition(() => timeoutRun.sockets[1]?.writeCalls.length === 1, 2500, "timeout retry written");
    assert.equal(timeoutRun.sockets.length, 2);
    assert.deepEqual(writtenStates(timeoutRun.sockets), ["idle", "idle"]);
  } finally {
    resetNetGuard();
    await h.close();
  }
});

test("send attempt tolerates a timer without unref", async () => {
  const { sockets } = installFakeNet((socket) => autoAckSuccess(socket));
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const sleep = (ms: number) => new Promise((r) => realSetTimeout(r, ms));
  let timeoutCalls = 0;
  (globalThis as any).setTimeout = () => {
    timeoutCalls++;
    return {};
  };
  try {
    const h = await startHarness();
    try {
      process.env.PI_CONTEXT_ROLE = "overleg";
      const fake = createFakePi();
      await loadRoleOnly(fake.pi, "timer-shape");
      await fake.emit("session_start", { reason: "startup" }, ctx());
      for (let i = 0; i < 20 && writtenStates(sockets).length === 0; i++) await Promise.resolve();
      await sleep(30);
      assert.equal(sockets.length, 1);
      assert.equal(timeoutCalls, 1);
      assert.deepEqual(writtenStates(sockets), ["idle"]);
    } finally {
      await h.close();
    }
  } finally {
    (globalThis as any).setTimeout = realSetTimeout;
    (globalThis as any).clearTimeout = realClearTimeout;
    resetNetGuard();
  }
});

test("win32 status sends use the named-pipe endpoint", async () => {
  const desc = Object.getOwnPropertyDescriptor(process, "platform")!;
  const h = await startHarness();
  try {
    process.env.PI_CONTEXT_ROLE = "overleg";
    Object.defineProperty(process, "platform", { value: "win32" });
    const { sockets, fakeCreate } = installFakeNet((socket) => autoAckSuccess(socket));
    const fake = createFakePi();
    await loadRoleOnly(fake.pi, "win32");
    assert.equal((globalThis as any)[GUARD_SYMBOL]?.originalCreateConnection, fakeCreate);
    await fake.emit("session_start", { reason: "startup" }, ctx());
    await waitForCondition(() => sockets.length === 1, 2500, "win32 send");
    assert.equal(sockets[0].endpoint, `\\\\.\\pipe\\${h.sock}`);
  } finally {
    Object.defineProperty(process, "platform", desc);
    resetNetGuard();
    await h.close();
  }
});

test("blocked bookkeeping, duplicate suppression, force reload and missing data", async () => {
  const h = await startHarness();
  try {
    process.env.PI_CONTEXT_ROLE = "overleg";
    resetNetGuard();
    const fake = createFakePi();
    await loadRoleOnly(fake.pi, "blocked");
    const pings = () => h.messages.filter((m) => m.method === "pane.report_agent");
    const states = () => pings().map((m) => m.params.state);
    const msgs = () => pings().map((m) => m.params.message);
    const c = ctx();

    await fake.emit("agent_start", {}, c);
    fake.emitBus("herdr:blocked", { active: true, label: "A" });
    await wait(50);
    assert.deepEqual(states(), []);

    await fake.emit("session_start", { reason: "startup" }, c);
    await waitForCondition(() => states().length === 1, 2500, "idle ping");
    await fake.emit("agent_start", {}, c);
    await waitForCondition(() => states().length === 2, 2500, "working ping");
    await fake.emit("agent_start", {}, c);
    await wait(60);
    assert.deepEqual(states(), ["idle", "working"]);

    fake.emitBus("herdr:blocked", { active: true, label: "A" });
    await waitForCondition(() => states().length === 3, 2500, "blocked A");
    fake.emitBus("herdr:blocked", { active: true, label: "B" });
    await waitForCondition(() => states().length === 4, 2500, "blocked B");
    fake.emitBus("herdr:blocked", { active: false });
    await wait(60);
    assert.deepEqual(states(), ["idle", "working", "blocked", "blocked"]);
    fake.emitBus("herdr:blocked", { active: false });
    await waitForCondition(() => states().length === 5, 2500, "release blocked");
    assert.deepEqual(states(), ["idle", "working", "blocked", "blocked", "working"]);
    assert.deepEqual(msgs(), [undefined, undefined, "A", "B", undefined]);

    fake.emitBus("herdr:blocked");
    await wait(40);
    await fake.emit("session_start", { reason: "reload" }, c);
    await waitForCondition(() => states().length === 6, 2500, "forced reload idle");
    assert.equal(states()[5], "idle");
  } finally {
    resetNetGuard();
    await h.close();
  }
});

test("queued states coalesce behind an in-flight send without concurrent drains", async () => {
  const realSetTimeout = globalThis.setTimeout;
  const ack = Buffer.from('{"ok":true}\n');
  const { sockets } = installFakeNet((socket, index) => {
    queueMicrotask(() => {
      socket.emit("connect");
      if (index === 0) realSetTimeout(() => socket.emit("data", ack), 120).unref?.();
      else queueMicrotask(() => socket.emit("data", ack));
    });
  });
  const h = await startHarness();
  try {
    process.env.PI_CONTEXT_ROLE = "overleg";
    const fake = createFakePi();
    await loadRoleOnly(fake.pi, "coalesce");
    const c = ctx();
    await fake.emit("session_start", { reason: "startup" }, c);
    await fake.emit("agent_start", {}, c);
    await fake.emit("agent_start", {}, c);
    fake.emitBus("herdr:blocked", { active: true, label: "Z" });
    await waitForCondition(() => writtenStates(sockets).includes("blocked"), 2500, "blocked send");
    await wait(200);
    assert.deepEqual(writtenStates(sockets), ["idle", "blocked"]);
    assert.equal(sockets.length, 2);
  } finally {
    resetNetGuard();
    await h.close();
  }
});

test("session_start isIdle false starts working; agent_end and agent_settled follow isIdle semantics", async () => {
  const h = await startHarness();
  try {
    process.env.PI_CONTEXT_ROLE = "overleg";
    resetNetGuard();
    const fake = createFakePi();
    await loadRoleOnly(fake.pi, "idle-semantics");
    const pings = () => h.messages.filter((m) => m.method === "pane.report_agent");
    const states = () => pings().map((m) => m.params.state);
    const c = ctx();

    await fake.emit("agent_start", {}, c);
    await fake.emit("agent_end", {}, c);
    await fake.emit("agent_settled", {}, c);
    await wait(50);
    assert.deepEqual(states(), []);

    await fake.emit("session_start", { reason: "startup" }, { ...c, isIdle: () => false });
    await waitForCondition(() => states().length === 1, 2500, "session_start working");
    assert.deepEqual(states(), ["working"]);

    await fake.emit("session_start", { reason: "reload" }, { mode: "tui", hasUI: true });
    await waitForCondition(() => states().length === 2, 2500, "session_start no isIdle idle");
    assert.equal(states()[1], "idle");

    await fake.emit("agent_start", {}, c);
    await waitForCondition(() => states().length === 3, 2500, "working");
    await fake.emit("agent_end", {}, { ...c, isIdle: () => false });
    await fake.emit("agent_end", {}, { ...c, isIdle: undefined });
    await fake.emit("agent_end", {}, undefined);
    await wait(60);
    assert.deepEqual(states(), ["working", "idle", "working"]);
    await fake.emit("agent_end", {}, c);
    await waitForCondition(() => states().length === 4, 2500, "agent_end idle");
    assert.equal(states()[3], "idle");

    await fake.emit("agent_start", {}, c);
    await waitForCondition(() => states().length === 5, 2500, "working again");
    await fake.emit("agent_settled", { aborted: false }, { ...c, isIdle: () => false });
    await wait(60);
    assert.equal(states().length, 5);
    await fake.emit("agent_settled", { aborted: false }, { mode: "tui", hasUI: true });
    await waitForCondition(() => states().length === 6, 2500, "settled without isIdle");
    assert.equal(states()[5], "idle");

    await fake.emit("agent_start", {}, c);
    await waitForCondition(() => states().length === 7, 2500, "working before undefined ctx");
    await fake.emit("agent_settled", { aborted: false }, undefined);
    await waitForCondition(() => states().length === 8, 2500, "settled undefined ctx");
    assert.equal(states()[7], "idle");

    await fake.emit("session_start", { reason: "reload" }, undefined);
    await wait(40);
    assert.equal(states().length, 8);
  } finally {
    resetNetGuard();
    await h.close();
  }
});
