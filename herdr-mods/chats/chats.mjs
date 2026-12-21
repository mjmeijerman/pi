// chats.mjs — the pure reading behind the Chats sidebar panel.
//
// No herdr import, no gpui-* import and no filesystem read on purpose: this file turns the
// app's spaces, panes and the space records into flat rows and a click plan that
// `node --test` can pin without the app running.

/** The display name of a space: its live name, else its record's slug, else the id. */
export function rowLabel(space, record) {
	const live = String(space?.name ?? "").trim();
	if (live) return live;
	const slug = String(record?.name ?? "").trim();
	if (slug) return slug;
	return String(space?.id ?? "").trim();
}

/** The recorded space that belongs to a live space: by id first, then by name. */
export function recordForSpace(records, space) {
	const list = Array.isArray(records) ? records : [];
	const id = String(space?.id ?? "").trim();
	if (id) {
		const byId = list.find((record) => String(record?.id ?? "").trim() === id);
		if (byId) return byId;
	}
	const name = String(space?.name ?? "").trim();
	if (!name) return null;
	return list.find((record) => String(record?.name ?? "").trim() === name) ?? null;
}

/**
 * One flat row per space, in the order `spaces()` gave (the Spaces list's order).
 * No grouping, no extra columns: the row is its space's name.
 */
export function chatRows(spaces, records) {
	return (Array.isArray(spaces) ? spaces : [])
		.filter((space) => space && String(space.id ?? "").trim())
		.map((space) => {
			const record = recordForSpace(records, space);
			return { id: space.id, label: rowLabel(space, record), space, record };
		});
}

/** The Boss tab's id: the record's tab by id, else a live tab named like the boss. */
export function bossTabId(record, space) {
	const tabs = Array.isArray(space?.tabs) ? space.tabs : [];
	const tabId = String(record?.uberboss_tab ?? "").trim();
	if (tabId && tabs.some((tab) => String(tab?.id ?? "").trim() === tabId)) return tabId;
	const bossName = String(record?.boss ?? "Boss").trim() || "Boss";
	const named = tabs.find((tab) => String(tab?.name ?? "").trim() === bossName);
	if (named) return String(named.id ?? "").trim();
	return "";
}

/**
 * The Boss terminal of a space: a live terminal pane in the Boss tab (by id, else by name),
 * else the first terminal the record remembers. Empty when none is known.
 */
export function bossTerminal(record, panes, space) {
	if (!record) return "";
	const list = Array.isArray(panes) ? panes : [];
	const tabId = String(record.uberboss_tab ?? "").trim();
	const bossName = String(record.boss ?? "Boss").trim() || "Boss";
	const tabs = Array.isArray(space?.tabs) ? space.tabs : [];
	const wanted = new Set();
	if (tabId) wanted.add(tabId);
	const named = tabs.find((tab) => String(tab?.name ?? "").trim() === bossName);
	if (named?.id) wanted.add(String(named.id).trim());
	for (const id of wanted) {
		const pane = list.find((p) => String(p?.tab ?? "").trim() === id && String(p?.terminal ?? "").trim());
		if (pane) return String(pane.terminal).trim();
	}
	const recorded = (Array.isArray(record.terminals) ? record.terminals : []).map((term) => String(term ?? "").trim()).filter(Boolean);
	return recorded[0] ?? "";
}

/**
 * The Chat mod tab that belongs to this space's Boss terminal, empty when none is open.
 * `panes()` does not expose a mod pane's props today; a matching `props.terminal` wins when it
 * is there, and otherwise the space's own chat tab (first in tab order) is the boss chat.
 */
export function chatTabId(space, panes, bossTerminal) {
	const list = Array.isArray(panes) ? panes : [];
	const tabIds = new Set((Array.isArray(space?.tabs) ? space.tabs : []).map((tab) => String(tab?.id ?? "").trim()).filter(Boolean));
	const chats = list.filter((p) => String(p?.mod ?? "") === "chat" && tabIds.has(String(p?.tab ?? "").trim()));
	if (chats.length === 0) return "";
	const terminal = String(bossTerminal ?? "").trim();
	if (terminal) {
		const exact = chats.find((p) => String(p?.props?.terminal ?? p?.modProps?.terminal ?? "").trim() === terminal);
		if (exact) return String(exact.tab).trim();
	}
	const order = (Array.isArray(space?.tabs) ? space.tabs : []).map((tab) => String(tab?.id ?? "").trim());
	chats.sort((a, b) => order.indexOf(String(a.tab).trim()) - order.indexOf(String(b.tab).trim()));
	return String(chats[0].tab).trim();
}

