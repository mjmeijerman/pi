#!/usr/bin/env bash
# space-lib.sh — the space record, and the rules that read it.
#
# A *space* is one project, durable: it outlives the terminals in it. Its record lives at
# state/spaces/<slug>/space.json and its workers' specs, reports and delegation record live
# beside it in the same folder, so forgetting a space is one directory and not a hunt.
#
# This file is sourced by bin/space (which writes the record) and bin/delegate (which reads the
# record from where it was run). Sourcing defines functions and variables only.
#
# PI_SPACE_ROOT points the whole record somewhere else (a test, a second machine). It defaults to
# the harness home this block decides. PI_LEGACY_BOSS_ROOT, when a caller sets it, names the
# pre-space record: read and never written.

# Where the harness is — and so where `state/` and `agent/space-rules.md` are. Three answers, in
# this order, and nothing guessed:
#   1. PI_HOME, when the caller set it. Copy mode writes it into the entries it copies
#      (scripts/install-lib.mjs `stampPiHome`), because a copy on PATH has no symlink to follow
#      back to its checkout: it resolved to `%USERPROFILE%\.local`, whose `state/` holds nothing,
#      while `%USERPROFILE%\.pi\state` held the harness space (#260).
#   2. the checkout this file or its caller belongs to: `readlink -f` follows the symlink a POSIX
#      install makes, and the directory above `bin/` counts only when it really holds this file
#      and the rules template beside it. A copy's parent holds neither, so a copy is never taken
#      for a checkout.
#   3. this library's own parent, when the first two are absent. The last resort, and `bin/space
#      list` names the directory it read rather than printing an empty list as if the machine had
#      no spaces at all.
_space_lib_dir=$(cd -- "$(dirname -- "$(readlink -f -- "${BASH_SOURCE[0]}")")" && pwd)
_space_lib_parent=$(cd -- "$_space_lib_dir/.." && pwd)
_space_is_checkout() { [ -f "$1/bin/space-lib.sh" ] && [ -f "$1/agent/space-rules.md" ]; }
if [ -n "${PI_HOME:-}" ]; then
	_space_home=$PI_HOME
	_space_home_from=PI_HOME
elif _space_is_checkout "$_space_lib_parent"; then
	_space_home=$_space_lib_parent
	_space_home_from=checkout
else
	_space_home=$_space_lib_parent
	_space_home_from=parent
fi
: "${SPACE_STATE:=${PI_SPACE_ROOT:-$_space_home}/state}"
SPACES_DIR=$SPACE_STATE/spaces
# The pre-space checkout is retired: its name must not be a default anywhere, or a deleted
# folder stays alive as a fallback path. PI_LEGACY_BOSS_ROOT still names one for a caller that
# keeps records made before the move, and an empty value is the ordinary case.
SPACE_LEGACY_ROOT=${PI_LEGACY_BOSS_ROOT:-}
SPACE_RULES_TEMPLATE=${PI_SPACE_RULES_TEMPLATE:-$_space_home/agent/space-rules.md}

# herdr_app_path — the `herdr-app` this tree talks to, or nothing when there is none.
#
# One decision, the same one `bin/guard` makes (`tool_path`): the override first, then PATH.
# PI_GUARD_HERDR_APP is the guard's own variable, read here too, so one environment points
# every tool in this tree at one app.
#
# Why an override at all: `space new` opens a REAL space in the app of whoever runs it, and a test
# that hands its child a throwaway HOME still finds the app on the user's PATH — the record it
# writes dies with the temp folder, the space stays behind, owned by nothing, and the person's
# focus moves mid-run. With the override a stub answers instead, and the real app is unreachable
# rather than merely outrun. No override and nothing on PATH is an empty answer, never a guess:
# the callers refuse in words that say what to do.
#
# A vendor install folder is deliberately NOT a fallback here. The guard needs one because the
# logon task runs with no useful PATH; `space new` runs from a person's shell or from the
# installer, which has just found `herdr-app` on PATH itself — and a silent fall through to
# `%LOCALAPPDATA%` is exactly the reach a test cannot switch off.
herdr_app_path() {
	if [ -n "${PI_GUARD_HERDR_APP:-}" ] && [ -x "${PI_GUARD_HERDR_APP}" ]; then
		printf '%s' "$PI_GUARD_HERDR_APP"
		return 0
	fi
	command -v herdr-app 2>/dev/null || return 0
}

space_valid_slug() {
	case ${1:-} in [a-z0-9]*) ;; *) return 1 ;; esac
	printf '%s' "$1" | grep -Eq '^[a-z0-9][a-z0-9-]{0,30}$'
}

space_dir() { printf '%s/%s' "$SPACES_DIR" "$1"; }
space_record() { printf '%s/%s/space.json' "$SPACES_DIR" "$1"; }
space_delegations() { printf '%s/%s/delegations.json' "$SPACES_DIR" "$1"; }
space_specs() { printf '%s/%s/specs' "$SPACES_DIR" "$1"; }
space_reports() { printf '%s/%s/reports' "$SPACES_DIR" "$1"; }
space_exists() { [ -f "$(space_record "${1:-}")" ]; }

# space_slugs — every durable space, one per line, newest record last.
space_slugs() {
	[ -d "$SPACES_DIR" ] || return 0
	local d
	for d in "$SPACES_DIR"/*/; do
		[ -f "${d}space.json" ] || continue
		d=${d%/}
		printf '%s\n' "${d##*/}"
	done
}

