// chat.mjs — the pure reading of a pi session as a Signal-style chat.
//
// No herdr import, no gpui-* import and no filesystem read on purpose: this file turns a
// session JSONL, a message text and the app's lists into speakers, labels, groups and
// timestamps that `node --test` can pin without the app running.

/** The two props a chat tab can be opened with. Missing or non-string is empty, never a guess. */
export function parseProps(raw) {
	const p = raw && typeof raw === "object" ? raw : {};
	return {
		terminal: typeof p.terminal === "string" ? p.terminal.trim() : "",
		session: typeof p.session === "string" ? p.session.trim() : "",
	};
}

/** Text of a pi message: a string, or the text blocks of a content array. */
export function messageText(content) {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((part) => part && part.type === "text" && typeof part.text === "string")
		.map((part) => part.text)
		.join("");
}

/** `<hc from="t123">body</hc>`: the wrapper is stripped, the id is kept. */
export function parseHc(text) {
	const m = /^\s*<hc\b([^>]*)>([\s\S]*?)<\/hc>\s*$/.exec(String(text ?? ""));
	if (!m) return null;
	const source = /from\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(m[1]);
	const from = (source?.[1] ?? source?.[2] ?? "").trim();
	return { from, body: m[2].trim() };
}

/** `delegate: <slug> rest`: the slug is the worker, the rest stays the message. */
export function parseDelegate(text) {
	const m = /^\s*delegate:\s*([A-Za-z0-9_.-]+)\b([\s\S]*)$/.exec(String(text ?? ""));
	if (!m) return null;
	return { slug: m[1], body: m[0].trim() };
}

/** Which speaker wrote a user message: the person, or a relayed worker. */
export function classifyUserMessage(text) {
	const hc = parseHc(text);
	if (hc) return { kind: "worker", via: "hc", id: hc.from, key: `hc:${hc.from}`, side: "left", text: hc.body };
	const delegate = parseDelegate(text);
	if (delegate) {
		return { kind: "worker", via: "delegate", slug: delegate.slug, key: `delegate:${delegate.slug}`, side: "left", text: delegate.body };
	}
	return { kind: "own", key: "own", side: "right", text: String(text ?? "") };
}

/**
 * Row insets (left/right px) for one message bubble. Bubbles fill nearly the whole panel
 * width; only a small inset on the opposite side keeps own (right) and others (left) apart.
 */
export function bubbleInset(side) {
	if (side === "right") return { left: 40, right: 8 };
	return { left: 8, right: 40 };
}

/** The speaker of one extracted session message. Assistant is always the left-side boss. */
export function classifyMessage(message) {
	if (message?.role === "assistant") {
		return { kind: "assistant", key: "assistant", side: "left", text: String(message.text ?? "") };
	}
	return classifyUserMessage(message?.text);
}

/**
 * Lines of a pi session JSONL -> only the user and assistant text messages.
 * thinking, toolCall, toolResult, system, custom and compaction entries are skipped here.
 */
export function extractSessionMessages(jsonl) {
	const out = [];
	for (const line of String(jsonl ?? "").split(/\r?\n/)) {
		if (!line.trim()) continue;
		let entry;
		try {
			entry = JSON.parse(line);
		} catch {
			continue;
		}
		if (entry?.type !== "message") continue;
		const message = entry.message ?? entry;
		const role = message?.role;
		if (role !== "user" && role !== "assistant") continue;
		const text = messageText(message.content);
		if (!text.trim()) continue;
		out.push({ role, text, timestamp: typeof entry.timestamp === "string" ? entry.timestamp : "" });
	}
	return out;
}

/** Run one poll step, catching a failure so the next tick still runs. */
export async function pollSafely(step, onError) {
	try {
		return await step();
	} catch (e) {
		if (typeof onError === "function") onError(e);
		return undefined;
	}
}

/**
 * The messages to render for `text`: reuse the cached parse when the session text is
 * unchanged, so the 1.5s poll does not reparse a multi-megabyte JSONL every tick.
 */
export function sessionMessages(text, lastText, cachedMessages, parse = extractSessionMessages) {
	if (text === lastText && Array.isArray(cachedMessages)) return cachedMessages;
	return parse(text);
}

/** How many trailing JSONL lines the bounded host read returns for a large session. */
export const SESSION_TAIL_LINES = 400;
/** Above this many bytes a session is always read by the host (tail), never whole into QuickJS.
 * The host's direct read caps at 1 MiB and answers null beyond it. */
export const SESSION_DIRECT_LIMIT_BYTES = 1024 * 1024;

/** Whether a direct read result is real session text; null/empty means the host refused or the file is empty. */
export function usableSessionText(text) {
	return typeof text === "string" && text.trim().length > 0;
}

/** Which read a session file needs: a small (or unmeasured) file is read directly, a large one by tail. */
export function sessionReadMode(size) {
	return Number.isFinite(size) && size >= SESSION_DIRECT_LIMIT_BYTES ? "tail" : "direct";
}

/** The text of a bounded host tail read, or undefined when the read failed or came back empty. */
export function sessionTailText(result) {
	return result && result.code === 0 && typeof result.stdout === "string" && result.stdout.trim() ? result.stdout : undefined;
}

/**
 * Host-side extraction for a large session: python3 reads only the newest ~400 JSONL lines
 * and prints the user/assistant messages plus the session/model/thinking meta as compact
 * JSONL. QuickJS then parses kilobytes, not a multi-megabyte raw tail (which froze the app).
 */
export const COMPACT_SESSION_SCRIPT = `import json, sys, os

path = sys.argv[1]
size = os.path.getsize(path)
CH = 256 * 1024
with open(path, "rb") as f:
    pos = size
    chunks = []
    newlines = 0
    while pos > 0 and newlines < 402 and size - pos < 16 * 1024 * 1024:
        n = min(CH, pos)
        pos -= n
        f.seek(pos)
        data = f.read(n)
        chunks.append(data)
        newlines += data.count(b"\\n")
buf = b"".join(reversed(chunks)).decode("utf-8", "replace")
lines = buf.splitlines()
if pos > 0 and lines:
    lines = lines[1:]
lines = lines[-400:]
out = []
for line in lines:
    try:
        e = json.loads(line)
    except Exception:
        continue
    typ = e.get("type")
    if typ == "message":
        m = e.get("message") or {}
        role = m.get("role")
        if role not in ("user", "assistant"):
            continue
        c = m.get("content")
        if isinstance(c, str):
            text = c
        elif isinstance(c, list):
            text = "".join(p.get("text", "") for p in c if isinstance(p, dict) and p.get("type") == "text" and isinstance(p.get("text"), str))
        else:
            text = ""
        if not text.strip():
            continue
        record = {"type": "message", "timestamp": e.get("timestamp", ""), "message": {"role": role, "content": [{"type": "text", "text": text}]}}
        if role == "assistant":
            for k in ("provider", "model", "thinkingLevel"):
                if isinstance(e.get(k), str) and e.get(k):
                    record[k] = e[k]
                elif isinstance(m.get(k), str) and m.get(k):
                    record[k] = m[k]
            u = m.get("usage") if isinstance(m.get("usage"), dict) else e.get("usage")
            t = u.get("totalTokens") if isinstance(u, dict) else None
            if isinstance(t, (int, float)) and not isinstance(t, bool) and t >= 0:
                record["message"]["usage"] = {"totalTokens": t}
        out.append(json.dumps(record, ensure_ascii=False))
    elif typ in ("session", "model_change", "thinking_level_change"):
        out.append(line)
sys.stdout.write("\\n".join(out))
`;

