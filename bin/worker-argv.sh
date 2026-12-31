# worker-argv.sh — one spelling of the argv a worker's tab is started with.
#
# Sourced, never executed, by `bin/delegate` (the spawn and the restart) and by
# `scripts/agent-pane.sh` (the tab and the visible space). Two spellings of this
# drifted once and the cost was a worker that never started: `bin/delegate` handed
# herdr `["sh","-lc","…"]`, herdr types that argv into the tab's own shell. On Linux
# the shell is POSIX, so `sh` is the first word, exactly as before; `-lc` and the
# quoting in the command line stay.
# shellcheck shell=bash

# `BASH_SOURCE` is bash's. Production sources this file from bash (`bin/delegate`,
# `scripts/agent-pane.sh`), but a zsh or a plain sh that is handed it answers
# `${BASH_SOURCE[0]%/*}` with "Bad substitution" and exit 127 — a message about the
# shell, not about the fix. One clear line instead, and the same 127.
if [ -z "${BASH_VERSION:-}" ] || [ -z "${BASH_SOURCE[0]:-}" ]; then
	printf 'worker-argv.sh: source it from bash — bin/delegate and scripts/agent-pane.sh both do\n' >&2
	return 127 2>/dev/null || exit 127
fi

# worker_argv_interpreter — the first word of a worker's argv: `sh` on Linux.
worker_argv_interpreter() {
	printf 'sh'
}

# worker_tab_argv <command line> — the JSON array `herdr-app do tab.new --argv` takes:
# `[<interpreter>, "-lc", <one command string>]`. One word per argument, so the command
# line is handed over as one string and not re-split by whatever shell types it.
worker_tab_argv() {
	local line=${1:-} interpreter
	[ -n "$line" ] || {
		printf '%s: worker_tab_argv needs the command line the tab runs\n' "${0##*/}" >&2
		return 2
	}
	interpreter=$(worker_argv_interpreter) || return $?
	command -v node >/dev/null 2>&1 || {
		printf '%s: node is not on PATH, so the argv a tab is started with cannot be written\n' "${0##*/}" >&2
		return 127
	}
	node -e 'process.stdout.write(JSON.stringify([process.argv[1],"-lc",process.argv[2]]))' "$interpreter" "$line"
}
