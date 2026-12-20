/**
 * chats — the left-bottom sidebar panel: one flat row per space, its Boss chat.
 *
 * Title "Chats"; rows are the space names in the Spaces list's order, with no grouping
 * headers and no second column. Clicking a row selects the space and activates that space's
 * Boss chat: the Chat mod tab for the Boss terminal when one is open, otherwise a new chat
 * tab (`tab.new`, mod chat, props {"terminal": <boss terminal>}, focused), else the Boss
 * terminal tab. The list reads herdr's live `spaces()` and `panes()` on a short timer, and
 * the space records in `~/.pi/state/spaces` for the Boss tab and terminal. Each row shows a
 * dot while an agent or terminal in that space is working, and a badge with the unread
 * message count from the Boss chat session since the row was last opened; the read counts
 * persist in `~/.pi/state/chats-read.json`.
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
import { agents, checking, exec, home, nextCommand, panes, readTextFile, run, spaces, terminals, theme, writeTextFile } from "herdr";
import {
	bossSessionPath,
	chatRows,
	clickPlan,
	messageCount,
	newestSessionName,
	parseReadCounts,
	sessionsDirFor,
	spaceWorking,
	unreadCount,
	withReadCount,
} from "./chats.mjs";

const REFRESH_MS = 1500;
const SPACES_DIR = `${home()}/.pi/state/spaces`;
const READ_FILE = `${home()}/.pi/state/chats-read.json`;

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
		this.readCounts = {};
		this.readsText = "";
		this.readsLoaded = false;
		this.counts = {};
		this.sessions = {};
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
	}

	refresh(cx) {
		cx.spawn(async (cx) => {
			this.spaces = await callList(spaces);
			this.panes = await callList(panes);
			this.agents = await callList(agents);
			this.terminals = await callList(terminals);
			this.records = await this.loadRecords();
			if (!this.readsLoaded) {
				const raw = await readTextFile(READ_FILE).catch(() => undefined);
				this.readCounts = parseReadCounts(raw);
				this.readsText = raw ?? "";
				this.readsLoaded = true;
			}
			this.counts = await this.loadCounts();
			cx.notify();
		});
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

	/** Message count per space, re-parsing only when the session text changed. */
	async loadCounts() {
		const counts = {};
		for (const row of chatRows(this.spaces, this.records)) {
			const file = await this.sessionFile(row);
			if (!file) continue;
			const text = await readTextFile(file).catch(() => undefined);
			if (text === undefined) continue;
			const previous = this.sessions[row.id];
			if (previous && previous.file === file && previous.text === text) {
				counts[row.id] = previous.count;
				continue;
			}
			const count = messageCount(text);
			this.sessions[row.id] = { file, text, count };
			counts[row.id] = count;
		}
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
		try {
			for (const command of clickPlan({ space: row.space, record: row.record, panes: this.panes })) {
				run(command.name, command.args);
			}
			this.error = "";
			this.markRead(row, cx);
		} catch (e) {
			this.error = String(e?.message ?? e).trim().split("\n")[0];
		}
		cx.notify();
	}

	markRead(row, cx) {
		this.readCounts = withReadCount(this.readCounts, row.id, this.counts[row.id] ?? 0);
		const text = JSON.stringify(this.readCounts, null, 2);
		const expected = this.readsText;
		this.readsText = text;
		cx.spawn(async () => {
			const written = await writeTextFile(READ_FILE, text, expected).then(() => true).catch(() => false);
			if (written) return;
			// Another view rewrote the file: merge over what is there now, never lose its reads.
			const current = (await readTextFile(READ_FILE).catch(() => undefined)) ?? "";
			const merged = withReadCount(parseReadCounts(current), row.id, this.counts[row.id] ?? 0);
			const next = JSON.stringify(merged, null, 2);
			this.readCounts = merged;
			this.readsText = next;
			await writeTextFile(READ_FILE, next, current).catch(() => null);
		});
	}

	rowView(row, t, cx, at) {
		const working = spaceWorking(row.space, row.record, this.panes, this.agents, this.terminals);
		const unread = unreadCount(this.counts[row.id] ?? 0, this.readCounts[row.id] ?? 0);
		return h_flex()
			.id(`chats-row-${at}`)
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
				el.child(div().id(`chats-activity-${at}`).w(8).h(8).flex_none().rounded(4).bg(t.working)),
			)
			.child(div().flex_1().min_w(0).truncate().text_size(12.5).child(row.label))
			.when(unread > 0, (el) =>
				el.child(
					div()
						.id(`chats-unread-${at}`)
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
