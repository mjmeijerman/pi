/**
 * chats — the left-bottom sidebar panel: one flat row per space, its Boss chat.
 *
 * Title "Chats"; rows are the space names in the Spaces list's order, with no grouping
 * headers and no second column. Clicking a row selects the space and activates that space's
 * Overleg chat: the Chat mod tab for the Overleg terminal when one is open, otherwise a new chat
 * tab (`tab.new`, mod chat, props {"terminal": <overleg terminal>}, focused), else the Overleg
 * tab and, for a record from the single-tab past, the Boss terminal and tab. The list reads herdr's live `spaces()` and `panes()` on a short timer, and
 * the space records in `~/.pi/state/spaces` for the Boss tab and terminal. Each row shows the
 * number of workers (agents/terminals with a working status) busy in that space, wrapped in a
 * running spinner while it is at least 1 and nothing at 0, and a badge with the unread
 * message count from the Boss chat session since the row was last opened. The unread truth is
 * the sidebar's own seen count in `~/.pi/state/chats-seen.json` (keyed by Boss terminal id):
 * the chat mod advances `lastReadCount` in `~/.pi/state/chat-read.json` on every poll of any
 * open chat, even a hidden tab, so that number alone can never raise a badge. Messages are
 * counted from the same user/assistant text lines the chat mod renders. A fresh or truncated
 * session is baselined by one bounded host exec (node/python reading the file once, at most two
 * per tick) so a huge session has its count and badge on the first poll, with a bounded-chunk
 * fallback across refreshes (never the whole session in one tick). Per-row scan progress
 * (offset, count, pending, baseline) is saved in `~/.pi/state/chats-scan.json` and reloaded on
 * start, so a restart or mod reload resumes instead of rescanning. A count is only trusted once
 * the file's history at discovery has been consumed: an unknown count never writes a zero
 * read/seen state. Seen
 * counts are never updated on a timer while a chat is not opened — only on first sight, on an
 * explicit click, or while a chat is being viewed (active space or visible chat tab). Opening a
 * row clears its badge at once, sets `unreadFrom` only when messages were actually unread
 * (else null) and moves `lastReadCount` to the current count. A separate "Nieuw" section
 * above the Chats list shows only the spaces with unread messages, each with its badge;
 * clicking a row there opens that chat and clears its badge at once, and the section
 * disappears when nothing is unread. A row whose agent or terminal reports an error status
 * (herdr/hc status error, blocked, failed) carries a red "error" badge, live.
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
	BASELINE_MARK,
	BASELINE_SH,
	SCAN_VERSION,
	SEEN_VERSION,
	SPINNER_FRAMES,
	applyScanChunk,
	boundedChunk,
	bossSessionPath,
	bossTerminal,
	chatRows,
	chatSessionPath,
	chatTerminal,
	chatViewed,
	clickPlan,
	dirnameOf,
	dropStaleReads,
	migrateSeenFile,
	newScan,
	newestSessionName,
	nextScanLimit,
	overlegTerminal,
	openReadPlan,
	parseBaselineOutput,
	parseChatRead,
	parseChatSeen,
	parseScanFile,
	parseSeenFile,
	resumeEntryFile,
	resumeSessionPath,
	scanFromBaseline,
	seenCountOf,
	serializeScanFile,
	serializeSeenFile,
	sessionsDirFor,
	spaceErrored,
	spaceWorking,
	spaceWorkingCount,
	spinnerFrame,
	syncSeen,
	todoGroups,
	todoOpenCount,
	todoOwnerRow,
	todoRowsFromJson,
	todoSourceTarget,
	unreadCount,
	unreadRows,
	utf8Length,
	withInitialRead,
} from "./chats.mjs";

const REFRESH_MS = 1500;
const SPIN_MS = 120;
// Counting a session never reads or parses more than a bounded chunk at a time: the app
// interrupts a task that runs too long ("interrupted" on a promise continuation), so a big
// Boss session is scanned in slices across refreshes and the progress is saved each slice.
const CHUNK_BYTES = 64 * 1024;
// Keep each tick small: parsing too much JSON synchronously, or walking every space's
// session on one tick, blocks the UI and floods the host with exec tasks. Work is capped
// per tick and continues on the next refresh; counts carried over stay visible meanwhile.
const REFRESH_BYTE_BUDGET = 256 * 1024;
const MAX_SCAN_SPACES = 4;
// A fresh or truncated session gets one bounded host exec (node/python reading the file once)
// for its baseline, so a 47 MB session is counted on the first poll instead of hours of ticks.
// At most two such execs per tick keep the UI responsive; the chunked scan stays as fallback.
const MAX_BASELINES_PER_TICK = 2;
const BASELINE_TIMEOUT_MS = 20000;
const RECORDS_EVERY = 8;
const SPACES_DIR = `${home()}/.pi/state/spaces`;
const READ_FILE = `${home()}/.pi/state/chat-read.json`;
// Per-row scan progress (offset, count, pending, baseline) so a restart or mod reload resumes
// where it stopped instead of rescanning a large session from byte 1.
const SCAN_FILE = `${home()}/.pi/state/chats-scan.json`;
// The sidebar's own seen count per Boss terminal. Kept apart from chat-read.json because the
// chat mod advances lastReadCount on every poll of any open chat, even a hidden tab.
const SEEN_FILE = `${home()}/.pi/state/chats-seen.json`;
// The todo UI only reads `bin/todo list --all --json` and closes one through `bin/todo done`.
// It never writes todos.jsonl itself, so the state layer stays the one writer.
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
		this.scanRaw = null;
		this.scanWrites = 0;
		this.scanPending = false;
		this.scanLoaded = false;
		this.scanDirty = false;
		this.watchedDirs = new Set();
		this.unwatchers = [];
		this.activeSeen = new Set();
		this.activeInit = false;
		this.scanCursor = 0;
		this.recordsTick = 0;
		this.readsPending = false;
		this.seenPending = false;
		this.refreshing = false;
		this.refreshQueued = false;
		this.migratedSeen = false;
		this._cx = null;
		this._later = null;
		this.error = "";
		this.view = "chats";
		this.todos = [];
		this.todoLoaded = false;
		this.todoError = "";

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
		if (this.refreshing) {
			this.refreshQueued = true;
			return;
		}
		this.refreshing = true;
		cx.spawn(async (cx) => {
			this._cx = cx;
			try {
				await this.load(cx);
			} catch (e) {
				this.error = String(e?.message ?? e).trim().split("\n")[0];
			} finally {
				this.refreshing = false;
				const again = this.refreshQueued;
				this.refreshQueued = false;
				if (again) this.refresh(cx);
			}
			cx.notify();
		});
	}

	async load(cx) {
		this.spaces = await callList(spaces);
		this.panes = await callList(panes);
		this.agents = await callList(agents);
		this.terminals = await callList(terminals);
		if (this.records.length === 0 || !(this.recordsTick > 0)) {
			this.records = await this.loadRecords();
			this.recordsTick = RECORDS_EVERY - 1;
		} else {
			this.recordsTick--;
		}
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
		let seenDirty = false;
		let readsDirty = false;
		if (this.seenWrites === 0) {
			let seenRaw = null;
			try {
				seenRaw = await readTextFile(SEEN_FILE);
			} catch {
				seenRaw = null;
			}
			const doc = parseSeenFile(seenRaw ?? "");
			this.seen = doc.seen;
			this.seenRaw = seenRaw ?? null;
			if (!this.migratedSeen) {
				this.migratedSeen = true;
				const migrated = migrateSeenFile(doc.seen, doc.version);
				this.seen = migrated.seen;
				if (migrated.changed) seenDirty = true;
				if (doc.version !== SEEN_VERSION) {
					const healed = dropStaleReads(this.reads);
					if (healed.changed) {
						this.reads = healed.reads;
						readsDirty = true;
					}
				}
			}
		}
		if (!this.scanLoaded && this.scanWrites === 0) {
			let scanRaw = null;
			try {
				scanRaw = await readTextFile(SCAN_FILE);
			} catch {
				scanRaw = null;
			}
			this.scanRaw = scanRaw ?? null;
			this.scanLoaded = true;
			const doc = parseScanFile(scanRaw ?? "");
			if (doc.version === SCAN_VERSION) {
				for (const [id, state] of Object.entries(doc.states)) {
					if (!this.sessionStates[id]) this.sessionStates[id] = state;
				}
			}
		}
		this.counts = await this.loadCounts();
		if (this.scanDirty) {
			this.scanDirty = false;
			this.persistScan(cx);
		}
		const rows = chatRows(this.spaces, this.records);
		let initialChanged = readsDirty;
		let seenChanged = seenDirty;
		for (const row of rows) {
			const key = this.readKey(row);
			const total = this.counts[row.id];
			// An unknown count (huge session still being scanned, or no session file yet)
			// must never seed a zero seen/read state: that turns a whole history unread.
			if (typeof total !== "number") continue;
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
		if (initialChanged && this.readWrites === 0) this.persistReads(cx);
		if (seenChanged && this.seenWrites === 0) this.persistSeen(cx);
		// A chat being viewed right now (its space is active, or its chat tab is the visible
		// one) is read on every poll: new messages never raise a badge or enter Nieuw while the
		// person is looking at the chat. A transient empty spaces()/panes() answer has no rows
		// and therefore resets nothing.
		if (rows.length > 0) {
			const viewed = new Set(rows.filter((row) => chatViewed(row.space, this.panes)).map((row) => row.id));
			for (const row of rows) {
				if (viewed.has(row.id)) this.markRead(row, cx);
			}
			this.activeSeen = viewed;
		}
		if (this.view === "todos") await this.loadTodos();
	}

	/** Read the global todo list from bin/todo's JSON; a failed call keeps the last list. */
	async loadTodos() {
		const said = await todoExec(["list", "--all", "--json"]);
		if (!said || said.code !== 0) return false;
		this.todos = todoRowsFromJson(said.stdout);
		this.todoLoaded = true;
		this.todoError = "";
		return true;
	}

	/** Switch between the Chats list and the global Mijn taken view. */
	showView(view, cx) {
		this.view = view === "todos" ? "todos" : "chats";
		if (this.view === "todos") {
			const load = async (acx) => {
				await this.loadTodos();
				acx?.notify?.();
			};
			if (cx && typeof cx.spawn === "function") cx.spawn(async (acx) => load(acx));
			else void load(cx);
		}
		cx?.notify?.();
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
				cx?.notify?.();
				return;
			}
			const marked = todoRowsFromJson(said.stdout)[0];
			if (marked) {
				this.todos = this.todos.map((row) =>
					row.id === marked.id && row.space === marked.space ? { ...row, status: "done" } : row,
				);
			}
			await this.loadTodos();
			cx?.notify?.();
		};
		if (cx && typeof cx.spawn === "function") cx.spawn(async (acx) => run(acx));
		else void run(cx);
	}

	/** Jump to the space that owns a todo: select it and its Overleg chat tab. */
	jumpTodo(todo, cx) {
		const row = todoOwnerRow(chatRows(this.spaces, this.records), todo?.space);
		if (!row) {
			this.error = `geen live space voor ${todo?.space || "?"}`;
			cx?.notify?.();
			return;
		}
		try {
			for (const command of clickPlan({ space: row.space, record: row.record, panes: this.panes })) {
				run(command.name, command.args);
			}
			this.error = "";
		} catch (e) {
			this.error = String(e?.message ?? e).trim().split("\n")[0];
		}
		cx?.notify?.();
	}

	/** Open a todo's source target (URL/path); a key only names its space, already selected. */
	openTodoSource(todo, cx) {
		const source = String(todo?.source ?? "").trim();
		const target = todoSourceTarget(source, home());
		if (!target) return;
		const open = async (cx) => {
			this._cx = cx;
			if (target.kind !== "key") {
				const said = await exec("xdg-open", [target.target], { timeout: 5000 }).catch(() => null);
				if (!said || (typeof said.code === "number" && said.code !== 0)) {
					this.todoError = `bron openen mislukt: ${source}`;
				}
			}
			this.jumpTodo(todo, cx);
			cx?.notify?.();
		};
		if (cx && typeof cx.spawn === "function") cx.spawn(async (acx) => open(acx));
		else void open(cx);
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

	/** Read at most `limit` bytes from a 1-based byte offset: never the whole big file. */
	async readChunk(file, offset, limit) {
		const size = Math.max(1, Math.floor(Number(limit) || 1));
		const said = await exec(
			"sh",
			["-c", 'tail -c +"$1" "$2" | head -c "$3"', "sh", String(offset), file, String(size)],
			{ timeout: 10000 },
		).catch(() => null);
		if (!said || said.code !== 0) return undefined;
		return typeof said.stdout === "string" ? said.stdout : "";
	}

	/** The Boss chat's session file for a row: the record's argv, the Boss terminal's herdr-resume
	 * session_path (the same source the chat mod uses), else the newest session in the folder. */
	async sessionFile(row) {
		const fromRecord = chatSessionPath(row.record, row.space);
		if (fromRecord) return fromRecord;
		const terminal = chatTerminal(row.record, this.panes, row.space);
		const resumeFile = resumeEntryFile(home(), terminal);
		if (resumeFile) {
			const fromResume = resumeSessionPath(await readJson(resumeFile));
			if (fromResume) return fromResume;
		}
		const folder = String(row.record?.project ?? row.space?.folder ?? "").trim();
		const dir = sessionsDirFor(home(), folder);
		if (!dir) return "";
		const name = newestSessionName(await listDir(dir));
		return name ? `${dir}/${name}` : "";
	}

	/**
	 * Message count per space, reading only bounded chunks of bytes appended since the last
	 * refresh. Progress is stored after every chunk, so an interrupted task loses at most one
	 * chunk; a count is only reported once the file's discovery prefix has been fully scanned
	 * (its baseline), and new messages past that prefix raise the badge from there.
	 */
	/** One bounded host exec counting the whole file, or null when no runtime could run it. */
	async fastBaseline(file) {
		const said = await exec("sh", ["-c", BASELINE_SH, BASELINE_MARK, file], { timeout: BASELINE_TIMEOUT_MS }).catch(() => null);
		if (!said || said.code !== 0) return null;
		const parsed = parseBaselineOutput(said.stdout);
		if (!parsed) return null;
		return scanFromBaseline(file, parsed);
	}

	/** Persist per-row scan progress, merging over another writer when one won the race. */
	persistScan(cx) {
		if (this.scanWrites > 0) {
			this.scanPending = true;
			return;
		}
		this._cx = cx ?? this._cx;
		const text = serializeScanFile(this.sessionStates);
		const expected = this.scanRaw ?? null;
		this.scanRaw = text;
		this.scanWrites++;
		const commit = async () => {
			try {
				const written = await writeTextFile(SCAN_FILE, text, expected).then(() => true).catch(() => false);
				if (!written) {
					let current = null;
					try {
						current = await readTextFile(SCAN_FILE);
					} catch {
						current = null;
					}
					const merged = { ...parseScanFile(current ?? "").states, ...this.sessionStates };
					const next = serializeScanFile(merged);
					this.scanRaw = next;
					await writeTextFile(SCAN_FILE, next, current ?? null).catch(() => null);
				}
			} catch {
				// A failed write stays unsaved; the next poll retries from the in-memory state.
			} finally {
				this.scanWrites--;
				if (this.scanWrites === 0 && this.scanPending) {
					this.scanPending = false;
					this.persistScan(this._cx);
				}
			}
		};
		if (cx && typeof cx.spawn === "function") cx.spawn(async () => commit());
		else void commit();
	}

	/**
	 * Message count per space. A saved scan state (from `chats-scan.json`, reloaded on start)
	 * with its baseline done resumes at its byte offset. A fresh or truncated session, and any
	 * saved state that is still pre-baseline (legacy partial scan), gets one bounded host
	 * baseline exec when a tick still has a baseline slot; only when that exec fails does the
	 * scan fall back to bounded chunks, reading only bytes appended since the last refresh. A
	 * count is only reported once the file's discovery prefix has been consumed (its baseline),
	 * and new messages past that prefix raise the badge from there.
	 */
	async loadCounts() {
		const allRows = chatRows(this.spaces, this.records);
		const counts = {};
		for (const row of allRows) {
			if (typeof this.counts[row.id] === "number") counts[row.id] = this.counts[row.id];
		}
		const files = { ...this.sessionFiles };
		let budget = REFRESH_BYTE_BUDGET;
		let baselines = MAX_BASELINES_PER_TICK;
		const n = allRows.length;
		const start = n > 0 ? (this.scanCursor || 0) % n : 0;
		let visited = 0;
		for (let step = 0; step < n && visited < MAX_SCAN_SPACES && (budget > 0 || baselines > 0); step++) {
			const row = allRows[(start + step) % n];
			visited++;
			const file = await this.sessionFile(row);
			if (!file) continue;
			files[row.id] = file;
			const size = await this.fileSize(file);
			if (size === null) {
				const prior = this.sessionStates[row.id];
				if (prior && prior.file === file && prior.baselineDone) counts[row.id] = prior.count;
				continue;
			}
			let state = this.sessionStates[row.id];
			const fresh = !state || state.file !== file || size < state.offset - 1;
			if (fresh || !state.baselineDone) {
				// New file or truncated/replaced one: scan it again from the start. Any state that is
				// still pre-baseline (fresh, or an old partial scan left by an earlier version) is
				// upgraded in one host exec instead of resuming 64 KiB chunks for tens of minutes.
				if (fresh) {
					state = newScan(file, size);
					this.sessionStates[row.id] = state;
					this.scanDirty = true;
				}
				if (size > 0 && baselines > 0) {
					baselines--;
					const fast = await this.fastBaseline(file);
					if (fast) {
						this.sessionStates[row.id] = fast;
						this.scanDirty = true;
						counts[row.id] = fast.count;
						continue;
					}
				}
			}
			while (budget > 0) {
				state = this.sessionStates[row.id];
				const limit = nextScanLimit(state, size, budget, CHUNK_BYTES);
				if (limit <= 0) break;
				const raw = await this.readChunk(file, state.offset, limit);
				if (raw === undefined || raw.length === 0) break;
				const atEof = state.offset - 1 + utf8Length(raw) >= size;
				const chunk = boundedChunk(raw, atEof);
				if (!chunk) break;
				const advanced = applyScanChunk(state, chunk);
				this.sessionStates[row.id] = advanced.state;
				this.scanDirty = true;
				budget -= Math.min(limit, utf8Length(raw));
			}
			const done = this.sessionStates[row.id];
			if (!done.baselineDone && done.offset - 1 >= done.target) {
				done.baselineDone = true;
				done.baseline = done.count;
				this.scanDirty = true;
			}
			if (done.baselineDone) counts[row.id] = done.count;
		}
		if (n > 0) {
			// Drop scan states for rows that no longer exist, so the file stays bounded.
			const live = new Set(allRows.map((row) => row.id));
			let pruned = false;
			for (const id of Object.keys(this.sessionStates)) {
				if (!live.has(id)) {
					delete this.sessionStates[id];
					pruned = true;
				}
			}
			if (pruned) this.scanDirty = true;
		}
		this.scanCursor = n > 0 ? (start + visited) % n : 0;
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
		this.markRead(row, cx, true);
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

	/** Persist read state without clobbering entries another view wrote meanwhile. */
	persistReads(cx) {
		if (this.readWrites > 0) {
			this.readsPending = true;
			return;
		}
		this._cx = cx ?? this._cx;
		const text = JSON.stringify(this.reads, null, 2);
		const expected = this.readsRaw ?? null;
		this.readsRaw = text;
		this.readWrites++;
		const commit = async () => {
			try {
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
			} catch {
				// A failed write stays unsaved; the next poll retries from the in-memory state.
			} finally {
				this.readWrites--;
				if (this.readWrites === 0 && this.readsPending) {
					this.readsPending = false;
					this.persistReads(this._cx);
				}
			}
		};
		if (cx && typeof cx.spawn === "function") cx.spawn(async () => commit());
		else void commit();
	}

	/** The shared read state key of a row: its Boss terminal id. */
	readKey(row) {
		return overlegTerminal(row.record, this.panes, row.space) || bossTerminal(row.record, this.panes, row.space) || row.id;
	}

	/** The unread count of a row from the sidebar's own seen count; unknown count is 0. */
	unreadFor(row) {
		const total = this.counts[row.id];
		if (typeof total !== "number") return 0;
		return unreadCount(total, seenCountOf(this.seen, this.readKey(row)));
	}

	/** Persist the sidebar's seen counts, merging over another writer when one won the race. */
	persistSeen(cx) {
		if (this.seenWrites > 0) {
			this.seenPending = true;
			return;
		}
		this._cx = cx ?? this._cx;
		const text = serializeSeenFile(this.seen);
		const expected = this.seenRaw ?? null;
		this.seenRaw = text;
		this.seenWrites++;
		const commit = async () => {
			try {
				const written = await writeTextFile(SEEN_FILE, text, expected).then(() => true).catch(() => false);
				if (!written) {
					let current = null;
					try {
						current = await readTextFile(SEEN_FILE);
					} catch {
						current = null;
					}
					const merged = { ...parseChatSeen(current ?? ""), ...this.seen };
					const next = serializeSeenFile(merged);
					this.seen = merged;
					this.seenRaw = next;
					await writeTextFile(SEEN_FILE, next, current ?? null).catch(() => null);
				}
			} catch {
				// A failed write stays unsaved; the next poll retries from the in-memory state.
			} finally {
				this.seenWrites--;
				if (this.seenWrites === 0 && this.seenPending) {
					this.seenPending = false;
					this.persistSeen(this._cx);
				}
			}
		};
		if (cx && typeof cx.spawn === "function") cx.spawn(async () => commit());
		else void commit();
	}

	/**
	 * Mark a chat read. An explicit click always writes (badge 0 at once, unreadFrom only when
	 * messages were genuinely unread, else null). Becoming the active space writes only when the
	 * count really grew past what was seen, so the marker an open just set is never cleared and
	 * a timer never rewrites lastReadCount for a chat nobody opened.
	 */
	markRead(row, cx, explicit = false) {
		const total = this.counts[row.id];
		if (typeof total !== "number") return;
		const key = this.readKey(row);
		const seenBefore = seenCountOf(this.seen, key);
		const known = Object.prototype.hasOwnProperty.call(this.seen, key);
		if (!explicit && known && total <= seenBefore) return;
		const plan = openReadPlan(this.reads, this.seen, key, total);
		this.reads = plan.reads;
		this.seen = { ...this.seen, [key]: total };
		this.persistSeen(cx);
		this.persistReads(cx);
	}

	rowView(row, t, cx, at, zone = "row") {
		const workingCount = spaceWorkingCount(row.space, row.record, this.panes, this.agents, this.terminals);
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
			.when(workingCount > 0, (el) =>
				el.child(
					div()
						.id(`${prefix}-activity-${at}`)
						.flex_none()
						.text_size(12)
						.text_color(t.working)
						.child(
							`${spinnerFrame(this.spinTick)} ${workingCount} ${spinnerFrame((this.spinTick + 1) % SPINNER_FRAMES.length)}`,
						),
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

	/** The global Mijn taken view: every space's open todos, with counts and a jump to its space. */
	todoRowView(todo, index, t, cx) {
		const priorityColor = todo.priority === "high" ? t.blocked : todo.priority === "low" ? t.dim : t.muted;
		return v_flex()
			.id(`chats-todo-${index}`)
			.w_full()
			.gap(2)
			.px(8)
			.py(4)
			.rounded(6)
			.hover((s) => s.bg(t.hover))
			.child(
				h_flex()
					.w_full()
					.items_center()
					.gap(6)
					.cursor_pointer()
					.on_click((_e, cx) => this.jumpTodo(todo, cx))
					.child(div().flex_1().min_w(0).truncate().text_size(12).child(todo.text))
					.child(
						div()
							.id(`chats-todo-priority-${index}`)
							.px(5)
							.py(1)
							.rounded(8)
							.bg(t.raised)
							.text_size(9.5)
							.text_color(priorityColor)
							.child(todo.priority),
					)
					.child(
						div()
							.id(`chats-todo-done-${index}`)
							.px(5)
							.py(1)
							.rounded(5)
							.text_size(10)
							.text_color(t.muted)
							.cursor_pointer()
							.hover((s) => s.bg(t.selected).text_color(t.foreground))
							.on_click((_e, cx) => this.doneTodo(todo, cx))
							.child("Klaar"),
					),
			)
			.when(Boolean(todo.why), (el) => el.child(div().px(2).text_size(10.5).text_color(t.muted).child(todo.why)))
			.when(Boolean(todo.source), (el) =>
				el.child(
					div()
						.id(`chats-todo-source-${index}`)
						.px(2)
						.text_size(10)
						.text_color(t.accent)
						.cursor_pointer()
						.hover((s) => s.text_color(t.foreground))
						.on_click((_e, cx) => this.openTodoSource(todo, cx))
						.child(`bron: ${todo.source}`),
				),
			);
	}

	/** The global Mijn taken view: every space's open todos, with counts and a jump to its space. */
	todosView(t, cx) {
		const groups = todoGroups(this.todos);
		const total = todoOpenCount(this.todos);
		let at = 0;
		const groupViews = groups.map((group) => {
			const rows = group.todos.map((todo) => this.todoRowView(todo, at++, t, cx));
			return v_flex()
				.id(`chats-todo-group-${group.space}`)
				.w_full()
				.gap(2)
				.pb(4)
				.child(
					h_flex()
						.id(`chats-todo-space-${group.space}`)
						.w_full()
						.px(4)
						.py(3)
						.items_center()
						.gap(6)
						.cursor_pointer()
						.hover((s) => s.bg(t.hover))
						.on_click((_e, cx) => this.jumpTodo({ space: group.space }, cx))
						.child(div().flex_1().min_w(0).truncate().text_size(11.5).font_semibold().child(group.space))
						.child(div().text_size(10).text_color(t.muted).child(`${group.count}`)),
				)
				.children(rows);
		});
		return v_flex()
			.id("chats-todos-view")
			.flex_1()
			.min_h(0)
			.gap(4)
			.px(6)
			.pb(6)
			.overflow_y_scrollbar()
			.child(
				h_flex()
					.w_full()
					.px(4)
					.py(4)
					.items_center()
					.gap(6)
					.child(div().id("chats-todos-title").text_size(11).font_semibold().text_color(t.accent).child(`Mijn taken (${total})`)),
			)
			.when(Boolean(this.todoError), (el) => el.child(div().px(4).py(2).text_size(10.5).text_color(t.blocked).child(this.todoError)))
			.when(total === 0, (el) => el.child(div().px(4).py(4).text_size(11.5).text_color(t.dim).child("geen open taken")))
			.children(groupViews);
	}

	render(cx) {
		const t = theme();
		const rows = chatRows(this.spaces, this.records);
		const fresh = unreadRows(rows, (row) => this.unreadFor(row));
		return v_flex()
			.id("chats-root")
			.size_full()
			.min_h(0)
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
					.child(div().text_size(11).font_semibold().text_color(t.muted).child("Chats"))
					.child(div().flex_1())
					.child(
						div()
							.id("chats-view-toggle")
							.px(6)
							.py(2)
							.rounded(6)
							.text_size(10.5)
							.text_color(this.view === "todos" ? t.accent : t.muted)
							.cursor_pointer()
							.hover((s) => s.bg(t.hover).text_color(t.foreground))
							.on_click((_e, cx) => this.showView(this.view === "todos" ? "chats" : "todos", cx))
							.child(this.view === "todos" ? "Terug" : "Mijn taken"),
					),
			)
			.when(this.view === "todos", (el) => el.child(this.todosView(t, cx)))
			.when(fresh.length > 0 && this.view !== "todos", (el) =>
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
			.when(this.view !== "todos", (el) =>
				el.child(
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
				),
			)
			.when(Boolean(this.error), (el) => el.child(div().px(10).py(4).text_size(11).text_color(t.blocked).child(this.error)));
	}
}