/**
 * Whether this chat pane is on screen right now: its pane is focused, or its tab is the
 * active tab of the active space. Unknown panes/spaces answer true, so a transient API gap
 * never stops a visible chat from polling; only a known hidden pane is skipped.
 */
export function paneVisible(panes, spaces, paneId) {
	const id = String(paneId ?? "").trim();
	const rows = Array.isArray(panes) ? panes : [];
	if (!id || rows.length === 0) return true;
	const pane = rows.find((p) => String(p?.pane ?? "").trim() === id);
	if (!pane) return true;
	if (pane.focused === true) return true;
	const tab = String(pane.tab ?? "").trim();
	if (!tab) return false;
	const all = Array.isArray(spaces) ? spaces : [];
	if (all.length === 0) return true;
	for (const space of all) {
		if (!(space?.active === true || space?.is_active === true)) continue;
		const tabs = Array.isArray(space.tabs) ? space.tabs : [];
		const activeTab = String(space.activeTab ?? space.active_tab ?? "").trim();
		const hit = tabs.find((t) => String(t?.id ?? "").trim() === tab);
		if (hit && (hit.active === true || (activeTab && activeTab === tab))) return true;
	}
	return false;
}

/** Session-level facts the footer needs: the newest model/thinking/usage record wins. */
export function parseSessionMeta(jsonl) {
	const meta = { cwd: "", model: "", thinking: "", usage: 0 };
	const totalTokens = (holder) => {
		const n = holder?.usage?.totalTokens;
		return Number.isFinite(n) && n >= 0 ? n : null;
	};
	const setModel = (provider, id) => {
		if (!id) return;
		meta.model = provider ? `${provider}/${id}` : id;
	};
	for (const line of String(jsonl ?? "").split(/\r?\n/)) {
		if (!line.trim()) continue;
		let entry;
		try {
			entry = JSON.parse(line);
		} catch {
			continue;
		}
		if (entry?.type === "session" && typeof entry.cwd === "string" && entry.cwd) meta.cwd = entry.cwd;
		else if (entry?.type === "model_change") {
			const provider = typeof entry.provider === "string" ? entry.provider : "";
			const id = typeof entry.modelId === "string" ? entry.modelId : "";
			setModel(provider, id);
		} else if (entry?.type === "thinking_level_change" && typeof entry.thinkingLevel === "string") {
			meta.thinking = entry.thinkingLevel;
		} else if (entry?.type === "message") {
			const message = entry.message;
			if (message?.role !== "assistant") continue;
			const source = (key) =>
				typeof entry[key] === "string" && entry[key] ? entry[key] : typeof message[key] === "string" && message[key] ? message[key] : "";
			const provider = source("provider");
			const id = source("model");
			if (id) setModel(provider, id);
			const thinking = source("thinkingLevel");
			if (thinking) meta.thinking = thinking;
			const usage = totalTokens(message) ?? totalTokens(entry);
			if (usage !== null) meta.usage = usage;
		}
	}
	return meta;
}

/** Defaults from `~/.pi/agent/settings.json`: model and thinking, empty when absent. */
export function settingsDefaults(settings) {
	const s = settings && typeof settings === "object" ? settings : {};
	return {
		model: typeof s.defaultModel === "string" ? s.defaultModel.trim() : "",
		thinking: typeof s.thinking === "string" ? s.thinking.trim() : typeof s.defaultThinking === "string" ? s.defaultThinking.trim() : "",
	};
}

/** The session folder name pi uses for a cwd. */
export function sessionDirName(cwd) {
	const text = String(cwd ?? "").trim();
	if (!text) return "";
	const body = text.replace(/^\/+/, "").replace(/\/+$/, "").replace(/[\\/]/g, "-");
	return `--${body}--`;
}

/** The directory part of a session file, without importing node:path. */
export function dirname(file) {
	const text = String(file ?? "");
	const at = Math.max(text.lastIndexOf("/"), text.lastIndexOf("\\"));
	return at > 0 ? text.slice(0, at) : "";
}

/** Newest `.jsonl` name from a directory listing; ISO timestamps sort lexicographically. */
export function newestSessionName(names) {
	let best = "";
	for (const raw of Array.isArray(names) ? names : []) {
		const name = clean(raw);
		if (!name.toLowerCase().endsWith(".jsonl")) continue;
		if (name > best) best = name;
	}
	return best;
}

/**
 * Resolve a wanted session path against the files actually in its directory: the exact name
 * wins, otherwise a single-character near miss (e.g. `1fd` vs `11d`) is corrected when it is
 * unique. Anything ambiguous answers empty rather than guessing the wrong session.
 */
export function matchSessionFile(wanted, names) {
	const want = String(wanted ?? "").trim();
	if (!want) return "";
	const dir = dirname(want);
	const base = dir ? want.slice(dir.length + 1) : want;
	const list = (Array.isArray(names) ? names : []).map(clean).filter((name) => name.toLowerCase().endsWith(".jsonl"));
	if (list.includes(base)) return dir ? `${dir}/${base}` : base;
	if (!base.toLowerCase().endsWith(".jsonl")) return "";
	const near = list.filter((name) => {
		if (name.length !== base.length) return false;
		let diff = 0;
		for (let i = 0; i < name.length; i++) {
			if (name[i] !== base[i] && ++diff > 1) return false;
		}
		return diff === 1;
	});
	if (near.length !== 1) return "";
	return dir ? `${dir}/${near[0]}` : near[0];
}

/** The newest pi session directory for a cwd, as a path. */
export function sessionsDirFor(home, cwd) {
	const slug = sessionDirName(cwd);
	return slug ? `${String(home ?? "").replace(/\/+$/, "")}/.pi/agent/sessions/${slug}` : "";
}

/** The space record whose project is `folder` or its nearest ancestor. */
export function spaceForFolder(records, folder) {
	const want = String(folder ?? "").trim().replace(/\/+$/, "");
	if (!want) return null;
	let best = null;
	let bestLength = -1;
	for (const record of Array.isArray(records) ? records : []) {
		const project = String(record?.project ?? "").trim().replace(/\/+$/, "");
		if (!project) continue;
		if (want !== project && !want.startsWith(`${project}/`)) continue;
		if (project.length > bestLength) {
			best = record;
			bestLength = project.length;
		}
	}
	return best;
}

const clean = (value) => (typeof value === "string" ? value.trim() : "");

function findTerminal(id, ctx) {
	if (!id) return null;
	const resumes = ctx.resumes && typeof ctx.resumes === "object" ? ctx.resumes : {};
	if (resumes[id]) return { resume: resumes[id] };
	for (const list of [ctx.agents, ctx.terminals]) {
		for (const item of Array.isArray(list) ? list : []) {
			const tid = clean(item?.terminal) || clean(item?.address) || clean(item?.id);
			if (tid === id) return { item };
		}
	}
	for (const space of Array.isArray(ctx.spaces) ? ctx.spaces : []) {
		for (const tab of Array.isArray(space?.tabs) ? space.tabs : []) {
			for (const term of Array.isArray(tab?.terminals) ? tab.terminals : []) {
				const tid = clean(term?.terminal) || clean(term?.address) || clean(term?.id);
				if (tid === id) return { space, tab, term };
			}
		}
	}
	return null;
}

