/**
 * chats — the left-bottom sidebar panel: one flat row per space, its Boss chat.
 *
 * Title "Chats"; rows are the space names in the Spaces list's order, with no grouping
 * headers and no second column. Clicking a row selects the space and activates that space's
 * Boss chat: the Chat mod tab for the Boss terminal when one is open, otherwise a new chat
 * tab (`tab.new`, mod chat, props {"terminal": <boss terminal>}, focused), else the Boss
 * terminal tab. The list reads herdr's live `spaces()` and `panes()` on a short timer, and
 * the space records in `~/.pi/state/spaces` for the Boss tab and terminal. Each row shows a
 * spinner while an agent or terminal in that space is working, and a badge with the unread
 * message count from the Boss chat session since the row was last opened. The unread truth is
 * the sidebar's own seen count in `~/.pi/state/chats-seen.json` (keyed by Boss terminal id):
 * the chat mod advances `lastReadCount` in `~/.pi/state/chat-read.json` on every poll of any
 * open chat, even a hidden tab, so that number alone can never raise a badge. A separate
 * "Nieuw" section above the Chats list shows only the spaces with unread messages, each with
 * its badge; clicking a row there opens that chat and clears its badge at once, and the
 * section disappears when nothing is unread. A row whose agent or terminal reports an error
 * status (herdr/hc status error, blocked, failed) carries a red "error" badge, live.
 *
 * Placed in a layout block as `{ "mod": "chats" }`; the shipped `agents` block in the
 * layout is replaced by it (the layout, not mod.json, decides which panel shows).
 *
 * Radar basis: #29 Harness quality evaluation — a person finds every space's Boss chat in
 * one flat list instead of hunting through grouped agents, measured by the panel's rows and
 * their click target.
 */
import { View, div } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import { agents, checking, exec, home, nextCommand, panes, readTextFile, run, spaces, terminals, theme, watchFolder, writeTextFile } from "herdr";
import {
	SPINNER_FRAMES,
	advanceMessageCount,
	bossSessionPath,
	bossTerminal,
	chatRows,
	clickPlan,
	dirnameOf,
	newestSessionName,
	openReadPlan,
	parseChatRead,
	parseChatSeen,
	seenCountOf,
	sessionsDirFor,
	spaceErrored,
	spaceWorking,
	spinnerFrame,
	syncSeen,
	unreadCount,
	unreadRows,
	utf8Length,
	withInitialRead,
} from "./chats.mjs";

const REFRESH_MS = 1500;
const SPIN_MS = 120;
const SPACES_DIR = `${home()}/.pi/state/spaces`;
const READ_FILE = `${home()}/.pi/state/chat-read.json`;
// The sidebar's own seen count per Boss terminal. Kept apart from chat-read.json because the
// chat mod advances lastReadCount on every poll of any open chat, even a hidden tab.
const SEEN_FILE = `${home()}/.pi/state/chats-seen.json`;

async function readJson(file) {
	try {
		const text = await readTextFile(file);
		if (!text) return null;
		return JSON.parse(text);
	} catch {
		return null;
	}
}

async function callList(fn) {
	try {
		const value = await fn();
		return Array.isArray(value) ? value : [];
	} catch {
		return [];
	}
}

async function listDir(dir) {
	const result = await exec("ls", ["-1", dir], { timeout: 5000 }).catch(() => null);
	if (!result || result.code !== 0) return [];
	return String(result.stdout ?? "")
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean);
}

export default class Chats extends View {
	init(_props, cx) {
		this.handle = cx.focus_handle();
		this.spaces = [];
		this.panes = [];
		this.agents = [];
		this.terminals = [];
		this.records = [];
		this.reads = {};
		this.readsRaw = null;
		this.readWrites = 0;
		this.seen = {};
		this.seenRaw = null;
		this.seenWrites = 0;
		this.spinTick = 0;
		this.counts = {};
		this.sessionFiles = {};
		this.sessionStates = {};
		this.watchedDirs = new Set();
		this.unwatchers = [];
		this.activeSeen = new Set();
		this.activeInit = false;
		this._cx = null;
		this._later = null;
		this.error = "";

		cx.spawn(async (cx) => {
			for (;;) {
				const command = await nextCommand();
				if (command === "focus") {
					this.handle.focus();
					cx.notify();
				}
			}
		});

		// A check renders without reading files or starting timers.
		if (checking()) {
			cx.notify();
			return;
		}

		this.refresh(cx);
		cx.timer.every(REFRESH_MS, (cx) => this.refresh(cx));
		cx.timer.every(SPIN_MS, (cx) => {
			if (!this.anyWorking()) return;
			this.spinTick = (this.spinTick + 1) % SPINNER_FRAMES.length;
			cx.notify();
		});
	}