# space_field <slug> <field> — a recorded value, empty when the record or the field is missing.
space_field() {
	node -e '
		const fs = require("fs");
		let j = {};
		try { j = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); } catch {}
		const v = process.argv[2].split(".").reduce((a, k) => (a == null ? a : a[k]), j);
		if (v !== undefined && v !== null && v !== "" && typeof v !== "object") process.stdout.write(String(v));
	' "$(space_record "${1:-}")" "${2:-}"
}

# space_set_field <slug> <field> <value> — write one field into a record and leave every other
# field as it was. The record is the whole document (`bin/space show` prints it), so a migration
# that rewrote it would lose what this version does not know about. Written to a temp file beside
# it and renamed, so a reader at the same moment sees the old record or the new one, never half
# of either. A numeric value is written as a number, never as a string: the field types are read
# back by `space_max_open_prs`, and "3" and 3 must not become two answers.
space_set_field() {
	SPACE_FILE=$(space_record "${1:-}") SPACE_KEY=${2:-} SPACE_VALUE=${3:-} node -e '
		const fs = require("fs"), path = require("path");
		const file = process.env.SPACE_FILE;
		let j = {};
		try { j = JSON.parse(fs.readFileSync(file, "utf8")); } catch { process.exit(1); }
		const raw = process.env.SPACE_VALUE;
		j[process.env.SPACE_KEY] = /^[0-9]+$/.test(raw) ? Number(raw) : raw;
		const tmp = path.join(path.dirname(file), ".space.json.tmp." + process.pid);
		fs.writeFileSync(tmp, JSON.stringify(j, null, 2) + "\n");
		fs.renameSync(tmp, file);
	'
}

# space_tabs <slug> — the record's tab names, one per line, in the order the record holds them.
# Nothing is printed for a record with no `tabs` (a space `bin/space new` just made: the guard
# seeds the Boss entry on its first pass), so a caller can read silence as "no entry recorded".
space_tabs() {
	SPACE_FILE=$(space_record "${1:-}") node -e '
		const fs = require("fs");
		let j = {};
		try { j = JSON.parse(fs.readFileSync(process.env.SPACE_FILE, "utf8")); } catch { process.exit(0); }
		for (const t of Array.isArray(j.tabs) ? j.tabs : [])
			if (t && typeof t === "object" && t.name) process.stdout.write(String(t.name) + "\n");
	'
}

# space_remove_tab <slug> <name> — drop the entry called <name> from the record's `tabs` list and
# leave every other field as it was, through the same temp-file-plus-rename write as
# `space_set_field`: a reader at the same moment sees the old record or the new one, never half of
# either. Every entry with that name goes, not the first one — a duplicate left behind would be the
# one the guard rebuilds the tab from. Exit 0 and print the names that are left; 3 when no entry
# matches (the record is untouched); 1 when the record cannot be read or written.
space_remove_tab() {
	SPACE_FILE=$(space_record "${1:-}") TAB_NAME=${2:-} node -e '
		const fs = require("fs"), path = require("path");
		const file = process.env.SPACE_FILE;
		let j = {};
		try { j = JSON.parse(fs.readFileSync(file, "utf8")); } catch { process.exit(1); }
		const tabs = Array.isArray(j.tabs) ? j.tabs : [];
		const keep = tabs.filter((t) => !(t && typeof t === "object" && String(t.name || "") === process.env.TAB_NAME));
		if (keep.length === tabs.length) process.exit(3);
		j.tabs = keep;
		const tmp = path.join(path.dirname(file), ".space.json.tmp." + process.pid);
		fs.writeFileSync(tmp, JSON.stringify(j, null, 2) + "\n");
		fs.renameSync(tmp, file);
		process.stdout.write(keep.map((t) => String((t && t.name) || "")).filter(Boolean).join("\n"));
	'
}

# space_max_open_prs <slug> — how many of this space's pull requests may be open at once, as the
# record says it: a positive integer, or `unbounded`. Absent reads as `3`, the default a space is
# made under: three workers, on disjoint files and on their own ports, is what a space is worth to a
# person (state/spaces/harness/specs/three-workers.md), and a record that says nothing keeps that
# default rather than the old one-worker rule. A record hand-edited to something that is neither is
# read as the default too, because a typo must not quietly raise the gate it was meant to set.
#
# This number is also the space's worker limit (`worker_limit` in bin/delegate): one number to
# explain, not two that can disagree.
space_max_open_prs() {
	local v
	v=$(space_field "${1:-}" max_open_prs)
	case $v in
	unbounded) printf 'unbounded' ;;
	*)
		if printf '%s' "$v" | grep -Eq '^[1-9][0-9]*$'; then
			printf '%s' "$v"
		else
			printf '3'
		fi
		;;
	esac
}

# space_kind <slug> — what learning in this space may change: `harness` or `project`.
#
# The space decides the kind and the session that compacted never does, so this is read from the
# record and nowhere else — not from the folder the project happens to sit in, and not from a
# flag a caller could pass. A record written before the field existed is a `project` space.
space_kind() {
	case $(space_field "${1:-}" kind) in
	harness) printf 'harness' ;;
	*) printf 'project' ;;
	esac
}