/**
 * Whether a chat is being viewed right now: its space is the active space, or one of its
 * tabs with a chat pane is the visible (active) tab. A viewed chat is read at once, so new
 * messages never raise its badge or put it in the Nieuw section while the person reads it.
 */
export function chatViewed(space, panes) {
	if (!space) return false;
	if (space.active === true || space.is_active === true) return true;
	const tabs = Array.isArray(space.tabs) ? space.tabs : [];
	const activeTab = String(space.activeTab ?? space.active_tab ?? "").trim();
	const visibleTabs = new Set();
	for (const tab of tabs) {
		const id = String(tab?.id ?? "").trim();
		if (!id) continue;
		if (tab?.active === true || (activeTab && id === activeTab)) visibleTabs.add(id);
	}
	for (const pane of Array.isArray(panes) ? panes : []) {
		if (String(pane?.mod ?? "") !== "chat") continue;
		const tab = String(pane?.tab ?? "").trim();
		if (pane?.active === true || (tab && visibleTabs.has(tab))) return true;
	}
	return false;
}

/**
 * What clicking a Chats row does, as the app commands to run in order: select the space;
 * select its Chat mod tab when one exists; else open a Chat mod tab for the Boss terminal
 * (focused); else focus the Boss terminal tab; else leave the space selected.
 */
export function clickPlan({ space, record, panes } = {}) {
	const spaceId = String(space?.id ?? "").trim();
	if (!spaceId) return [];
	const commands = [{ name: "space.select", args: { id: spaceId } }];
	const terminal = bossTerminal(record, panes, space);
	const chatTab = chatTabId(space, panes, terminal);
	if (chatTab) {
		commands.push({ name: "tab.select", args: { id: chatTab } });
		return commands;
	}
	if (terminal) {
		commands.push({
			name: "tab.new",
			args: { space: spaceId, name: "Chat", mod: "chat", props: { terminal }, focus: true },
		});
		return commands;
	}
	const bossTab = bossTabId(record, space);
	if (bossTab) commands.push({ name: "tab.select", args: { id: bossTab } });
	return commands;
}

const WORKING_STATUS = /^(working|busy|running|thinking|generating)$/i;
const ERROR_STATUS = /^(error|errors|errored|failed|failure|blocked|dead|crashed|unhealthy|exited-with-error)$/i;

/** An agent/terminal item is busy when herdr says its status is working. */
export function isWorking(item) {
	const raw = item?.status ?? item?.state ?? item?.activity ?? item?.phase ?? "";
	return WORKING_STATUS.test(String(raw).trim());
}

/** An agent/terminal item is in error when herdr or hc ls says error/blocked/failed/dead. */
export function isErrored(item) {
	const raw = item?.status ?? item?.state ?? item?.activity ?? item?.phase ?? item?.health ?? "";
	return ERROR_STATUS.test(String(raw).trim());
}

/** The terminal ids that live in a space: live panes in its tabs, its record's terminals and tabs. */
export function spaceTerminalIds(space, record, panes) {
	const ids = new Set();
	const tabIds = new Set((Array.isArray(space?.tabs) ? space.tabs : []).map((tab) => String(tab?.id ?? "").trim()).filter(Boolean));
	for (const pane of Array.isArray(panes) ? panes : []) {
		const tab = String(pane?.tab ?? "").trim();
		const terminal = String(pane?.terminal ?? "").trim();
		if (tab && tabIds.has(tab) && terminal) ids.add(terminal);
	}
	for (const tab of Array.isArray(space?.tabs) ? space.tabs : []) {
		for (const term of Array.isArray(tab?.terminals) ? tab.terminals : []) {
			const id = String(term?.terminal ?? term?.address ?? term?.id ?? term ?? "").trim();
			if (id) ids.add(id);
		}
	}
	for (const term of Array.isArray(record?.terminals) ? record.terminals : []) {
		const id = String(term?.terminal ?? term?.address ?? term?.id ?? term ?? "").trim();
		if (id) ids.add(id);
	}
	return ids;
}