	/** Whether any row is working; the spinner timer only repaints then. */
	anyWorking() {
		return chatRows(this.spaces, this.records).some((row) =>
			spaceWorking(row.space, row.record, this.panes, this.agents, this.terminals),
		);
	}

	refresh(cx) {
		this._cx = cx;
		cx.spawn(async (cx) => {
			this._cx = cx;
			this.spaces = await callList(spaces);
			this.panes = await callList(panes);
			this.agents = await callList(agents);
			this.terminals = await callList(terminals);
			this.records = await this.loadRecords();
			if (this.readWrites === 0) {
				let raw = null;
				try {
					raw = await readTextFile(READ_FILE);
				} catch {
					raw = null;
				}
				this.reads = parseChatRead(raw ?? "");
				this.readsRaw = raw ?? null;
			}
			if (this.seenWrites === 0) {
				let seenRaw = null;
				try {
					seenRaw = await readTextFile(SEEN_FILE);
				} catch {
					seenRaw = null;
				}
				this.seen = parseChatSeen(seenRaw ?? "");
				this.seenRaw = seenRaw ?? null;
			}
			this.counts = await this.loadCounts(cx);
			const rows = chatRows(this.spaces, this.records);
			let initialChanged = false;
			let seenChanged = false;
			for (const row of rows) {
				const key = this.readKey(row);
				const total = this.counts[row.id] ?? 0;
				const plan = withInitialRead(this.reads, key, total);
				if (plan.changed) {
					this.reads = plan.reads;
					initialChanged = true;
				}
				// A row first seen under its space id (no panes yet) hands its seen count to the
				// Boss terminal key, so a message arriving before panes load is not swallowed.
				if (key !== row.id && !Object.prototype.hasOwnProperty.call(this.seen, key) && Object.prototype.hasOwnProperty.call(this.seen, row.id)) {
					this.seen = { ...this.seen, [key]: this.seen[row.id] };
					seenChanged = true;
					continue;
				}
				const seenPlan = syncSeen(this.seen, key, total);
				if (seenPlan.changed) {
					this.seen = seenPlan.seen;
					seenChanged = true;
				}
			}
			if (initialChanged && this.readWrites === 0) this.persistInitialReads(cx);
			if (seenChanged && this.seenWrites === 0) this.persistSeen(cx);
			const activeNow = new Set(rows.filter((row) => Boolean(row.space?.active)).map((row) => row.id));
			if (!this.activeInit) {
				this.activeInit = true;
			} else {
				for (const row of rows) {
					if (activeNow.has(row.id) && !this.activeSeen.has(row.id)) this.markRead(row, cx);
				}
			}
			this.activeSeen = activeNow;
			cx.notify();
		});
	}

	/** Refresh soon after a watched session folder changes, coalescing bursts. */
	refreshLater() {
		if (this._later) return;
		this._later = setTimeout(() => {
			this._later = null;
			const cx = this._cx;
			if (cx) this.refresh(cx);
		}, 300);
	}

	/** Follow every space's session folder so a new message shows without a reload. */
	watchSessions() {
		if (typeof watchFolder !== "function") return;
		for (const file of Object.values(this.sessionFiles ?? {})) {
			const dir = dirnameOf(file);
			if (!dir || this.watchedDirs.has(dir)) continue;
			this.watchedDirs.add(dir);
			try {
				const result = watchFolder(dir, () => this.refreshLater());
				if (typeof result === "function") this.unwatchers.push(result);
				else if (result && typeof result.then === "function") {
					result
						.then((fn) => {
							if (typeof fn === "function") this.unwatchers.push(fn);
						})
						.catch(() => {});
				}
			} catch {
				this.watchedDirs.delete(dir);
			}
		}
	}

	/** A session file's size in bytes, or null when it cannot be read. */
	async fileSize(file) {
		const said = await exec("wc", ["-c", file], { timeout: 5000 }).catch(() => null);
		if (!said || said.code !== 0) return null;
		const first = String(said.stdout ?? "").trim().split(/\s+/)[0];
		const size = Number(first);
		return Number.isFinite(size) && size >= 0 ? size : null;
	}

	/** Read a session file's bytes from a 1-based byte offset onward. */
	async readFrom(file, offset) {
		const said = await exec("tail", ["-c", `+${offset}`, file], { timeout: 10000 }).catch(() => null);
		if (!said || said.code !== 0) return undefined;
		return typeof said.stdout === "string" ? said.stdout : "";
	}

