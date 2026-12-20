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

/** An agent/terminal item is busy when herdr says its status is working. */
export function isWorking(item) {
	const raw = item?.status ?? item?.state ?? item?.activity ?? item?.phase ?? "";
	return WORKING_STATUS.test(String(raw).trim());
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
 * Whether anything in this space is working: an agent or terminal whose status says so, named
 * either by a terminal id in the space or by the space itself.
 */
export function spaceWorking(space, record, panes, agents, terminals) {
	if (!space) return false;
	const ids = spaceTerminalIds(space, record, panes);
	const spaceId = String(space?.id ?? "").trim();
	const spaceName = String(space?.name ?? "").trim();
	for (const item of [...(Array.isArray(agents) ? agents : []), ...(Array.isArray(terminals) ? terminals : [])]) {
		if (!isWorking(item)) continue;
		const tid = String(item?.terminal ?? item?.address ?? item?.id ?? "").trim();
		if (tid && ids.has(tid)) return true;
		const where = item?.spaceId ?? item?.space?.id ?? item?.spaceName ?? item?.space?.name ?? item?.space ?? "";
		const label = typeof where === "string" ? where.trim() : "";
		if (label && (label === spaceId || label === spaceName)) return true;
	}
	return false;
}

/**
 * Lines of a pi session JSONL -> the user and assistant text messages the chat shows.
 * Worker messages are user messages (`<hc ...>` or `delegate: ...`) and count here too;
 * thinking, tool calls, tool results, system and compaction entries do not.
 */
export function sessionMessages(jsonl) {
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
		let text = "";
		if (typeof message.content === "string") text = message.content;
		else if (Array.isArray(message.content)) {
			text = message.content
				.filter((part) => part && part.type === "text" && typeof part.text === "string")
				.map((part) => part.text)
				.join("");
		}
		if (!text.trim()) continue;
		out.push({ role, text, timestamp: typeof entry.timestamp === "string" ? entry.timestamp : "" });
	}
	return out;
}

/** How many user/assistant/worker messages a session holds. */
export function messageCount(jsonl) {
	return sessionMessages(jsonl).length;
}

/** Unread = messages now minus the count already read, never below zero. */
export function unreadCount(total, read) {
	const t = Number.isFinite(Number(total)) ? Math.max(0, Math.floor(Number(total))) : 0;
	const r = Number.isFinite(Number(read)) ? Math.max(0, Math.floor(Number(read))) : 0;
	return Math.max(0, t - r);
}

/** Parse the persisted read-count map (`{ "<space id>": <messages read> }`). */
export function parseReadCounts(raw) {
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
	for (const [id, count] of Object.entries(value)) {
		const key = String(id ?? "").trim();
		const n = Number(count);
		if (!key || !Number.isFinite(n) || n < 0) continue;
		out[key] = Math.floor(n);
	}
	return out;
}

/** Record that a space's chat was read up to `total`; returns a new map. */
export function withReadCount(counts, spaceId, total) {
	const id = String(spaceId ?? "").trim();
	const next = { ...parseReadCounts(counts) };
	if (!id) return next;
	next[id] = Math.max(0, Math.floor(Number(total) || 0));
	return next;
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
