#!/usr/bin/env bash
# Regression test for retention-space-bridge retained content: exercises
# agent/extensions/lib/context-limits.ts with a 66773 est.-token payload; it must compact
# under each role budget with verification=ok while dropping stale Do rules and prose
# pseudopaths (head/rg, offset/limit, user/assistant) and keeping the real path + next Do.
# Exact fixture: scripts/tests/fixtures/context-space-bridge/retention-content.json
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
node --test "$ROOT/scripts/tests/context/retention-content.test.mjs"