	/** The Boss chat's session file for a row: the record's argv first, else the newest session. */
	async sessionFile(row) {
		const fromRecord = bossSessionPath(row.record, row.space);
		if (fromRecord) return fromRecord;
		const folder = String(row.record?.project ?? row.space?.folder ?? "").trim();
		const dir = sessionsDirFor(home(), folder);
		if (!dir) return "";
		const name = newestSessionName(await listDir(dir));
		return name ? `${dir}/${name}` : "";
	}

	/** Message count per space, reading only bytes appended since the last refresh. */
	async loadCounts() {
		const counts = {};
		const files = {};
		for (const row of chatRows(this.spaces, this.records)) {
			const file = await this.sessionFile(row);
			if (!file) continue;
			files[row.id] = file;
			let state = this.sessionStates[row.id];
			if (!state || state.file !== file) state = { file, offset: 1, count: 0, pending: "" };
			const size = await this.fileSize(file);
			if (size === null) {
				if (state.count > 0) counts[row.id] = state.count;
				continue;
			}
			if (size < state.offset - 1) {
				// The file shrank (truncated or replaced): count it again from the start.
				state = { file, offset: 1, count: 0, pending: "" };
			}
			if (size >= state.offset) {
				const start = state.offset;
				const chunk = await this.readFrom(file, start);
				if (chunk !== undefined && chunk.length > 0) {
					const advanced = advanceMessageCount({ count: state.count, pending: state.pending }, chunk);
					state.count = advanced.count;
					state.pending = advanced.pending;
					state.offset = start + utf8Length(chunk);
				}
			}
			this.sessionStates[row.id] = state;
			counts[row.id] = state.count;
		}
		this.sessionFiles = files;
		this.watchSessions();
		return counts;
	}

	async loadRecords() {
		const listed = await exec("ls", ["-1", SPACES_DIR], { timeout: 5000 }).catch(() => null);
		if (!listed || listed.code !== 0) return [];
		const slugs = String(listed.stdout ?? "")
			.split("\n")
			.map((line) => line.trim())
			.filter(Boolean);
		const records = [];
		for (const slug of slugs) {
			const record = await readJson(`${SPACES_DIR}/${slug}/space.json`);
			if (!record) continue;
			record.slug = record.slug || slug;
			records.push(record);
		}
		return records;
	}

	open(row, cx) {
		// Clear the badge right away, before any open command can throw or take time.
		this.markRead(row, cx);
		try {
			for (const command of clickPlan({ space: row.space, record: row.record, panes: this.panes })) {
				run(command.name, command.args);
			}
			this.error = "";
		} catch (e) {
			this.error = String(e?.message ?? e).trim().split("\n")[0];
		}
		cx.notify();
	}

	/** Persist first-visit read state without clobbering entries another view wrote meanwhile. */
	persistInitialReads(cx) {
		const text = JSON.stringify(this.reads, null, 2);
		const expected = this.readsRaw ?? null;
		this.readsRaw = text;
		const commit = async () => {
			this.readWrites++;
			const written = await writeTextFile(READ_FILE, text, expected).then(() => true).catch(() => false);
			if (!written) {
				let current = null;
				try {
					current = await readTextFile(READ_FILE);
				} catch {
					current = null;
				}
				const merged = parseChatRead(current ?? "");
				let next = merged;
				for (const [key, rec] of Object.entries(this.reads)) {
					if (!next[key]) next = { ...next, [key]: rec };
				}
				const nextText = JSON.stringify(next, null, 2);
				this.reads = next;
				this.readsRaw = nextText;
				await writeTextFile(READ_FILE, nextText, current ?? null).catch(() => null);
			}
			this.readWrites--;
		};
		if (cx && typeof cx.spawn === "function") cx.spawn(async () => commit());
		else void commit();
	}

	/** The shared read state key of a row: its Boss terminal id. */
	readKey(row) {
		return bossTerminal(row.record, this.panes, row.space) || row.id;
	}

	/** The unread count of a row from the sidebar's own seen count. */
	unreadFor(row) {
		const total = this.counts[row.id] ?? 0;
		return unreadCount(total, seenCountOf(this.seen, this.readKey(row)));
	}

	/** Persist the sidebar's seen counts, merging over another writer when one won the race. */
	persistSeen(cx) {
		const text = JSON.stringify(this.seen, null, 2);
		const expected = this.seenRaw ?? null;
		this.seenRaw = text;
		const commit = async () => {
			this.seenWrites++;
			const written = await writeTextFile(SEEN_FILE, text, expected).then(() => true).catch(() => false);
			if (!written) {
				let current = null;
				try {
					current = await readTextFile(SEEN_FILE);
				} catch {
					current = null;
				}
				const merged = { ...parseChatSeen(current ?? ""), ...this.seen };
				const next = JSON.stringify(merged, null, 2);
				this.seen = merged;
				this.seenRaw = next;
				await writeTextFile(SEEN_FILE, next, current ?? null).catch(() => null);
			}
			this.seenWrites--;
		};
		if (cx && typeof cx.spawn === "function") cx.spawn(async () => commit());
		else void commit();
	}

