/**
 * chat — a pi session that reads like a Signal conversation.
 *
 * Your own messages sit on the right, the boss and relayed workers on the left. The sender
 * (`space / worker`, or `Jij`) is shown once above a speaker change, every group carries its
 * time, and a date divider marks a new day. The bottom has a composer that sends into the
 * session's terminal with `hc send`, and a soft footer: `model · thinking · sandboxed|bare`.
 *
 * Props: `{ "terminal": "t2bx" }` or `{ "session": "/path/to/session.jsonl" }`.
 * Open: `herdr-app do tab.new --name chat --mod chat --props '{"terminal":"t2bx"}'`
 *
 * Radar basis: #29 Harness quality evaluation — a long Boss/worker session is read as a chat
 * instead of a transcript, and the footer keeps the sandbox claim visible.
 */
import { View, div } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle, InputState, Input } from "gpui-base";
import { checking, exec, hc, home, nextCommand, props, readTextFile, spaces, agents, terminals, theme, watchFolder } from "herdr";
import {
	buildChatItems,
	bubbleInset,
	collectCandidates,
	containmentLabel,
	dirname,
	extractSessionMessages,
	footerLine,
	matchSessionFile,
	newestSessionName,
	parseProps,
	parseSessionMeta,
	settingsDefaults,
	spaceForFolder,
} from "./chat.mjs";

const REFRESH_MS = 1500;