/**
 * The agents and terminals of this space that match a status predicate, in list order and
 * deduped by terminal id: one worker listed as both an agent and a terminal counts once.
 */
function spaceItems(space, record, panes, agents, terminals, matches) {
	if (!space) return [];
	const ids = spaceTerminalIds(space, record, panes);
	const spaceId = String(space?.id ?? "").trim();
	const spaceName = String(space?.name ?? "").trim();
	const seen = new Set();
	const out = [];
	let at = 0;
	for (const item of [...(Array.isArray(agents) ? agents : []), ...(Array.isArray(terminals) ? terminals : [])]) {
		const index = at++;
		if (!matches(item)) continue;
		const tid = String(item?.terminal ?? item?.address ?? item?.id ?? "").trim();
		let member = Boolean(tid && ids.has(tid));
		if (!member) {
			const where = item?.spaceId ?? item?.space?.id ?? item?.spaceName ?? item?.space?.name ?? item?.space ?? "";
			const label = typeof where === "string" ? where.trim() : "";
			member = Boolean(label && (label === spaceId || label === spaceName));
		}
		if (!member) continue;
		const key = tid ? `t:${tid}` : `i:${index}`;
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(item);
	}
	return out;
}

/** How many workers (agents/terminals) in this space are busy right now, deduped. */
export function spaceWorkingCount(space, record, panes, agents, terminals) {
	return spaceItems(space, record, panes, agents, terminals, isWorking).length;
}

/**
 * Whether anything in this space is working: an agent or terminal whose status says so, named
 * either by a terminal id in the space or by the space itself.
 */
export function spaceWorking(space, record, panes, agents, terminals) {
	return spaceWorkingCount(space, record, panes, agents, terminals) > 0;
}

/** Whether anything in this space is in error: an agent or terminal with an error status. */
export function spaceErrored(space, record, panes, agents, terminals) {
	return spaceItems(space, record, panes, agents, terminals, isErrored).length > 0;
}

/**
 * Lines of a pi session JSONL -> the user and assistant text messages the chat shows.
 * Worker messages are user messages (`<hc ...>` or `delegate: ...`) and count here too;
 * thinking, tool calls, tool results, system and compaction entries do not.
 */
function messageFromLine(line) {
	if (!String(line ?? "").trim()) return null;
	let entry;
	try {
		entry = JSON.parse(line);
	} catch {
		return null;
	}
	if (entry?.type !== "message") return null;
	const message = entry.message ?? entry;
	const role = message?.role;
	if (role !== "user" && role !== "assistant") return null;
	let text = "";
	if (typeof message.content === "string") text = message.content;
	else if (Array.isArray(message.content)) {
		text = message.content
			.filter((part) => part && part.type === "text" && typeof part.text === "string")
			.map((part) => part.text)
			.join("");
	}
	if (!text.trim()) return null;
	return { role, text, timestamp: typeof entry.timestamp === "string" ? entry.timestamp : "" };
}

export function sessionMessages(jsonl) {
	const out = [];
	for (const line of String(jsonl ?? "").split(/\r?\n/)) {
		const message = messageFromLine(line);
		if (message) out.push(message);
	}
	return out;
}

/** How many user/assistant/worker messages a session holds. */
export function messageCount(jsonl) {
	return sessionMessages(jsonl).length;
}

/**
 * Follow a session file in appended chunks: keep a running message count and the unfinished
 * last line between reads, so a growing (or huge) session is never re-parsed from the start.
 */
export function advanceMessageCount(state, chunk) {
	const count = Math.max(0, Math.floor(Number(state?.count) || 0));
	const joined = String(state?.pending ?? "") + String(chunk ?? "");
	const lines = joined.split("\n");
	const pending = lines.pop() ?? "";
	let added = 0;
	for (const line of lines) {
		const clean = line.endsWith("\r") ? line.slice(0, -1) : line;
		if (messageFromLine(clean)) added++;
	}
	return { count: count + added, pending };
}

/**
 * A fresh scan of one session file, starting at byte 1. `target` is the file size at discovery:
 * the bytes up to `target` are the history that must never show as unread, and only bytes past
 * it can raise a badge. A big file is scanned in bounded chunks across refreshes; the baseline
 * is recorded the moment the prefix is consumed, so a message arriving while the scan runs is
 * still counted as new.
 */