	markRead(row, cx) {
		const total = this.counts[row.id] ?? 0;
		const key = this.readKey(row);
		const plan = openReadPlan(this.reads, this.seen, key, total);
		this.reads = plan.reads;
		this.seen = { ...this.seen, [key]: total };
		this.persistSeen(cx);
		const text = JSON.stringify(this.reads, null, 2);
		const expected = this.readsRaw ?? null;
		this.readsRaw = text;
		const commit = async () => {
			this.readWrites++;
			const written = await writeTextFile(READ_FILE, text, expected).then(() => true).catch(() => false);
			if (!written) {
				// Another view rewrote the file: merge over what is there now, never lose its reads.
				let current = null;
				try {
					current = await readTextFile(READ_FILE);
				} catch {
					current = null;
				}
				const merged = openReadPlan(current ?? "", this.seen, key, total);
				const next = JSON.stringify(merged.reads, null, 2);
				this.reads = merged.reads;
				this.readsRaw = next;
				await writeTextFile(READ_FILE, next, current ?? null).catch(() => null);
			}
			this.readWrites--;
		};
		if (cx && typeof cx.spawn === "function") cx.spawn(async () => commit());
		else void commit();
	}

	rowView(row, t, cx, at, zone = "row") {
		const working = spaceWorking(row.space, row.record, this.panes, this.agents, this.terminals);
		const errored = spaceErrored(row.space, row.record, this.panes, this.agents, this.terminals);
		const unread = this.unreadFor(row);
		const prefix = zone === "new" ? "chats-new" : "chats";
		return h_flex()
			.id(`${prefix}-row-${at}`)
			.w_full()
			.items_center()
			.gap(8)
			.px(10)
			.py(6)
			.rounded(6)
			.when(Boolean(row.space?.active), (el) => el.bg(t.selected))
			.hover((s) => s.bg(t.hover))
			.cursor_pointer()
			.on_click((_e, cx) => this.open(row, cx))
			.when(working, (el) =>
				el.child(
					div()
						.id(`${prefix}-activity-${at}`)
						.w(10)
						.flex_none()
						.text_size(12)
						.text_color(t.working)
						.child(spinnerFrame(this.spinTick)),
				),
			)
			.child(div().flex_1().min_w(0).truncate().text_size(12.5).child(row.label))
			.when(errored, (el) =>
				el.child(
					div()
						.id(`${prefix}-error-${at}`)
						.px(5)
						.py(1)
						.rounded(9)
						.bg(t.blocked)
						.text_size(9)
						.text_color(t.background)
						.child("error"),
				),
			)
			.when(unread > 0, (el) =>
				el.child(
					div()
						.id(`${prefix}-unread-${at}`)
						.px(6)
						.py(1)
						.rounded(9)
						.bg(t.selected)
						.text_size(10)
						.text_color(t.foreground)
						.child(String(unread)),
				),
			);
	}

	render(cx) {
		const t = theme();
		const rows = chatRows(this.spaces, this.records);
		const fresh = unreadRows(rows, (row) => this.unreadFor(row));
		return v_flex()
			.id("chats-root")
			.size_full()
			.min_h(0)
			.bg(t.surface)
			.text_size(12.5)
			.text_color(t.foreground)
			.track_focus(this.handle)
			.child(
				h_flex()
					.w_full()
					.px(10)
					.py(6)
					.items_center()
					.gap(8)
					.child(div().text_size(11).font_semibold().text_color(t.muted).child("Chats")),
			)
			.when(fresh.length > 0, (el) =>
				el.child(
					v_flex()
						.id("chats-new-section")
						.w_full()
						.gap(2)
						.px(4)
						.pb(6)
						.child(
							h_flex()
								.w_full()
								.px(10)
								.py(4)
								.child(div().text_size(11).font_semibold().text_color(t.accent).child("Nieuw")),
						)
						.children(fresh.map((row, at) => this.rowView(row, t, cx, at, "new"))),
				),
			)
			.child(
				v_flex()
					.id("chats-list")
					.flex_1()
					.min_h(0)
					.gap(2)
					.px(4)
					.pb(6)
					.overflow_y_scrollbar()
					.when(rows.length === 0, (el) => el.child(div().px(6).py(6).text_size(11.5).text_color(t.dim).child("geen spaces")))
					.children(rows.map((row, at) => this.rowView(row, t, cx, at))),
			)
			.when(Boolean(this.error), (el) => el.child(div().px(10).py(4).text_size(11).text_color(t.blocked).child(this.error)));
	}
}