# space_id_ensure <slug> — herdr's id for a space, from its record.
#
# A record written before this field existed holds the name only, and the name is the person's
# to rename, so the id is read back from `herdr-app ls` once and written into the record (a lazy
# migration: one field, the rest of the record untouched). Prints the id, or nothing when neither
# the record nor herdr can name the space — the caller refuses in words that say what to do.
space_id_ensure() {
	local slug=${1:-} id
	id=$(space_field "$slug" id)
	if [ -n "$id" ]; then
		printf '%s' "$id"
		return 0
	fi
	local app
	app=$(herdr_app_path)
	[ -n "$app" ] || return 0
	id=$("$app" ls 2>/dev/null | HERDR_SPACE_NAME=$slug node -e '
		let d = "";
		process.stdin.on("data", (c) => (d += c)).on("end", () => {
			let j = {};
			try { j = JSON.parse(d); } catch { return; }
			for (const s of (Array.isArray(j.spaces) ? j.spaces : []))
				if (s && s.name === process.env.HERDR_SPACE_NAME && s.id) { process.stdout.write(String(s.id)); return; }
		});
	') || id=""
	[ -n "$id" ] || return 0
	space_set_field "$slug" id "$id" || return 0
	printf '%s' "$id"
}

# space_resolve <dir> — the slug of the space whose project contains <dir>, longest path first.
# A folder no space claims prints nothing: that is the refusal delegate turns into the command
# that creates one. Two spaces on the same folder cannot both be right, so the longer project
# path wins, and equal paths fall back to the slug order.
space_resolve() {
	SPACES_DIR=$SPACES_DIR node -e '
		const fs = require("fs"), path = require("path");
		let cwd;
		try { cwd = fs.realpathSync(process.argv[1]); } catch { process.exit(0); }
		let names = [];
		try { names = fs.readdirSync(process.env.SPACES_DIR); } catch { process.exit(0); }
		let best = null;
		for (const name of names.sort()) {
			let j = {};
			try { j = JSON.parse(fs.readFileSync(path.join(process.env.SPACES_DIR, name, "space.json"), "utf8")); } catch { continue; }
			let proj;
			try { proj = fs.realpathSync(String(j.project || "")); } catch { continue; }
			if (cwd !== proj && !cwd.startsWith(proj.endsWith("/") ? proj : proj + "/")) continue;
			if (!best || proj.length > best.len) best = { name, len: proj.length };
		}
		if (best) process.stdout.write(best.name);
	' "${1:-.}"
}

# space_pick <explicit|empty> <dir> [slug] — the slug of the space a command runs in, in the one
# rule bin/delegate uses: the space --space named, else the space whose project is the longest one
# containing <dir>, else — when the folder is in no space — the space whose record tracks worker
# <slug> (space_of_slug, the answer `delegate finish` trusts for that slug). The last one is what
# makes a worker's own `bin/preflight --slug <slug>` in its worktree find the report: a worktree
# lives outside the space's project. Prints nothing and returns 0 when none of the three names a
# space, so a caller can keep the pre-space layout; a --space that names no space prints why on
# stderr and returns 2, and the caller refuses in its own words rather than guessing.
space_pick() {
	local explicit=${1:-} dir=${2:-.} worker=${3:-} slug
	if [ -n "$explicit" ]; then
		space_valid_slug "$explicit" || {
			printf -- "--space takes a space name: '%s'\n" "$explicit" >&2
			return 2
		}
		if ! space_exists "$explicit"; then
			printf 'no such space: %s — bin/space list\n' "$explicit" >&2
			return 2
		fi
		printf '%s' "$explicit"
		return 0
	fi
	slug=$(space_resolve "$dir")
	if [ -n "$slug" ]; then
		printf '%s' "$slug"
		return 0
	fi
	[ -z "$worker" ] || space_of_slug "$worker"
	return 0
}

# space_of_slug <slug> — the space that tracks worker <slug>, from this machine's record.
space_of_slug() {
	local s
	for s in $(space_slugs); do
		[ -f "$(space_delegations "$s")" ] || continue
		if node -e '
			const fs = require("fs");
			let j = {};
			try { j = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); } catch {}
			process.exit(j[process.argv[2]] ? 0 : 1);' "$(space_delegations "$s")" "${1:-}"; then
			printf '%s' "$s"
			return 0
		fi
	done
	return 0
}

# space_merge_delegations <outfile> — every space's workers as one object, each entry carrying
# `space`, plus the legacy record when one exists and no space's own record mentions that slug
# (read once, for one release; never written back). One document, because every reader of
# state/delegations.json parses the whole file as a single object. Written to a temp file and
# renamed, so a reader running at the same moment sees the old document or the new one, never a
# half of either.
space_merge_delegations() {
	SPACES_DIR=$SPACES_DIR SPACE_LEGACY_DELEGATIONS="${SPACE_LEGACY_ROOT:+$SPACE_LEGACY_ROOT/state/delegations.json}" \
		node -e '
		const fs = require("fs"), path = require("path");
		const out = {};
		let names = [];
		try { names = fs.readdirSync(process.env.SPACES_DIR); } catch {}
		for (const name of names.sort()) {
			let j = {};
			try { j = JSON.parse(fs.readFileSync(path.join(process.env.SPACES_DIR, name, "delegations.json"), "utf8")); } catch { continue; }
			for (const k of Object.keys(j)) out[k] = Object.assign({}, j[k] || {}, { spaceName: name });
		}
		let legacy = {};
		try { legacy = JSON.parse(fs.readFileSync(process.env.SPACE_LEGACY_DELEGATIONS, "utf8")); } catch {}
		for (const k of Object.keys(legacy)) if (!out[k]) out[k] = Object.assign({}, legacy[k] || {}, { legacy: true });
		const tmp = process.argv[1] + ".tmp." + process.pid;
		fs.writeFileSync(tmp, JSON.stringify(out, null, 2) + "\n");
		fs.renameSync(tmp, process.argv[1]);
	' "${1:?space_merge_delegations needs an output file}"
}

