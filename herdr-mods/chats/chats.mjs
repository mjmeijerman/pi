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

/** The unique recorded space that belongs to a live space: by stable id only; duplicates fail closed. */
export function recordForSpace(records, space) {
	const list = Array.isArray(records) ? records : [];
	const id = String(space?.id ?? "").trim();
	if (!id) return null;
	const matches = list.filter((record) => String(record?.id ?? "").trim() === id);
	return matches.length === 1 ? matches[0] : null;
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
 * The Overleg tab's id: the recorded stable tab id, validated against the live space's tabs.
 * An absent, stale or name-only role is empty — a display name is never used as identity.
 */
export function overlegTabId(record, space) {
	const tabs = Array.isArray(space?.tabs) ? space.tabs : [];
	const tabId = String(record?.overleg_tab ?? "").trim();
	if (!tabId) return "";
	const live = tabs.some((tab) => tabIdOf(tab) === tabId);
	return live ? tabId : "";
}

/** A tab's stable id, from the legacy `id` or the live API's `tab_id`. */
function tabIdOf(tab) {
	return String(tab?.id ?? tab?.tab_id ?? "").trim();
}

/**
 * The Overleg terminal of a space — the human conversation's tab — a live terminal pane in that
 * tab (by id, else by name), else the first terminal the record remembers for it. Empty when no
 * Overleg role is recorded: the caller then falls back to the Werk-Boss.
 */
export function overlegTerminal(record, panes, space) {
	if (!record) return "";
	const list = Array.isArray(panes) ? panes : [];
	const tabId = String(record.overleg_tab ?? "").trim();
	const name = String(record.overleg ?? "").trim();
	const tabs = Array.isArray(space?.tabs) ? space.tabs : [];
	const wanted = new Set();
	if (tabId) wanted.add(tabId);
	if (name) {
		const named = tabs.find((tab) => String(tab?.name ?? "").trim() === name);
		if (named?.id) wanted.add(String(named.id).trim());
	}
	for (const id of wanted) {
		const pane = list.find((p) => String(p?.tab ?? "").trim() === id && String(p?.terminal ?? "").trim());
		if (pane) return String(pane.terminal).trim();
	}
	const recorded = (Array.isArray(record.overleg_terminals) ? record.overleg_terminals : [])
		.map((term) => String(term ?? "").trim())
		.filter(Boolean);
	return recorded[0] ?? "";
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
 * Whether a chat is being viewed right now: its space is the active space AND its visible
 * (active) tab is the chat mod pane (or that pane is marked active). A non-active space's
 * remembered active tab is never viewed — every space keeps its own tab.active flag, so a
 * chat in the background must not count. A viewed chat is read at once, so new messages
 * never raise its badge or put it in the Nieuw section while the person reads it.
 */
export function chatViewed(space, panes) {
	if (!space) return false;
	if (!(space.active === true || space.is_active === true)) return false;
	const tabs = Array.isArray(space.tabs) ? space.tabs : [];
	const activeTab = String(space.activeTab ?? space.active_tab ?? "").trim();
	const tabIds = new Set();
	const visibleTabs = new Set();
	for (const tab of tabs) {
		const id = String(tab?.id ?? "").trim();
		if (!id) continue;
		tabIds.add(id);
		if (tab?.active === true || (activeTab && id === activeTab)) visibleTabs.add(id);
	}
	let chatPanes = false;
	for (const pane of Array.isArray(panes) ? panes : []) {
		if (String(pane?.mod ?? "") !== "chat") continue;
		const tab = String(pane?.tab ?? "").trim();
		if (tab && tabIds.size > 0 && !tabIds.has(tab)) continue;
		chatPanes = true;
		if (pane?.active === true || (tab && visibleTabs.has(tab))) return true;
	}
	// An active space with no chat pane in the pane list yet (layout still loading) is still
	// the space the person is on; with a known chat pane only the visible one counts.
	return !chatPanes;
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
	const terminal = chatTerminal(record, panes, space);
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
	const roleTab = overlegTabId(record, space) || bossTabId(record, space);
	if (roleTab) commands.push({ name: "tab.select", args: { id: roleTab } });
	return commands;
}

function isSpaceActive(space) {
	return Boolean(space && (space.active === true || space.is_active === true || space.focused === true));
}

function isTabActive(space, tabId) {
	if (!space || !tabId) return false;
	const active = String(space.activeTab ?? space.active_tab ?? space.activeTabId ?? space.active_tab_id ?? "").trim();
	if (active && active === tabId) return true;
	const tabs = Array.isArray(space.tabs) ? space.tabs : [];
	const tab = tabs.find((one) => tabIdOf(one) === tabId);
	return Boolean(tab && (tab.active === true || tab.focused === true));
}

/**
 * The sidebar's own navigation route: click a row and open that live space's existing Overleg
 * tab. The target is resolved again at click time from stable ids (row id -> live space id ->
 * record id -> live tab id); a stale row, space, record or tab is never used. When Overleg is
 * already the active tab and the space is active it is a no-op; when Overleg is missing or its
 * id is stale, only the native space focus runs, which restores the space's last active tab.
 */
export function overlegNavPlan({ space, spaces, records, panes } = {}) {
	const spaceId = String(space?.id ?? "").trim();
	if (!spaceId) return [];
	const liveSpaces = Array.isArray(spaces) ? spaces : [space].filter(Boolean);
	const liveSpace = liveSpaces.find((one) => String(one?.id ?? "").trim() === spaceId);
	if (!liveSpace) return [];
	const liveRecord = recordForSpace(records, liveSpace);
	const tabId = overlegTabId(liveRecord, liveSpace);
	if (!tabId) return [{ name: "space.select", args: { id: spaceId } }];
	const spaceActive = isSpaceActive(liveSpace);
	const tabActive = isTabActive(liveSpace, tabId);
	if (spaceActive && tabActive) return [];
	const commands = [];
	if (!spaceActive) commands.push({ name: "space.select", args: { id: spaceId } });
	if (!tabActive) commands.push({ name: "tab.select", args: { id: tabId } });
	return commands;
}

const WORKING_STATUS = /^(working|busy|running|thinking|generating)$/i;
const WAITING_STATUS = /^(waiting|waiting[-_ ]?(for)?[-_ ]?(input|user|approval|permission|review)?|awaiting([-_ ].*)?|input[-_ ]?needed|needs[-_ ]?input|paused)$/i;
const SHELL_NAME = /^(shell|bash|zsh|sh|dash|ksh|tcsh|fish|cmd|cmd\.exe|powershell|pwsh|nu|nushell)$/i;
const ERROR_STATUS = /^(error|errors|errored|failed|failure|blocked|dead|crashed|unhealthy|exited-with-error)$/i;

function statusWords(item) {
	return [item?.status, item?.state, item?.activity, item?.phase, item?.agent_status, item?.agentState, item?.health]
		.map((value) => String(value ?? "").trim())
		.filter(Boolean);
}

/** A shell is a terminal, never an AI agent; a null `agent` field marks a non-agent pane. */
export function isShell(item) {
	if (!item || typeof item !== "object") return false;
	if (item.shell === true || item.isShell === true || item.is_shell === true) return true;
	if (Object.prototype.hasOwnProperty.call(item, "agent") && (item.agent === null || item.agent === "")) return true;
	const markers = [item.kind, item.type, item.app, item.agent, item.program, item.process, item.shellName, item.shell_name];
	for (const marker of markers) {
		const value = String(marker ?? "").trim();
		if (!value) continue;
		const base = value.split(/[\\/]/).pop() ?? value;
		if (SHELL_NAME.test(value) || SHELL_NAME.test(base)) return true;
	}
	return false;
}

const AI_KIND = /^(agent|ai|assistant|llm)$/i;

/** Positive AI-agent identification: shells and unclassified processes never qualify. */
export function isAiAgent(item) {
	if (!item || typeof item !== "object") return false;
	if (isShell(item)) return false;
	for (const marker of [item.agent, item.display_agent, item.displayAgent, item.agent_name, item.agentName]) {
		if (typeof marker !== "string") continue;
		const value = marker.trim();
		if (!value) continue;
		const base = value.split(/[\\/]/).pop() ?? value;
		if (!SHELL_NAME.test(value) && !SHELL_NAME.test(base)) return true;
	}
	if (item.isAgent === true || item.is_agent === true || item.is_ai === true || item.isAI === true || item.ai === true) return true;
	const kind = typeof (item.kind ?? item.type) === "string" ? String(item.kind ?? item.type).trim() : "";
	return Boolean(kind && AI_KIND.test(kind));
}

/** A waiting agent is not working: its turn is blocked on the person or another event. */
export function isWaiting(item) {
	if (!item || typeof item !== "object") return false;
	if (item.waiting === true || item.isWaiting === true || item.is_waiting === true || item.awaiting === true) return true;
	if (item.agent_status === "blocked" || item.status === "blocked") return true;
	return statusWords(item).some((word) => WAITING_STATUS.test(word));
}

/** An agent/terminal item is busy when herdr says its status is working. */
export function isWorking(item) {
	if (!item || isShell(item) || isWaiting(item)) return false;
	return statusWords(item).some((word) => WORKING_STATUS.test(word));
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

function paneTerminalId(pane) {
	return String(pane?.terminal ?? pane?.terminal_id ?? pane?.address ?? "").trim();
}

function paneTabId(pane) {
	return String(pane?.tab ?? pane?.tab_id ?? "").trim();
}

function itemTerminalId(item, source = "agents") {
	const direct = String(item?.terminal ?? item?.terminal_id ?? item?.address ?? "").trim();
	if (direct) return direct;
	// In the terminals() collection `id` is the terminal id; in agents() it is an agent id.
	return source === "terminals" ? String(item?.id ?? "").trim() : "";
}

function itemAgentId(item, source = "agents") {
	const direct = String(item?.agent_id ?? item?.agentId ?? "").trim();
	if (direct) return direct;
	return source === "agents" ? String(item?.id ?? "").trim() : "";
}

function itemSpaceId(item) {
	return String(
		item?.spaceId ??
			item?.space_id ??
			item?.workspace_id ??
			item?.workspaceId ??
			item?.space?.id ??
			(typeof item?.space === "string" ? item.space : ""),
	).trim();
}

function itemSpaceName(item) {
	return String(
		item?.spaceName ??
			item?.space_name ??
			item?.workspaceName ??
			item?.workspace?.label ??
			item?.workspace?.name ??
			item?.space?.name ??
			"",
	).trim();
}

function itemStableKey(item, source) {
	const tid = itemTerminalId(item, source);
	if (tid) return `t:${tid}`;
	const aid = itemAgentId(item, source);
	return aid ? `a:${aid}` : "";
}

/** Live terminal -> owning space ids, from live panes and live tabs only (never a record snapshot). */
function terminalOwners(liveSpaces, panes) {
	const owners = new Map();
	const liveIds = new Set();
	const tabOwners = new Map();
	const addOwner = (tid, owner) => {
		if (!tid || !owner) return;
		if (!owners.has(tid)) owners.set(tid, new Set());
		owners.get(tid).add(owner);
	};
	for (const live of liveSpaces) {
		const id = String(live?.id ?? "").trim();
		if (!id) continue;
		liveIds.add(id);
		for (const tab of Array.isArray(live?.tabs) ? live.tabs : []) {
			const tabId = tabIdOf(tab);
			if (!tabId) continue;
			if (!tabOwners.has(tabId)) tabOwners.set(tabId, new Set());
			tabOwners.get(tabId).add(id);
			for (const term of Array.isArray(tab?.terminals) ? tab.terminals : []) {
				const tid = String(term?.terminal ?? term?.terminal_id ?? term?.address ?? term?.id ?? term ?? "").trim();
				addOwner(tid, id);
			}
		}
	}
	for (const pane of Array.isArray(panes) ? panes : []) {
		const tid = paneTerminalId(pane);
		if (!tid) continue;
		const direct = itemSpaceId(pane);
		if (direct && liveIds.has(direct)) addOwner(tid, direct);
		const tab = paneTabId(pane);
		if (tab && tabOwners.has(tab)) {
			for (const owner of tabOwners.get(tab)) addOwner(tid, owner);
		}
	}
	return owners;
}

function uniqueSpaceNames(liveSpaces) {
	const index = new Map();
	for (const live of liveSpaces) {
		const id = String(live?.id ?? "").trim();
		const name = String(live?.name ?? "").trim();
		if (!id || !name) continue;
		if (!index.has(name)) index.set(name, []);
		index.get(name).push(id);
	}
	return index;
}

/**
 * Resolve one activity item to its stable owning space id, fail-closed: conflicting stable ids
 * have no owner; a live terminal owner beats a display name; a unique live name is only the
 * last fallback when no stable space id or live terminal owner exists.
 */
function itemSpaceOwner(item, source, liveSpaces, liveIds, owners, nameIndex) {
	const sid = itemSpaceId(item);
	const tid = itemTerminalId(item, source);
	const terminalSet = tid ? owners.get(tid) : null;
	let paneOwner = "";
	if (terminalSet) {
		if (terminalSet.size !== 1) return "";
		paneOwner = [...terminalSet][0];
	}
	if (sid) {
		if (!liveIds.has(sid)) return "";
		if (paneOwner && paneOwner !== sid) return "";
		return sid;
	}
	if (paneOwner) return paneOwner;
	const name = itemSpaceName(item);
	if (!name) return "";
	const ids = nameIndex.get(name) ?? [];
	return ids.length === 1 ? ids[0] : "";
}

/**
 * Resolve every stable terminal/agent identity across all spaces once, before counting any row.
 * agents() wins over terminals() for the same identity (so a stale terminal snapshot never
 * overrides fresh agent state); conflicting owners for one identity count nowhere. Each identity
 * has at most one winning item and one owning space, so no terminal can count in two rows.
 */
function resolvedItemsBySpace(liveSpaces, panes, agents, terminals) {
	const liveIds = new Set(liveSpaces.map((live) => String(live.id).trim()));
	const owners = terminalOwners(liveSpaces, panes);
	const nameIndex = uniqueSpaceNames(liveSpaces);
	const byKey = new Map();
	const collect = (source, list) => {
		for (const item of Array.isArray(list) ? list : []) {
			if (!item || typeof item !== "object") continue;
			if (!isAiAgent(item)) continue;
			const key = itemStableKey(item, source);
			if (!key) continue;
			const owner = itemSpaceOwner(item, source, liveSpaces, liveIds, owners, nameIndex);
			if (!byKey.has(key)) byKey.set(key, { agents: [], terminals: [] });
			byKey.get(key)[source].push({ item, owner });
		}
	};
	collect("agents", agents);
	collect("terminals", terminals);
	const bySpace = new Map();
	for (const entry of byKey.values()) {
		const chosen = entry.agents.length > 0 ? entry.agents : entry.terminals;
		const ownerSet = new Set();
		for (const candidate of chosen) if (candidate.owner) ownerSet.add(candidate.owner);
		if (ownerSet.size !== 1) continue;
		const owner = [...ownerSet][0];
		const winner = chosen.find((candidate) => candidate.owner === owner);
		if (!winner) continue;
		if (!bySpace.has(owner)) bySpace.set(owner, []);
		bySpace.get(owner).push(winner.item);
	}
	return bySpace;
}

/**
 * The agents and terminals of this live space that match a status predicate. Only positive AI
 * agents with a stable terminal/agent id count, associated by stable ids first (space id and
 * live terminal ownership); a unique live name is the last unambiguous fallback. Identity and
 * source precedence are resolved globally across all spaces first.
 */
function spaceItems(space, record, panes, agents, terminals, matches, spaces) {
	if (!space) return [];
	const spaceId = String(space?.id ?? "").trim();
	if (!spaceId) return [];
	const liveSpaces = (Array.isArray(spaces) && spaces.length > 0 ? spaces : [space]).filter(
		(live) => live && String(live?.id ?? "").trim(),
	);
	const bySpace = resolvedItemsBySpace(liveSpaces, panes, agents, terminals);
	return (bySpace.get(spaceId) ?? []).filter((item) => matches(item));
}

/** How many truly working AI agents (including Overleg) are live in this space right now. */
export function spaceWorkingCount(space, record, panes, agents, terminals, spaces) {
	return spaceItems(space, record, panes, agents, terminals, isWorking, spaces).length;
}

/** The working-AI count for a row, from the live Herdr lists with no stored snapshot. */
export function spaceActiveCount(space, spaces, panes, agents, terminals) {
	return spaceWorkingCount(space, null, panes, agents, terminals, spaces);
}

/**
 * Whether anything in this space is working: an agent or terminal whose status says so, named
 * by a stable terminal or space id (a unique live space name only as a last, unambiguous fallback).
 */
export function spaceWorking(space, record, panes, agents, terminals, spaces) {
	return spaceWorkingCount(space, record, panes, agents, terminals, spaces) > 0;
}

/** Whether anything in this space is in error: an agent or terminal with an error status. */
export function spaceErrored(space, record, panes, agents, terminals, spaces) {
	return spaceItems(space, record, panes, agents, terminals, isErrored, spaces).length > 0;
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

/**
 * The marker argv the sidebar passes to the host baseline exec (`sh -c <script> chats-baseline <file>`),
 * so a test stub and the real shell command never disagree on which script runs.
 */
export const BASELINE_MARK = "chats-baseline";

/**
 * One bounded host exec that counts a session file's visible messages with exactly the rule of
 * `messageFromLine`, reading the whole file once: node first, python3 as the fallback. A large
 * session (tens of MB) then has a baseline in under a second instead of hours of 64 KiB ticks.
 * Prints JSON `{ count, offset, pending }`: complete lines counted, the byte offset just past
 * them (1-based, the same offset `applyScanChunk` keeps), and any unfinished trailing line.
 */
export const BASELINE_SH = [
	'f="$1"',
	"if command -v node >/dev/null 2>&1; then",
	'  node -e \'const fs=require("fs");const b=fs.readFileSync(process.argv[1]);const t=b.toString("utf8");const i=t.lastIndexOf("\\n");const head=i<0?"":t.slice(0,i);const pending=i<0?t:t.slice(i+1);let n=0;for(const line of head.split("\\n")){const c=line.endsWith("\\r")?line.slice(0,-1):line;if(!c.trim())continue;let e;try{e=JSON.parse(c)}catch{continue}if(!e||e.type!=="message")continue;const m=e.message||e;const r=m.role;if(r!=="user"&&r!=="assistant")continue;let x="";if(typeof m.content==="string")x=m.content;else if(Array.isArray(m.content))x=m.content.filter(p=>p&&p.type==="text"&&typeof p.text==="string").map(p=>p.text).join("");if(!x.trim())continue;n++}const off=(i<0?0:Buffer.byteLength(head,"utf8")+1)+1;process.stdout.write(JSON.stringify({count:n,offset:off,pending}))\' "$f"',
	"elif command -v python3 >/dev/null 2>&1; then",
	'  python3 -c \'import json,sys\nb=open(sys.argv[1],"rb").read()\ni=b.rfind(b"\\n")\nhead=b if i<0 else b[:i]\npend=b"" if i<0 else b[i+1:]\nn=0\nfor raw in head.split(b"\\n"):\n    s=raw.rstrip(b"\\r").decode("utf-8","replace")\n    if not s.strip(): continue\n    try: e=json.loads(s)\n    except Exception: continue\n    if not isinstance(e,dict) or e.get("type")!="message": continue\n    m=e.get("message") if isinstance(e.get("message"),dict) else e\n    r=m.get("role")\n    if r!="user" and r!="assistant": continue\n    c=m.get("content")\n    x=""\n    if isinstance(c,str): x=c\n    elif isinstance(c,list): x="".join(p.get("text","") for p in c if isinstance(p,dict) and p.get("type")=="text" and isinstance(p.get("text"),str))\n    if not x.strip(): continue\n    n+=1\noff=(len(head)+1 if i>=0 else 0)+1\nsys.stdout.write(json.dumps({"count":n,"offset":off,"pending":pend.decode("utf-8","replace")}))\' "$f"',
	"else",
	"  exit 127",
	"fi",
].join("\n");

/** The JSON a baseline exec printed: `{ count, offset, pending }`, or null when unusable. */
export function parseBaselineOutput(stdout) {
	let value;
	try {
		value = JSON.parse(String(stdout ?? "").trim());
	} catch {
		return null;
	}
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const count = Number(value.count);
	const offset = Number(value.offset);
	if (!Number.isFinite(count) || count < 0) return null;
	if (!Number.isFinite(offset) || offset < 1) return null;
	return {
		count: Math.floor(count),
		offset: Math.floor(offset),
		pending: typeof value.pending === "string" ? value.pending : "",
	};
}

/**
 * The scan state after a fast baseline: the whole discovery prefix is counted and consumed at
 * once, so the badge reflects seen vs total on the first poll and only later bytes are new.
 */
export function scanFromBaseline(file, parsed) {
	const offset = Math.max(1, Math.floor(Number(parsed?.offset) || 1));
	const count = Math.max(0, Math.floor(Number(parsed?.count) || 0));
	return {
		file,
		offset,
		count,
		pending: String(parsed?.pending ?? ""),
		target: offset - 1,
		baselineDone: true,
		baseline: count,
	};
}

/** Version of the persisted per-row scan file (`~/.pi/state/chats-scan.json`). */
export const SCAN_VERSION = "v1";

function cleanScanState(rec) {
	if (!rec || typeof rec !== "object" || Array.isArray(rec)) return null;
	const file = String(rec.file ?? "").trim();
	if (!file) return null;
	const whole = (value, min) => {
		const n = Number(value);
		return Number.isFinite(n) ? Math.max(min, Math.floor(n)) : null;
	};
	const offset = whole(rec.offset, 1);
	const count = whole(rec.count, 0);
	const target = whole(rec.target, 0);
	const baseline = whole(rec.baseline, 0);
	if (offset === null || count === null || target === null || baseline === null) return null;
	return {
		file,
		offset,
		count,
		pending: typeof rec.pending === "string" ? rec.pending : "",
		target,
		baselineDone: Boolean(rec.baselineDone),
		baseline,
	};
}

/** The persisted scan file: `{ __version, "<row id>": { file, offset, count, pending, target, baselineDone, baseline } }`. */
export function parseScanFile(raw) {
	let value = raw;
	if (typeof raw === "string") {
		try {
			value = JSON.parse(raw);
		} catch {
			value = {};
		}
	}
	if (!value || typeof value !== "object" || Array.isArray(value) || value.__version !== SCAN_VERSION) {
		return { version: null, states: {} };
	}
	const states = {};
	for (const [id, rec] of Object.entries(value)) {
		if (id === "__version") continue;
		const key = String(id ?? "").trim();
		const state = key ? cleanScanState(rec) : null;
		if (state) states[key] = state;
	}
	return { version: SCAN_VERSION, states };
}

/** The text written to the scan file: the version marker plus every row's scan state. */
export function serializeScanFile(states) {
	const out = { __version: SCAN_VERSION };
	for (const [id, rec] of Object.entries(states ?? {})) {
		const key = String(id ?? "").trim();
		const state = key ? cleanScanState(rec) : null;
		if (state) out[key] = state;
	}
	return JSON.stringify(out, null, 2);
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

/**
 * The Overleg chat's session file: its own saved session (`overleg_session`), else the `--session`
 * in the Overleg tab's argv. Empty when the record has no Overleg role.
 */
export function overlegSessionPath(record, space) {
	if (!record) return "";
	const name = String(record.overleg ?? "").trim();
	const tabs = Array.isArray(record.tabs) ? record.tabs : [];
	if (name) {
		const tab = tabs.find((one) => String(one?.name ?? "").trim() === name);
		const fromTab = sessionArg(tab?.argv);
		if (fromTab) return fromTab;
	}
	const fromArgv = sessionArg(record.overleg_argv);
	if (fromArgv) return fromArgv;
	return String(record.overleg_session ?? "").trim();
}

/** The chat's session file: the Overleg conversation when the space has that role, else the Boss. */
export function chatSessionPath(record, space) {
	const overleg = overlegSessionPath(record, space);
	if (overleg) return overleg;
	return bossSessionPath(record, space);
}

/**
 * The chat's terminal: the Overleg terminal when the space has one (the human conversation lives
 * there), else the live/recorded Boss terminal, else the record's chat_terminal.
 */
export function chatTerminal(record, panes, space) {
	const overleg = overlegTerminal(record, panes, space);
	if (overleg) return overleg;
	const boss = bossTerminal(record, panes, space);
	if (boss) return boss;
	return String(record?.chat_terminal ?? "").trim();
}

/** The herdr-resume entry file for a terminal: `~/.pi/agent/herdr-resume/<terminal>.json`. */
export function resumeEntryFile(home, terminal) {
	const id = String(terminal ?? "").trim();
	if (!id) return "";
	const root = String(home ?? "").replace(/\/+$/, "");
	return `${root}/.pi/agent/herdr-resume/${id}.json`;
}

/** The session file recorded in a herdr-resume entry, empty when the entry names none. */
export function resumeSessionPath(entry) {
	if (!entry || typeof entry !== "object" || Array.isArray(entry)) return "";
	return String(entry.session_path ?? entry.sessionPath ?? "").trim();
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

// --- todo overview (section 5 of the workflow plan) --------------------------------------------
//
// The global "Mijn taken" view reads the JSON `bin/todo list --all --json` prints and marks
// one done through `bin/todo done <space> <id> --json`. It never writes todos.jsonl itself.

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

/** The chat row that owns a todo space slug, or null: by record slug/name, live id or label. */
export function todoOwnerRow(rows, space) {
	const slug = String(space ?? "").trim();
	if (!slug) return null;
	return (
		(Array.isArray(rows) ? rows : []).find(
			(row) =>
				String(row?.record?.slug ?? "").trim() === slug ||
				String(row?.record?.name ?? "").trim() === slug ||
				String(row?.id ?? "").trim() === slug ||
				String(row?.label ?? "").trim() === slug,
		) ?? null
	);
}