/** The label of a relayed worker: `space / worker`, or the raw id/slug when unknown. */
export function resolveWorkerLabel(speaker, ctx = {}) {
	if (speaker?.via === "delegate") {
		const slug = clean(speaker.slug);
		const rec = ctx.delegations?.[slug];
		const space = clean(rec?.spaceName) || clean(rec?.space) || "";
		return space && slug ? `${space} / ${slug}` : slug;
	}
	const id = clean(speaker?.id);
	if (!id) return "";
	const found = findTerminal(id, ctx);
	if (found?.resume) {
		const where = clean(found.resume?.labels?.where);
		if (where) return where;
		const space = clean(found.resume?.spaceName) || clean(found.resume?.space);
		const worker = clean(found.resume?.labels?.worker) || clean(found.resume?.label) || id;
		return space ? `${space} / ${worker}` : worker;
	}
	if (found?.space) {
		const space = clean(found.space?.name) || clean(found.space?.id);
		const tab = found.tab ?? {};
		const term = found.term ?? {};
		const worker = clean(term?.label) || clean(term?.name) || clean(term?.title) || clean(tab?.name) || id;
		return space ? `${space} / ${worker}` : worker;
	}
	if (found?.item) {
		const item = found.item;
		const space = clean(item?.spaceName) || clean(item?.space?.name) || clean(item?.space);
		const worker = clean(item?.name) || clean(item?.label) || clean(item?.title) || id;
		return space ? `${space} / ${worker}` : worker;
	}
	return id;
}

/** The speaker label: own `Jij`, the space's boss on the left, or `space / worker`. */
export function resolveLabel(speaker, ctx = {}) {
	if (!speaker) return "";
	if (speaker.kind === "own") return "Jij";
	if (speaker.kind === "assistant") return clean(ctx.boss) || "assistant";
	return resolveWorkerLabel(speaker, ctx);
}

const WEEKDAYS = ["zondag", "maandag", "dinsdag", "woensdag", "donderdag", "vrijdag", "zaterdag"];
const MONTHS = ["januari", "februari", "maart", "april", "mei", "juni", "juli", "augustus", "september", "oktober", "november", "december"];

function validDate(iso) {
	const date = new Date(iso);
	return Number.isNaN(date.getTime()) ? null : date;
}

