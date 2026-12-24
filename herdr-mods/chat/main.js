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
import * as gpuiKit from "gpui-kit";
import { View, div } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle, TextareaState, Textarea, TextView } from "gpui-base";
import * as herdrApi from "herdr";
import { checking, exec, hc, home, nextCommand, panes, props, readTextFile, spaces, agents, terminals, theme, watchFolder, writeTextFile } from "herdr";
import {
	buildChatItems,
	bubbleInset,
	bottomScrollIndex,
	chatReadPlan,
	chatMarkdown,
	composerKeyAction,
	composerSubmitPlan,
	composerText,
	collectCandidates,
	COMPACT_SESSION_SCRIPT,
	containmentLabel,
	copyMessageText,
	deliveryMarker,
	dropMatchedOutbox,
	isCopyChord,
	dirname,
	extractSessionMessages,
	footerLine,
	limitsLine,
	parseContextSettings,
	pollSafely,
	matchSessionFile,
	newestSessionName,
	sessionMessages,
	parseChatRead,
	SELECTION_COLOR,
	parseProps,
	markOutboxSent,
	outgoingText,
	paneVisible,
	parseSessionMeta,
	quoteReply,
	reconcileOutbox,
	replySnippet,
	scrollPlan,
	sessionReadMode,
	sessionTailText,
	settingsDefaults,
	spaceForFolder,
	tokenLimitFor,
	usageLine,
	todoRowsFromJson,
	todoSourceTarget,
	todoSpaceForChat,
	todoSpaceSlug,
	todosForSpace,
	typingIndicator,
	TYPING_SEND_WINDOW_MS,
	usableSessionText,
	withOutbox,
	withUnreadMarker,
} from "./chat.mjs";

const REFRESH_MS = 1500;
const READ_FILE = `${home()}/.pi/state/chat-read.json`;
const NEWLINE = String.fromCharCode(10);
// The todo panel reads `bin/todo list --all --json` and closes one through `bin/todo done`;
// it never writes todos.jsonl itself, so the state layer stays the one writer.
const TODO_BIN = `${home()}/.pi/bin/todo`;

async function todoExec(args) {
	let said = await exec(TODO_BIN, args, { timeout: 5000 }).catch(() => null);
	const missing =
		!said ||
		said.code === 126 ||
		said.code === 127 ||
		/ENOENT|no such file|not found|cannot start|os error 193/i.test(String(said?.stderr ?? ""));
	if (missing) {
		const viaBash = await exec("bash", [TODO_BIN, ...args], { timeout: 5000 }).catch(() => null);
		if (viaBash && viaBash.code === 0) return viaBash;
	}
	return said;
}

/** Read the todo JSON into a view's `todos`, keeping the last list on a failed call. */
async function loadTodosInto(view) {
	const said = await todoExec(["list", "--all", "--json"]);
	if (!said || said.code !== 0) return false;
	view.todos = todoRowsFromJson(said.stdout);
	return true;
}

/** Put text on the system clipboard: the app's clipboard API if it has one, otherwise the X11
 * clipboard command. Returns whether one route accepted it. */