export function newScan(file, size) {
	const target = Number.isFinite(Number(size)) && Number(size) > 0 ? Math.floor(Number(size)) : 0;
	return {
		file,
		offset: 1,
		count: 0,
		pending: "",
		target,
		baselineDone: target === 0,
		baseline: 0,
	};
}

/**
 * Consume one bounded chunk: count its complete message lines, keep the unfinished last line,
 * move the byte offset forward and mark the baseline done once the discovery prefix is read.
 */
export function applyScanChunk(state, chunk) {
	const bytes = utf8Length(chunk);
	const advanced = advanceMessageCount({ count: state?.count, pending: state?.pending }, chunk);
	const next = {
		...state,
		count: advanced.count,
		pending: advanced.pending,
		offset: Math.max(1, Math.floor(Number(state?.offset) || 1)) + bytes,
	};
	if (!next.baselineDone && next.offset - 1 >= Number(next.target ?? 0)) {
		next.baselineDone = true;
		next.baseline = next.count;
	}
	return { state: next, bytes };
}

/**
 * Keep a raw byte-chunk ending on a complete line unless it already reaches the file end:
 * a split multi-byte character or half a JSON line never advances the offset, so the next
 * read starts on the same line again and no message is lost or double-counted.
 */
export function boundedChunk(chunk, atEof) {
	const text = String(chunk ?? "");
	if (atEof || !text) return text;
	const cut = text.lastIndexOf("\n");
	if (cut < 0) return text;
	return text.slice(0, cut + 1);
}

/** How many bytes the next read of this scan may take (0 at the goal, bounded by `budget`). */
export function nextScanLimit(state, size, budget, chunkBytes) {
	const consumed = Math.max(0, Math.floor(Number(state?.offset) || 1) - 1);
	const total = Math.max(0, Math.floor(Number(size) || 0));
	const goal = state?.baselineDone ? total : Math.min(total, Math.max(0, Math.floor(Number(state?.target) || 0)));
	if (consumed >= goal) return 0;
	const room = Math.min(Math.max(1, Math.floor(Number(chunkBytes) || 1)), goal - consumed);
	return Math.min(room, Math.max(0, Math.floor(Number(budget) || 0)));
}

/** Braille frames for the sidebar spinner shown while a space is working. */
export const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

/** The spinner frame at a tick, wrapped into the frame list. */
export function spinnerFrame(tick) {
	const n = SPINNER_FRAMES.length;
	const i = ((Math.floor(Number(tick) || 0) % n) + n) % n;
	return SPINNER_FRAMES[i];
}

/** UTF-8 byte length of a string without needing Buffer or TextEncoder. */
export function utf8Length(text) {
	let bytes = 0;
	for (const ch of String(text ?? "")) {
		const code = ch.codePointAt(0) ?? 0;
		bytes += code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4;
	}
	return bytes;
}

/** The folder part of a path, without importing node:path. */
export function dirnameOf(path) {
	const text = String(path ?? "");
	const cut = Math.max(text.lastIndexOf("/"), text.lastIndexOf("\\"));
	return cut > 0 ? text.slice(0, cut) : cut === 0 ? "/" : "";
}

/** Unread = messages now minus the count already read, never below zero. */
export function unreadCount(total, read) {
	const t = Number.isFinite(Number(total)) ? Math.max(0, Math.floor(Number(total))) : 0;
	const r = Number.isFinite(Number(read)) ? Math.max(0, Math.floor(Number(read))) : 0;
	return Math.max(0, t - r);
}

/** Parse the shared read state: `{ "<boss terminal id>": { lastReadCount, unreadFrom } }`. */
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

/** How many messages of this terminal's chat are already read. */
export function readCountOf(reads, key) {
	const id = String(key ?? "").trim();
	const rec = parseChatRead(reads)[id];
	return rec ? rec.lastReadCount : 0;
}

/**
 * First visit to a chat with no read state yet: mark the currently visible messages read
 * (no badge, no unread marker at the top of the chat), instead of starting from zero.
 */
export function withInitialRead(reads, key, total) {
	const base = parseChatRead(reads);
	const id = String(key ?? "").trim();
	const count = Number.isFinite(Number(total)) ? Math.max(0, Math.floor(Number(total))) : 0;
	if (!id) return { reads: base, changed: false };
	if (base[id]) return { reads: base, changed: false };
	return { reads: { ...base, [id]: { lastReadCount: count, unreadFrom: null } }, changed: true };
}