/** `HH:MM` in local time, or empty for a missing/invalid stamp. */
export function formatTime(iso) {
	const date = validDate(iso);
	if (!date) return "";
	return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

/** `YYYY-MM-DD` in local time, the identity of one day. */
export function dayKey(iso) {
	const date = validDate(iso);
	if (!date) return "";
	return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

/** `zondag 20 december 2026` for the date divider. */
export function formatDate(iso) {
	const date = validDate(iso);
	if (!date) return "";
	return `${WEEKDAYS[date.getDay()]} ${date.getDate()} ${MONTHS[date.getMonth()]} ${date.getFullYear()}`;
}

/**
 * Consecutive messages of the same speaker become one group: label and timestamp are carried
 * once per speaker change, the way Signal groups bubbles.
 */
/**
 * Worker bubble colors: readable on the dark chat surface, none purple (the boss keeps the
 * theme's purple `raised`) and none the own-message blue. Each entry carries the bubble fill,
 * its border, the label/dot accent and the solid dot color.
 */
export const WORKER_COLORS = [
	{ id: "teal", bg: "#123c3a", border: "#1f6b66", label: "#7fd8cf", dot: "#37b7aa" },
	{ id: "green", bg: "#1b3a24", border: "#2f6b40", label: "#9ad9a8", dot: "#4bbd68" },
	{ id: "orange", bg: "#4a2f12", border: "#84551f", label: "#f0bd7a", dot: "#e8912e" },
	{ id: "red", bg: "#48201f", border: "#7d3532", label: "#f2a29c", dot: "#e25850" },
	{ id: "gold", bg: "#43380f", border: "#7a651b", label: "#ead27f", dot: "#d8b62f" },
	{ id: "cyan", bg: "#123442", border: "#21607a", label: "#8fd2ea", dot: "#3fb1d8" },
	{ id: "pink", bg: "#422033", border: "#783a5d", label: "#eda5cb", dot: "#d9629f" },
	{ id: "lime", bg: "#2d3d12", border: "#536d22", label: "#c3dc86", dot: "#9bc23c" },
];

/** Stable palette slot for a speaker name: FNV-1a, never random. */
export function workerColorIndex(name) {
	const text = clean(name) || "worker";
	let hash = 2166136261;
	for (let i = 0; i < text.length; i++) {
		hash ^= text.charCodeAt(i);
		hash = Math.imul(hash, 16777619);
	}
	return (hash >>> 0) % WORKER_COLORS.length;
}

/** One worker's color, straight from its name (used when no chat-wide map is needed). */
export function workerColor(name) {
	return WORKER_COLORS[workerColorIndex(name)];
}

/**
 * Distinct colors for every worker in one chat: deterministic by name (sorted keys, hashed
 * start, linear probe to the next free palette slot), so two workers never share a color
 * unless there are more workers than palette entries.
 */
export function assignWorkerColors(names) {
	const keys = [...new Set([...(Array.isArray(names) ? names : [])].map(clean).filter(Boolean))].sort();
	const used = new Set();
	const out = {};
	for (const key of keys) {
		let slot = workerColorIndex(key);
		let step = 0;
		while (used.has(slot) && step < WORKER_COLORS.length) {
			slot = (slot + 1) % WORKER_COLORS.length;
			step++;
		}
		used.add(slot);
		out[key] = WORKER_COLORS[slot];
	}
	return out;
}

export function groupMessages(messages, ctx = {}) {
	const list = Array.isArray(messages) ? messages : [];
	const classified = list.map((message) => ({ message, speaker: classifyMessage(message), label: "" }));
	const workerKeys = classified.filter((entry) => entry.speaker.kind === "worker").map((entry) => entry.speaker.key);
	const colors = assignWorkerColors(workerKeys);
	for (const entry of classified) entry.label = resolveLabel(entry.speaker, ctx);
	const groups = [];
	for (const { message, speaker, label } of classified) {
		const last = groups[groups.length - 1];
		if (last && last.speakerKey === speaker.key) {
			last.messages.push({ text: speaker.text, timestamp: message.timestamp });
			continue;
		}
		const color = speaker.kind === "worker" ? colors[speaker.key] ?? workerColor(speaker.key) : null;
		groups.push({
			type: "group",
			speakerKey: speaker.key,
			kind: speaker.kind,
			via: speaker.via ?? "",
			id: speaker.id ?? speaker.slug ?? "",
			label,
			side: speaker.side,
			color,
			timestamp: message.timestamp,
			time: formatTime(message.timestamp),
			messages: [{ text: speaker.text, timestamp: message.timestamp }],
		});
	}
	return groups;
}

/**
 * Sticky-bottom policy: follow new items only when the reader is already at the bottom (or on
 * the first render / a message they just sent). Reading back higher up is never interrupted.
 */
/** Should the viewport follow the newest item? At the bottom it always does when there is
 * something to show: the compact tail window slides forward as new lines arrive, so the item
 * count can stay equal or shrink while the visible list still changed — comparing counts
 * would leave GPUI to reset the new list to offset 0 (the chat jumped to the top of the tail
 * window). A reader scrolled up is never moved (`atBottom` false), unless they just sent. */
export function scrollPlan({ previous = 0, next = 0, atBottom = true, first = false, force = false } = {}) {
	if (first || force) return next > 0;
	if (!atBottom) return false;
	return next > 0;
}

/** Outgoing-message states: sending (hc not accepted yet), queued (accepted), read (answered). */
export const DELIVERY_LABELS = { sending: "aan het verzenden", queued: "afgeleverd", read: "gelezen" };

/** Marker shown beside the sender label for an own message's delivery state. */
export function deliveryMarker(status) {
	if (status === "sending") return "…";
	if (status === "queued") return "✓";
	if (status === "read") return "✓✓";
	return "";
}

/** `hc send` accepted an outbox item: sending -> queued, never backwards. */
export function markOutboxSent(outbox, id) {
	return (Array.isArray(outbox) ? outbox : []).map((item) => (item.id === id && item.status === "sending" ? { ...item, status: "queued" } : item));
}

// A sent message lands in the session file within a second; a matching text from minutes
// earlier is a different message, not this send.
const OUTBOX_MATCH_MS = 60 * 1000;
const OUTBOX_DUPLICATE_MS = 2000;
const OUTBOX_RANK = { sending: 0, queued: 1, read: 2 };

function stampMs(value) {
	const ms = Date.parse(String(value ?? ""));
	return Number.isFinite(ms) ? ms : null;
}

/** One outbox entry belongs to a session message when the text matches and the timestamps are
 * close (a repeated identical question sent later is a new message, not the old one). */
/** Normalize text for outbox/session matching: CRLF, newlines and repeated whitespace
 * collapse to single spaces so an Alt+Enter send and the session copy compare equal. */
export function normalizeOutgoing(text) {
	return String(text ?? "")
		.replace(/\r\n?/g, "\n")
		.replace(/\s+/g, " ")
		.trim();
}

function sameOutgoing(entry, message) {
	const wanted = normalizeOutgoing(entry?.text);
	const got = normalizeOutgoing(message?.text);
	if (!wanted || wanted !== got) return false;
	const a = stampMs(entry?.timestamp);
	const b = stampMs(message?.timestamp);
	if (a !== null && b !== null && Math.abs(a - b) > OUTBOX_MATCH_MS) return false;
	return true;
}

function strongerStatus(current, next) {
	const a = OUTBOX_RANK[String(current ?? "")] ?? -1;
	const b = OUTBOX_RANK[String(next ?? "")] ?? -1;
	return b > a ? next : current || next;
}

/** Two outbox entries with the same text this close together are one logical send. */
function sameSend(a, b) {
	const ta = String(a?.text ?? "").trim();
	if (!ta || ta !== String(b?.text ?? "").trim()) return false;
	const am = stampMs(a?.timestamp);
	const bm = stampMs(b?.timestamp);
	return am !== null && bm !== null && Math.abs(am - bm) <= OUTBOX_DUPLICATE_MS;
}

/**
 * Reconcile outbox statuses against the session messages: an entry whose own text appears in
 * the session is no longer "sending" (at least queued), and a queued message followed by an
 * assistant reply counts as read. Each session user message is claimed by at most one entry
 * (nearest timestamp), so repeated identical texts pair one-to-one and a new send never
 * borrows an older answered message. Empty entries are dropped, and an unmatched queued/read
 * entry older than the newest session message is stale (a duplicate bubble at the bottom).
 */
export function reconcileOutbox(outbox, messages) {
	const list = Array.isArray(messages) ? messages : [];
	let latest = null;
	for (const message of list) {
		const at = stampMs(message?.timestamp);
		if (at !== null && (latest === null || at > latest)) latest = at;
	}
	const entries = (Array.isArray(outbox) ? outbox : []).filter((item) => String(item?.text ?? "").trim());
	const order = entries
		.map((item, index) => ({ item, index, at: stampMs(item?.timestamp) ?? Infinity }))
		.sort((a, b) => a.at - b.at || a.index - b.index);
	const out = new Array(entries.length);
	const claimed = new Set();
	const matched = [];
	for (const { item, index } of order) {
		const sent = stampMs(item?.timestamp);
		// A still-"sending" entry may only land when its own send timestamp proves which
		// session message is its; without one it never jumps ahead of hc accepting it.
		const provable = item?.status !== "sending" || sent !== null;
		let at = -1;
		let best = Infinity;
		for (let i = 0; provable && i < list.length; i++) {
			if (claimed.has(i) || list[i]?.role !== "user" || !sameOutgoing(item, list[i])) continue;
			const msgAt = stampMs(list[i]?.timestamp);
			const delta = sent !== null && msgAt !== null ? Math.abs(sent - msgAt) : 0;
			if (delta < best) {
				best = delta;
				at = i;
			}
		}
		if (at >= 0) {
			claimed.add(at);
			const answered = list.slice(at + 1).some((m) => m?.role === "assistant");
			const base = strongerStatus(item?.status, "queued");
			const status = answered ? strongerStatus(base, "read") : base;
			const next = { ...item, status };
			out[index] = next;
			matched.push(next);
			continue;
		}
		// A double-submitted duplicate (same text within a couple of seconds) shares the send
		// its twin had already matched.
		const twin = matched.find((other) => sameSend(item, other));
		if (twin) {
			out[index] = { ...item, status: strongerStatus(item?.status, twin.status) };
			continue;
		}
		if (item?.status !== "sending" && sent !== null && latest !== null && latest > sent) continue;
		out[index] = { ...item };
	}
	return out.filter(Boolean);
}

/**
 * Drop outbox entries whose send is already in the session. They are rendered once from the
 * session itself; keeping them in the live outbox risks a duplicate bubble on the next pass.
 * One-to-one: a session user message can absorb at most one entry (nearest timestamp).
 */
export function dropMatchedOutbox(outbox, messages) {
	const list = Array.isArray(messages) ? messages : [];
	const entries = Array.isArray(outbox) ? outbox : [];
	const claimed = new Set();
	const keep = [];
	for (const entry of entries) {
		let at = -1;
		let best = Infinity;
		for (let i = 0; i < list.length; i++) {
			if (claimed.has(i) || list[i]?.role !== "user" || !sameOutgoing(entry, list[i])) continue;
			const a = stampMs(entry?.timestamp);
			const b = stampMs(list[i]?.timestamp);
			const delta = a !== null && b !== null ? Math.abs(a - b) : 0;
			if (delta < best) {
				best = delta;
				at = i;
			}
		}
		if (at >= 0) claimed.add(at);
		else keep.push(entry);
	}
	return keep;
}

function itemStamp(item) {
	if (!item || typeof item !== "object") return null;
	if (item.type === "date" || item.type === "unread") return null;
	if (item.timestamp) return stampMs(item.timestamp);
	const messages = Array.isArray(item.messages) ? item.messages : [];
	for (let i = messages.length - 1; i >= 0; i--) {
		const at = stampMs(messages[i]?.timestamp);
		if (at !== null) return at;
	}
	return null;
}

/** Insert a group chronologically (newest at the bottom), before the first later group and
 * before any date/unread divider that belongs to that later group. */
function placeChronological(items, group) {
	const at = stampMs(group.timestamp);
	if (at === null) return [...items, group];
	let index = -1;
	for (let i = 0; i < items.length; i++) {
		const other = itemStamp(items[i]);
		if (other !== null && other > at) {
			index = i;
			break;
		}
	}
	if (index < 0) return [...items, group];
	while (index > 0 && (items[index - 1]?.type === "date" || items[index - 1]?.type === "unread")) index--;
	return [...items.slice(0, index), group, ...items.slice(index)];
}

/** Merge the optimistic outbox into chat items: attach status to the matching own message
 * when the session already has it (once per message, even for duplicate entries), otherwise
 * place the still-unseen own bubble at its chronological spot so the newest message stays at
 * the bottom. Empty/stale entries never render. */
export function withOutbox(items, outbox) {
	const out = (Array.isArray(items) ? items : []).map((item) => ({ ...item }));
	const entries = (Array.isArray(outbox) ? outbox : [])
		.filter((entry) => String(entry?.text ?? "").trim())
		.map((entry, index) => ({ entry, index, at: stampMs(entry.timestamp) ?? Infinity }))
		.sort((a, b) => a.at - b.at || a.index - b.index)
		.map(({ entry }) => entry);
	const claimed = new Set();
	const placed = [];
	for (const entry of entries) {
		const a = stampMs(entry.timestamp);
		const provable = entry.status !== "sending" || a !== null;
		let match = -1;
		let matchMsg = -1;
		let best = Infinity;
		for (let i = 0; provable && i < out.length; i++) {
			const item = out[i];
			if (item.type !== "group" || item.side !== "right") continue;
			for (let j = 0; j < item.messages.length; j++) {
				const key = `${i}:${j}`;
				if (claimed.has(key)) continue;
				const m = item.messages[j];
				if (!sameOutgoing(entry, m)) continue;
				const b = stampMs(m.timestamp);
				const delta = a !== null && b !== null ? Math.abs(a - b) : 0;
				if (delta < best) {
					best = delta;
					match = i;
					matchMsg = j;
				}
			}
		}
		if (match >= 0) {
			claimed.add(`${match}:${matchMsg}`);
			// Once the session has the message it is never still "sending".
			const status = strongerStatus(entry.status, "queued");
			out[match].status = strongerStatus(out[match].status, status);
			placed.push({ entry: { ...entry, status }, group: out[match] });
			continue;
		}
		// A double-submitted twin (same text within a couple of seconds) merges into the entry
		// that already landed instead of adding a second bubble or losing its stronger status.
		const twin = placed.find((other) => sameSend(entry, other.entry));
		if (twin) {
			const status = strongerStatus(entry.status, "queued");
			if (twin.group) twin.group.status = strongerStatus(twin.group.status, status);
			twin.entry = { ...twin.entry, status: strongerStatus(twin.entry.status, entry.status) };
			continue;
		}
		const group = {
			type: "group",
			speakerKey: "own",
			kind: "own",
			via: "",
			id: "",
			label: "Jij",
			side: "right",
			color: null,
			status: entry.status,
			timestamp: entry.timestamp,
			time: formatTime(entry.timestamp),
			messages: [{ text: entry.text, timestamp: entry.timestamp }],
		};
		const next = placeChronological(out, group);
		out.length = 0;
		out.push(...next);
		placed.push({ entry, group });
	}
	return out;
}

/** Short single-line quote of a message for the reply bar and the outgoing context. */
export function replySnippet(text, max = 80) {
	const flat = String(text ?? "").replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** Prefix the outgoing text with the quoted reply so the Boss knows what is being answered. */
export function quoteReply(reply, text) {
	const body = String(text ?? "");
	if (!reply) return body;
	const who = clean(reply.label) || "bericht";
	const snippet = replySnippet(reply.text);
	if (!snippet) return body;
	return `> ${who}: ${snippet}\n\n${body}`;
}

/** The text an explicit copy action puts on the clipboard: the message body, never its label. */
export function copyMessageText(message) {
	if (typeof message === "string") return message;
	return String(message?.text ?? "");
}

/** Whether a key event is Ctrl+C / Cmd+C: the chord that copies only the TextView selection. */
export function isCopyChord(event) {
	if (!event) return false;
	if (event.keystroke === "ctrl-c" || event.keystroke === "cmd-c") return true;
	return event.key === "c" && Boolean(event.modifiers?.control || event.modifiers?.platform);
}

/** The visible marker where unread messages start. */
export const UNREAD_LABEL = "── ongelezen ──";

/** What Enter does in the composer: Alt+Enter inserts a newline, plain Enter sends. */
export function composerKeyAction(event) {
	if (!event || (event.key !== "enter" && event.key !== "return")) return "ignore";
	if (event.modifiers?.alt) return "newline";
	if (event.modifiers?.shift || event.modifiers?.control || event.modifiers?.platform) return "ignore";
	return "send";
}

/**
 * What a TextareaState `submit` event does: plain Enter sends, a secondary/shift submit
 * (Alt+Enter, Shift+Enter) inserts a newline instead. Submit events carry the modifiers
 * as `secondary`/`shift`; the Textarea itself may already have inserted the newline.
 */
export function composerSubmitAction(event) {
	if (!event || typeof event !== "object") return "send";
	if (event.secondary || event.shift) return "newline";
	return "send";
}

/** The value change and action for one composer submit: strip the Enter newline on send,
 * never double a newline the Textarea already inserted on Alt+Shift+Enter. */
export function composerSubmitPlan(event, value) {
	const text = String(value ?? "");
	if (composerSubmitAction(event) === "newline") {
		return { action: "newline", value: text, insert: text.endsWith("\n") ? "" : "\n" };
	}
	const strip = text.endsWith("\n");
	return { action: "send", value: strip ? text.slice(0, -1) : text, strip };
}

/**
 * The full composer text, newlines included. `TextareaState.value()` is the documented
 * plain-text read; when a state only exposes the tokenized `content()` snapshot, fall back
 * to its text (never its keys alone), so a pasted/Alt+Enter multi-line value is never
 * flattened to one line.
 */
export function composerText(state) {
	if (!state) return "";
	let plain = "";
	if (typeof state.value === "function") {
		const value = state.value();
		if (typeof value === "string") plain = value;
	}
	if (!plain && typeof state.text === "function") {
		const value = state.text();
		if (typeof value === "string") plain = value;
	}
	if (plain) return plain;
	if (typeof state.content === "function") {
		const content = state.content();
		if (typeof content === "string") return content;
		if (Array.isArray(content)) {
			return content
				.map((part) => (typeof part === "string" ? part : String(part?.text ?? part?.value ?? part?.key ?? "")))
				.join("");
		}
		if (content && typeof content === "object") {
			if (typeof content.text === "string") return content.text;
			if (typeof content.value === "string") return content.value;
			if (Array.isArray(content.keys)) {
				return content.keys
					.map((key) => (typeof key === "string" ? key : String(key?.text ?? key?.value ?? key?.key ?? "")))
					.join("");
			}
		}
	}
	return "";
}

/** The text handed to `hc send`: LF endings, every internal newline kept intact, and no
 * trailing newline because `hc send` presses Enter itself. */
export function outgoingText(text) {
	return String(text ?? "")
		.replace(/\r\n?/g, "\n")
		.replace(/\n$/, "");
}

/** Markdown for a chat bubble: every single newline in the message is a visible line break.
 * CommonMark treats a single newline as a space (a soft break), which silently collapses an
 * Alt+Enter message to one line; two trailing spaces make it a hard break. Fenced code
 * blocks already keep their newlines, so they are left untouched. */
export function chatMarkdown(text) {
	const lines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n");
	const inCode = [];
	let fence = null;
	for (const line of lines) {
		const match = /^\s*(`{3,}|~{3,})/.exec(line);
		if (match) {
			if (!fence) fence = match[1];
			else if (match[1][0] === fence[0]) fence = null;
		}
		inCode.push(Boolean(fence) || Boolean(match));
	}
	let out = "";
	for (let i = 0; i < lines.length; i++) {
		out += lines[i];
		if (i < lines.length - 1) {
			const next = lines[i + 1];
			const breakHere = lines[i] !== "" && next !== "" && !inCode[i] && !inCode[i + 1];
			out += breakHere ? "  \n" : "\n";
		}
	}
	return out;
}

/** Direct-child index of the bottom of a plain scroll area: the typing bubble when it is
 * drawn after the items, otherwise the last item (0 for an empty chat). */
export function bottomScrollIndex(itemCount, typingVisible = false) {
	const count = Number.isFinite(Number(itemCount)) ? Math.max(0, Math.floor(Number(itemCount))) : 0;
	if (count === 0) return 0;
	return typingVisible ? count : count - 1;
}

/** Selected text highlight: a saturated blue that stands off both dark bubbles and black. */
export const SELECTION_COLOR = "#1d4ed8";
/**
 * Parse `~/.pi/state/chat-read.json`: `{ "<boss terminal>": { lastReadCount, unreadFrom } }`.
 * `unreadFrom` is null when there is no pending marker (the sidebar writes null, never -1/0
 * for a first visit).
 */
export function parseChatRead(raw) {
	let value = raw;
	if (typeof raw === "string") {
		try {
			value = JSON.parse(raw);
		} catch {
			value = {};
		}
	}
	const out = {};
	if (!value || typeof value !== "object" || Array.isArray(value)) return out;
	for (const [id, rec] of Object.entries(value)) {
		const key = String(id ?? "").trim();
		if (!key || !rec || typeof rec !== "object" || Array.isArray(rec)) continue;
		const last = Number(rec.lastReadCount);
		const rawUnread = rec.unreadFrom;
		const unread = rawUnread === null || rawUnread === undefined ? null : Number(rawUnread);
		out[key] = {
			lastReadCount: Number.isFinite(last) && last >= 0 ? Math.floor(last) : 0,
			unreadFrom: unread !== null && Number.isFinite(unread) && unread >= 0 ? Math.floor(unread) : null,
		};
	}
	return out;
}

/**
 * Opening a chat directly updates the shared read state for this Boss terminal.
 * First visit (no record): mark what is visible read, no marker. The unread divider is
 * only shown for an explicit valid unreadFrom written for the current unread run (the
 * Chats sidebar is the unread truth); lastReadCount never invents one, so an old or
 * already-seen record never puts a line at the top. The marker is consumed: reads stores
 * unreadFrom null so the next open shows no divider and lands at the bottom.
 */
export function chatReadPlan(reads, terminal, count) {
	const base = parseChatRead(reads);
	const key = String(terminal ?? "").trim();
	const total = Number.isFinite(Number(count)) ? Math.max(0, Math.floor(Number(count))) : 0;
	if (!key) return { unreadFrom: null, reads: base, changed: false };
	const current = base[key] ?? null;
	let marker = null;
	// A genuine unread run needs a valid marker index, messages past lastReadCount
	// (lastReadCount < total), and an unread run that actually starts at lastReadCount.
	// Stale markers (e.g. unreadFrom 0 with lastReadCount already at total) are ignored.
	if (
		current &&
		current.unreadFrom !== null &&
		current.unreadFrom >= 0 &&
		current.unreadFrom < total &&
		current.lastReadCount < total
	) {
		marker = current.lastReadCount;
	}
	const nextState = { lastReadCount: total, unreadFrom: null };
	const changed = !current || current.lastReadCount !== total || current.unreadFrom !== null;
	const nextReads = { ...base, [key]: nextState };
	return { unreadFrom: marker, reads: nextReads, changed };
}

/**
 * Insert the unread divider before the group (and bubble) holding message index `unreadFrom`.
 * When the index falls inside a same-speaker group, the group splits so the marker sits before
 * that exact message. Returns the new item list and the divider's direct-child index (-1 none).
 */
export function withUnreadMarker(items, unreadFrom, totalMessages) {
	const list = Array.isArray(items) ? items : [];
	if (unreadFrom === null || unreadFrom === undefined) {
		return { items: list.map((item) => ({ ...item })), index: -1 };
	}
	const from = Number(unreadFrom);
	const total = Number(totalMessages);
	if (!Number.isFinite(from) || from < 0 || !Number.isFinite(total) || from >= total) {
		return { items: list.map((item) => ({ ...item })), index: -1 };
	}
	let seen = 0;
	let index = -1;
	const out = [];
	for (const item of list) {
		if (item?.type === "group") {
			const count = Array.isArray(item.messages) ? item.messages.length : 0;
			if (index < 0 && from >= seen && from < seen + count) {
				const offset = from - seen;
				if (offset > 0) out.push({ ...item, messages: item.messages.slice(0, offset) });
				index = out.length;
				out.push({ type: "unread", key: `unread:${from}`, label: UNREAD_LABEL });
				out.push({ ...item, messages: offset > 0 ? item.messages.slice(offset) : item.messages });
				seen += count;
				continue;
			}
			seen += count;
		}
		out.push({ ...item });
	}
	return { items: out, index };
}

/** How long a just-sent message may show typing before the session or status catches up. */
export const TYPING_SEND_WINDOW_MS = 10000;

/**
 * Whether the chat should show a "aan het typen…" bubble: the agent status says it is working,
 * or a fresh send has not yet landed in the session file. The send window is short: a message
 * that never got an answer clears on its own instead of lingering for minutes. Once an
 * assistant reply is visible after the send, the indicator clears immediately, even when a
 * stale working status is still reported. A session that never loaded shows no indicator
 * unless a fresh send is still inside its send window, so an unreadable session cannot sit
 * on an endless "aan het typen…".
 */
export function typingIndicator(messages, { sentAt = 0, now = Date.now(), working = false, timeoutMs = TYPING_SEND_WINDOW_MS, loaded = true } = {}) {
	const list = Array.isArray(messages) ? messages : [];
	const last = list[list.length - 1];
	const fresh = Number.isFinite(sentAt) && sentAt > 0 && now - sentAt >= 0 && now - sentAt < timeoutMs;
	if (!loaded && !fresh) return false;
	if (last?.role === "assistant") {
		if (!fresh) return false;
		const lastAt = Date.parse(last.timestamp ?? "");
		return !(Number.isFinite(lastAt) && lastAt >= sentAt);
	}
	return working || fresh;
}

/** Groups with a date divider before each day the conversation enters. */
export function buildChatItems(messages, ctx = {}) {
	const out = [];
	let day = null;
	for (const group of groupMessages(messages, ctx)) {
		const nextDay = dayKey(group.timestamp);
		if (nextDay && nextDay !== day) {
			day = nextDay;
			out.push({ type: "date", key: `date:${day}`, label: formatDate(group.timestamp) });
		}
		out.push(group);
	}
	return out;
}

/** The containment word for the footer: sandboxed unless the launcher or delegation says bare. */
export function containmentLabel({ mode, argv, record } = {}) {
	const direct = clean(mode).toLowerCase();
	if (direct === "bare" || direct === "plain" || direct === "off") return "bare";
	if (direct === "sandbox" || direct === "sandboxed" || direct === "sandbox-nonet" || direct === "no-net") return "sandboxed";
	const args = [];
	if (Array.isArray(argv)) args.push(...argv.map(String));
	const recordArgs = [
		...(Array.isArray(record?.boss_argv) ? record.boss_argv : []),
		...(Array.isArray(record?.tabs) ? record.tabs.flatMap((tab) => (Array.isArray(tab?.argv) ? tab.argv : [])) : []),
	];
	args.push(...recordArgs.map(String));
	const launcher = args.join(" ").toLowerCase();
	if (/pi-bare|(?:\/|\\)bare\b|\bbare(?:\.cmd)?\b/.test(launcher)) return "bare";
	if (/pi-sandbox|pisandbox|pi-sandboxed/.test(launcher)) return "sandboxed";
	return "sandboxed";
}

/** `model · thinking · sandboxed|bare` — empty parts are dropped, never shown as `undefined`. */
export function footerLine({ model, thinking, containment } = {}) {
	return [clean(model), clean(thinking), containment === "bare" ? "bare" : "sandboxed"].filter(Boolean).join(" · ");
}

/** Limits from bin/context-settings storage, matching the shell defaults and validation. */
export const DEFAULT_MAX_CONTEXT_TOKENS = 120000;
export const DEFAULT_OVERLEG_MAX_CONTEXT_TOKENS = 40000;

function settingObject(value) {
	if (typeof value === "string") {
		try {
			value = JSON.parse(value);
		} catch {
			return {};
		}
	}
	return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

const positiveTokens = (value) => (Number.isInteger(value) && value > 0 ? value : undefined);

/** Merge global and per-space context-settings: a valid space key wins over global over default. */
export function parseContextSettings(globalSettings, spaceSettings) {
	const g = settingObject(globalSettings);
	const s = settingObject(spaceSettings);
	const pick = (key, def) => positiveTokens(s[key]) ?? positiveTokens(g[key]) ?? def;
	return {
		max_context_tokens: pick("max_context_tokens", DEFAULT_MAX_CONTEXT_TOKENS),
		overleg_max_context_tokens: pick("overleg_max_context_tokens", DEFAULT_OVERLEG_MAX_CONTEXT_TOKENS),
	};
}

/** The effective limit for a chat role: the Overleg tab uses overleg_max_context_tokens. */
export function tokenLimitFor(limits, role) {
	const l = settingObject(limits);
	const overleg = String(role ?? "").trim().toLowerCase() === "overleg";
	return overleg
		? positiveTokens(l.overleg_max_context_tokens) ?? DEFAULT_OVERLEG_MAX_CONTEXT_TOKENS
		: positiveTokens(l.max_context_tokens) ?? DEFAULT_MAX_CONTEXT_TOKENS;
}

/** Compact token count: 66500 -> 66,5k, 120000 -> 120k, 0 -> 0. */
export function formatTokens(value) {
	let n = Number(value);
	if (!Number.isFinite(n) || n < 0) n = 0;
	n = Math.round(n);
	if (n < 1000) return String(n);
	const compact = (divisor, suffix) => `${String(Math.round((n / divisor) * 10) / 10).replace(".", ",")}${suffix}`;
	return n < 1000000 ? compact(1000, "k") : compact(1000000, "m");
}

/** `tokens 66,5k / 120k` — usage and the effective limit. */
export function usageLine({ usage, limit } = {}) {
	return `tokens ${formatTokens(usage)} / ${formatTokens(limit)}`;
}

/** `limiet 120k · Overleg 40k` — both configured limits, always visible. */
export function limitsLine(limits) {
	const l = parseContextSettings(limits, {});
	return `limiet ${formatTokens(l.max_context_tokens)} · Overleg ${formatTokens(l.overleg_max_context_tokens)}`;
}

/** Rows for the empty state: live pi terminals, with the session file each one owns. */
export function collectCandidates({ resumes, agents, terminals, spaces, records } = {}) {
	const rows = [];
	const seen = new Set();
	const add = (terminal, session, label, app, cwd) => {
		const id = clean(terminal);
		if (!id || seen.has(id)) return;
		const known = resumes && typeof resumes === "object" ? resumes[id] : null;
		const sessionPath = clean(session) || clean(known?.session_path);
		const where = clean(label) || clean(known?.labels?.where) || id;
		if (!sessionPath && !clean(cwd) && !clean(known?.cwd)) return;
		if (app && !/pi/i.test(app) && !sessionPath && !known) return;
		seen.add(id);
		rows.push({ terminal: id, label: where, session: sessionPath, cwd: clean(cwd) || clean(known?.cwd) });
	};
	for (const [id, entry] of Object.entries(resumes && typeof resumes === "object" ? resumes : {})) {
		add(id, entry?.session_path, entry?.labels?.where, "pi", entry?.cwd);
	}
	for (const item of Array.isArray(agents) ? agents : []) {
		const id = clean(item?.terminal) || clean(item?.address) || clean(item?.id);
		const app = clean(item?.app) || clean(item?.kind) || "pi";
		const label = clean(item?.name) || clean(item?.label) || clean(item?.title) || (item?.spaceName ? `${item.spaceName} / ${id}` : id);
		add(id, item?.session || item?.session_path, label, app, item?.cwd || item?.folder);
	}
	for (const item of Array.isArray(terminals) ? terminals : []) {
		const id = clean(item?.terminal) || clean(item?.address) || clean(item?.id);
		const app = clean(item?.app);
		const label = clean(item?.name) || clean(item?.label) || clean(item?.title) || id;
		add(id, item?.session || item?.session_path, label, app, item?.cwd || item?.folder);
	}
	for (const space of Array.isArray(spaces) ? spaces : []) {
		for (const tab of Array.isArray(space?.tabs) ? space.tabs : []) {
			for (const term of Array.isArray(tab?.terminals) ? tab.terminals : []) {
				const id = clean(term?.terminal) || clean(term?.address) || clean(term?.id);
				const argv = Array.isArray(tab?.argv) ? tab.argv.map(String) : [];
				const at = argv.indexOf("--session");
				const session = at >= 0 ? argv[at + 1] ?? "" : "";
				const label = clean(term?.label) || clean(term?.name) || clean(term?.title) || `${space?.name ?? ""} / ${tab?.name ?? id}`.trim();
				add(id, session, label, clean(term?.app), clean(tab?.folder) || clean(space?.project));
			}
		}
	}
	for (const record of Array.isArray(records) ? records : []) {
		for (const tab of Array.isArray(record?.tabs) ? record.tabs : []) {
			const argv = Array.isArray(tab?.argv) ? tab.argv.map(String) : [];
			const at = argv.indexOf("--session");
			if (at < 0) continue;
			const id = clean((record.terminals ?? [])[0]);
			if (!id) continue;
			add(id, argv[at + 1], `${record.name} / ${tab.name ?? "Boss"}`, "pi", tab.folder || record.project);
		}
	}
	return rows;
}

// --- todo UI reading (section 5 of the workflow plan) ------------------------------------------
//
// The chat is bound to one space's Overleg terminal. The todo panel reads the same JSON
// `bin/todo list --all --json` prints and never writes the todo file itself; marking one done
// goes through `bin/todo done <space> <id> --json`.

/** The todo rows of `bin/todo ... --json`: an array (or one record), junk dropped, fields tidy. */
export function todoRowsFromJson(raw) {
	let value = raw;
	if (typeof raw === "string") {
		const text = raw.trim();
		if (!text) return [];
		try {
			value = JSON.parse(text);
		} catch {
			return [];
		}
	}
	const list = Array.isArray(value) ? value : value && typeof value === "object" ? [value] : [];
	const out = [];
	for (const item of list) {
		if (!item || typeof item !== "object" || Array.isArray(item)) continue;
		const id = String(item.id ?? "").trim();
		const text = String(item.text ?? "").trim();
		if (!id || !text) continue;
		const rawPriority = String(item.priority ?? "normal").trim().toLowerCase();
		const priority = rawPriority === "high" || rawPriority === "low" ? rawPriority : "normal";
		out.push({
			id,
			space: String(item.space ?? "").trim(),
			text,
			why: String(item.why ?? "").trim(),
			source: String(item.source ?? "").trim(),
			status: item.status === "done" ? "done" : "open",
			priority,
			created_at: String(item.created_at ?? "").trim(),
		});
	}
	return out;
}

const TODO_PRIORITY_RANK = { high: 0, normal: 1, low: 2 };

/** Open todos in a stable order: high priority first, then the order bin/todo gave. */
export function todoOpenSorted(rows) {
	return (Array.isArray(rows) ? rows : [])
		.filter((row) => row && row.status !== "done")
		.map((row, at) => ({ row, at }))
		.sort((a, b) => {
			const ra = TODO_PRIORITY_RANK[a.row.priority] ?? 1;
			const rb = TODO_PRIORITY_RANK[b.row.priority] ?? 1;
			return ra - rb || a.at - b.at;
		})
		.map((entry) => entry.row);
}

/** The open todos of one space, high priority first. */
export function todosForSpace(rows, space) {
	const slug = String(space ?? "").trim();
	if (!slug) return [];
	return todoOpenSorted(rows).filter((row) => row.space === slug);
}

/** All open todos grouped by space, alphabetical, each group carrying its own count. */
export function todoGroups(rows) {
	const by = new Map();
	for (const row of todoOpenSorted(rows)) {
		const key = row.space || "?";
		if (!by.has(key)) by.set(key, []);
		by.get(key).push(row);
	}
	return [...by.keys()].sort((a, b) => a.localeCompare(b)).map((space) => {
		const todos = by.get(space);
		return { space, count: todos.length, todos };
	});
}

/** The number of open todos across all spaces. */
export function todoOpenCount(rows) {
	return todoOpenSorted(rows).length;
}

/**
 * Where a todo source points: a URL, a file path, or an opaque key. `homeDir` expands a `~/`
 * path; a source that is only a key stays `kind: "key"` and the caller jumps to its space.
 */
export function todoSourceTarget(source, homeDir = "") {
	const value = String(source ?? "").trim();
	if (!value) return null;
	if (/^https?:\/\//i.test(value)) return { kind: "url", target: value };
	if (/^file:\/\//i.test(value)) {
		let path = value.replace(/^file:\/\//i, "");
		try {
			path = decodeURIComponent(path);
		} catch {
			// Leave a malformed escape as written rather than throwing out of a render.
		}
		return { kind: "path", target: path };
	}
	if (value.startsWith("~/")) {
		const root = String(homeDir ?? "").replace(/\/+$/, "");
		return root ? { kind: "path", target: `${root}/${value.slice(2)}` } : { kind: "key", target: value };
	}
	if (value.startsWith("/") || value.startsWith("./") || value.startsWith("../")) return { kind: "path", target: value };
	return { kind: "key", target: value };
}

function _todoClean(value) {
	return typeof value === "string" ? value.trim() : "";
}

function _todoSessionArg(argv) {
	const args = Array.isArray(argv) ? argv.map(String) : [];
	for (let at = 0; at < args.length; at++) {
		if (args[at] === "--session" && args[at + 1]) return args[at + 1].trim();
		if (args[at].startsWith("--session=")) return args[at].slice("--session=".length).trim();
	}
	return "";
}

function _todoOverlegMatch(record, { term, sess, paneTab, space, panes }) {
	const name = _todoClean(record?.overleg) || "Overleg";
	const tabs = Array.isArray(space?.tabs) ? space.tabs : [];
	const tabIds = new Set();
	const tabNames = new Set([name, "Overleg"]);
	if (_todoClean(record?.overleg)) tabNames.add(_todoClean(record.overleg));
	const wantTab = _todoClean(record?.overleg_tab);
	if (wantTab) tabIds.add(wantTab);
	for (const tab of tabs) {
		const tabName = _todoClean(tab?.name);
		const id = _todoClean(tab?.id);
		if (id && tabNames.has(tabName)) tabIds.add(id);
	}
	const terms = new Set();
	for (const one of Array.isArray(record?.overleg_terminals) ? record.overleg_terminals : []) {
		const id = _todoClean(one);
		if (id) terms.add(id);
	}
	const claim = _todoClean(record?.overleg_claim?.terminal);
	if (claim) terms.add(claim);
	for (const pane of Array.isArray(panes) ? panes : []) {
		const id = _todoClean(pane?.terminal);
		if (id && tabIds.has(_todoClean(pane?.tab))) terms.add(id);
	}
	const sessions = new Set();
	const saved = _todoClean(record?.overleg_session);
	if (saved) sessions.add(saved);
	const argvSession = _todoSessionArg(record?.overleg_argv);
	if (argvSession) sessions.add(argvSession);
	for (const tab of Array.isArray(record?.tabs) ? record.tabs : []) {
		if (tabNames.has(_todoClean(tab?.name))) {
			const fromTab = _todoSessionArg(tab?.argv);
			if (fromTab) sessions.add(fromTab);
		}
	}
	if (term && terms.has(term)) return "direct";
	if (paneTab && tabIds.has(paneTab)) return "direct";
	if (sess && sessions.has(sess)) return "session";
	return "";
}

/**
 * The recorded space whose Overleg chat is this chat, or null. A live terminal in the recorded
 * Overleg tab/terminals wins, then a live Overleg tab name, then the Overleg session file; a
 * Boss terminal/chat is never matched.
 */
export function todoSpaceForChat({ terminal, session, paneId, panes, spaces, records, resumes } = {}) {
	const term = _todoClean(terminal);
	const sess = _todoClean(session);
	const paneList = Array.isArray(panes) ? panes : [];
	const spaceList = Array.isArray(spaces) ? spaces : [];
	const recs = (Array.isArray(records) ? records : []).filter((record) => record && typeof record === "object");
	const pane = paneList.find(
		(one) =>
			(term && _todoClean(one?.terminal) === term) ||
			(_todoClean(paneId) && _todoClean(one?.pane) === _todoClean(paneId)),
	);
	const paneTab = _todoClean(pane?.tab);
	const liveSpace = (record) => {
		const id = _todoClean(record?.id);
		const slug = _todoClean(record?.slug);
		const name = _todoClean(record?.name);
		return (
			spaceList.find((space) => id && _todoClean(space?.id) === id) ??
			spaceList.find((space) => name && _todoClean(space?.name) === name) ??
			spaceList.find((space) => slug && _todoClean(space?.slug) === slug) ??
			null
		);
	};
	for (const record of recs) {
		const space = liveSpace(record);
		if (_todoOverlegMatch(record, { term, sess, paneTab, space, panes: paneList }) === "direct") return record;
	}
	for (const record of recs) {
		const space = liveSpace(record);
		if (_todoOverlegMatch(record, { term, sess, paneTab, space, panes: paneList }) === "session") return record;
	}
	// A resume entry that names the Overleg session and belongs to no record yet: no match.
	void resumes;
	return null;
}

/** The slug of a todo space record, empty when none. */
export function todoSpaceSlug(record) {
	return _todoClean(record?.slug) || _todoClean(record?.name) || "";
}