# space_rules_file <slug> — where this space keeps its own rules.
#
# A space's rules are one document in the space's own state folder, never a block appended to
# <project>/AGENTS.md: that wrote harness rules into somebody's repository, and two projects on
# this machine lost their own AGENTS.md to it — one deleted the file, one renamed it to CLAUDE.md.
# The block was space-specific and a space lives on one machine, so it lives with the record.
space_rules_file() { printf '%s/%s/space-rules.md' "$SPACES_DIR" "${1:-}"; }

# space_rules_render <slug> <project> — the rules text on stdout, and no file touched.
#
# The one substitution there is: {{SPACE}} and {{PROJECT}} filled from the record. `space new`,
# `space move`, `space rules` and `space rules --render` all render through this function, so a
# re-rendered file is byte-for-byte what a new space gets, and `--render --dry-run` diffs exactly
# what `--render` would write. It may never invent a line: the template is the whole document.
#
# A space may keep its own additions in `space-rules-extra.md` beside the record: when that file
# exists and is non-empty it follows the template after one blank line, with the same two
# substitutions, so a re-render or a move no longer erases what was written there. No file, or an
# empty one, leaves the output byte-for-byte what the template alone renders.
space_rules_render() {
	local slug=$1 project=$2 extra
	[ -n "${SPACE_RULES_TEMPLATE:-}" ] && [ -f "$SPACE_RULES_TEMPLATE" ] || return 1
	sed -e "s|{{SPACE}}|$slug|g" -e "s|{{PROJECT}}|$project|g" "$SPACE_RULES_TEMPLATE"
	extra=$(space_dir "$slug")/space-rules-extra.md
	if [ -s "$extra" ]; then
		printf '\n'
		sed -e "s|{{SPACE}}|$slug|g" -e "s|{{PROJECT}}|$project|g" "$extra"
	fi
}

# space_rules_write <slug> <project> — render agent/space-rules.md into the space's own folder,
# with {{SPACE}} and {{PROJECT}} substituted.
#
# The file is replaced whole (temp file, then rename), so a second run never appends a copy, never
# leaves the previous project path behind, and a reader never sees half a document. No markers: they
# existed to make replacement inside a foreign file safe, and a file of its own needs none.
space_rules_write() {
	local slug=$1 project=$2 out tmp
	out=$(space_rules_file "$slug")
	[ -n "${SPACE_RULES_TEMPLATE:-}" ] && [ -f "$SPACE_RULES_TEMPLATE" ] || return 1
	mkdir -p "$(space_dir "$slug")" || return 1
	tmp=$out.tmp.$$
	space_rules_render "$slug" "$project" >"$tmp" || {
		rm -f "$tmp"
		return 1
	}
	mv "$tmp" "$out"
}

# space_asks_dir <slug> — where a space keeps the questions it asked other spaces.
#
# One file per question, `<id>.json`, because the question is a record with a life: open until the
# asked space answers it, and readable by a later reader who was not in either terminal. `space ask`
# writes it into the *asking* space, so the asker's own folder holds what it is waiting on.
space_asks_dir() { printf '%s/%s/asks' "$SPACES_DIR" "${1:-}"; }

# space_ask_id — `YYYY-MM-DD-<6 hex>`, the name of one ask file and the word both terminals use.
#
# The date first, so a plain `ls` reads as a diary and `space ask --list` sorts without parsing;
# six hex after it, so two questions in the same second from the same space are still two records.
space_ask_id() {
	local day hex
	day=$(date -u +%Y-%m-%d)
	hex=$(od -An -N3 -tx1 /dev/urandom 2>/dev/null | tr -d ' \n') || hex=""
	case $hex in
	[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]) ;; *) hex=$(printf '%06x' "$((RANDOM * RANDOM % 16777216))") ;; esac
	printf '%s-%s' "$day" "$hex"
}

# space_self <dir> — the space a command is running in, by the three answers `space` already has.
#
# PI_SPACE_SLUG first (a worker's session knows its space and a worktree is in no project), then the
# record whose project is the longest one containing <dir> (`space_resolve`, the rule `bin/delegate`
# uses), then the folder's own name — the last one for the case `space ask` is most useful in, a
# checkout no record claims yet. It prints, so the caller can say which answer it got.
space_self() {
	local dir=${1:-$PWD} slug
	if [ -n "${PI_SPACE_SLUG:-}" ]; then
		printf '%s' "$PI_SPACE_SLUG"
		return 0
	fi
	slug=$(space_resolve "$dir")
	if [ -n "$slug" ]; then
		printf '%s' "$slug"
		return 0
	fi
	slug=$(cd -- "$dir" 2>/dev/null && pwd) || slug=$dir
	printf '%s' "${slug##*/}"
}

# space_herdr_terminals — herdr's own list of terminals (`hc ls --all --json`), read once per run.
#
# Copied from `bin/delegate`'s resolver, not re-invented: same `hc` call, same "an empty answer is
# not an answer" rule, so `space ask` reaches a Boss tab exactly where `delegate notify-boss` would.
# Nonzero when hc is missing or refuses, and the caller then sends nothing.
space_herdr_terminals_read=""
space_herdr_terminals_out=""
space_herdr_terminals_ok=""
space_herdr_terminals() {
	if [ -z "$space_herdr_terminals_read" ]; then
		space_herdr_terminals_read=1
		space_herdr_terminals_out=""
		space_herdr_terminals_ok=""
		if command -v hc >/dev/null 2>&1 && space_herdr_terminals_out=$(hc ls --all --json 2>/dev/null) && [ -n "$space_herdr_terminals_out" ]; then
			space_herdr_terminals_ok=1
		else
			space_herdr_terminals_out=""
		fi
	fi
	[ -n "$space_herdr_terminals_ok" ] || return 1
	printf '%s' "$space_herdr_terminals_out"
}

