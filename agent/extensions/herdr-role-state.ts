/**
 * herdr-role-state — role policy for Herdr agent status pings, beside the managed integration.
 *
 * Radar basis: #95 Herdr.
 *
 * `herdr-agent-state.ts` is installed and overwritten by Herdr, so local role policy cannot live
 * inside it: an update would silently bring back status pings for every role. This extension sits
 * next to the unmodified stock integration, suppresses the stock integration's own
 * `pane.report_agent` status pings at the socket boundary, and sends them itself only for the
 * Overleg role. `pane.report_agent_session` (resume/on-demand session info) stays with the stock
 * integration for every role; nothing is duplicated.
 */
import net from "node:net";
import path from "node:path";

const HERDR_ENV = process.env.HERDR_ENV;
const socketPath = process.env.HERDR_SOCKET_PATH;
const socketEndpoint =
  process.platform === "win32" && socketPath ? `\\\\.\\pipe\\${socketPath}` : socketPath;
const paneId = process.env.HERDR_PANE_ID;
const source = "herdr:pi";

const ROLE_ENV = "PI_SPACE_ROLE";
const CONTEXT_ROLE_ENV = "PI_CONTEXT_ROLE";
const OVERLEG_ROLE = "overleg";
const OVERLEG_SESSION = "overleg.jsonl";

export function namedRole(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env[ROLE_ENV] ?? env[CONTEXT_ROLE_ENV];
  return typeof raw === "string" ? raw.trim().toLowerCase() : "";
}

/** Role-bound: only the Overleg role may send pane.report_agent status pings. */
// Stryker disable BlockStatement: equivalent. An empty catch falls through to undefined, also falsy.
export function detectOverlegRole(ctx?: any, env: NodeJS.ProcessEnv = process.env): boolean {
  const named = namedRole(env);
  if (named) return named === OVERLEG_ROLE;
  if (!ctx) return false;
  const manager = ctx.sessionManager;
  let file: unknown;
  try {
    file = manager.getSessionFile();
  } catch {
    return false;
  }
  if (typeof file !== "string") return false;
  return path.basename(file) === OVERLEG_SESSION;
}

const GUARD_KEY = Symbol.for("herdr-role-state.netGuard");

type NetGuard = {
  originalCreateConnection: typeof net.createConnection;
};

function isStockStatusPing(chunk: unknown, encoding?: unknown): boolean {
  let text: string;
  if (typeof chunk === "string") {
    text = chunk;
  } else if (Buffer.isBuffer(chunk)) {
    text = chunk.toString(typeof encoding === "string" ? (encoding as BufferEncoding) : "utf8");
  } else {
    return false;
  }
  try {
    const request = JSON.parse(text);
    // Stryker disable next-line OptionalChaining: JSON.parse records that throw here are caught and answer false.
    return request?.method === "pane.report_agent" && request?.params?.source === source;
  } catch {
    return false;
  }
}

function wrapSocket(socket: net.Socket): net.Socket {
  const originalWrite = socket.write.bind(socket);
  socket.write = function (this: net.Socket, chunk: any, encoding?: any, cb?: any): boolean {
    if (isStockStatusPing(chunk, encoding)) {
      if (typeof encoding === "function") cb = encoding;
      if (typeof cb === "function") process.nextTick(cb);
      // Acknowledge locally so the stock integration does not retry or stall its queue, but never
      // write the status ping to the real Herdr socket.
      queueMicrotask(() => {
        if (!socket.destroyed) socket.emit("data", Buffer.from('{"ok":true}\n'));
      });
      return true;
    }
    return originalWrite(chunk, encoding, cb);
  } as typeof socket.write;
  return socket;
}

function installNetGuard(): NetGuard {
  const store = globalThis as any;
  const existing: NetGuard | undefined = store[GUARD_KEY];
  if (existing) return existing;

  const originalCreateConnection = net.createConnection;
  const guard: NetGuard = { originalCreateConnection };
  store[GUARD_KEY] = guard;
  net.createConnection = function (this: unknown, ...args: any[]): net.Socket {
    return wrapSocket(originalCreateConnection.apply(net, args as any));
  } as typeof net.createConnection;
  return guard;
}

function enabled() {
  return HERDR_ENV === "1" && !!socketPath && !!paneId;
}

type AgentState = "working" | "blocked" | "idle";

type QueuedState = {
  state: AgentState;
  message?: string;
  seq: number;
};

let reportSeq = Date.now() * 1000;
let currentAgentSessionId: string | undefined;
let currentAgentSessionPath: string | undefined;

function nextReportSeq(): number {
  reportSeq += 1;
  return reportSeq;
}

function readSessionFile(ctx: any): unknown {
  try {
    return ctx.sessionManager.getSessionFile();
  } catch {
    return undefined;
  }
}

function readSessionId(ctx: any): unknown {
  try {
    return ctx.sessionManager.getSessionId();
  } catch {
    return undefined;
  }
}

function updateSessionRef(ctx: any): void {
  const file = readSessionFile(ctx);
  currentAgentSessionPath =
    typeof file === "string" &&
    (path.posix.isAbsolute(file) || path.win32.isAbsolute(file))
      ? file
      : undefined;

  const id = readSessionId(ctx);
  currentAgentSessionId = typeof id === "string" ? id || undefined : undefined;
}