async function writeClipboard(text, cx) {
	const value = String(text ?? "");
	if (!value) return false;
	const candidates = [
		[gpuiKit, "writeClipboard"],
		[gpuiKit, "copyToClipboard"],
		[gpuiKit, "setClipboard"],
		[gpuiKit, "clipboardWrite"],
		[gpuiKit, "clipboard"],
		[herdrApi, "writeClipboard"],
		[herdrApi, "writeClipboardText"],
		[herdrApi, "copyToClipboard"],
		[herdrApi, "setClipboard"],
		[herdrApi, "clipboardWrite"],
		[cx, "write_to_clipboard"],
		[cx, "write_clipboard"],
		[cx, "copy_to_clipboard"],
		[cx, "set_clipboard"],
	];
	for (const [owner, name] of candidates) {
		const fn = owner?.[name];
		if (typeof fn !== "function") continue;
		try {
			const result = fn.call(owner, value, cx);
			if (result && typeof result.then === "function") await result;
			return true;
		} catch {
			// Try the next route.
		}
	}
	for (const [cmd, args, viaShell] of [
		["wl-copy", [value], false],
		["xclip", ["-selection", "clipboard", "-i"], true],
		["xsel", ["--clipboard", "--input"], true],
	]) {
		try {
			const result = viaShell
				? await exec("sh", ["-c", `printf '%s' "$1" | ${cmd} ${args.join(" ")}`, "sh", value], { timeout: 5000 })
				: await exec(cmd, args, { timeout: 5000 });
			if (result && (result.code === undefined || result.code === 0)) return true;
		} catch {
			// Try the next command.
		}
	}
	return false;
}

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
		const rawProps = props();
		const start = parseProps(rawProps);
		this.paneId = String(rawProps?.pane ?? "");
		this.visible = true;
		this.terminal = start.terminal;
		this.session = start.session;
		this.items = [];
		this.messages = [];
		this.outbox = [];
		this.outboxSettled = [];
		this.reply = null;
		this.selection = "";
		this.selRange = null;
		this.unreadFrom = null;
		this.unreadFor = "";
		this.unreadConsumedKey = "";
		this.forceBottom = true;
		this.settleId = 0;
		this.sentAt = 0;
		this.candidates = [];
		this.meta = { cwd: "", model: "", thinking: "", usage: 0 };
		this.settings = { model: "", thinking: "" };
		this.contextGlobal = {};
		this.contextSpaces = {};
		this.ctx = { resumes: {}, delegations: {}, spaces: [], agents: [], terminals: [], panes: [], records: [], settings: this.settings };
		this.todos = [];
		this.todoError = "";
		this.error = "";
		this.notice = "";
		this.loading = false;
		this.typingShown = false;
		this.lastText = null;
		this.lastStamp = "";
		this.sessionMessages = null;
		this.wantedForce = false;
		this.polling = false;
		this.pendingTick = false;
		this.tickScheduled = false;
		this.watchActive = false;
		this.watchDirty = false;
		this._later = false;
		this._cx = null;
		this.watched = "";
		this.unwatch = null;
		this.scroll = ScrollHandle.new();
		this.composer = TextareaState.new({ value: "", placeholder: "Schrijf een bericht…", rows: 1 });
		if (typeof this.composer.set_auto_grow === "function") this.composer.set_auto_grow(1, 6);
		if (typeof this.composer.set_soft_wrap === "function") this.composer.set_soft_wrap(true);
		// Textarea is a NativeElement whose on_key_down never reaches GPUI; the retained text
		// state's own submit event is where Enter arrives (modifiers in the event payload).
		this.composer.on("submit", (event, cx) => this.composerSubmit(event, cx));

		cx.spawn(async (cx) => {
			for (;;) {
				let command;
				try {
					command = await nextCommand();
				} catch {
					break;
				}
				if (command === "focus") {
					this.handle.focus();
					if (this.session) this.refresh(cx, true);
					this.landOnFocus(cx);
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

		// Boot is one short task; polling is the view's own timer, guarded so ticks never
		// overlap, and a failed tick is caught so the next one still runs. No task or
		// native setTimeout outlives a mod reload, so no leaked poll reaches the host limit.
		cx.spawn(async (cx) => {
			this._cx = cx;
			try {
				await this.boot(cx);
			} catch (e) {
				this.error = `context: ${e?.message ?? e}`;
				this.notify(cx);
			}
			await this.tick(cx);
		});
		cx.timer.every(REFRESH_MS, (cx) => {
			// A slow poll skips this tick instead of chaining an immediate second one; the
			// next interval or a watch/refresh event starts it again.
			if (this.polling) return;
			this.tick(cx);
		});
	}

	async loadContext() {
		const root = `${home()}/.pi`;
		const settingsRaw = await readJson(`${root}/agent/settings.json`);
		this.settings = settingsDefaults(settingsRaw);
		this.ctx.settings = this.settings;
		this.contextGlobal = (await readJson(`${root}/state/context-settings.json`)) || {};
		this.contextSpaces = {};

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
			const contextSpace = await readJson(`${root}/state/spaces/${slug}/context-settings.json`);
			if (contextSpace && typeof contextSpace === "object" && !Array.isArray(contextSpace)) this.contextSpaces[record.slug] = contextSpace;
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
		this.ctx.panes = await callList(panes);
	}

	async boot(cx) {
		try {
			await this.loadContext();
		} catch (e) {
			this.error = `context: ${e?.message ?? e}`;
		}
		await loadTodosInto(this);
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
		if (!file) return undefined;
		// gpui's readTextFile caps at 1 MiB and returns null beyond it; a 31 MB JSONL handed
		// whole to QuickJS on every poll froze the chat. Ask the host for the size first, read
		// small files directly, and let the host tail large ones. null/empty is never text.
		const stat = await exec("stat", ["-c", "%s", file], { timeout: 5000 }).catch(() => null);
		const size = stat && stat.code === 0 ? Number(String(stat.stdout ?? "").trim()) : null;
		if (size === 0) return "";
		let direct;
		if (sessionReadMode(size) === "direct") direct = await readTextFile(file).catch(() => null);
		if (usableSessionText(direct)) return direct;
		// Large or refused direct read: the host extracts only the newest messages into compact
		// JSONL, so QuickJS parses kilobytes instead of multi-megabyte raw tail lines.
		const compact = await exec("python3", ["-c", COMPACT_SESSION_SCRIPT, file], { timeout: 10000 }).catch(() => null);
		if (compact && compact.code === 0 && usableSessionText(compact.stdout)) return compact.stdout;
		const said = await exec("tail", ["-n", "400", file], { timeout: 10000 }).catch(() => null);
		return sessionTailText(said);
	}

	/** Cheap host fingerprint of the session file (size and mtime): one stat per poll. */
	async sessionStamp(file) {
		const result = await exec("stat", ["-c", "%s:%y", file], { timeout: 5000 }).catch(() => null);
		if (!result || result.code !== 0 || typeof result.stdout !== "string") return "";
		return result.stdout.trim();
	}

	async loadSession(cx, force = false) {
		if (!this.session) return;
		this._cx = cx;
		const file = this.session;
		// With a live folder watch and no new event there is nothing to re-read: polling the
		// whole JSONL every tick froze the app on long sessions. A watch event or force reads.
		const watchSkip = !force && this.watchActive && !this.watchDirty && this.lastText !== null;
		let text;
		let stamp = this.lastStamp || "";
		if (watchSkip) {
			text = this.lastText;
			// The folder watch is only a hint: the cheap host stat on every poll notices a new
			// tail even when watchFolder never fired.
			const fresh = await this.sessionStamp(file);
			if (!fresh || fresh !== stamp) {
				this.watchDirty = false;
				text = await this.readSession(file);
				stamp = fresh;
			}
		} else {
			this.watchDirty = false;
			text = await this.readSession(file);
			stamp = await this.sessionStamp(file);
		}
		if (file !== this.session) return;
		if (text === undefined) {
			this.error = `kan sessie niet lezen: ${file}`;
			cx.notify();
			return;
		}
		const raw = await readTextFile(READ_FILE).catch(() => null);
		const reads = parseChatRead(raw);
		const unchanged = text === this.lastText;
		const messages = sessionMessages(text, this.lastText, this.sessionMessages);
		const count = messages.length;
		const plan = chatReadPlan(reads, this.terminal, count);
		let marker = plan.unreadFrom;
		const consumedKey = marker === null ? "" : `${file}#${marker}#${count}`;
		// A marker read back from disk after it was already shown for this run is stale.
		if (marker !== null && consumedKey === this.unreadConsumedKey) marker = null;
		const markerChanged = marker !== null || this.unreadFor !== file;
		const staleUnread = this.unreadFrom === null && this.items.some((item) => item?.type === "unread");
		if (!force && unchanged && !markerChanged && !staleUnread) return;
		if (marker !== null) {
			// Fresh, valid unread run: show the divider once and consume it (reads writes null).
			// The divider is visual only; it never scrolls the viewport back to the first unread.
			this.unreadConsumedKey = consumedKey;
			this.unreadFrom = marker;
		} else if (this.unreadFor !== file) {
			this.unreadFrom = null;
		}
		this.unreadFor = file;
		if (plan.changed) await this.persistReadState(plan.reads, raw);
		// Apply before recording lastText: a failed apply is retried on the next tick.
		this.applySession(text, messages);
		if (marker !== null && cx && cx.timer && typeof cx.timer.after === "function") {
			const shownKey = consumedKey;
			try {
				cx.timer.after(1500, (acx) => {
					if (this.unreadConsumedKey === shownKey && this.unreadFrom !== null) this.clearUnreadMarker(acx);
				});
			} catch {
				// A torn-down view has nothing left to clear.
			}
		}
		this.lastText = text;
		this.lastStamp = stamp;
		this.sessionMessages = messages;
		this.updateBoss();
		cx.notify();
	}

	async persistReadState(reads, expected) {
		const key = String(this.terminal ?? "").trim();
		const written = await writeTextFile(READ_FILE, JSON.stringify(reads, null, 2), expected)
			.then(() => true)
			.catch(() => false);
		if (written) return;
		const current = await readTextFile(READ_FILE).catch(() => null);
		const merged = parseChatRead(current);
		if (key && reads[key]) merged[key] = reads[key];
		await writeTextFile(READ_FILE, JSON.stringify(merged, null, 2), current).catch(() => null);
	}

	scrollAtBottom() {
		const handle = this.scroll;
		if (!handle) return true;
		for (const name of ["at_bottom", "is_at_bottom", "at_end", "is_at_end"]) {
			if (typeof handle[name] === "function") {
				try {
					const value = handle[name]();
					if (typeof value === "boolean") return value;
				} catch {
					// fall through to the next probe
				}
			}
		}
		// ScrollHandle's documented API: offset() -> {x, y} (no max), content_size() and
		// viewport_size() -> {width, height}. The end is y + viewport >= content - tolerance.
		const dimension = (fn, prop) => {
			if (typeof fn !== "function") return null;
			try {
				const value = fn.call(handle);
				const raw = typeof value === "number" ? value : value && typeof value === "object" ? value[prop] : null;
				return typeof raw === "number" && Number.isFinite(raw) ? raw : null;
			} catch {
				return null;
			}
		};
		const y = dimension(handle.offset, "y");
		const viewport = dimension(handle.viewport_size, "height");
		const content = dimension(handle.content_size, "height");
		if (y !== null && viewport !== null && content !== null) {
			// Not laid out yet (zero viewport/content): nothing to measure, keep following.
			if (viewport <= 0 || content <= 0) return this.followTail !== false;
			// scroll_to_item(last) reveals the last child but leaves the container's ~10px bottom
			// padding below the viewport, so an exact end check reads not-at-bottom right after a
			// bottom landing. 48px still tells a real scroll-up apart.
			return y + viewport >= content - 48;
		}
		// Legacy object offset carrying its own max still works when the API is partial.
		let offset = handle.offset;
		if (typeof offset === "function") {
			try {
				offset = offset.call(handle);
			} catch {
				offset = null;
			}
		}
		if (offset && typeof offset === "object") {
			const top = offset.y ?? offset.top ?? offset.offset_y ?? offset.scroll_top;
			const max = offset.max_y ?? offset.maxY ?? offset.max ?? offset.scroll_max ?? offset.content_height;
			if (Number.isFinite(top) && Number.isFinite(max)) return max - top <= 48;
		}
		return this.followTail !== false;
	}

	applySession(text, messages = sessionMessages(text, null, null)) {
		this.error = "";
		this.meta = parseSessionMeta(text);
		this.messages = messages;
		const lastMessage = messages[messages.length - 1];
		if (this.sentAt && lastMessage?.role === "assistant") {
			const answeredAt = Date.parse(lastMessage.timestamp ?? "");
			if (!Number.isFinite(answeredAt) || answeredAt >= this.sentAt) this.sentAt = 0;
		}
		// A send that was never answered (aborted, failed poll, dropped) does not keep the
		// indicator or the forced bottom scroll alive past the short send window.
		if (this.sentAt && Date.now() - this.sentAt > TYPING_SEND_WINDOW_MS) this.sentAt = 0;
		this.typing = typingIndicator(messages, {
			sentAt: this.sentAt,
			working: this.agentWorking(),
			loaded: this.lastText !== null && !this.error,
		});
		this.typingShown = this.typing;
		const previous = this.items.length;
		const wasAtBottom = this.scrollAtBottom();
		const reconciled = reconcileOutbox([...this.outboxSettled, ...this.outbox], messages);
		const baseItems = withOutbox(buildChatItems(messages, this.ctx), reconciled);
		// A send now present in the session renders from the session only; keep its delivery
		// status separately so the marker stays without an overlay bubble.
		this.outbox = dropMatchedOutbox(reconciled, messages);
		const pendingIds = new Set(this.outbox.map((entry) => entry.id));
		this.outboxSettled = reconciled.filter((entry) => !pendingIds.has(entry.id));
		const marked = withUnreadMarker(baseItems, this.unreadFrom, messages.length);
		this.items = marked.items;
		const next = this.items.length;
		// The unread divider is a visual marker only: opening, refocusing and sending always
		// land at the bottom and never scroll up to the first unread message.
		const forceBottom = Boolean(this.sentAt) && this.typing;
		const bottom = this.forceBottom || forceBottom;
		const follow = scrollPlan({
			previous,
			next,
			atBottom: wasAtBottom,
			first: previous === 0 || bottom,
			force: bottom,
		});
		if (follow) {
			this.scrollToBottom();
			this.forceBottom = false;
			this.settleBottom(this._cx);
		}
		this.followTail = follow ? true : wasAtBottom;
		this.startWatch();
	}

	/** Refocusing always lands at the bottom: an unread divider may be cleared on the way,
	 * but it never drags the viewport up to the first unread message. */
	landOnFocus(cx) {
		if (!this.session) return;
		if (this.unreadFrom !== null || this.items.some((item) => item?.type === "unread")) this.clearUnreadMarker(cx);
		this.forceBottom = true;
		this.followTail = true;
		this.scrollToBottom();
		this.settleBottom(cx);
	}

	/** The unread divider was shown and consumed: rebuild the cached items without it and
	 * repaint, so no stale line stays at the top until some later message arrives. */
	clearUnreadMarker(cx) {
		if (this.unreadFrom === null && !this.items.some((item) => item?.type === "unread")) return false;
		this.unreadFrom = null;
		const baseItems = withOutbox(buildChatItems(this.messages, this.ctx), this.outbox);
		this.items = baseItems;
		this.notify(cx || this._cx);
		return true;
	}

	/** Scroll to the newest item (or the typing bubble): the handle's bottom method when present,
	 * otherwise reveal the last direct child (ScrollHandle's documented API). */
	scrollToBottom() {
		const handle = this.scroll;
		if (!handle || this.items.length === 0) return;
		for (const name of ["scroll_to_bottom", "scroll_to_end"]) {
			if (typeof handle[name] !== "function") continue;
			try {
				handle[name]();
				return;
			} catch {
				// Fall through to the item scroll.
			}
		}
		const last = bottomScrollIndex(this.items.length, this.typingVisible());
		if (typeof handle.scroll_to_item === "function") handle.scroll_to_item(last);
	}

	/** A scroll request is consumed against the layout that exists when it lands. New items
	 * are laid out after the first call, so re-ask a few times after layout (0, 80, 250 ms)
	 * while the chat is still pinned to the bottom; a newer settle or the person scrolling
	 * away stops the old chain. */
	settleBottom(cx) {
		const ctx = cx && cx.timer ? cx : this._cx;
		const token = (this.settleId = (this.settleId || 0) + 1);
		for (const delay of [0, 80, 250]) {
			if (!ctx || !ctx.timer || typeof ctx.timer.after !== "function") return;
			try {
				ctx.timer.after(delay, () => {
					if (token !== this.settleId || this.followTail === false) return;
					this.scrollToBottom();
				});
			} catch {
				// The timer went with the view; nothing to settle.
				return;
			}
		}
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
		this.watchActive = false;
		this.watchDirty = false;
		try {
			const result = watchFolder(path, () => {
				// The app may hand the change with its own context; a fresh pass reads the file.
				this.watchDirty = true;
				this.refreshLater();
			});
			this.watchActive = true;
			if (typeof result === "function") this.unwatch = result;
			else if (result && typeof result.then === "function") {
				result
					.then((fn) => {
						if (typeof fn === "function") this.unwatch = fn;
					})
					.catch(() => {
						this.watchActive = false;
					});
			}
		} catch {
			this.watchActive = false;
			// Polling below is the fallback; a refused watch never breaks the view.
		}
	}

	notify(cx) {
		try {
			if (cx && typeof cx.notify === "function") cx.notify();
		} catch {
			// A torn-down view never breaks the tick.
		}
	}

	/** Coalesce a watched-folder burst through the view's own timer (dies with the view). */
	refreshLater() {
		if (this._later) return;
		const ctx = this._cx;
		if (!ctx || !ctx.timer || typeof ctx.timer.after !== "function") return;
		this._later = true;
		try {
			ctx.timer.after(150, (cx) => {
				this._later = false;
				this.refresh(cx);
			});
		} catch {
			this._later = false;
		}
	}

	/** Ask for a pass soon; the timer-owned tick does the work and never overlaps. */
	scheduleTick(cx) {
		if (this.tickScheduled) return;
		const ctx = cx && cx.timer ? cx : this._cx;
		if (!ctx || !ctx.timer || typeof ctx.timer.after !== "function") return;
		this.tickScheduled = true;
		try {
			ctx.timer.after(0, (acx) => {
				this.tickScheduled = false;
				this.tick(acx);
			});
		} catch {
			this.tickScheduled = false;
		}
	}

	refresh(cx, force = false) {
		if (!this.session) {
			// The empty state may gain a terminal while it is open.
			return;
		}
		if (force) this.wantedForce = true;
		this.scheduleTick(cx);
	}

	/** One guarded tick: a running tick sets pendingTick instead of overlapping. */
	async tick(cx) {
		if (this.polling) {
			this.pendingTick = true;
			return;
		}
		this.polling = true;
		try {
			await pollSafely(
				() => this.poll(cx),
				(e) => {
					this.error = `poll: ${e?.message ?? e}`;
					this.notify(cx);
				},
			);
			// An open chat whose reader reached the bottom has consumed the unread run.
			if (this.session && this.unreadFrom !== null && this.scrollAtBottom()) this.clearUnreadMarker(cx);
		} finally {
			this.polling = false;
			const again = this.pendingTick;
			this.pendingTick = false;
			if (again && cx && cx.timer && typeof cx.timer.after === "function") {
				try {
					cx.timer.after(0, (acx) => this.tick(acx));
				} catch {
					// A torn-down view stops ticking; its timer went with it.
				}
			}
		}
	}

	async poll(cx) {
		const force = this.wantedForce || this.watchDirty;
		this.wantedForce = false;
		if (!this.session) return;
		this._cx = cx;
		// Hidden chat tabs (a tab per space, most not visible) must not read the session or
		// repaint: check pane visibility first and skip everything when off screen.
		this.visible = paneVisible(await callList(panes), await callList(spaces), this.paneId);
		if (!this.visible && !force) return;
		this.ctx.agents = await callList(agents);
		this.ctx.terminals = await callList(terminals);
		this.ctx.panes = await callList(panes);
		this.ctx.spaces = await callList(spaces);
		// loadSession notifies only when it applied a change; an unchanged tick never
		// re-renders the whole chat (twenty tabs doing that pegged the app's CPU).
		await this.loadSession(cx, force);
		if (typeof this.loadTodos === "function") await this.loadTodos();
		// Typing follows the live terminal status on every poll: a turn that goes idle without
		// a new session message clears the bubble and repaints instead of lingering.
		const lastMessage = this.messages[this.messages.length - 1];
		if (this.sentAt && !this.agentWorking() && lastMessage?.role !== "assistant") this.sentAt = 0;
		const typingNow = this.typingVisible();
		if (typingNow !== this.typingShown) {
			this.typingShown = typingNow;
			this.typing = typingNow;
			cx.notify();
		}
	}

	openCandidate(row, cx) {
		cx.spawn(async (cx) => {
			this.terminal = row.terminal;
			this.session = await this.resolveSession(row.session || (await this.newestSession(row.cwd)));
			this.watched = "";
			this.lastText = null;
			this.lastStamp = "";
			this.sessionMessages = null;
			this.typingShown = false;
			this.items = [];
			this.messages = [];
			this.outbox = [];
			this.outboxSettled = [];
			this.reply = null;
			this.unreadFrom = null;
			this.unreadFor = "";
			this.unreadConsumedKey = "";
			this.forceBottom = true;
			this.sentAt = 0;
			this.typing = false;
			this.followTail = true;
			if (!this.session) {
				this.error = `geen sessie gevonden voor ${row.terminal}`;
				cx.notify();
				return;
			}
			this.refresh(cx, true);
			cx.notify();
		});
	}

	/** TextareaState submit: Enter sends; Alt/Shift+Enter inserts or keeps a newline. */
	composerSubmit(event, cx) {
		if (!this.session) return;
		const value = composerText(this.composer);
		const plan = composerSubmitPlan(event, value);
		if (plan.action === "newline") {
			if (plan.insert && typeof this.composer.replace === "function") this.composer.replace(plan.insert);
			this.notify(cx);
			return;
		}
		if (plan.strip && typeof this.composer.set_value === "function") this.composer.set_value(plan.value);
		this.send(cx);
	}

	/** Key-down fallback for the root wrapper: Enter sends; Alt+Enter inserts a newline. */
	key(e, cx) {
		if (!this.session) return;
		const action = composerKeyAction(e);
		if (action === "ignore") return;
		if (action === "newline") {
			cx.stop_propagation();
			if (typeof this.composer.replace === "function") this.composer.replace(NEWLINE);
			cx.notify();
			return;
		}
		cx.stop_propagation();
		const value = composerText(this.composer);
		if (value.endsWith("\n") && typeof this.composer.set_value === "function") {
			this.composer.set_value(value.slice(0, -1));
		}
		this.send(cx);
	}

	async send(cx) {
		let text = composerText(this.composer);
		if (!text || !text.trim()) return;
		const terminal = this.terminal || this.terminalForSession();
		this.error = "";
		this.notice = "";
		if (!terminal) {
			this.error = "geen terminal om naar te sturen";
			cx.notify();
			return;
		}
		const reply = this.reply;
		text = outgoingText(quoteReply(reply, text));
		const id = `sent-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
		const entry = { id, text, status: "sending", timestamp: new Date().toISOString() };
		this.outbox = [...this.outbox, entry];
		this.items = withOutbox(this.items.filter((item) => item.type !== "group" || item.status !== "sending"), this.outbox);
		this.reply = null;
		if (typeof this.composer.set_value === "function") this.composer.set_value("");
		this.sentAt = Date.now();
		this.typing = true;
		cx.notify();
		try {
			const said = await hc(["send", terminal, text]);
			if (said && typeof said === "object" && said.code !== undefined && said.code !== 0) {
				throw new Error(String(said.stderr || said.stdout || `hc send exited ${said.code}`).trim().split("\n")[0]);
			}
			if (said && typeof said === "object" && said.ok === false) throw new Error("hc send was refused");
			this.outbox = markOutboxSent(this.outbox, id);
			this.terminal = terminal;
		} catch (e) {
			this.outbox = this.outbox.filter((item) => item.id !== id);
			this.sentAt = 0;
			this.typing = false;
			this.error = `verzenden mislukt: ${e?.message ?? e}`;
		}
		cx.notify();
		cx.timer.after(250, (cx) => this.refresh(cx, true));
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

	agentWorking() {
		const id = this.terminal;
		if (!id) return false;
		const works = (item) => {
			const raw = item?.status ?? item?.state ?? item?.activity ?? item?.phase ?? "";
			return /^(working|busy|running|thinking|generating)$/i.test(String(raw).trim());
		};
		for (const item of [...(Array.isArray(this.ctx.agents) ? this.ctx.agents : []), ...(Array.isArray(this.ctx.terminals) ? this.ctx.terminals : [])]) {
			const tid = String(item?.terminal ?? item?.address ?? item?.id ?? "").trim();
			if (tid === id && works(item)) return true;
		}
		return false;
	}

	typingVisible() {
		return typingIndicator(this.messages, {
			sentAt: this.sentAt,
			working: this.agentWorking(),
			loaded: this.lastText !== null && !this.error,
		});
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
		const overlegRecord = this.todoRecord();
		const record = overlegRecord ?? spaceForFolder(this.ctx.records, this.meta.cwd || this.folderForSession());
		const slug = todoSpaceSlug(record);
		const limits = parseContextSettings(this.contextGlobal, slug && this.contextSpaces ? this.contextSpaces[slug] : null);
		const role = overlegRecord ? "overleg" : "boss";
		const usage = Number.isFinite(this.meta?.usage) ? this.meta.usage : 0;
		const base = footerLine({ model, thinking, containment: this.containment() });
		return [base, usageLine({ usage, limit: tokenLimitFor(limits, role) }), limitsLine(limits)].filter(Boolean).join(" · ");
	}

	async copyText(text, cx) {
		const ok = await writeClipboard(text, cx);
		this.notice = ok ? "gekopieerd" : "";
		this.error = ok ? "" : "kopiëren naar klembord mislukt";
		cx.notify();
		if (ok) {
			cx.timer.after(1500, (cx) => {
				if (this.notice === "gekopieerd") {
					this.notice = "";
					cx.notify();
				}
			});
		}
	}

	bubbleButton(id, label, on, t) {
		return div()
			.id(id)
			.px(5)
			.py(1)
			.rounded(5)
			.text_size(10)
			.text_color(t.muted)
			.cursor_pointer()
			.hover((s) => s.bg(t.hover).text_color(t.foreground))
			.on_click(on)
			.child(label);
	}

	itemView(item, t, cx, at) {
		if (item.type === "unread") {
			return h_flex()
				.id(`chat-unread-${at}`)
				.w_full()
				.items_center()
				.gap(6)
				.py(6)
				.child(div().flex_1().h(1).bg(t.border))
				.child(div().px(8).py(2).rounded(7).bg(t.selected).text_size(10.5).text_color(t.foreground).child(item.label))
				.child(div().flex_1().h(1).bg(t.border));
		}
		if (item.type === "date") {
			return h_flex()
				.id(`chat-date-${item.key}`)
				.w_full()
				.justify_center()
				.py(6)
				.child(div().px(9).py(2).rounded(7).bg(t.raised).text_size(10).text_color(t.dim).child(item.label));
		}
		const own = item.side === "right";
		const worker = item.kind === "worker" ? item.color : null;
		const bubbleColor = own ? "#1e3a5f" : worker ? worker.bg : t.raised;
		const bubbleBorder = own ? "#2d527c" : worker ? worker.border : t.border;
		const labelColor = worker ? worker.label : t.muted;
		const labelRow = own
			? h_flex()
					.w_full()
					.gap(6)
					.items_center()
					.child(div().flex_1())
					.when(Boolean(item.status), (el) =>
						el
							.child(div().text_size(10).text_color(item.status === "read" ? t.done : t.muted).child(deliveryMarker(item.status)))
							.child(div().text_size(10).text_color(t.dim).child(item.status === "sending" ? "aan het verzenden" : item.status === "queued" ? "afgeleverd" : "gelezen")),
					)
					.child(div().text_size(10.5).text_color(t.muted).child(item.label))
					.when(Boolean(item.time), (el) => el.child(div().text_size(10).text_color(t.dim).child(item.time)))
			: h_flex()
					.w_full()
					.gap(6)
					.items_center()
					.when(Boolean(worker), (el) => el.child(div().w(7).h(7).flex_none().rounded(4).bg(worker.dot)))
					.child(div().text_size(10.5).text_color(labelColor).child(item.label))
					.when(Boolean(item.time), (el) => el.child(div().text_size(10).text_color(t.dim).child(item.time)))
					.child(div().flex_1());
		const inset = bubbleInset(item.side);
		const bubbles = item.messages.map((message, i) => {
			// Text is selected and copied with a drag; replying is its own action below, so a
			// drag never turns into a quote by accident.
			let textView = TextView.markdown(`chat-text-${at}-${i}`, chatMarkdown(message.text))
				.selectable(true)
				.on_selection_change((selection, cx) => {
					const selected = selection?.text ?? "";
					this.selection = selected;
					this.selRange = selection?.range
						? { at, i, start: selection.range.start, end: selection.range.end }
						: null;
					if (selected) this.copyText(selected, cx);
					cx.notify();
				})
				.on_key_down((e, cx) => {
					if (!isCopyChord(e)) return;
					const selected = this.selection || "";
					if (!selected) return;
					cx.stop_propagation();
					this.copyText(selected, cx);
				});
			if (this.selRange && this.selRange.at === at && this.selRange.i === i) {
				textView = textView.highlight_range(this.selRange.start, this.selRange.end, SELECTION_COLOR);
			}
			const bubble = div()
				.id(`chat-bubble-${at}-${i}`)
				.w_full()
				.min_w(0)
				.px(12)
				.py(8)
				.rounded(11)
				.bg(bubbleColor)
				.border_1()
				.border_color(bubbleBorder)
				.text_size(12.5)
				.text_color(t.foreground)
				.child(textView);
			const actions = h_flex()
				.id(`chat-actions-${at}-${i}`)
				.w_full()
				.gap(4)
				.items_center()
				.when(own, (el) => el.child(div().flex_1()))
				.child(
					this.bubbleButton(
						`chat-copy-${at}-${i}`,
						"Kopieer",
						(_e, cx) => this.copyText(copyMessageText(message), cx),
						t,
					),
				)
				.child(
					this.bubbleButton(
						`chat-reply-${at}-${i}`,
						"Antwoord",
						(_e, cx) => {
							this.reply = { label: item.label, text: message.text };
							cx.notify();
						},
						t,
					),
				);
			return v_flex()
				.id(`chat-message-${at}-${i}`)
				.w_full()
				.gap(2)
				.pl(inset.left).pr(inset.right)
				.child(bubble)
				.child(actions);
		});
		return v_flex().id(`chat-group-${at}`).w_full().gap(3).py(4).child(labelRow).children(bubbles);
	}

	/** Read the todo list from bin/todo's JSON; a failed call keeps the last list. */
	async loadTodos() {
		return loadTodosInto(this);
	}

	/** The space record this chat is the Overleg chat of, or null for a Boss chat. */
	todoRecord() {
		return todoSpaceForChat({
			terminal: this.terminal,
			session: this.session,
			paneId: this.paneId,
			panes: this.ctx.panes,
			spaces: this.ctx.spaces,
			records: this.ctx.records,
			resumes: this.ctx.resumes,
		});
	}

	/** The open todos of this chat's Overleg space, high priority first. */
	todosHere() {
		const slug = todoSpaceSlug(this.todoRecord());
		return slug ? todosForSpace(this.todos, slug) : [];
	}

	/** Mark one todo done through bin/todo, then refresh the list from its JSON. */
	doneTodo(todo, cx) {
		const run = async (cx) => {
			this._cx = cx;
			const said = await todoExec(["done", String(todo?.space ?? ""), String(todo?.id ?? ""), "--json"]);
			if (!said || said.code !== 0) {
				const reason = String(said?.stderr || said?.stdout || "bin/todo niet bereikbaar").trim().split("\n")[0];
				this.todoError = `afvinken mislukt: ${reason}`;
				this.error = this.todoError;
				this.notify(cx);
				return;
			}
			const marked = todoRowsFromJson(said.stdout)[0];
			if (marked) {
				this.todos = this.todos.map((row) =>
					row.id === marked.id && row.space === marked.space ? { ...row, status: "done" } : row,
				);
			}
			this.todoError = "";
			await this.loadTodos();
			this.notify(cx);
		};
		if (cx && typeof cx.spawn === "function") cx.spawn(async (acx) => run(acx));
		else void run(cx);
	}

	/** Open a todo source target (URL/path); a key is named in the notice. */
	openTodoSource(todo, cx) {
		const source = String(todo?.source ?? "").trim();
		const target = todoSourceTarget(source, home());
		if (!target) return;
		const open = async (cx) => {
			this._cx = cx;
			if (target.kind === "key") {
				this.notice = `bron: ${source}`;
				this.todoError = "";
			} else {
				const said = await exec("xdg-open", [target.target], { timeout: 5000 }).catch(() => null);
				if (!said || (typeof said.code === "number" && said.code !== 0)) {
					this.todoError = `bron openen mislukt: ${source}`;
				} else {
					this.todoError = "";
				}
			}
			this.notify(cx);
		};
		if (cx && typeof cx.spawn === "function") cx.spawn(async (acx) => open(acx));
		else void open(cx);
	}

	/** The compact Jouw taken (N) panel: title, why, priority, source link and Klaar per item. */
	todoPanel(t, cx, rows) {
		const items = rows.map((todo, index) => {
			const priorityColor = todo.priority === "high" ? t.blocked : todo.priority === "low" ? t.dim : t.muted;
			return v_flex()
				.id(`chat-todo-${index}`)
				.w_full()
				.gap(1)
				.px(10)
				.py(4)
				.rounded(8)
				.bg(t.raised)
				.child(
					h_flex()
						.w_full()
						.items_center()
						.gap(6)
						.child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.foreground).child(todo.text))
						.child(
							div()
								.id(`chat-todo-priority-${index}`)
								.px(5)
								.py(1)
								.rounded(8)
								.bg(t.selected)
								.text_size(9.5)
								.text_color(priorityColor)
								.child(todo.priority),
						)
						.child(
							div()
								.id(`chat-todo-done-${index}`)
								.px(5)
								.py(1)
								.rounded(5)
								.text_size(10)
								.text_color(t.muted)
								.cursor_pointer()
								.hover((s) => s.bg(t.hover).text_color(t.foreground))
								.on_click((_e, cx) => this.doneTodo(todo, cx))
								.child("Klaar"),
						),
					)
				.when(Boolean(todo.why), (el) => el.child(div().text_size(10.5).text_color(t.muted).child(todo.why)))
				.when(Boolean(todo.source), (el) =>
					el.child(
						div()
							.id(`chat-todo-source-${index}`)
							.text_size(10)
							.text_color(t.accent)
							.cursor_pointer()
							.hover((s) => s.text_color(t.foreground))
							.on_click((_e, cx) => this.openTodoSource(todo, cx))
							.child(`bron: ${todo.source}`),
					),
				);
		});
		return v_flex()
			.id("chat-todo-panel")
			.w_full()
			.gap(3)
			.px(12)
			.py(6)
			.border_t_1()
			.border_color(t.border)
			.child(
				h_flex()
					.w_full()
					.items_center()
					.gap(6)
					.child(div().id("chat-todo-title").text_size(11).font_semibold().text_color(t.accent).child(`Jouw taken (${rows.length})`))
					.child(div().flex_1())
					.when(Boolean(this.todoError), (el) =>
						el.child(div().id("chat-todo-error").text_size(10).text_color(t.blocked).child(this.todoError)),
					),
			)
			.child(v_flex().id("chat-todo-list").w_full().gap(3).max_h(180).overflow_y_scrollbar().children(items));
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
		const todoRows = this.todosHere();
		return v_flex()
			.id("chat-root")
			.size_full()
			.min_h(0)
			.bg("#000000")
			.text_size(12.5)
			.text_color(t.foreground)
			.track_focus(this.handle)
			.on_key_down((e, cx) => this.key(e, cx))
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
						.children(this.items.map((item, at) => this.itemView(item, t, cx, at)))
						.when(this.typingVisible(), (e) =>
							e.child(
								h_flex()
									.id("chat-typing")
									.w_full()
									.pl(8)
									.pr(40)
									.py(4)
									.child(
										h_flex()
											.gap(6)
											.items_center()
											.px(12)
											.py(8)
											.rounded(11)
											.bg(t.raised)
											.border_1()
											.border_color(t.border)
											.child(div().w(7).h(7).flex_none().rounded(4).bg(t.muted))
											.child(div().text_size(11.5).text_color(t.muted).child("aan het typen…")),
									),
							),
						),
				),
			)
			.when(todoRows.length > 0, (el) => el.child(this.todoPanel(t, cx, todoRows)))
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
					.bg("#101010")
					.when(Boolean(this.reply), (el) =>
						el.child(
							h_flex()
								.id("chat-reply-bar")
								.w_full()
								.gap(8)
								.items_center()
								.px(10)
								.py(5)
								.rounded(8)
								.bg(t.raised)
								.child(div().text_size(10.5).text_color(t.muted).child(`Antwoord aan ${this.reply?.label ?? ""}: "${replySnippet(this.reply?.text ?? "")}"`))
								.child(div().flex_1())
								.child(
									div()
										.id("chat-reply-cancel")
										.text_size(10.5)
										.text_color(t.muted)
										.cursor_pointer()
										.hover((s) => s.text_color(t.foreground))
										.on_click((_e, cx) => {
											this.reply = null;
											cx.notify();
										})
										.child("Annuleren"),
								),
						),
					)
					.child(
						div()
							.w_full()
							.rounded(14)
							.overflow_hidden()
							.child(
								Textarea.new(this.composer)
									.id("chat-composer")
									.w_full()
									.border_1()
									.border_color(t.input)
									.bg("#1c1c1c")
									.rounded(14)
									.px(12)
									.py(8)
									.text_size(12.5)
									.text_color(t.foreground),
							),
					)
					.child(div().text_size(10.5).text_color(t.dim).child(this.footer())),
			);
	}
}
