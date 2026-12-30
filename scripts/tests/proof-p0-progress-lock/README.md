# proof-p0-progress-lock

Isolated, deterministic proof for the phase-1 autonomous-progress lock and publication design.
It is **not production code**, writes no existing file, and changes no shared `records_lock`.
Scenario 1 sources the existing `bin/records-lib.sh` only to hold its shared `records_lock` as the
dependency under test.

Run:

```
bash scripts/tests/proof-p0-progress-lock/run-proof.sh
```

Exit 0 means every check passed. All proof state is created under a throwaway `$TMPDIR` directory;
no port is opened (port block 3430-3439 stays unused).

## Model proved

- **Private ledger lock**: `lock.d/` with the same `mkdir` + `owner` token + stale-break rules as
  the mkdir path of `bin/records-lib.sh` (`$dir.break` single breaker, stamp read twice, only age
  past stale breaks, unlock removes only its own stamp). It sits beside `$PROOF_ROOT/lock.d`, so a
  stop never waits on the shared `records_lock`.
- **Immutable numbered generations**: `gen/NNNNNN` is created exclusively via `ln` from a
  verified temp file (`000001`, `000002`, ...), never overwritten. `stop` records a stop
  generation. `clear` records the maximum generation it observed *before* taking the lock as its
  `through`; state is stopped iff a stop generation is greater than the maximum `through` over
  all clear generations. So a clear only clears stops it saw before it began, a concurrent stop
  always wins (`stop-voorrang`), and a late stop after clear stays visible. `clear` refuses
  actors other than `interactive`/`rpc`.
- **Versioned events**: `events/NNNNNN` are immutable `v1` lines; register/cancel allocate unique
  sequential numbering under the lock, so concurrent operations lose no update and create no
  duplicate ID. Register checks state under the lock and is refused (exit 3) when stopped.
- **Private publication seam**: `publish_exclusive` canonicalizes the trusted root, rejects any
  symlink component below it, opens an exclusive temp with noclobber and writes both halves
  through that same descriptor (the path is never reopened for writing, so a replacement/symlink
  at the temp path during `during-tempwrite` receives no bytes), verifies temp dev/ino and full
  byte contents before linking to the final name (`ln`, exclusive), checks the final dev/ino and
  full contents after linking, and removes only its own provable inode on cleanup. Byte-identical
  replacements with a different inode are rejected by the dev/ino check; in-place content edits
  are rejected by the content check. It uses no `chmod` on any path. Lock replacement, deletion
  or owner-stamp tamper before publish fails closed (exit 4); a barrier immediately before unlock
  proves unlock also fails closed on deletion/tamper/same-token directory replacement and never
  removes someone else's lock.
- **Deterministic barriers**: FIFO handshakes in the lock/publication seam (`lock-acquired`,
  `lock-busy`, `during-tempwrite`, `before-publish`, `during-publish`, `before-unlock`,
  `clear-captured`, `start`) synchronize processes over per-child FIFOs with bounded parent waits
  and cleanup; no wait-channel or sleep is used as proof of ordering. `sleep` appears only in the
  lock retry loop and the bounded process-wait loop itself.
- **Crash**: real `SIGKILL` (kill `-9` success and wait status 137 asserted) after lock, during
  temp write, before publish and during publish shows: a fresh process using the model's event
  reader does not recognize the partial temp as a valid record and after recovery sees exactly the
  new complete event; materialized records are complete and atomic, an unacknowledged killed
  stop is not silently recorded, a durable stop published before the kill is visible to a fresh
  reader, and stale recovery is explicit (fresh stale lock fails hard with exit 6; an aged stale
  lock is broken safely by the next writer).
- **Evidence cases**: `run-proof.sh` covers all six required cases (stop under held
  `records_lock`, lock replacement/deletion, concurrency including stop precedence and clear
  authorization, crash at vulnerable points, safe publication, and printed limitations).

## Explicit limitations

- **Same-user / owner attackers are outside the model.** A process running as the same user can
  delete or replace any path in the tree; this proof shows detection and fail-closed behaviour
  (dev/ino, content, lock identity checks), not prevention. Cross-user, root, kernel or network
  filesystem attacks are not covered.
- **Stale-lock timeout and clock**: stale breaking relies on wall-clock `mtime` and a bounded wait
  (defaults: 3s wait, 2s stale; overridable via `LEDGER_LOCK_WAIT` / `LEDGER_LOCK_STALE`). Clock
  skew is outside the model; a slow or paused live owner can have its lock misclassified as stale
  and broken by another writer. A killed breaker guard older than stale is removed as in
  `records-lib.sh`.
- **Platform boundaries**: POSIX-ish assumptions (`mkdir`, `ln`, `stat`, `touch`, FIFOs) were
  exercised on Linux only; macOS/BSD and Windows/git-bash are not run here. `flock` is not used
  for the private ledger lock at all (the shared `records_lock` continues to use its existing
  implementation).
- **Not covered**: no production ledger implementation, no change to `bin/delegate`, `bin/work`,
  `bin/records-lib.sh` or any extension, no fsync/power-loss durability proof, no network/ports,
  and this proof directory is not wired into the normal `scripts/tests/*.test.sh` suite glob.
- Orphaned `.tmp.*` files from a killed writer are ignored (readers only accept final numbered
  files); this proof checks they are never readable as a record, not that they are reaped.
