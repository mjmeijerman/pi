// chat.mjs — the pure reading of a pi session as a Signal-style chat.
//
// No herdr import, no gpui-* import and no filesystem read on purpose: this file turns a
// session JSONL, a message text and the app's lists into speakers, labels, groups and
// timestamps that `node --test` can pin without the app running.

/** The two props a chat tab can be opened with. Missing or non-string is empty, never a guess. */
export function parseProps(raw) {
	const p = raw && typeof raw === "object" ? raw : {};
	return {
		terminal: typeof p.terminal === "string" ? p.terminal.trim() : "",
		session: typeof p.session === "string" ? p.session.trim() : "",
	};
}

/** Text of a pi message: a string, or the text blocks of a content array. */
export function messageText(content) {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((part) => part && part.type === "text" && typeof part.text === "string")
		.map((part) => part.text)
		.join("");
}

/** `<hc from="t123">body</hc>`: the wrapper is stripped, the id is kept. */
export function parseHc(text) {
	const m = /^\s*<hc\b([^>]*)>([\s\S]*?)<\/hc>\s*$/.exec(String(text ?? ""));
	if (!m) return null;
	const source = /from\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(m[1]);
	const from = (source?.[1] ?? source?.[2] ?? "").trim();
	return { from, body: m[2].trim() };
}

/** `delegate: <slug> rest`: the slug is the worker, the rest stays the message. */
export function parseDelegate(text) {
	const m = /^\s*delegate:\s*([A-Za-z0-9_.-]+)\b([\s\S]*)$/.exec(String(text ?? ""));
	if (!m) return null;
	return { slug: m[1], body: m[0].trim() };
}

/** Which speaker wrote a user message: the person, or a relayed worker. */
export function classifyUserMessage(text) {
	const hc = parseHc(text);
	if (hc) return { kind: "worker", via: "hc", id: hc.from, key: `hc:${hc.from}`, side: "left", text: hc.body };
	const delegate = parseDelegate(text);
	if (delegate) {
		return { kind: "worker", via: "delegate", slug: delegate.slug, key: `delegate:${delegate.slug}`, side: "left", text: delegate.body };
	}
	return { kind: "own", key: "own", side: "right", text: String(text ?? "") };
}

/**
 * Row insets (left/right px) for one message bubble. Bubbles fill nearly the whole panel
 * width; only a small inset on the opposite side keeps own (right) and others (left) apart.
 */
export function bubbleInset(side) {
	if (side === "right") return { left: 40, right: 8 };
	return { left: 8, right: 40 };
}

/** The speaker of one extracted session message. Assistant is always the left-side boss. */
export function classifyMessage(message) {
	if (message?.role === "assistant") {
		return { kind: "assistant", key: "assistant", side: "left", text: String(message.text ?? "") };
	}
	return classifyUserMessage(message?.text);
}

/**
 * Lines of a pi session JSONL -> only the user and assistant text messages.
 * thinking, toolCall, toolResult, system, custom and compaction entries are skipped here.
 */
export function extractSessionMessages(jsonl) {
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
		const text = messageText(message.content);
		if (!text.trim()) continue;
		out.push({ role, text, timestamp: typeof entry.timestamp === "string" ? entry.timestamp : "" });
	}
	return out;
}

/** Session-level facts the footer needs, read from the JSONL's own change entries. */
export function parseSessionMeta(jsonl) {
	const meta = { cwd: "", model: "", thinking: "" };
	for (const line of String(jsonl ?? "").split(/\r?\n/)) {
		if (!line.trim()) continue;
		let entry;
		try {
			entry = JSON.parse(line);
		} catch {
			continue;
		}
		if (entry?.type === "session" && typeof entry.cwd === "string" && entry.cwd) meta.cwd = entry.cwd;
		else if (entry?.type === "model_change") {
			const provider = typeof entry.provider === "string" ? entry.provider : "";
			const id = typeof entry.modelId === "string" ? entry.modelId : "";
			if (id) meta.model = provider ? `${provider}/${id}` : id;
		} else if (entry?.type === "thinking_level_change" && typeof entry.thinkingLevel === "string") {
			meta.thinking = entry.thinkingLevel;
		}
	}
	return meta;
}