async function readJson(file) {
	try {
		const text = await readTextFile(file);
		if (!text) return null;
		return JSON.parse(text);
	} catch {
		return null;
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

async function callList(fn) {
	try {
		const value = await fn();
		return Array.isArray(value) ? value : [];
	} catch {
		return [];
	}
}

export default class Chat extends View {
	init(_props, cx) {
		this.handle = cx.focus_handle();
		this._cx = cx;
		const start = parseProps(props());
		this.terminal = start.terminal;
		this.session = start.session;
		this.items = [];
		this.candidates = [];
		this.meta = { cwd: "", model: "", thinking: "" };
		this.settings = { model: "", thinking: "" };
		this.ctx = { resumes: {}, delegations: {}, spaces: [], agents: [], terminals: [], records: [], settings: this.settings };
		this.error = "";
		this.notice = "";
		this.loading = false;
		this.loadingSession = false;
		this.lastText = null;
		this.watched = "";
		this.unwatch = null;
		this.scroll = ScrollHandle.new();
		this.composer = InputState.new({ value: "", placeholder: "Schrijf een bericht…" });
		if (typeof this.composer.on === "function") {
			this.composer.on("submit", (_e, cx) => this.send(cx));
		}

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
			this.loading = false;
			cx.notify();
			return;
		}

		this.boot(cx);
		cx.timer.every(REFRESH_MS, (cx) => this.refresh(cx));
	}

	async loadContext() {
		const root = `${home()}/.pi`;
		const settingsRaw = await readJson(`${root}/agent/settings.json`);
		this.settings = settingsDefaults(settingsRaw);
		this.ctx.settings = this.settings;

		const resumes = {};
		for (const name of await listDir(`${root}/agent/herdr-resume`)) {
			if (!name.endsWith(".json")) continue;
			const entry = await readJson(`${root}/agent/herdr-resume/${name}`);
			if (!entry) continue;
			const id = String(entry.terminal ?? name.replace(/\.json$/, "")).trim();
			if (id) resumes[id] = entry;
		}
		this.ctx.resumes = resumes;

		const delegations = {};
		const globalDelegations = await readJson(`${root}/state/delegations.json`);
		if (globalDelegations && typeof globalDelegations === "object") Object.assign(delegations, globalDelegations);

		const records = [];
		for (const slug of await listDir(`${root}/state/spaces`)) {
			const record = await readJson(`${root}/state/spaces/${slug}/space.json`);
			if (!record) continue;
			record.slug = record.slug || slug;
			records.push(record);
			const local = await readJson(`${root}/state/spaces/${slug}/delegations.json`);
			if (local && typeof local === "object") {
				for (const [name, rec] of Object.entries(local)) {
					if (!rec || typeof rec !== "object") continue;
					delegations[name] = { spaceName: record.name, ...rec };
				}
			}
		}
		this.ctx.delegations = delegations;
		this.ctx.records = records;
		this.ctx.spaces = await callList(spaces);
		this.ctx.agents = await callList(agents);
		this.ctx.terminals = await callList(terminals);
	}

	boot(cx) {
		cx.spawn(async (cx) => {
			try {
				await this.loadContext();
			} catch (e) {
				this.error = `context: ${e?.message ?? e}`;
			}
			this.candidates = collectCandidates({
				resumes: this.ctx.resumes,
				agents: this.ctx.agents,
				terminals: this.ctx.terminals,
				spaces: this.ctx.spaces,
				records: this.ctx.records,
			});
			if (!this.session && this.terminal) {
				const found = this.candidates.find((row) => row.terminal === this.terminal);
				if (found) this.session = found.session || (await this.newestSession(found.cwd));
			}
			if (!this.terminal && this.session) {
				const hit = Object.entries(this.ctx.resumes).find(([, entry]) => entry?.session_path === this.session);
				if (hit) this.terminal = hit[0];
			}
			if (this.session) this.session = await this.resolveSession(this.session);
			if (this.session) await this.loadSession(cx, true);
			else if (!this.session && this.terminal) {
				const resume = this.ctx.resumes[this.terminal];
				const cwd = resume?.cwd;
				if (cwd) this.session = await this.newestSession(cwd);
				if (this.session) await this.loadSession(cx, true);
			}
			this.updateBoss();
			cx.notify();
		});
	}

	updateBoss() {
		const folder = this.meta.cwd || this.folderForSession();
		const record = spaceForFolder(this.ctx.records, folder);
		if (record) this.ctx.boss = `${record.name} / ${record.boss || "Boss"}`;
	}

	folderForSession() {
		const resume = Object.values(this.ctx.resumes).find((entry) => entry?.session_path === this.session);
		if (resume?.cwd) return resume.cwd;
		return "";
	}

	async newestSession(cwd) {
		const slug = String(cwd ?? "").trim().replace(/^\/+/, "").replace(/\/+$/, "").replace(/[\\/]/g, "-");
		if (!slug) return "";
		const dir = `${home()}/.pi/agent/sessions/--${slug}--`;
		const name = newestSessionName(await listDir(dir));
		return name ? `${dir}/${name}` : "";
	}

	async resolveSession(file) {
		if (!file) return "";
		const dir = dirname(file);
		if (!dir) return file;
		const match = matchSessionFile(file, await listDir(dir));
		return match || file;
	}

	async readSession(file) {
		const text = await readTextFile(file).catch(() => undefined);
		if (text !== undefined) return text;
		const said = await exec("tail", ["-n", "400", file], { timeout: 10000 }).catch(() => null);
		if (said && said.code === 0 && typeof said.stdout === "string" && said.stdout) return said.stdout;
		return undefined;
	}

	async loadSession(cx, force = false) {
		if (!this.session || this.loadingSession) return;
		this._cx = cx;
		this.loadingSession = true;
		const file = this.session;
		cx.spawn(async (cx) => {
			this._cx = cx;
			const text = await this.readSession(file);
			this.loadingSession = false;
			if (file !== this.session) return;
			if (text === undefined) {
				this.error = `kan sessie niet lezen: ${file}`;
				cx.notify();
				return;
			}
			if (!force && text === this.lastText) return;
			this.lastText = text;
			this.applySession(text);
			this.updateBoss();
			cx.notify();
		});
	}

	applySession(text) {
		this.error = "";
		this.meta = parseSessionMeta(text);
		const messages = extractSessionMessages(text);
		const previous = this.items.length;
		this.items = buildChatItems(messages, this.ctx);
		if (this.items.length !== previous) {
			const last = Math.max(0, this.items.length - 1);
			this.scroll?.scroll_to_item(last);
		}
		this.startWatch();
	}

	startWatch() {
		if (!this.session || this.watched === this.session) return;
		if (typeof watchFolder !== "function") return;
		if (typeof this.unwatch === "function") {
			try {
				this.unwatch();
			} catch {
				// A watcher that is already gone is not a reason to skip the new one.
			}
		}
		this.watched = this.session;
		const path = dirname(this.session) || this.session;
		try {
			const result = watchFolder(path, () => {
				// The app may hand the change with its own context; a fresh pass reads the file.
				this.refreshLater();
			});
			if (typeof result === "function") this.unwatch = result;
			else if (result && typeof result.then === "function") {
				result
					.then((fn) => {
						if (typeof fn === "function") this.unwatch = fn;
					})
					.catch(() => {});
			}
		} catch {
			// Polling below is the fallback; a refused watch never breaks the view.
		}
	}

	refreshLater() {
		if (this._later) return;
		this._later = setTimeout(() => {
			this._later = null;
			const cx = this._cx;
			if (cx) this.loadSession(cx);
		}, 150);
	}

	refresh(cx) {
		if (!this.session) {
			// The empty state may gain a terminal while it is open.
			return;
		}
		this._cx = cx;
		this.loadSession(cx);
	}

	openCandidate(row, cx) {
		cx.spawn(async (cx) => {
			this.terminal = row.terminal;
			this.session = await this.resolveSession(row.session || (await this.newestSession(row.cwd)));
			this.watched = "";
			this.lastText = null;
			this.items = [];
			if (!this.session) {
				this.error = `geen sessie gevonden voor ${row.terminal}`;
				cx.notify();
				return;
			}
			await this.loadSession(cx, true);
			cx.notify();
		});
	}

	async send(cx) {
		const text = typeof this.composer.value === "function" ? this.composer.value() : "";
		if (!text || !text.trim()) return;
		const terminal = this.terminal || this.terminalForSession();
		this.error = "";
		this.notice = "";
		if (!terminal) {
			this.error = "geen terminal om naar te sturen";
			cx.notify();
			return;
		}
		try {
			const said = await hc(["send", terminal, text.replace(/\r\n/g, "\n")]);
			if (said && typeof said === "object" && said.code !== undefined && said.code !== 0) {
				throw new Error(String(said.stderr || said.stdout || `hc send exited ${said.code}`).trim().split("\n")[0]);
			}
			if (said && typeof said === "object" && said.ok === false) throw new Error("hc send was refused");
			if (typeof this.composer.set_value === "function") this.composer.set_value("");
			this.terminal = terminal;
		} catch (e) {
			this.error = `verzenden mislukt: ${e?.message ?? e}`;
		}
		cx.notify();
		cx.timer.after(250, (cx) => this.loadSession(cx, true));
	}

	terminalForSession() {
		const hit = Object.entries(this.ctx.resumes).find(([, entry]) => entry?.session_path === this.session);
		if (hit) return hit[0];
		for (const [name, rec] of Object.entries(this.ctx.delegations)) {
			if (rec?.slug === name && rec?.terminal && rec?.report) {
				const entry = this.ctx.resumes[rec.terminal];
				if (entry?.session_path === this.session) return rec.terminal;
			}
		}
		return "";
	}

	containment() {
		const resume = this.terminal ? this.ctx.resumes[this.terminal] : null;
		const delegated = Object.values(this.ctx.delegations).find((rec) => rec?.terminal === this.terminal);
		if (delegated?.mode) return containmentLabel({ mode: delegated.mode });
		if (resume) {
			const direct = containmentLabel({ mode: resume.mode, argv: resume.argv });
			if (resume.mode) return direct;
		}
		const folder = this.meta.cwd || "";
		const record = spaceForFolder(this.ctx.records, folder);
		if (record) return containmentLabel({ record });
		return "sandboxed";
	}

	footer() {
		const resume = this.terminal ? this.ctx.resumes[this.terminal] : null;
		const delegated = Object.values(this.ctx.delegations).find((rec) => rec?.terminal === this.terminal);
		const model = this.meta.model || resume?.model || delegated?.model || this.settings.model;
		const thinking = this.meta.thinking || resume?.thinking || delegated?.thinking || this.settings.thinking;
		return footerLine({ model, thinking, containment: this.containment() });
	}

	itemView(item, t, cx, at) {
		if (item.type === "date") {
			return h_flex()
				.id(`chat-date-${item.key}`)
				.w_full()
				.justify_center()
				.py(6)
				.child(div().px(9).py(2).rounded(7).bg(t.raised).text_size(10).text_color(t.dim).child(item.label));
		}
		const own = item.side === "right";
		const bubbleColor = own ? "#1e3a5f" : t.raised;
		const bubbleBorder = own ? "#2d527c" : t.border;
		const labelRow = own
			? h_flex()
					.w_full()
					.gap(6)
					.items_center()
					.child(div().flex_1())
					.child(div().text_size(10.5).text_color(t.muted).child(item.label))
					.when(Boolean(item.time), (el) => el.child(div().text_size(10).text_color(t.dim).child(item.time)))
			: h_flex()
					.w_full()
					.gap(6)
					.items_center()
					.child(div().text_size(10.5).text_color(t.muted).child(item.label))
					.when(Boolean(item.time), (el) => el.child(div().text_size(10).text_color(t.dim).child(item.time)))
					.child(div().flex_1());
		const inset = bubbleInset(item.side);
		const bubbles = item.messages.map((message, i) => {
			const bubble = div()
				.id(`chat-bubble-${at}-${i}`)
				.flex_1()
				.min_w(0)
				.px(12)
				.py(8)
				.rounded(11)
				.bg(bubbleColor)
				.border_1()
				.border_color(bubbleBorder)
				.text_size(12.5)
				.text_color(t.foreground)
				.child(message.text);
			return h_flex().w_full().pl(inset.left).pr(inset.right).child(bubble);
		});
		return v_flex().id(`chat-group-${at}`).w_full().gap(3).py(4).child(labelRow).children(bubbles);
	}

	emptyView(t, cx) {
		const rows = this.candidates.map((row) =>
			h_flex()
				.id(`chat-session-${row.terminal}`)
				.w_full()
				.gap(10)
				.items_center()
				.px(12)
				.py(8)
				.rounded(8)
				.hover((s) => s.bg(t.hover))
				.cursor_pointer()
				.on_click((_e, cx) => this.openCandidate(row, cx))
				.child(div().w(70).flex_none().text_size(11).text_color(t.dim).child(row.terminal))
				.child(div().flex_1().min_w(0).truncate().text_size(12.5).child(row.label))
				.child(div().max_w(400).min_w(0).truncate().text_size(10.5).text_color(t.dim).child(row.session || row.cwd)),
		);
		return v_flex()
			.id("chat-empty")
			.flex_1()
			.min_h(0)
			.gap(8)
			.p(16)
			.child(div().text_size(14).font_semibold().child("Kies een pi-sessie"))
			.when(Boolean(this.error), (el) => el.child(div().text_size(11.5).text_color(t.blocked).child(this.error)))
			.when(this.candidates.length === 0, (el) => el.child(div().text_size(12).text_color(t.muted).child("geen live pi-terminals gevonden")))
			.child(v_flex().flex_1().min_h(0).overflow_y_scrollbar().children(rows));
	}

	render(cx) {
		const t = theme();
		const chat = Boolean(this.session);
		return v_flex()
			.id("chat-root")
			.size_full()
			.min_h(0)
			.bg(t.surface)
			.text_size(12.5)
			.text_color(t.foreground)
			.track_focus(this.handle)
			.child(
				h_flex()
					.w_full()
					.px(14)
					.py(8)
					.items_center()
					.gap(8)
					.border_b_1()
					.border_color(t.border)
					.child(div().text_size(13).font_semibold().child("Chat"))
					.when(Boolean(this.terminal), (el) => el.child(div().text_size(10.5).text_color(t.dim).child(this.terminal)))
					.child(div().flex_1().min_w(0).truncate().text_size(10.5).text_color(t.dim).child(this.folderForSession() || "")),
			)
			.when(!chat, (el) => el.child(this.emptyView(t, cx)))
			.when(chat, (el) =>
				el.child(
					v_flex()
						.id("chat-scroll")
						.flex_1()
						.min_h(0)
						.px(14)
						.py(10)
						.gap(3)
						.overflow_y_scrollbar()
						.track_scroll(this.scroll)
						.when(this.loading, (e) => e.child(div().p(10).text_color(t.muted).child("laden…")))
						.when(!this.loading && this.items.length === 0, (e) =>
							e.child(div().p(10).text_color(t.muted).child("nog geen berichten")),
						)
						.children(this.items.map((item, at) => this.itemView(item, t, cx, at))),
				),
			)
			.when(Boolean(this.error), (el) => el.child(div().px(12).py(4).text_size(11).text_color(t.blocked).child(this.error)))
			.when(Boolean(this.notice), (el) => el.child(div().px(12).py(4).text_size(11).text_color(t.done).child(this.notice)))
			.child(
				v_flex()
					.w_full()
					.gap(6)
					.px(12)
					.py(8)
					.border_t_1()
					.border_color(t.border)
					.bg(t.surface)
					.child(
						Input.new(this.composer)
							.id("chat-composer")
							.w_full()
							.h(34)
							.px(12)
							.rounded(17)
							.border_1()
							.border_color(t.input)
							.bg(t.background)
							.text_size(12.5)
							.text_color(t.foreground),
					)
					.child(div().text_size(10.5).text_color(t.dim).child(this.footer())),
			);
	}
}
