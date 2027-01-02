// Pure attention snapshot core for the Herdr Overleg sidebar (D53 T15 step 2a).
//
// No imports, no I/O, no herdr dependency. The module validates one compact
// current-state snapshot from the native Herdr doc, applies targeted resolve
// and answer-read changes, and projects statuses onto the fixed live space/tab
// list: blocked (red) > decision (orange) > answer (green) > null.

const SCHEMA = 1;
const LIST_BLOCKED = "blocked";
const LIST_DECISION = "decision";
const STATUS_PRIORITY = { blocked: 3, decision: 2, answer: 1, null: 0 };

function isObject(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isStableId(value) {
	return typeof value === "string" && value.length > 0 && value.trim() === value;
}

function rejectExtraProperties(errors, value, allowed, path) {
	for (const key of Object.keys(value)) {
		if (!allowed.includes(key)) {
			errors.push(`${path}.${key} is not allowed in the compact snapshot`);
		}
	}
}

function pushEvent(errors, seen, value, path) {
	if (!isStableId(value)) {
		errors.push(`${path} must be a non-empty stable ID`);
		return null;
	}
	if (seen.has(value)) {
		errors.push(`${path} duplicates event ID ${value}`);
		return null;
	}
	seen.add(value);
	return value;
}

function eventList(errors, seen, value, path) {
	if (!Array.isArray(value)) {
		errors.push(`${path} must be an array`);
		return [];
	}
	const result = [];
	value.forEach((item, index) => {
		const id = pushEvent(errors, seen, item, `${path}[${index}]`);
		result.push(id);
	});
	return result;
}

function validateLive(live) {
	const errors = [];
	if (!Array.isArray(live)) return { ok: false, errors: ["live must be an array"] };
	const seenSpaces = new Set();
	const spaces = [];
	live.forEach((space, si) => {
		const base = `live[${si}]`;
		if (!isObject(space)) {
			errors.push(`${base} must be an object`);
			return;
		}
		if (!isStableId(space.space_id)) {
			errors.push(`${base}.space_id must be a non-empty stable ID`);
		} else if (seenSpaces.has(space.space_id)) {
			errors.push(`${base}.space_id duplicates ${space.space_id}`);
		} else {
			seenSpaces.add(space.space_id);
		}
		if (!Array.isArray(space.tabs)) {
			errors.push(`${base}.tabs must be an array`);
			return;
		}
		const seenTabs = new Set();
		const tabs = [];
		space.tabs.forEach((tab, ti) => {
			const tbase = `${base}.tabs[${ti}]`;
			if (!isObject(tab)) {
				errors.push(`${tbase} must be an object`);
				return;
			}
			if (!isStableId(tab.tab_id)) {
				errors.push(`${tbase}.tab_id must be a non-empty stable ID`);
			} else if (seenTabs.has(tab.tab_id)) {
				errors.push(`${tbase}.tab_id duplicates ${tab.tab_id}`);
			} else {
				seenTabs.add(tab.tab_id);
			}
			tabs.push({ tab_id: tab.tab_id });
		});
		spaces.push({ space_id: space.space_id, tabs });
	});
	if (errors.length > 0) return { ok: false, errors };
	return { ok: true, spaces };
}

export function validateAttentionSnapshot(input) {
	const errors = [];
	if (!isObject(input)) return { ok: false, errors: ["snapshot must be an object"] };
	rejectExtraProperties(errors, input, ["schema", "spaces"], "snapshot");
	if (input.schema !== SCHEMA) errors.push("snapshot.schema must be 1");
	if (!Array.isArray(input.spaces)) errors.push("snapshot.spaces must be an array");
	const seenSpaces = new Set();
	const seenEvents = new Set();
	const spaces = [];
	if (Array.isArray(input.spaces)) {
		input.spaces.forEach((space, si) => {
			const base = `spaces[${si}]`;
			if (!isObject(space)) {
				errors.push(`${base} must be an object`);
				return;
			}
			rejectExtraProperties(errors, space, ["space_id", "tabs"], base);
			if (!isStableId(space.space_id)) {
				errors.push(`${base}.space_id must be a non-empty stable ID`);
			} else if (seenSpaces.has(space.space_id)) {
				errors.push(`${base}.space_id duplicates ${space.space_id}`);
			} else {
				seenSpaces.add(space.space_id);
			}
			if (!Array.isArray(space.tabs)) {
				errors.push(`${base}.tabs must be an array`);
				return;
			}
			const seenTabs = new Set();
			const tabs = [];
			space.tabs.forEach((tab, ti) => {
				const tbase = `${base}.tabs[${ti}]`;
				if (!isObject(tab)) {
					errors.push(`${tbase} must be an object`);
					return;
				}
				rejectExtraProperties(
					errors,
					tab,
					["tab_id", "answer_id", "decision_ids", "blocked_ids"],
					tbase,
				);
				if (!isStableId(tab.tab_id)) {
					errors.push(`${tbase}.tab_id must be a non-empty stable ID`);
				} else if (seenTabs.has(tab.tab_id)) {
					errors.push(`${tbase}.tab_id duplicates ${tab.tab_id}`);
				} else {
					seenTabs.add(tab.tab_id);
				}
				let answer = null;
				if (tab.answer_id !== null) {
					answer = pushEvent(errors, seenEvents, tab.answer_id, `${tbase}.answer_id`);
				}
				const decisions = eventList(errors, seenEvents, tab.decision_ids, `${tbase}.decision_ids`);
				const blocked = eventList(errors, seenEvents, tab.blocked_ids, `${tbase}.blocked_ids`);
				tabs.push({
					tab_id: tab.tab_id,
					answer_id: answer,
					decision_ids: decisions,
					blocked_ids: blocked,
				});
			});
			spaces.push({ space_id: space.space_id, tabs });
		});
	}
	if (errors.length > 0) return { ok: false, errors };
	return { ok: true, snapshot: { schema: SCHEMA, spaces } };
}

export function resolveAttention(input, target) {
	const validated = validateAttentionSnapshot(input);
	if (!validated.ok) return { ok: false, changed: false, errors: validated.errors };
	const snapshot = validated.snapshot;
	if (!isObject(target)) return { ok: true, changed: false, snapshot, reason: "invalid-target" };
	const { space_id, tab_id, list, ref } = target;
	if (!isStableId(space_id) || !isStableId(tab_id) || !isStableId(ref)) {
		return { ok: true, changed: false, snapshot, reason: "invalid-target" };
	}
	if (list !== LIST_BLOCKED && list !== LIST_DECISION) {
		return { ok: true, changed: false, snapshot, reason: "wrong-list" };
	}
	const space = snapshot.spaces.find((item) => item.space_id === space_id);
	if (!space) return { ok: true, changed: false, snapshot, reason: "stale" };
	const tab = space.tabs.find((item) => item.tab_id === tab_id);
	if (!tab) return { ok: true, changed: false, snapshot, reason: "stale" };
	const field = list === LIST_BLOCKED ? "blocked_ids" : "decision_ids";
	const index = tab[field].indexOf(ref);
	if (index === -1) return { ok: true, changed: false, snapshot, reason: "stale" };
	tab[field].splice(index, 1);
	return { ok: true, changed: true, snapshot, reason: "resolved" };
}

export function markAnswerRead(input, request, context = {}) {
	const validated = validateAttentionSnapshot(input);
	if (!validated.ok) return { ok: false, changed: false, errors: validated.errors };
	const snapshot = validated.snapshot;
	const live = validateLive(context?.live);
	if (!live.ok) return { ok: false, changed: false, errors: live.errors };
	const { space_id, tab_id, answer_id } = isObject(request) ? request : {};
	if (!isStableId(space_id) || !isStableId(tab_id) || !isStableId(answer_id)) {
		return { ok: true, changed: false, snapshot, reason: "invalid-request" };
	}
	const focused = isObject(context?.focused) ? context.focused : {};
	if (focused.space_id !== space_id || focused.tab_id !== tab_id) {
		return { ok: true, changed: false, snapshot, reason: "focus-mismatch" };
	}
	const liveSpace = live.spaces.find((item) => item.space_id === space_id);
	const liveTab = liveSpace?.tabs.find((item) => item.tab_id === tab_id);
	if (!liveTab) return { ok: true, changed: false, snapshot, reason: "unverified-tab" };
	const space = snapshot.spaces.find((item) => item.space_id === space_id);
	const tab = space?.tabs.find((item) => item.tab_id === tab_id);
	if (!tab) return { ok: true, changed: false, snapshot, reason: "stale" };
	if (tab.answer_id === null) return { ok: true, changed: false, snapshot, reason: "no-answer" };
	if (tab.answer_id !== answer_id) {
		return { ok: true, changed: false, snapshot, reason: "stale-answer" };
	}
	tab.answer_id = null;
	return { ok: true, changed: true, snapshot, reason: "read" };
}

export function projectAttention(input, liveInput) {
	const validated = validateAttentionSnapshot(input);
	if (!validated.ok) {
		return { ok: false, errors: validated.errors, rows: [], attention: [], stale: [] };
	}
	const live = validateLive(liveInput);
	if (!live.ok) return { ok: false, errors: live.errors, rows: [], attention: [], stale: [] };
	const snapshot = validated.snapshot;
	const statuses = new Map(live.spaces.map((space) => [space.space_id, null]));
	const stale = [];
	for (const space of snapshot.spaces) {
		const liveSpace = live.spaces.find((item) => item.space_id === space.space_id);
		if (!liveSpace) {
			for (const tab of space.tabs) {
				stale.push({ space_id: space.space_id, tab_id: tab.tab_id, reason: "unknown-space" });
			}
			continue;
		}
		const liveTabIds = new Set(liveSpace.tabs.map((tab) => tab.tab_id));
		for (const tab of space.tabs) {
			if (!liveTabIds.has(tab.tab_id)) {
				stale.push({ space_id: space.space_id, tab_id: tab.tab_id, reason: "unknown-tab" });
				continue;
			}
			let tabStatus = null;
			if (tab.blocked_ids.length > 0) tabStatus = "blocked";
			else if (tab.decision_ids.length > 0) tabStatus = "decision";
			else if (tab.answer_id !== null) tabStatus = "answer";
			if (tabStatus && STATUS_PRIORITY[tabStatus] > STATUS_PRIORITY[statuses.get(space.space_id)]) {
				statuses.set(space.space_id, tabStatus);
			}
		}
	}
	const rows = live.spaces.map((space) => ({
		space_id: space.space_id,
		status: statuses.get(space.space_id),
	}));
	const attention = [
		...rows.filter((row) => row.status === "blocked"),
		...rows.filter((row) => row.status === "decision"),
	];
	return { ok: true, rows, attention, stale };
}