/** Defaults from `~/.pi/agent/settings.json`: model and thinking, empty when absent. */
export function settingsDefaults(settings) {
	const s = settings && typeof settings === "object" ? settings : {};
	return {
		model: typeof s.defaultModel === "string" ? s.defaultModel.trim() : "",
		thinking: typeof s.thinking === "string" ? s.thinking.trim() : typeof s.defaultThinking === "string" ? s.defaultThinking.trim() : "",
	};
}

/** The session folder name pi uses for a cwd. */
export function sessionDirName(cwd) {
	const text = String(cwd ?? "").trim();
	if (!text) return "";
	const body = text.replace(/^\/+/, "").replace(/\/+$/, "").replace(/[\\/]/g, "-");
	return `--${body}--`;
}

/** The directory part of a session file, without importing node:path. */
export function dirname(file) {
	const text = String(file ?? "");
	const at = Math.max(text.lastIndexOf("/"), text.lastIndexOf("\\"));
	return at > 0 ? text.slice(0, at) : "";
}

/** Newest `.jsonl` name from a directory listing; ISO timestamps sort lexicographically. */
export function newestSessionName(names) {
	let best = "";
	for (const raw of Array.isArray(names) ? names : []) {
		const name = clean(raw);
		if (!name.toLowerCase().endsWith(".jsonl")) continue;
		if (name > best) best = name;
	}
	return best;
}

/**
 * Resolve a wanted session path against the files actually in its directory: the exact name
 * wins, otherwise a single-character near miss (e.g. `1fd` vs `11d`) is corrected when it is
 * unique. Anything ambiguous answers empty rather than guessing the wrong session.
 */
export function matchSessionFile(wanted, names) {
	const want = String(wanted ?? "").trim();
	if (!want) return "";
	const dir = dirname(want);
	const base = dir ? want.slice(dir.length + 1) : want;
	const list = (Array.isArray(names) ? names : []).map(clean).filter((name) => name.toLowerCase().endsWith(".jsonl"));
	if (list.includes(base)) return dir ? `${dir}/${base}` : base;
	if (!base.toLowerCase().endsWith(".jsonl")) return "";
	const near = list.filter((name) => {
		if (name.length !== base.length) return false;
		let diff = 0;
		for (let i = 0; i < name.length; i++) {
			if (name[i] !== base[i] && ++diff > 1) return false;
		}
		return diff === 1;
	});
	if (near.length !== 1) return "";
	return dir ? `${dir}/${near[0]}` : near[0];
}

/** The newest pi session directory for a cwd, as a path. */
export function sessionsDirFor(home, cwd) {
	const slug = sessionDirName(cwd);
	return slug ? `${String(home ?? "").replace(/\/+$/, "")}/.pi/agent/sessions/${slug}` : "";
}

/** The space record whose project is `folder` or its nearest ancestor. */
export function spaceForFolder(records, folder) {
	const want = String(folder ?? "").trim().replace(/\/+$/, "");
	if (!want) return null;
	let best = null;
	let bestLength = -1;
	for (const record of Array.isArray(records) ? records : []) {
		const project = String(record?.project ?? "").trim().replace(/\/+$/, "");
		if (!project) continue;
		if (want !== project && !want.startsWith(`${project}/`)) continue;
		if (project.length > bestLength) {
			best = record;
			bestLength = project.length;
		}
	}
	return best;
}

const clean = (value) => (typeof value === "string" ? value.trim() : "");

function findTerminal(id, ctx) {
	if (!id) return null;
	const resumes = ctx.resumes && typeof ctx.resumes === "object" ? ctx.resumes : {};
	if (resumes[id]) return { resume: resumes[id] };
	for (const list of [ctx.agents, ctx.terminals]) {
		for (const item of Array.isArray(list) ? list : []) {
			const tid = clean(item?.terminal) || clean(item?.address) || clean(item?.id);
			if (tid === id) return { item };
		}
	}
	for (const space of Array.isArray(ctx.spaces) ? ctx.spaces : []) {
		for (const tab of Array.isArray(space?.tabs) ? space.tabs : []) {
			for (const term of Array.isArray(tab?.terminals) ? tab.terminals : []) {
				const tid = clean(term?.terminal) || clean(term?.address) || clean(term?.id);
				if (tid === id) return { space, tab, term };
			}
		}
	}
	return null;
}