# space_sessions_dir <project> — the pi session folder for a project folder, encoded the way pi
# encodes it: `--<folder with a leading slash dropped and / \ : -> -->--` under the session store.
# One encoder for both tools that need it (the Overleg session path and the guard's session
# lookup), so a record and a running pi never disagree about where the conversation lives.
space_sessions_dir() {
	local project=${1:-} root=${PI_SESSIONS_DIR:-${HOME:-}/.pi/agent/sessions} enc
	[ -n "$project" ] || return 0
	enc=$(printf '%s' "$project" | sed -e 's#^[/\\]*##' -e 's#[/\\:]#-#g')
	printf '%s/--%s--' "$root" "$enc"
}

# space_overleg_session <slug> — the Overleg role's own saved session file: a named file in the
# project's session folder, never "the newest session there". The two roles share the project
# folder, so newest-by-mtime cannot tell the human conversation from the Werk-Boss's, and a
# restarted Overleg tab that guessed would resume the Boss's transcript. The name is stable, so
# the guard, `bin/space new` and the chats mod all derive the same path without reading the record.
space_overleg_session() {
	local dir
	dir=$(space_sessions_dir "$(space_field "${1:-}" project)")
	[ -n "$dir" ] || return 0
	printf '%s/overleg.jsonl' "$dir"
}

# space_role_terminal <slug> <role> — the terminal a space's role tab holds right now, or nothing.
#
# `boss` is the Werk-Boss (the record's `boss` / `uberboss_tab` / `terminals`), `overleg` the
# human Overleg tab (`overleg` / `overleg_tab` / `overleg_terminals`). One resolver with the role
# as a parameter, because a second copy of this reading is how two callers start disagreeing
# about which tab a message goes to.
space_role_terminal() {
	local record
	record=$(space_record "${1:-}")
	[ -f "$record" ] || return 0
	RECORD=$record ROLE=${2:-boss} node -e '
		const fs = require("fs");
		let raw = "";
		process.stdin.on("data", (c) => (raw += c)).on("end", () => {
			let r = {};
			try { r = JSON.parse(fs.readFileSync(process.env.RECORD, "utf8")); } catch { return; }
			let j = {};
			if (raw) { try { j = JSON.parse(raw); } catch {} }
			const overleg = process.env.ROLE === "overleg";
			const boss = String((overleg ? r.overleg || "Overleg" : r.boss || "Boss")).trim() || (overleg ? "Overleg" : "Boss");
			const want = String((overleg ? r.overleg_tab : r.uberboss_tab) || "").trim();
			const entries = [], listed = [];
			const push = (e) => { if (e && typeof e === "object" && !entries.includes(e)) entries.push(e); };
			for (const k of ["tabs", "spaces"]) if (Array.isArray(j[k])) for (const e of j[k]) push(e);
			if (Array.isArray(j.terminals)) for (const e of j.terminals) push(e);
			const own = (e) => [e.id, e.tab, e.terminal, e.name, e.title]
				.filter((v) => typeof v === "string" && v.trim()).map((v) => v.trim());
			const termsOf = (e) => {
				const list = [];
				if (typeof e.terminal === "string" && e.terminal.trim()) list.push(e.terminal.trim());
				if (Array.isArray(e.terminals)) for (const t of e.terminals) {
					const id = typeof t === "string" ? t.trim() : String(t?.terminal ?? t?.id ?? "").trim();
					if (id) list.push(id);
				}
				return list;
			};
			for (const e of entries) for (const t of termsOf(e)) if (!listed.includes(t)) listed.push(t);
			// 1. the tab the record remembers, whatever it is called now.
			if (want) for (const e of entries) if (own(e).includes(want)) {
				const t = termsOf(e);
				if (t.length) { process.stdout.write(t[0]); return; }
			}
			// 2. the name the record keeps, for a herdr that hands names and no ids.
			for (const e of entries) if (own(e).includes(boss)) {
				const t = termsOf(e);
				if (t.length) { process.stdout.write(t[0]); return; }
			}
			// 3. the first terminal the record remembers, unless a live list contradicts it.
			const remembered = (Array.isArray(overleg ? r.overleg_terminals : r.terminals) ? (overleg ? r.overleg_terminals : r.terminals) : [])
				.map((t) => String(t || "").trim()).filter(Boolean)[0] || "";
			if (!remembered) return;
			if (!listed.length || listed.includes(remembered)) process.stdout.write(remembered);
		});'
}

# space_overleg_terminal <slug> — the terminal the space's Overleg (human conversation) tab holds.
# A hook for later routing (the human's messages and the chats mod target this tab); nothing
# sends work notifications here, and `space_boss_terminal` stays the Werk-Boss endpoint.
space_overleg_terminal() { space_role_terminal "${1:-}" overleg; }

# space_boss_terminal <slug> — the terminal the space's Boss tab holds right now, or nothing.
#
# This is `boss_terminal` in `bin/delegate` (itself `bossTerminal` in herdr-mods/prs/route.mjs),
# read against `hc ls` here because bin/space cannot source bin/delegate: the record's `uberboss_tab`
# matched against what herdr lists, else the tab named after the record's `boss` (default "Boss"),
# else the first terminal the record remembers. A space with no Boss tab answers nothing and the
# caller sends nothing: a space nobody sits in is not broken.
#
# stdin is `hc ls --all --json`, or nothing when herdr cannot be asked. A herdr that says nothing at
# all is not a herdr that says the tab is gone, so an empty answer falls back to the record, while a
# list that holds terminals and omits the remembered one means that tab is gone.
space_boss_terminal() { space_role_terminal "${1:-}" boss; }

