# Recover an existing Linux installation

**Linux-only, and an existing installation is the only supported situation.**
This tree has no bootstrap: it cannot install pi on an empty machine, and no
automatic installer runs for repair. The tree repairs an installation that is
already on the machine (`~/.pi` cloned and installed once) by hand.

Start by reading only. Follow [manual recovery](docs/recover-linux.md) from the
top: first verify dependencies, versions, `PATH`, git hooks, the sandbox and
wrappers without writing anything. When a check fails, stop there and do not
change anything else. Only then make targeted repairs with a verified backup and
per-file rollback, as that guide specifies. It is the single source for every
step; do not substitute copied commands from elsewhere.

## Safety

- Run everything as your own user, never as root.
- Never write, overwrite or delete a file or git hook you have not proven
  unchanged; back it up first and roll back per file.
- A leaked key is rotated, not deleted: revoke it at the provider and treat
  anything the old key reached as exposed. Keys never belong in a commit, a log,
  an issue, a screenshot or a chat message.