/** The label of a relayed worker: `space / worker`, or the raw id/slug when unknown. */
export function resolveWorkerLabel(speaker, ctx = {}) {
	if (speaker?.via === "delegate") {
		const slug = clean(speaker.slug);
		const rec = ctx.delegations?.[slug];
		const space = clean(rec?.spaceName) || clean(rec?.space) || "";
		return space && slug ? `${space} / ${slug}` : slug;
	}
	const id = clean(speaker?.id);
	if (!id) return "";
	const found = findTerminal(id, ctx);
	if (found?.resume) {
		const where = clean(found.resume?.labels?.where);
		if (where) return where;
		const space = clean(found.resume?.spaceName) || clean(found.resume?.space);
		const worker = clean(found.resume?.labels?.worker) || clean(found.resume?.label) || id;
		return space ? `${space} / ${worker}` : worker;
	}
	if (found?.space) {
		const space = clean(found.space?.name) || clean(found.space?.id);
		const tab = found.tab ?? {};
		const term = found.term ?? {};
		const worker = clean(term?.label) || clean(term?.name) || clean(term?.title) || clean(tab?.name) || id;
		return space ? `${space} / ${worker}` : worker;
	}
	if (found?.item) {
		const item = found.item;
		const space = clean(item?.spaceName) || clean(item?.space?.name) || clean(item?.space);
		const worker = clean(item?.name) || clean(item?.label) || clean(item?.title) || id;
		return space ? `${space} / ${worker}` : worker;
	}
	return id;
}

/** The speaker label: own `Jij`, the space's boss on the left, or `space / worker`. */
export function resolveLabel(speaker, ctx = {}) {
	if (!speaker) return "";
	if (speaker.kind === "own") return "Jij";
	if (speaker.kind === "assistant") return clean(ctx.boss) || "assistant";
	return resolveWorkerLabel(speaker, ctx);
}

const WEEKDAYS = ["zondag", "maandag", "dinsdag", "woensdag", "donderdag", "vrijdag", "zaterdag"];
const MONTHS = ["januari", "februari", "maart", "april", "mei", "juni", "juli", "augustus", "september", "oktober", "november", "december"];

function validDate(iso) {
	const date = new Date(iso);
	return Number.isNaN(date.getTime()) ? null : date;
}