# space_role_resolve <slug> <role> — strict role resolver over the space record and live hc list.
#
# Returns one line `<status>\t<terminal>\t<detail>` and never sends anything:
#   ok           the unique live terminal for that role in that space
#   ambiguous    more than one live terminal can be that role; terminal column lists them
#   none         no live terminal matches the role
#   wrong-role   only the other role's terminal matches
#   wrong-space  a matching tab belongs to a different space (or the space record is missing)
#   unreachable  the role's terminal is listed but finished/dead
#   no-hc        hc is not on PATH
#   no-herdr     hc refused or gave no terminal list
#
# Unlike `space_role_terminal`, this is the fail-closed resolver the boss handoff uses: the record's
# role pointer/name and the live hc terminals must point at exactly one terminal, and a role never
# falls back silently to another role or space. Delegations and worker records are not consulted.
space_role_resolve() {
	local slug=${1:-} role=${2:-} record terms
	case $role in boss | overleg) ;; *) printf 'wrong-role\t\tunknown role %s\n' "$role"; return 0 ;; esac
	record=$(space_record "$slug")
	if [ ! -f "$record" ]; then printf 'wrong-space\t\tno such space: %s\n' "$slug"; return 0; fi
	if ! command -v hc >/dev/null 2>&1; then printf 'no-hc\t\thc is not on PATH\n'; return 0; fi
	if ! terms=$(space_herdr_terminals); then printf 'no-herdr\t\thc ls --all --json did not answer\n'; return 0; fi
	RECORD=$record ROLE=$role SLUG=$slug node -e '
		const fs = require("fs");
		let raw = "";
		process.stdin.on("data", (c) => (raw += c)).on("end", () => {
			const emit = (status, term, detail) => {
				const clean = (v) => String(v == null ? "" : v).replace(/[\t\r\n]+/g, " ");
				process.stdout.write([status, clean(term), clean(detail)].join("\t") + "\n");
				process.exit(0);
			};
			let r = {}, j = {};
			try { r = JSON.parse(fs.readFileSync(process.env.RECORD, "utf8")); } catch { return emit("wrong-space", "", "record is unreadable"); }
			try { j = JSON.parse(raw); } catch { return emit("no-herdr", "", "hc ls answer is not JSON"); }
			const list = Array.isArray(j.terminals) ? j.terminals : [];
			const labelsOf = (e) => {
				const o = {};
				if (e && e.labels && typeof e.labels === "object")
					for (const [k, v] of Object.entries(e.labels)) if (typeof v === "string") o[k] = v;
				return o;
			};
			const termOf = (e) => {
				if (typeof e.address === "string" && e.address.trim()) return e.address.trim();
				if (typeof e.terminal === "string" && e.terminal.trim()) return e.terminal.trim();
				if (Array.isArray(e.terminals))
					for (const t of e.terminals) {
						const id = typeof t === "string" ? t.trim() : String(t?.terminal ?? t?.id ?? t?.address ?? "").trim();
						if (id) return id;
					}
				return "";
			};
			const ownOf = (e) => {
				const vals = [];
				for (const k of ["address", "id", "tab", "terminal", "name", "title"])
					if (typeof e[k] === "string" && e[k].trim()) vals.push(e[k].trim());
				if (Array.isArray(e.terminals))
					for (const t of e.terminals) {
						const id = typeof t === "string" ? t.trim() : String(t?.terminal ?? t?.id ?? t?.address ?? "").trim();
						if (id) vals.push(id);
					}
				const l = labelsOf(e);
				for (const [k, v] of Object.entries(l)) { vals.push(v); vals.push(k + "=" + v); }
				if (typeof e.where === "string") {
					vals.push(e.where.trim());
					for (const p of e.where.split(" / ").map((x) => x.trim()).filter(Boolean)) vals.push(p);
				}
				return vals.filter(Boolean);
			};
			const spaceOf = (e) => {
				const l = labelsOf(e);
				for (const k of ["herdr.space", "herdr_space", "space"]) if (l[k]) return l[k];
				if (typeof e.space === "string" && e.space.trim()) return e.space.trim();
				if (typeof e.where === "string" && e.where.includes(" / ")) return e.where.split(" / ")[0].trim();
				return "";
			};
			const dead = (e) => {
				const st = String(e.state ?? "").toLowerCase();
				if (["finished", "dead", "killed", "closed", "gone", "exited"].includes(st)) return true;
				if (e.exit_code !== null && e.exit_code !== undefined && e.state !== "live") return true;
				return false;
			};
			const cfg = (role) => role === "overleg"
				? {
					want: String(r.overleg_tab || "").trim(),
					name: String(r.overleg || "Overleg").trim() || "Overleg",
					remembered: (Array.isArray(r.overleg_terminals) ? r.overleg_terminals : []).map((x) => String(x).trim()).filter(Boolean),
				}
				: {
					want: String(r.uberboss_tab || r.boss_tab || "").trim(),
					name: String(r.boss || "Boss").trim() || "Boss",
					remembered: [
						...(Array.isArray(r.terminals) ? r.terminals : []),
						...(Array.isArray(r.uberboss_terminals) ? r.uberboss_terminals : []),
					].map((x) => String(x).trim()).filter(Boolean),
				};
			const roleCfg = cfg(process.env.ROLE), otherCfg = cfg(process.env.ROLE === "overleg" ? "boss" : "overleg");
			const entries = list
				.filter((e) => e && typeof e === "object")
				.map((e) => ({ e, term: termOf(e), own: ownOf(e), space: spaceOf(e), dead: dead(e) }))
				.filter((x) => x.term);
			const wants = (c, x) => Boolean((c.want && x.own.includes(c.want)) || x.own.includes(c.name));
			const otherWants = (x) => wants(otherCfg, x);
			const sameSpace = (x) => !x.space || x.space === process.env.SLUG;
			let cand = entries.filter((x) => wants(roleCfg, x));
			const foreign = cand.filter((x) => !sameSpace(x));
			cand = cand.filter(sameSpace);
			if (roleCfg.want && otherCfg.want && roleCfg.want === otherCfg.want)
				return emit("wrong-role", "", "the record points both roles at the same tab " + roleCfg.want);
			if (cand.length && otherCfg.want && cand.every((x) => x.own.includes(otherCfg.want)) && !cand.some((x) => x.own.includes(roleCfg.name)))
				return emit("wrong-role", cand[0].term, "terminal belongs to the other role in space " + process.env.SLUG);
			if (!cand.length) {
				const others = entries.filter((x) => sameSpace(x) && otherWants(x));
				if (others.length) return emit("wrong-role", others[0].term, "terminal belongs to the other role in space " + process.env.SLUG);
				if (foreign.length) return emit("wrong-space", foreign[0].term, "terminal belongs to space " + (foreign[0].space || "another space"));
				cand = entries.filter((x) => sameSpace(x) && (roleCfg.remembered.includes(x.term) || roleCfg.remembered.some((v) => x.own.includes(v))));
				if (!cand.length) return emit("none", "", "no live " + process.env.ROLE + " tab in space " + process.env.SLUG);
			}
			const live = cand.filter((x) => !x.dead);
			if (live.length) cand = live;
			const byTerm = new Map();
			for (const x of cand) {
				const prev = byTerm.get(x.term);
				if (!prev || (prev.dead && !x.dead)) byTerm.set(x.term, x);
			}
			const terms = [...byTerm.keys()].sort();
			if (terms.length > 1) return emit("ambiguous", terms.join(","), "multiple " + process.env.ROLE + " terminals in space " + process.env.SLUG + ": " + terms.join(", "));
			const hit = byTerm.get(terms[0]);
			if (hit.dead) return emit("unreachable", terms[0], "terminal is finished/dead");
			return emit("ok", terms[0], "");
		});
	' <<<"$terms" || printf 'no-herdr\t\tcould not parse the terminal list\n'
}