/**
 * Opening a chat from the sidebar: only when messages actually arrived since lastReadCount does
 * unreadFrom become the old lastReadCount; otherwise it is cleared to null. lastReadCount moves
 * to the current message count so the badge clears at once.
 */
export function withOpenRead(reads, key, total) {
	const base = parseChatRead(reads);
	const id = String(key ?? "").trim();
	const count = Number.isFinite(Number(total)) ? Math.max(0, Math.floor(Number(total))) : 0;
	if (!id) return { reads: base, unreadFrom: null, changed: false };
	const before = base[id] ?? null;
	const hasUnread = Boolean(before) && count > before.lastReadCount;
	const unreadFrom = hasUnread ? before.lastReadCount : null;
	const next = { lastReadCount: count, unreadFrom };
	const changed = !before || before.lastReadCount !== count || before.unreadFrom !== unreadFrom;
	return { reads: { ...base, [id]: next }, unreadFrom, changed };
}

/**
 * Parse the sidebar's own seen counts: `{ "<boss terminal id>": <messages seen> }`.
 * The sidebar keeps this apart from `chat-read.json` on purpose: the chat mod advances
 * `lastReadCount` on every poll of any open chat (also a hidden tab in another space), so
 * that number cannot tell a badge whether new messages arrived.
 */
export const SEEN_VERSION = "v2";

export function parseChatSeen(raw) {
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
	for (const [id, n] of Object.entries(value)) {
		const key = String(id ?? "").trim();
		const count = Number(n);
		if (!key || !Number.isFinite(count) || count < 0) continue;
		out[key] = Math.floor(count);
	}
	return out;
}

/** How many messages of this terminal's chat the sidebar has already seen. */
export function seenCountOf(seen, key) {
	const id = String(key ?? "").trim();
	const map = typeof seen === "string" ? parseChatSeen(seen) : seen;
	const rec = map && typeof map === "object" ? map[id] : undefined;
	return Number.isFinite(Number(rec)) && Number(rec) >= 0 ? Math.floor(Number(rec)) : 0;
}

/**
 * First sight of a chat in the sidebar: start caught up at the current message count, so an
 * existing chat never opens with a badge. Known chats are left alone, except when the count
 * fell below what was seen (the session file was replaced or truncated): then it is repaired
 * to the new count instead of suppressing every future badge.
 */
export function syncSeen(seen, key, total) {
	const base = typeof seen === "string" ? parseChatSeen(seen) : { ...(seen && typeof seen === "object" ? seen : {}) };
	const id = String(key ?? "").trim();
	const count = Number.isFinite(Number(total)) ? Math.max(0, Math.floor(Number(total))) : 0;
	if (!id) return { seen: base, changed: false };
	if (!Object.prototype.hasOwnProperty.call(base, id)) return { seen: { ...base, [id]: count }, changed: true };
	const prior = Number(base[id]);
	if (Number.isFinite(prior) && prior > count) return { seen: { ...base, [id]: count }, changed: true };
	return { seen: base, changed: false };
}

/**
 * The seen file as a document: its version and its map. Version `v2` is written with a
 * reserved `__version` key (ignored by parseChatSeen because it is not a number). A flat
 * file without it is `v1`: the build that wrote zeros while a big session was still being
 * counted, so its zero entries are dropped and re-seeded once the real count is known.
 */
export function parseSeenFile(raw) {
	let value = raw;
	if (typeof raw === "string") {
		try {
			value = JSON.parse(raw);
		} catch {
			value = {};
		}
	}
	const version =
		value && typeof value === "object" && !Array.isArray(value) && value.__version === SEEN_VERSION ? SEEN_VERSION : "v1";
	return { version, seen: parseChatSeen(raw) };
}

/** The text written to the seen file: the version marker plus the counts, stable order. */
export function serializeSeenFile(seen) {
	const base = seen && typeof seen === "object" && !Array.isArray(seen) ? seen : {};
	return JSON.stringify({ __version: SEEN_VERSION, ...base }, null, 2);
}

