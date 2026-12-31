# shell-resolve.sh — one answer to "which bash runs this file", and the re-exec that makes it true.
#
# Sourced, never executed, at the very top of every bash entry point in bin/, at top level and
# before anything else runs:
#
#   self_dir=$(dirname -- "$(readlink -f -- "$0" 2>/dev/null || printf '%s' "$0")")
#   . "$self_dir/shell-resolve.sh"
#
# Top level matters: this file hands `$@` to the bash it starts, and `$@` inside a function is the
# function's arguments, not the script's.
#
# A shebang is a promise only a Linux kernel keeps for an executable; a script handed to `sh` does
# not get bash, so nothing runs until the shell running it *is* bash. If it is not, re-exec under a
# bash that was resolved here, original argv untouched, once. The source above is conditional so a
# wrapper copied without this file still gives the honest line and exit 127 the prelude prints.
#
# Why it exists: each of those files starts `#!/usr/bin/env bash` and then trusted it. Started from a
# minimal `sh` (or a POSIX shell with no `bash` on PATH), the first bash-only construct failed ten
# lines deep with "command not found" and the script's own message never appeared. So: nothing runs
# until the shell running it *is* bash, and a shell that is not bash re-execs under one it resolves,
# original argv untouched, once.
#
# The test is `$BASH_VERSION`: any shell that sets it is bash or is emulating it, which is exactly
# the question being asked. An already-bash run does nothing here at all — no resolution, no fork —
# which is what keeps a script that sources another (bin/publish sources bin/delegate) cheap.
#
# Order — the first hit wins, and `PI_SHELL_VERBOSE=1` says which step it was:
#   1. $PI_GIT_BASH — explicit, and it wins over a `bash` on PATH on purpose,
#   2. `bash` on PATH.
#
# A hit is resolved through `readlink -f`, so the exec target is the real file: `~/.local/bin/bash`
# is a link on a pnpm-style install, and handing a link to exec is how a wrapper re-execs itself
# forever. A miss is one line and exit 127 — never the kernel's "not found" from ten lines deep.
#
# Sourced by `sh` before the re-exec, so nothing below uses bash-only syntax. shellcheck lints it as
# bash because bash is the shell this file ends up running under.
# shellcheck shell=bash

shell_prog() { printf '%s' "${0##*/}"; }

shell_verbose() { [ -n "${PI_SHELL_VERBOSE:-}" ]; }

# shell_say <message> — the one thing verbose mode adds: which step found bash, and which step was
# passed over and why. Silent otherwise, and always returns 0 so `set -e` in a caller stays quiet.
shell_say() {
	shell_verbose && printf '%s: %s\n' "$(shell_prog)" "$*" >&2
	return 0
}

shell_is_bash() { [ -n "${BASH_VERSION:-}" ]; }

# shell_mode_ok <mode> — can a worker be started in this mode on Linux? Who runs a mode is
# bin/delegate's question; whether the host can is this one. Every supported Linux host has the
# sandbox and the network jail.
#   bare      — always: pi with the host's own home and credentials.
#   sandboxed — needs a Linux kernel sandbox; every supported Linux host has one.
#   no-net    — that sandbox plus the network jail, so it is present wherever the sandbox is.
# Returns 0 when the mode can run here, 2 for a name that is not a mode.
shell_mode_ok() {
	case ${1:-} in
	bare | sandboxed | no-net) return 0 ;;
	esac
	return 2
}

# shell_real <path> — the file behind the link, or the path itself when there is no link to resolve
# (a test fixture, a file that is already real, a host without `readlink -f`).
shell_real() {
	local r
	if command -v readlink >/dev/null 2>&1; then
		r=$(readlink -f -- "$1" 2>/dev/null || true)
		[ -n "$r" ] && {
			printf '%s\n' "$r"
			return 0
		}
	fi
	printf '%s\n' "$1"
}

# shell_usable <path> — a file this shell can hand to exec: it exists and is executable.
shell_usable() {
	[ -n "${1:-}" ] && [ -f "$1" ] && [ -x "$1" ]
}

# shell_resolve — set SHELL_BASH (and SHELL_FROM, the step that found it), or print the one line
# and return 127.
shell_resolve() {
	local c

	SHELL_BASH=
	SHELL_FROM=

	# 1. the explicit override. A wrong one is named and stopped at, not passed over: falling
	#    through to PATH is how the wrapper quietly starts a different shell than the one the
	#    person set this variable to use.
	if [ -n "${PI_GIT_BASH:-}" ]; then
		if shell_usable "${PI_GIT_BASH}"; then
			SHELL_BASH=$(shell_real "${PI_GIT_BASH}")
			SHELL_FROM=PI_GIT_BASH
			return 0
		fi
		printf '%s: PI_GIT_BASH=%s is not a runnable bash\n' "$(shell_prog)" "${PI_GIT_BASH}" >&2
		return 127
	fi

	# 2. whatever `bash` is on PATH.
	c=$(command -v bash 2>/dev/null || true)
	if shell_usable "$c"; then
		SHELL_BASH=$(shell_real "$c")
		SHELL_FROM=PATH
		return 0
	fi

	printf '%s: no bash found — set PI_GIT_BASH=/path/to/bash\n' "$(shell_prog)" >&2
	return 127
}

# The whole point of sourcing this file, at top level so `$@` and `$0` are the script's own.
if ! shell_is_bash; then
	# Re-exec'ed once already and still not bash: what was found is not bash. Naming the file beats
	# looping, which is the other way this can fail.
	if [ -n "${PI_SHELL_REEXEC:-}" ]; then
		printf '%s: %s did not start bash — set PI_GIT_BASH=/path/to/bash\n' \
			"$(shell_prog)" "${PI_SHELL_REEXEC}" >&2
		exit 127
	fi
	shell_resolve || exit 127
	# In the environment before the exec, so the arriving shell cannot re-exec a second time.
	PI_SHELL_REEXEC=$SHELL_BASH
	export PI_SHELL_REEXEC
	shell_say "not bash ($0): re-exec under $SHELL_BASH (from $SHELL_FROM)"
	exec "$SHELL_BASH" "$0" "$@"
fi