# space_send_verified <terminal> <text> — send one line and verify its delivery receipt.
#
# Exit: 0 receipt verified; 1 hc missing/send rejected; 2 sent but no receipt could be verified.
# A zero exit from `hc send` alone is not a receipt. Proof is herdr's own post-send facts (turn
# advanced, pi started working, first_message sent/started, or an explicit receipt/delivered/
# submitted field) or the text appearing on the terminal screen from `hc read`. Nothing here tries
# the other role or another space; callers resolve the single terminal first and fail closed.
space_send_verified() {
	local terminal=${1:-} text=${2:-} tries pause i before after screen rc
	[ -n "$terminal" ] && [ -n "$text" ] || return 1
	command -v hc >/dev/null 2>&1 || return 1
	tries=${PI_BOSS_VERIFY_TRIES:-${PI_TASK_VERIFY_TRIES:-3}}
	pause=${PI_BOSS_VERIFY_PAUSE:-${PI_TASK_VERIFY_PAUSE:-1}}
	case $tries in '' | *[!0-9]* | 0) tries=3 ;; esac
	case $pause in '' | *[!0-9.]*) pause=1 ;; esac
	before=$(hc get "$terminal" --json 2>/dev/null) || before=""
	if ! hc send "$terminal" "$text" >/dev/null 2>&1; then return 1; fi
	for i in $(seq 1 "$tries"); do
		after=$(hc get "$terminal" --json 2>/dev/null) || after=""
		screen=$(hc read "$terminal" 2>/dev/null) || screen=""
		rc=0
		SPACE_SEND_BEFORE=$before SPACE_SEND_AFTER=$after SPACE_SEND_SCREEN=$screen SPACE_SEND_TEXT=$text node -e '
			const parse = (s) => { try { const v = JSON.parse(s); return v && typeof v === "object" ? v : {}; } catch { return {}; } };
			const before = parse(process.env.SPACE_SEND_BEFORE), after = parse(process.env.SPACE_SEND_AFTER);
			const statusState = (t) => {
				const s = t.status;
				if (typeof s === "string") return s.toLowerCase();
				if (s && typeof s === "object") return String(s.state || s.status || "").toLowerCase();
				return "";
			};
			const st = String(after.state || "").toLowerCase();
			if (["finished", "dead", "killed", "closed", "gone", "exited"].includes(st)) process.exit(1);
			for (const k of ["receipt", "receiptId", "messageId", "accepted", "delivered", "submitted"]) if (after[k]) process.exit(0);
			if (after.ok === true) process.exit(0);
			const bt = Number(before.turn || 0), at = Number(after.turn || 0);
			if (Number.isFinite(bt) && Number.isFinite(at) && at > bt) process.exit(0);
			const bs = statusState(before), as = statusState(after);
			if (["working", "starting", "busy", "running"].includes(as) && bs !== as) process.exit(0);
			const bf = before.first_message, af = after.first_message;
			if (af && af.started === true && !(bf && bf.started === true)) process.exit(0);
			if (af && af.sent === true && !(bf && bf.sent === true)) process.exit(0);
			const clean = (s) => String(s || "").replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").replace(/\s+/g, " ").trim();
			const want = clean(process.env.SPACE_SEND_TEXT);
			const seen = clean(process.env.SPACE_SEND_SCREEN);
			if (want && seen) {
				if (seen.includes(want)) process.exit(0);
				if (want.length > 24 && seen.includes(want.slice(0, 24))) process.exit(0);
			}
			process.exit(1);
		' || rc=$?
		[ "$rc" -eq 0 ] && return 0
		[ "$i" -ge "$tries" ] || sleep "$pause" 2>/dev/null || true
	done
	return 2
}

