#!/usr/bin/env bash
# The spec for this work names this path (`scripts/tests/test-delegate-truth.sh`); CI runs
# `scripts/tests/*.test.sh` only (scripts/scripts-test.sh, bin/preflight's unit list), so the suite
# itself lives in delegate-truth.test.sh beside this shim and this file keeps the spec's name
# working. Both names run the same cases; there is one copy of them.
exec bash "$(dirname "${BASH_SOURCE[0]}")/delegate-truth.test.sh" "$@"