/** `HH:MM` in local time, or empty for a missing/invalid stamp. */
export function formatTime(iso) {
	const date = validDate(iso);
	if (!date) return "";
	return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

/** `YYYY-MM-DD` in local time, the identity of one day. */
export function dayKey(iso) {
	const date = validDate(iso);
	if (!date) return "";
	return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

/** `zondag 20 december 2026` for the date divider. */
export function formatDate(iso) {
	const date = validDate(iso);
	if (!date) return "";
	return `${WEEKDAYS[date.getDay()]} ${date.getDate()} ${MONTHS[date.getMonth()]} ${date.getFullYear()}`;
}

/**
 * Consecutive messages of the same speaker become one group: label and timestamp are carried
 * once per speaker change, the way Signal groups bubbles.
 */
export function groupMessages(messages, ctx = {}) {
	const groups = [];
	for (const message of Array.isArray(messages) ? messages : []) {
		const speaker = classifyMessage(message);
		const label = resolveLabel(speaker, ctx);
		const last = groups[groups.length - 1];
		if (last && last.speakerKey === speaker.key) {
			last.messages.push({ text: speaker.text, timestamp: message.timestamp });
			continue;
		}
		groups.push({
			type: "group",
			speakerKey: speaker.key,
			kind: speaker.kind,
			via: speaker.via ?? "",
			id: speaker.id ?? speaker.slug ?? "",
			label,
			side: speaker.side,
			timestamp: message.timestamp,
			time: formatTime(message.timestamp),
			messages: [{ text: speaker.text, timestamp: message.timestamp }],
		});
	}
	return groups;
}

/** Groups with a date divider before each day the conversation enters. */
export function buildChatItems(messages, ctx = {}) {
	const out = [];
	let day = null;
	for (const group of groupMessages(messages, ctx)) {
		const nextDay = dayKey(group.timestamp);
		if (nextDay && nextDay !== day) {
			day = nextDay;
			out.push({ type: "date", key: `date:${day}`, label: formatDate(group.timestamp) });
		}
		out.push(group);
	}
	return out;
}

/** The containment word for the footer: sandboxed unless the launcher or delegation says bare. */
export function containmentLabel({ mode, argv, record } = {}) {
	const direct = clean(mode).toLowerCase();
	if (direct === "bare" || direct === "plain" || direct === "off") return "bare";
	if (direct === "sandbox" || direct === "sandboxed" || direct === "sandbox-nonet" || direct === "no-net") return "sandboxed";
	const args = [];
	if (Array.isArray(argv)) args.push(...argv.map(String));
	const recordArgs = [
		...(Array.isArray(record?.boss_argv) ? record.boss_argv : []),
		...(Array.isArray(record?.tabs) ? record.tabs.flatMap((tab) => (Array.isArray(tab?.argv) ? tab.argv : [])) : []),
	];
	args.push(...recordArgs.map(String));
	const launcher = args.join(" ").toLowerCase();
	if (/pi-bare|(?:\/|\\)bare\b|\bbare(?:\.cmd)?\b/.test(launcher)) return "bare";
	if (/pi-sandbox|pisandbox|pi-sandboxed/.test(launcher)) return "sandboxed";
	return "sandboxed";
}

/** `model · thinking · sandboxed|bare` — empty parts are dropped, never shown as `undefined`. */
export function footerLine({ model, thinking, containment } = {}) {
	return [clean(model), clean(thinking), containment === "bare" ? "bare" : "sandboxed"].filter(Boolean).join(" · ");
}

/** Rows for the empty state: live pi terminals, with the session file each one owns. */
export function collectCandidates({ resumes, agents, terminals, spaces, records } = {}) {
	const rows = [];
	const seen = new Set();
	const add = (terminal, session, label, app, cwd) => {
		const id = clean(terminal);
		if (!id || seen.has(id)) return;
		const known = resumes && typeof resumes === "object" ? resumes[id] : null;
		const sessionPath = clean(session) || clean(known?.session_path);
		const where = clean(label) || clean(known?.labels?.where) || id;
		if (!sessionPath && !clean(cwd) && !clean(known?.cwd)) return;
		if (app && !/pi/i.test(app) && !sessionPath && !known) return;
		seen.add(id);
		rows.push({ terminal: id, label: where, session: sessionPath, cwd: clean(cwd) || clean(known?.cwd) });
	};
	for (const [id, entry] of Object.entries(resumes && typeof resumes === "object" ? resumes : {})) {
		add(id, entry?.session_path, entry?.labels?.where, "pi", entry?.cwd);
	}
	for (const item of Array.isArray(agents) ? agents : []) {
		const id = clean(item?.terminal) || clean(item?.address) || clean(item?.id);
		const app = clean(item?.app) || clean(item?.kind) || "pi";
		const label = clean(item?.name) || clean(item?.label) || clean(item?.title) || (item?.spaceName ? `${item.spaceName} / ${id}` : id);
		add(id, item?.session || item?.session_path, label, app, item?.cwd || item?.folder);
	}
	for (const item of Array.isArray(terminals) ? terminals : []) {
		const id = clean(item?.terminal) || clean(item?.address) || clean(item?.id);
		const app = clean(item?.app);
		const label = clean(item?.name) || clean(item?.label) || clean(item?.title) || id;
		add(id, item?.session || item?.session_path, label, app, item?.cwd || item?.folder);
	}
	for (const space of Array.isArray(spaces) ? spaces : []) {
		for (const tab of Array.isArray(space?.tabs) ? space.tabs : []) {
			for (const term of Array.isArray(tab?.terminals) ? tab.terminals : []) {
				const id = clean(term?.terminal) || clean(term?.address) || clean(term?.id);
				const argv = Array.isArray(tab?.argv) ? tab.argv.map(String) : [];
				const at = argv.indexOf("--session");
				const session = at >= 0 ? argv[at + 1] ?? "" : "";
				const label = clean(term?.label) || clean(term?.name) || clean(term?.title) || `${space?.name ?? ""} / ${tab?.name ?? id}`.trim();
				add(id, session, label, clean(term?.app), clean(tab?.folder) || clean(space?.project));
			}
		}
	}
	for (const record of Array.isArray(records) ? records : []) {
		for (const tab of Array.isArray(record?.tabs) ? record.tabs : []) {
			const argv = Array.isArray(tab?.argv) ? tab.argv.map(String) : [];
			const at = argv.indexOf("--session");
			if (at < 0) continue;
			const id = clean((record.terminals ?? [])[0]);
			if (!id) continue;
			add(id, argv[at + 1], `${record.name} / ${tab.name ?? "Boss"}`, "pi", tab.folder || record.project);
		}
	}
	return rows;
}