# space_boss_send <slug> <text> — one line typed into that space's Boss tab, and whether it went.
#
# The only send path either verb uses: fail-closed role resolution (`space_role_resolve`), then a
# receipt-verified send (`space_send_verified`). Prints the terminal on success and nothing when
# it was not delivered or not confirmed, so the caller words its own refusal.
space_boss_send() {
	local slug=$1 text=$2 res status terminal detail rc
	command -v hc >/dev/null 2>&1 || { printf 'space: hc is not on PATH\n' >&2; return 1; }
	res=$(space_role_resolve "$slug" boss)
	IFS=$'\t' read -r status terminal detail <<<"$res"
	case $status in
	ok) ;;
	*)
		printf 'space %s: Boss tab is not usable (%s)%s\n' "$slug" "$status" "${detail:+ — $detail}" >&2
		return 1
		;;
	esac
	rc=0
	space_send_verified "$terminal" "$text" || rc=$?
	if [ "$rc" -eq 1 ]; then
		printf 'space %s: hc did not accept the message for terminal %s\n' "$slug" "$terminal" >&2
		return 1
	fi
	if [ "$rc" -ne 0 ]; then
		printf 'space %s: sent to terminal %s but the receipt could not be verified\n' "$slug" "$terminal" >&2
		return 1
	fi
	printf '%s' "$terminal"
}

# space_herdr_tab <terminal> — the herdr tab that currently holds a terminal, or nothing.
# Reads the same `hc ls --all --json` list as the role resolver; an unlisted terminal has no tab.
space_herdr_tab() {
	local terminal=$1 terms
	command -v hc >/dev/null 2>&1 || return 1
	terms=$(space_herdr_terminals) || terms=""
	[ -n "$terms" ] || return 1
	printf '%s' "$terms" | TERM=$terminal node -e '
		let raw = "";
		process.stdin.on("data", (c) => (raw += c)).on("end", () => {
			let j = {};
			try { j = JSON.parse(raw); } catch { return; }
			const entries = [];
			for (const k of ["terminals", "tabs", "spaces"]) if (Array.isArray(j[k])) entries.push(...j[k]);
			for (const e of entries) {
				if (!e || typeof e !== "object") continue;
				const terms = [];
				if (typeof e.terminal === "string" && e.terminal.trim()) terms.push(e.terminal.trim());
				if (Array.isArray(e.terminals)) for (const t of e.terminals) {
					const id = typeof t === "string" ? t.trim() : String(t?.terminal ?? t?.id ?? "").trim();
					if (id) terms.push(id);
				}
				if (!terms.includes(process.env.TERM)) continue;
				const tab = String(e.tab ?? e.id ?? "").trim();
				if (tab) process.stdout.write(tab);
				return;
			}
		});'
}

# space_send_explicit <terminal> <tab> <text> — send to a recorded terminal or tab.
#
# Unlike `space_boss_send`, this does not resolve a role: it targets the terminal recorded on the
# ask, falling back to the recorded tab when herdr still lists that tab under another terminal id.
# When herdr cannot answer at all, the recorded terminal is used; when herdr lists terminals and
# neither the terminal nor the tab is among them, the source is gone and the caller falls back.
space_send_explicit() {
	local terminal=${1:-} tab=${2:-} text=$3 terms target=""
	command -v hc >/dev/null 2>&1 || return 1
	terms=$(space_herdr_terminals) || terms=""
	if [ -n "$terms" ]; then
		target=$(printf '%s' "$terms" | TERM=$terminal TAB=$tab node -e '
			let raw = "";
			process.stdin.on("data", (c) => (raw += c)).on("end", () => {
				let j = {};
				try { j = JSON.parse(raw); } catch { return; }
				const entries = [];
				for (const k of ["terminals", "tabs", "spaces"]) if (Array.isArray(j[k])) entries.push(...j[k]);
				const live = [];
				for (const e of entries) {
					if (!e || typeof e !== "object") continue;
					const tab = String(e.tab ?? e.id ?? "").trim();
					if (typeof e.terminal === "string" && e.terminal.trim()) live.push({ terminal: e.terminal.trim(), tab });
					if (Array.isArray(e.terminals)) for (const t of e.terminals) {
						const id = typeof t === "string" ? t.trim() : String(t?.terminal ?? t?.id ?? "").trim();
						if (id) live.push({ terminal: id, tab });
					}
				}
				const term = process.env.TERM || "", wantTab = process.env.TAB || "";
				const hit = (term && live.find((x) => x.terminal === term)) || (wantTab && live.find((x) => x.tab === wantTab));
				if (hit) process.stdout.write(hit.terminal);
			});')
	else
		target=$terminal
	fi
	[ -n "$target" ] || return 1
	hc send "$target" "$text" >/dev/null 2>&1 || return 1
	printf '%s' "$target"
}

# space_writable <dir> — a project this person can actually work in.
space_writable() {
	local dir=$1 probe
	[ -d "$dir" ] && [ -w "$dir" ] || return 1
	probe=$(mktemp -p "$dir" .pi-space-probe.XXXXXX 2>/dev/null) || return 1
	rm -f "$probe"
	return 0
}
