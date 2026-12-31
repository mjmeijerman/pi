# Recover an existing Linux install by hand

Owner: Mark Meijerman (`mjmeijerman`)  
Review: 2027-06-30 — whenever `bin/`, `systemd/`, `git-hooks/` or
`sandbox/pi-sandbox.sh` change: this guide names the files they live in.

**Linux-only, and a repair guide — not an installer.** The steps below repair an
installation that is already on the machine (`~/.pi` cloned and installed once)
by hand. They never install `pi`, never replace a local file or configuration
value, and never run the automatic installer as a repair. Run everything as
your own user, never as root. Preconditions per step are stated; when a check
does not pass, stop at that step and change nothing else. Backups go to
`~/.pi-recover-backup/` and rollback is per file ([§ 6](#6-rollback-per-file)).

## 1. Dependencies and versions (read-only)

```bash
bash --version | head -1; git --version; node --version   # 5.x, 2.x, v24.x
npm --version; jq --version; bwrap --version               # 11.x, 1.6+, 0.8+
gh --version | head -1; arecord --version | head -1; ollama --version  # optional
command -v hc herdr herdr-app
```

Node 24 and npm 11 come from mise (`mise.toml`) or an existing `PATH`; a distro
`nodejs` below 24 is not enough. `gh`, `arecord` (dictation), `ollama` (local
model), `hc`/`herdr`/`herdr-app` are optional; without a user manager the units
are copied but nothing is enabled.

## 2. PATH and symlinks

`~/.local/bin` holds one entry per tool: symlinks to `~/.pi/scripts/pi-bare`,
`~/.pi/scripts/pisandbox` and `~/.pi/bin/*`, a copy of `~/.pi/git-vuln-scan`,
and a bin entry to `herdr-app`. `pi` itself is resolved by the managed wrapper
to `~/.local/share/pnpm/bin/pi` or `~/.local/bin/pi`.

Observe first — changes nothing. A missing entry gets `ln -s` only where
nothing exists; an existing file or symlink of yours is kept; a dangling symlink
is removed by hand with `unlink` after `readlink` shows where it pointed:

```bash
for n in pi-bare pisandbox delegate guard jev local-run pi-nonet pi-sandboxed \
         preflight pr-ready publish space git-vuln-scan herdr-app; do
	p="$HOME/.local/bin/$n"
	if [ -L "$p" ] && [ -e "$p" ]; then printf 'symlink ok   %-14s -> %s\n' "$n" "$(readlink "$p")"
	elif [ -L "$p" ]; then printf 'dangling     %-14s -> %s\n' "$n" "$(readlink "$p")"
	elif [ -e "$p" ]; then printf 'regular file %-14s (yours — left alone)\n' "$n"
	else printf 'missing      %s\n' "$n"; fi
done
case ":$PATH:" in *":$HOME/.local/bin:"*) echo "PATH ok" ;; *) echo "add ~/.local/bin to PATH in ~/.profile" ;; esac
```

`link_tool NAME SOURCE` links only when `$HOME/.local/bin/NAME` is absent; it
never uses `ln -f` and keeps a regular file of yours:

```bash
link_tool() { # name source — links only where nothing exists yet
	local name=$1 src=$2 dest="$HOME/.local/bin/$1"
	if [ -e "$dest" ] || [ -L "$dest" ]; then
		printf 'kept: %s exists — inspect by hand (%s)\n' "$dest" "$(readlink "$dest" 2>/dev/null || echo "regular file")"
		return 0
	fi
	[ -x "$src" ] || { printf 'no executable source: %s\n' "$src"; return 1; }
	ln -s "$src" "$dest" && printf 'linked: %s -> %s\n' "$dest" "$src"
}
link_tool pi-bare "$HOME/.pi/scripts/pi-bare"
link_tool pisandbox "$HOME/.pi/scripts/pisandbox"
link_tool guard "$HOME/.pi/bin/guard"
```

Restore the executable bit only where it was lost: `chmod +x` on
`~/.pi/scripts/pi-bare ~/.pi/scripts/pisandbox ~/.pi/sandbox/pi-sandbox.sh
~/.pi/bin/* ~/.pi/git-hooks/*.sh`. `~/.bashrc`, `~/.zshrc`, `~/.gitconfig`,
`~/.pi/agent/settings.json` and your own files in `~/.local/bin` are never
overwritten; only the block between `# >>> pi sandbox >>>` and
`# <<< pi sandbox <<<` belongs to the harness.

## 3. Git hooks — never overwrite a hook you did not prove unchanged

`git-hooks/install-hooks.sh` checks nothing before writing: it overwrites the 15
wrapper names in `$PI_GIT_HOOKS_DIR` (default `~/.pi/git-hooks`) and in
`${GIT_TEMPLATE_DIR:-$HOME/.git-templates}/hooks`, and replaces `core.hooksPath`
and `init.templateDir`. So first establish the **actual** targets, still write
nothing, and only install when every selected target is proven unchanged:

- the effective template dir is `${GIT_TEMPLATE_DIR:-$HOME/.git-templates}`, not
  always `~/.git-templates`;
- a non-default `PI_GIT_HOOKS_DIR` is not the tracked checkout and is refused;
- tracked wrappers under `git-hooks/` must have no staged or unstaged change
  (`git status --porcelain`, which compares against `HEAD`, not just the index);
- an existing template hook is proven unchanged only by byte comparison with the
  tracked wrapper — the `pi global git hook wrapper` marker proves origin, not
  that a file is unmodified;
- reading a global key or a hook must distinguish a read error from a missing
  key or file; any read error stops before writing;
- the backup at `~/.pi-recover-backup/git-config.txt` records both keys with
  presence or absence; if it exists or cannot be created and verified, nothing
  is written.

Paste this block (it only defines functions), inspect with
`recover_hooks_inspect`, and run `recover_hooks_install` only when it prints
`clean`:

```bash
# >>> recover-linux hooks >>>
recover_gitconfig_read() { # key — "set <value>" or "unset"; exit 2 on a read error
	local key=$1 out rc
	out=$(git config --global --get "$key" 2>&1); rc=$?
	case $rc in
	0) printf 'set %s\n' "$out" ;;
	1) printf 'unset\n' ;;
	*) printf 'stop: read error for %s: %s\n' "$key" "$out" >&2; return 2 ;;
	esac
}

recover_hooks_template_dir() {
	printf '%s\n' "${GIT_TEMPLATE_DIR:-$HOME/.git-templates}"
}

HOOK_NAMES="applypatch-msg pre-applypatch post-applypatch pre-commit prepare-commit-msg commit-msg post-commit pre-rebase post-checkout post-merge pre-push post-rewrite sendemail-validate pre-auto-gc post-index-change"

recover_hooks_inspect() { # read-only; non-zero with a reason when installing would overwrite something
	local template hooks_home name tracked existing changes rc cur_hooks cur_template
	if [ -n "${PI_GIT_HOOKS_DIR:-}" ] && [ "$PI_GIT_HOOKS_DIR" != "$HOME/.pi/git-hooks" ]; then
		printf 'stop: PI_GIT_HOOKS_DIR=%s is not the tracked checkout hooks directory\n' "$PI_GIT_HOOKS_DIR" >&2
		return 1
	fi
	template=$(recover_hooks_template_dir)
	hooks_home="$HOME/.pi/git-hooks"
	cur_hooks=$(recover_gitconfig_read core.hooksPath) || return 1
	cur_template=$(recover_gitconfig_read init.templateDir) || return 1
	case $cur_hooks in
	'unset' | "set $hooks_home") ;;
	*) printf 'stop: core.hooksPath is %s, not unset or %s\n' "$cur_hooks" "$hooks_home" >&2; return 1 ;;
	esac
	case $cur_template in
	'unset' | "set $template") ;;
	*) printf 'stop: init.templateDir is %s, not unset or %s\n' "$cur_template" "$template" >&2; return 1 ;;
	esac
	changes=$(git -C "$HOME/.pi" status --porcelain --untracked-files=all -- git-hooks 2>&1); rc=$?
	if [ "$rc" -ne 0 ]; then
		printf 'stop: cannot inspect %s/git-hooks (%s)\n' "$HOME/.pi" "$changes" >&2
		return 1
	fi
	if [ -n "$changes" ]; then
		printf 'stop: tracked wrappers or untracked files under git-hooks differ:\n%s\n' "$changes" >&2
		return 1
	fi
	for name in $HOOK_NAMES; do
		tracked="$hooks_home/$name"
		if [ ! -f "$tracked" ] || [ ! -r "$tracked" ]; then
			printf 'stop: tracked wrapper %s is missing or unreadable\n' "$tracked" >&2
			return 1
		fi
		existing="$template/hooks/$name"
		if [ -e "$existing" ] || [ -L "$existing" ]; then
			if [ -L "$existing" ] || [ ! -f "$existing" ] || [ ! -r "$existing" ]; then
				printf 'stop: template hook %s is a symlink, not a file, or unreadable\n' "$existing" >&2
				return 1
			fi
			cmp -s "$existing" "$tracked"; rc=$?
			if [ "$rc" -eq 1 ]; then
				printf 'stop: template hook %s differs from the tracked wrapper (local changes kept)\n' "$existing" >&2
				return 2
			elif [ "$rc" -ne 0 ]; then
				printf 'stop: cannot read template hook %s (cmp exit %d)\n' "$existing" "$rc" >&2
				return 1
			fi
		fi
	done
	printf 'clean: recover_hooks_install may run\n'
}

recover_hooks_backup() { # one backup file, both keys, presence and absence; fails closed
	local backup_dir="$HOME/.pi-recover-backup"
	local backup="$backup_dir/git-config.txt"
	local cur_hooks cur_template tmp
	cur_hooks=$(recover_gitconfig_read core.hooksPath) || return 1
	cur_template=$(recover_gitconfig_read init.templateDir) || return 1
	if ! mkdir -p "$backup_dir"; then
		printf 'stop: cannot create %s\n' "$backup_dir" >&2
		return 1
	fi
	if [ -e "$backup" ] || [ -L "$backup" ]; then
		printf 'stop: a backup already exists at %s — move it aside yourself and re-run\n' "$backup" >&2
		return 1
	fi
	tmp=$(mktemp "$backup_dir/.git-config.XXXXXX") || {
		printf 'stop: cannot create a temporary backup file in %s\n' "$backup_dir" >&2
		return 1
	}
	if ! { printf 'core.hooksPath %s\n' "$cur_hooks"; printf 'init.templateDir %s\n' "$cur_template"; } >"$tmp" ||
		! mv -- "$tmp" "$backup"; then
		rm -f -- "$tmp"
		printf 'stop: could not write %s\n' "$backup" >&2
		return 1
	fi
	if [ "$(grep -cE '^(core\.hooksPath|init\.templateDir) (set .+|unset)$' "$backup" 2>/dev/null)" != 2 ]; then
		printf 'stop: the backup at %s is incomplete — do not change git config\n' "$backup" >&2
		return 1
	fi
	cat "$backup"
}

recover_hooks_install() { # inspect, back up, and only then write
	recover_hooks_inspect || return $?
	recover_hooks_backup || return $?
	bash "$HOME/.pi/git-hooks/install-hooks.sh"
}
# <<< recover-linux hooks <<<
```

A hook that was not inspected and backed up this way is not claimed restorable;
anything the installer did replace is restored per file from the verified
tracked wrapper ([§ 6](#6-rollback-per-file)), never as a whole directory.

## 4. Sandbox and the `pi()` wrapper — never write without a verified backup

`pi` runs under `~/.pi/sandbox/pi-sandbox.sh` (bubblewrap). What happens when
`bwrap` or `pisandbox` is missing: the two explicit launchers refuse, and
`bin/pi-sandboxed` stops with `no sandbox runner at …`; the managed `pi()`
wrapper prints `pi: sandbox unavailable (pisandbox or bwrap missing) — running
unsandboxed` and starts the plain binary. So a missing sandbox does not stop
`pi` — it silently removes the boundary. Restore `bwrap` or `pisandbox` first;
the deliberate unsandboxed escape hatch is `pi-bare` (`PI_BARE=1 pi`).

**Never run `pi`, the sandbox launcher or `guard` as root.** The launcher binds
your own `$HOME`; root would hand the sandbox everything. The default sandbox is
a filesystem and credential boundary, not a network one: it keeps network for
model calls. `pi-nonet` / `pisandbox --no-net` is for repository scripts that
must stay offline, never for an agent session.

Check the rc files first — changes nothing. An incomplete marker pair or a
`pi()` function outside the markers is a conflict: stop and repair that file by
hand.

```bash
grep -n 'pi sandbox' ~/.bashrc ~/.zshrc
grep -nE '^pi[[:space:]]*\(\)' ~/.bashrc ~/.zshrc
grep -c '^# >>> pi sandbox >>>' ~/.bashrc ~/.zshrc
grep -c '^# <<< pi sandbox <<<' ~/.bashrc ~/.zshrc
```

When the block is missing, paste this block. Each rc file gets its **own**
backup (`~/.pi-recover-backup/rc.bashrc.bak` or `rc.zshrc.bak`), verified byte
for byte before anything is appended. A missing rc file, an existing backup,
a symlinked rc file or a failed backup stops the procedure and changes nothing.
The syntax check for `~/.zshrc` is `zsh -n`, never `bash -n`.

```bash
# >>> recover-linux rc >>>
recover_rc_backup_path() { # rc file -> its own backup path, never shared across shells
	case "$(basename -- "$1")" in
	.bashrc) printf '%s\n' "$HOME/.pi-recover-backup/rc.bashrc.bak" ;;
	.zshrc) printf '%s\n' "$HOME/.pi-recover-backup/rc.zshrc.bak" ;;
	*) printf 'stop: %s is not ~/.bashrc or ~/.zshrc\n' "$1" >&2; return 1 ;;
	esac
}

recover_rc_syntax_check() { # shell, file
	case "$1" in
	bash) bash -n "$2" ;;
	zsh)
		command -v zsh >/dev/null 2>&1 || { printf 'stop: zsh is not installed — check with zsh -n yourself\n' >&2; return 1; }
		zsh -n "$2"
		;;
	*) printf 'stop: unknown shell %s\n' "$1" >&2; return 1 ;;
	esac
}

recover_rc_append() { # rc file, shell (bash|zsh) — writes only after a verified backup
	local rc=$1 shell=$2 bak tmp
	case "$shell" in bash | zsh) ;; *) printf 'stop: unknown shell %s\n' "$shell" >&2; return 1 ;; esac
	if [ ! -f "$rc" ] || [ -L "$rc" ] || [ ! -r "$rc" ]; then
		printf 'stop: %s is missing, a symlink or unreadable — create or inspect it yourself first\n' "$rc" >&2
		return 1
	fi
	if grep -q '^# >>> pi sandbox >>>' "$rc" || grep -q '^# <<< pi sandbox <<<' "$rc"; then
		printf 'stop: %s already has a pi sandbox marker — repair by hand\n' "$rc" >&2
		return 1
	fi
	bak=$(recover_rc_backup_path "$rc") || return 1
	if ! mkdir -p "$(dirname -- "$bak")"; then
		printf 'stop: cannot create %s\n' "$(dirname -- "$bak")" >&2
		return 1
	fi
	if [ -e "$bak" ] || [ -L "$bak" ]; then
		printf 'stop: a backup already exists at %s — move it aside yourself and re-run\n' "$bak" >&2
		return 1
	fi
	if ! cp -- "$rc" "$bak"; then
		printf 'stop: backup to %s failed — nothing was changed in %s\n' "$bak" "$rc" >&2
		return 1
	fi
	if ! cmp -s "$rc" "$bak"; then
		rm -f -- "$bak"
		printf 'stop: backup at %s does not match %s — nothing was changed\n' "$bak" "$rc" >&2
		return 1
	fi
	tmp=$(mktemp) || { printf 'stop: cannot create a temporary file\n' >&2; return 1; }
	if ! {
		cat -- "$rc"
		cat <<'BLOCK'

# >>> pi sandbox >>>
# Managed manually from ~/.pi/scripts/install-lib.mjs (PI_WRAPPER_BLOCK); edit there.
pi() {
	local _pi_bin="${PI_BIN:-$HOME/.local/share/pnpm/bin/pi}"
	[ -x "$_pi_bin" ] || _pi_bin="$HOME/.local/bin/pi"
	if [ ! -x "$_pi_bin" ]; then
		printf 'pi: binary not found (set PI_BIN=/path/to/pi)\n' >&2
		return 127
	fi
	case ":$PATH:" in
	*":${_pi_bin%/*}:"*) ;;
	*) PATH="${_pi_bin%/*}:$PATH" ;;
	esac
	export PATH
	if [ "${PI_BARE:-}" = 1 ]; then
		"$_pi_bin" "$@"
		return
	fi
	if [ ! -x "$HOME/.pi/scripts/pisandbox" ] || ! command -v bwrap >/dev/null 2>&1; then
		printf 'pi: sandbox unavailable (pisandbox or bwrap missing) — running unsandboxed\n' >&2
		"$_pi_bin" "$@"
		return
	fi
	"$HOME/.pi/scripts/pisandbox" -- pi "$@"
}
# <<< pi sandbox <<<
BLOCK
	} >"$tmp"; then
		rm -f -- "$tmp"
		printf 'stop: could not assemble the new %s — nothing was changed (backup kept at %s)\n' "$rc" "$bak" >&2
		return 1
	fi
	if ! recover_rc_syntax_check "$shell" "$tmp"; then
		rm -f -- "$tmp"
		printf 'stop: %s syntax check failed — %s unchanged (backup kept at %s)\n' "$shell" "$rc" "$bak" >&2
		return 1
	fi
	if ! cat "$tmp" >"$rc"; then
		rm -f -- "$tmp"
		cp -- "$bak" "$rc" 2>/dev/null
		printf 'stop: writing %s failed — restored from %s\n' "$rc" "$bak" >&2
		return 1
	fi
	rm -f -- "$tmp"
	printf 'appended the pi sandbox block to %s (backup: %s)\n' "$rc" "$bak"
}

recover_rc_rollback() { # rc file — restores exactly the backup for that rc file
	local rc=$1 bak
	bak=$(recover_rc_backup_path "$rc") || return 1
	if [ ! -f "$bak" ] || [ -L "$bak" ]; then
		printf 'stop: no backup for %s at %s — nothing restored\n' "$rc" "$bak" >&2
		return 1
	fi
	if ! cp -- "$bak" "$rc"; then
		printf 'stop: could not restore %s from %s\n' "$rc" "$bak" >&2
		return 1
	fi
	printf 'restored %s from %s\n' "$rc" "$bak"
}
# <<< recover-linux rc <<<
```

`~/.pi/sandbox/selftest.sh` is the active check: it writes a work directory
`~/.pi/.sandbox-selftest.XXXXXX` and the fixed probes `~/.pi/.sandbox-write-test`
and `~/.sandbox-write-test`, and removes them again in its cleanup trap. Run it
as your user only when both fixed probe paths are absent; they are checked with
both `-e` and `-L` so a dangling symlink also stops it:

```bash
for p in "$HOME/.pi/.sandbox-write-test" "$HOME/.sandbox-write-test"; do
	if [ -e "$p" ] || [ -L "$p" ]; then echo "stop: $p already exists (or is a symlink) — keep it"; fi
done
```

The selftest **reads and parses the whole credential file** `~/.pi/agent/auth.json`
and reports only the provider names it finds. It never prints or changes
credential values. Do not run it as root, and do not paste its findings'
underlying file anywhere.

## 5. Units and recovery after a reboot

Copy only missing unit files from `~/.pi/systemd/` (an existing unit is never
overwritten), then enable them; without a user manager (container or bare TTY)
the files are copied and nothing is enabled — run those `enable` lines at the
next real session and start `"$HOME/.pi/bin/guard"` in its own terminal (one
line per action in `~/.pi/state/guard.log`).

```bash
mkdir -p ~/.config/systemd/user
for u in pi-guard.service pi-evals.service pi-evals.timer pi-retro.service pi-retro.timer herdr-resume.service; do
	[ -e "$HOME/.config/systemd/user/$u" ] || cp "$HOME/.pi/systemd/$u" "$HOME/.config/systemd/user/$u"
done
systemctl --user daemon-reload
systemctl --user enable --now pi-guard.service pi-evals.timer pi-retro.timer
systemctl --user enable herdr-resume.service
```

After a reboot, these are read-only:

```bash
systemctl --user list-units 'pi-*' 'herdr-*' --all
systemctl --user status pi-guard.service herdr-resume.service
tail -n 20 ~/.pi/state/guard.log
tail -n 20 ~/.pi/agent/herdr-resume/restore.log
bin/space list
herdr-app ls
```

## 6. Rollback per file

Rollback uses only the backup made before that exact change; it never replaces
an rc file with another shell's or an older backup:

```bash
# Git config from ~/.pi-recover-backup/git-config.txt, per key, both lines required
backup="$HOME/.pi-recover-backup/git-config.txt"
if [ -f "$backup" ] && grep -qE '^core\.hooksPath (set .+|unset)$' "$backup" && grep -qE '^init\.templateDir (set .+|unset)$' "$backup"; then
	rest=$(sed -n 's/^core\.hooksPath //p' "$backup")
	case $rest in unset) git config --global --unset core.hooksPath ;; set\ *) git config --global core.hooksPath "${rest#set }" ;; esac
	rest=$(sed -n 's/^init\.templateDir //p' "$backup")
	case $rest in unset) git config --global --unset init.templateDir ;; set\ *) git config --global init.templateDir "${rest#set }" ;; esac
else
	echo "no complete backup at $backup — nothing restored"
fi
```

- rc file: `recover_rc_rollback "$HOME/.bashrc"` or
  `recover_rc_rollback "$HOME/.zshrc"` restores that file's own backup. A
  missing backup restores nothing.
- A replaced template hook or tracked wrapper is restored one file by name from
  the verified tracked copy (`git -C ~/.pi diff -- git-hooks/<name>` first);
  there is no directory-wide restore and no claim over hooks that were not
  backed up.
- A symlink is removed by naming it: `unlink ~/.local/bin/<name>`.
- Units: `systemctl --user disable --now` the enabled ones; copied unit files
  stay where they are.

## 7. What each step changes

Read-only: § 1, the § 2 inventory, the rc inspection and marker counts in § 4,
the § 5 status/log commands and the probe pre-check. Writing: `chmod +x` on the
tools and a new symlink only where none existed; the two global git keys and
the 15 wrappers only after the § 3 checks and backup; the marked `pi()` block
appended to a backed-up rc file; missing unit copies and `systemctl --user
enable`; the selftest's work directory and probes after its pre-check. No step
deletes `~/.pi/agent/sessions`, `~/.pi/agent/deepseek.key` or credential values;
a mistake here costs a wrapper, a symlink, a unit setting or an rc block, not a
session, and never an unchecked file.