/**
 * One-time upgrade of a v1 seen map: drop every zero entry (those were written before the
 * real message count was known) so the first known count seeds it again. `changed` is true
 * for any v1 file so the version marker is persisted even when no entry was dropped.
 */
export function migrateSeenFile(seen, version) {
	const base = seen && typeof seen === "object" && !Array.isArray(seen) ? seen : {};
	if (version === SEEN_VERSION) return { seen: { ...base }, changed: false };
	const next = {};
	for (const [key, value] of Object.entries(base)) {
		const n = Number(value);
		if (Number.isFinite(n) && n > 0) next[key] = Math.floor(n);
	}
	return { seen: next, changed: true };
}

/**
 * Drop read records that were written before the count was known (`lastReadCount: 0` with no
 * marker): those made the chat open on an unread divider even though everything was seen.
 */
export function dropStaleReads(reads) {
	const base = parseChatRead(reads);
	const next = {};
	let changed = false;
	for (const [key, rec] of Object.entries(base)) {
		if (rec.lastReadCount === 0 && rec.unreadFrom === null) {
			changed = true;
			continue;
		}
		next[key] = rec;
	}
	return { reads: next, changed };
}

/**
 * Opening a row: the messages since the sidebar's own seen count become the chat's
 * unreadFrom (the divider), and lastReadCount moves to now so both files agree it is read.
 * The sidebar's seen count moves with it, which clears the badge at once.
 */
export function openReadPlan(reads, seen, key, total) {
	const base = parseChatRead(reads);
	const id = String(key ?? "").trim();
	const count = Number.isFinite(Number(total)) ? Math.max(0, Math.floor(Number(total))) : 0;
	if (!id) return { reads: base, unreadFrom: null, changed: false, seen: {} };
	const before = base[id] ?? null;
	const seenBefore = seenCountOf(seen, id);
	const hasUnread = count > seenBefore;
	const unreadFrom = hasUnread ? seenBefore : null;
	const next = { lastReadCount: count, unreadFrom };
	const changed = !before || before.lastReadCount !== count || before.unreadFrom !== unreadFrom;
	return { reads: { ...base, [id]: next }, unreadFrom, changed, seen: seenBefore };
}

/** The rows with unread messages, in order — the "Nieuw" section above the Chats list. */
export function unreadRows(rows, unreadOf) {
	const list = Array.isArray(rows) ? rows : [];
	const read = typeof unreadOf === "function" ? unreadOf : () => 0;
	return list.filter((row) => {
		const n = Number(read(row));
		return Number.isFinite(n) && n > 0;
	});
}

/** `--session <path>` (or `--session=<path>`) from an argv array, else empty. */
export function sessionArg(argv) {
	const list = Array.isArray(argv) ? argv : [];
	for (let i = 0; i < list.length; i++) {
		const arg = String(list[i] ?? "");
		if (arg === "--session") return String(list[i + 1] ?? "").trim();
		if (arg.startsWith("--session=")) return arg.slice("--session=".length).trim();
	}
	return "";
}

/** The Boss chat's session file from the space record's own tabs/argv. */
export function bossSessionPath(record, space) {
	if (!record) return "";
	const tabs = Array.isArray(record.tabs) ? record.tabs : [];
	const bossName = String(record.boss ?? "Boss").trim() || "Boss";
	const bossTab = tabs.find((tab) => String(tab?.name ?? "").trim() === bossName) ?? tabs[0];
	const fromTab = sessionArg(bossTab?.argv);
	if (fromTab) return fromTab;
	const fromBoss = sessionArg(record.boss_argv);
	if (fromBoss) return fromBoss;
	return sessionArg(space?.argv);
}

/** The pi sessions folder for a project folder, without importing node:path. */
export function sessionsDirFor(home, cwd) {
	const text = String(cwd ?? "").trim().replace(/^\/+/, "").replace(/\/+$/, "").replace(/[\\/]/g, "-");
	if (!text) return "";
	return `${String(home ?? "").replace(/\/+$/, "")}/.pi/agent/sessions/--${text}--`;
}

/** Newest `.jsonl` name from a session directory listing. */
export function newestSessionName(names) {
	let best = "";
	for (const raw of Array.isArray(names) ? names : []) {
		const name = String(raw ?? "").trim();
		if (!name.toLowerCase().endsWith(".jsonl")) continue;
		if (name > best) best = name;
	}
	return best;
}
