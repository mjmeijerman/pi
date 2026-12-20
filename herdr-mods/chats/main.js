/**
 * chats — the left-bottom sidebar panel: one flat row per space, its Boss chat.
 *
 * Title "Chats"; rows are the space names in the Spaces list's order, with no grouping
 * headers and no second column. Clicking a row selects the space and activates that space's
 * Boss chat: the Chat mod tab for the Boss terminal when one is open, otherwise a new chat
 * tab (`tab.new`, mod chat, props {"terminal": <boss terminal>}, focused), else the Boss
 * terminal tab. The list reads herdr's live `spaces()` and `panes()` on a short timer, and
 * the space records in `~/.pi/state/spaces` for the Boss tab and terminal.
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
import { checking, exec, home, nextCommand, panes, readTextFile, run, spaces, theme } from "herdr";
import { chatRows, clickPlan } from "./chats.mjs";

const REFRESH_MS = 1500;
const SPACES_DIR = `${home()}/.pi/state/spaces`;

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

export default class Chats extends View {
	init(_props, cx) {
		this.handle = cx.focus_handle();
		this.spaces = [];
		this.panes = [];
		this.records = [];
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
			this.records = await this.loadRecords();
			cx.notify();
		});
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
		} catch (e) {
			this.error = String(e?.message ?? e).trim().split("\n")[0];
		}
		cx.notify();
	}

	rowView(row, t, cx, at) {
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
			.child(div().flex_1().min_w(0).truncate().text_size(12.5).child(row.label));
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
