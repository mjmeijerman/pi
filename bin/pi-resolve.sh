#!/usr/bin/env bash
# pi-resolve.sh — one answer to "where is pi, and how does this shell start it?".
#
# Sourced by bin/pi-bare, bin/pi-sandboxed and bin/pi-nonet. Run directly it prints the path it
# found and exits 0, or exits 127 with the reason, which is what scripts/tests/test-pi-resolve.sh
# drives.
#
# Why it exists: each wrapper used to carry one developer's Linux home
# (`/home/<user>/.local/share/pnpm/bin/pi`), so a tab started from a different home died on
# "no such file or directory", both Herdr menu entries started nothing, and the failure looked
# like five unrelated bugs. This file carries no home directory at all: every candidate below is
# built from $PI_BIN, $PATH, $PNPM_HOME or $HOME at runtime.
#
# Order — the first hit wins:
#   1. $PI_BIN, or $PI_BIN_PATH (the old name), when it is an executable file this shell can start
#   2. `pi` on PATH
#   3. $PNPM_HOME/pi, then $HOME/.local/share/pnpm/bin/pi
#   4. $HOME/.local/bin/pi
#
# A miss is one line naming PI_BIN and exit 127 — never a bare "not found" from the kernel.

# pi_runnable <path> — an executable file this shell can start.
pi_runnable() {
	[ -n "${1:-}" ] && [ -f "$1" ] && [ -x "$1" ]
}

# pi_take <path> — record the hit as an absolute path and the directory the wrappers put on PATH.
pi_take() {
	local dir
	dir=$(cd -- "$(dirname -- "$1")" 2>/dev/null && pwd) || dir=$(dirname -- "$1")
	PI_RESOLVED=$dir/$(basename -- "$1")
	PI_RESOLVED_DIR=$dir
}

# pi_resolve — set PI_RESOLVED and PI_RESOLVED_DIR, or print the one line and return 127.
pi_resolve() {
	local c
	PI_RESOLVED=
	PI_RESOLVED_DIR=

	# 1. an explicit override. An override that does not point at a runnable file falls through:
	#    a half-configured environment should still find a pi, and the message below names it.
	for c in "${PI_BIN:-}" "${PI_BIN_PATH:-}"; do
		[ -n "$c" ] || continue
		if pi_runnable "$c"; then
			pi_take "$c"
			return 0
		fi
	done

	# 2. whatever `pi` is on PATH.
	c=$(command -v pi 2>/dev/null || true)
	if pi_runnable "$c"; then
		pi_take "$c"
		return 0
	fi

	# 3. the pnpm bin directory: PNPM_HOME when set, else pnpm's default under the home.
	for c in "${PNPM_HOME:+$PNPM_HOME/pi}" "${HOME:+$HOME/.local/share/pnpm/bin/pi}"; do
		[ -n "$c" ] || continue
		if pi_runnable "$c"; then
			pi_take "$c"
			return 0
		fi
	done

	# 4. ~/.local/bin, where ~/.local/bin/pi or a hand-made symlink lives.
	c="${HOME:+$HOME/.local/bin/pi}"
	if pi_runnable "$c"; then
		pi_take "$c"
		return 0
	fi

	printf 'pi-resolve: cannot find pi; set PI_BIN to the pi executable (tried PI_BIN_PATH, PATH, %s, %s)\n' \
		"${PNPM_HOME:-${HOME:-~}/.local/share/pnpm/bin}/pi" "${HOME:-~}/.local/bin/pi" >&2
	return 127
}

# pi_exec <args...> — replace this shell with the pi that pi_resolve found. The caller exports the
# environment it wants (PI_BARE, PI_WORKER) instead of going through `env`: this is a plain exec.
pi_exec() {
	[ -n "${PI_RESOLVED:-}" ] || pi_resolve || return 127
	exec "$PI_RESOLVED" "$@"
}

# Executed, not sourced: print the answer, so a test can drive the resolution on its own.
if [ "${BASH_SOURCE[0]}" = "$0" ]; then
	pi_resolve && printf '%s\n' "$PI_RESOLVED"
fi
