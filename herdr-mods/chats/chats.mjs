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