function withSessionRef(params: Record<string, unknown>): Record<string, unknown> {
  if (currentAgentSessionPath) {
    return { ...params, agent_session_path: currentAgentSessionPath };
  }
  // Stryker disable next-line ConditionalExpression: an undefined key is dropped by JSON.stringify, identical on the wire.
  if (currentAgentSessionId) {
    return { ...params, agent_session_id: currentAgentSessionId };
  }
  return params;
}

function sendRequestAttempt(
  createConnection: typeof net.createConnection,
  request: unknown,
  timeoutMs: number,
): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const finish = (delivered: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timeout);
      socket.destroy();
      resolve(delivered);
    };

    const socket = createConnection(socketEndpoint!);
    socket.on("error", () => finish(false));
    socket.on("connect", () => socket.write(`${JSON.stringify(request)}\n`));
    socket.on("data", () => finish(true));
    socket.on("end", () => finish(false));
    timeout = setTimeout(() => finish(false), timeoutMs);
    timeout.unref?.();
  });
}

async function sendRequest(createConnection: typeof net.createConnection, request: unknown): Promise<void> {
  if (await sendRequestAttempt(createConnection, request, 500)) {
    return;
  }
  await sendRequestAttempt(createConnection, request, 1500);
}

function sendState(
  createConnection: typeof net.createConnection,
  state: AgentState,
  message?: string,
  seq = nextReportSeq(),
): Promise<void> {
  return sendRequest(createConnection, {
    id: `${source}:${Date.now()}:${Math.random().toString(36).slice(2)}`,
    method: "pane.report_agent",
    params: withSessionRef({
      pane_id: paneId,
      source,
      agent: "pi",
      state,
      message,
      seq,
    }),
  });
}

let sendInFlight = false;
let queuedState: QueuedState | undefined;
let activeCreateConnection: typeof net.createConnection | undefined;

function queueState(state: AgentState, message?: string): void {
  queuedState = { state, message, seq: nextReportSeq() };
  void drainStateQueue();
}

async function drainStateQueue(): Promise<void> {
  if (sendInFlight) {
    return;
  }

  sendInFlight = true;
  try {
    while (queuedState) {
      const next = queuedState;
      queuedState = undefined;
      await sendState(activeCreateConnection!, next.state, next.message, next.seq);
    }
  } finally {
    sendInFlight = false;
  }
}

export default function (pi: any) {
  if (!enabled()) {
    return;
  }
  const guard = installNetGuard();
  activeCreateConnection = guard.originalCreateConnection;
  let overlegRole = detectOverlegRole();

  let agentActive: boolean | undefined;
  let blockedCount = 0;
  let blockedMessage: string | undefined;
  let lastState: AgentState | undefined;
  let lastMessage: string | undefined;
  let rootSession = false;

  function desiredState() {
    if (blockedCount > 0) {
      return { state: "blocked" as const, message: blockedMessage };
    }
    if (agentActive) {
      return { state: "working" as const, message: undefined };
    }
    return { state: "idle" as const, message: undefined };
  }

  function publishState(force = false) {
    if (!overlegRole) return;
    const next = desiredState();
    if (!force && next.state === lastState && next.message === lastMessage) {
      return;
    }
    lastState = next.state;
    lastMessage = next.message;
    queueState(next.state, next.message);
  }

  pi.events.on("herdr:blocked", (data: any) => {
    if (!rootSession) {
      return;
    }
    if (!data?.active) {
      blockedCount = Math.max(0, blockedCount - 1);
      publishState();
      return;
    }

    blockedCount += 1;
    blockedMessage = data.label;
    publishState();
  });

  pi.on("session_start", (_event: any, ctx: any) => {
    // TUI only, mirroring the stock integration: RPC/JSON/print sessions never ping.
    if (ctx?.mode !== "tui") {
      return;
    }
    rootSession = true;
    overlegRole = detectOverlegRole(ctx);
    updateSessionRef(ctx);
    // A reload can replace this extension mid-run without emitting another agent_start.
    agentActive = ctx.isIdle?.() === false;
    publishState(true);
  });

  pi.on("agent_start", (_event: any, ctx: any) => {
    if (!rootSession) {
      return;
    }
    updateSessionRef(ctx);
    agentActive = true;
    publishState();
  });

  pi.on("agent_end", (_event: any, ctx: any) => {
    if (!rootSession) {
      return;
    }
    // Retries, auto-compaction and queued continuations keep isIdle() false; when it is true
    // the run is really over, so the status clears without waiting for the settle event.
    if (ctx?.isIdle?.() === true) {
      agentActive = false;
      publishState();
    }
  });

  pi.on("agent_settled", (_event: any, ctx: any) => {
    // Only an explicit "not idle" withholds idle; a context without isIdle (older pi) is not
    // a reason to stay "working" forever.
    if (!rootSession || ctx?.isIdle?.() === false) {
      return;
    }

    agentActive = false;
    publishState();
  });
}
