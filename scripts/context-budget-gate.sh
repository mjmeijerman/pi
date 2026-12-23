#!/usr/bin/env bash
# ============================================================================
# context-budget-gate.sh — offline, deterministic context/cost budget gate.
#
# Radar basis: #29 harness quality evaluation (a budget gate whose verdict is
# measured, not assumed) and spec requirement 26 of specs/areas/context-budget.md.
#
# It reads a JSON measurement — either a flat fixture
#   {"contextTokens": 12345, "costUsd": 0.42}
# or the JSON report from `node bin/context-baseline.mjs --json` — or measures
# explicitly named session JSONL files read-only through that CLI. Nothing is
# written, no network or model is used, and the same input prints the same bytes.
#
# Exit: 0 within budget (or over budget with --warn), 1 over budget, 2 usage,
# corrupt input or missing measurement.
#
# Usage:
#   scripts/context-budget-gate.sh --input FILE [--max-context N] [--max-cost USD] [--warn]
#   scripts/context-budget-gate.sh --session FILE [FILE ...] [--max-context N] [--max-cost USD] [--warn]
#   scripts/context-budget-gate.sh --help
#
# Defaults: --max-context 32000 (Boss target budget in specs/areas/context-budget.md),
# --max-cost 1.00 (logged USD, never an estimate).
# ============================================================================
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PROG=context-budget-gate

usage() {
	sed -n '2,/^# =====/p' "${BASH_SOURCE[0]}" | sed -e 's/^# \{0,1\}//' -e '/^=====/d'
}

die() {
	printf '%s: %s\n' "$PROG" "$*" >&2
	exit 2
}

MODE=enforce
INPUT=""
MAX_CONTEXT=32000
MAX_COST=1.00
SESSIONS=()
while [ "$#" -gt 0 ]; do
	case $1 in
	--warn) MODE=warn; shift ;;
	--input)
		[ "$#" -ge 2 ] && [ -n "$2" ] || die "--input needs a path"
		[ -z "$INPUT" ] || die "--input given twice"
		INPUT=$2
		shift 2
		;;
	--input=*)
		INPUT=${1#--input=}
		[ -n "$INPUT" ] || die "--input needs a path"
		shift
		;;
	--session)
		[ "$#" -ge 2 ] && [ -n "$2" ] || die "--session needs a path"
		[ -z "$INPUT" ] || die "--session cannot be combined with --input"
		SESSIONS+=("$2")
		shift 2
		;;
	--max-context)
		[ "$#" -ge 2 ] || die "--max-context needs a number"
		MAX_CONTEXT=$2
		shift 2
		;;
	--max-context=*) MAX_CONTEXT=${1#--max-context=}; shift ;;
	--max-cost)
		[ "$#" -ge 2 ] || die "--max-cost needs a number"
		MAX_COST=$2
		shift 2
		;;
	--max-cost=*) MAX_COST=${1#--max-cost=}; shift ;;
	-h | --help) usage; exit 0 ;;
	*) die "unknown option $1 (try --help)" ;;
	esac
done

if [ -n "$INPUT" ] && [ "${#SESSIONS[@]}" -gt 0 ]; then
	die "--input cannot be combined with --session"
fi
if [ -z "$INPUT" ] && [ "${#SESSIONS[@]}" -eq 0 ]; then
	die "needs --input FILE or --session FILE (try --help)"
fi

# Budgets must be finite, non-negative decimal numbers; reject anything else
# before touching the measurement so a bad flag never reads as a passing gate.
validate_number() {
	local label=$1 value=$2
	case $value in
	'' | *[!0-9.]* | *.*.* | .*) die "--$label needs a non-negative number, got '$value'" ;;
	esac
	awk -v v="$value" 'BEGIN { exit !(v >= 0) }' || die "--$label needs a non-negative number, got '$value'"
}
validate_number max-context "$MAX_CONTEXT"
validate_number max-cost "$MAX_COST"

MEASUREMENT=""
if [ -n "$INPUT" ]; then
	[ -f "$INPUT" ] && [ -r "$INPUT" ] || die "cannot read input file: $INPUT"
	MEASUREMENT=$INPUT
else
	BASELINE="$ROOT/bin/context-baseline.mjs"
	[ -f "$BASELINE" ] || die "missing measurement CLI: $BASELINE"
	for f in "${SESSIONS[@]}"; do
		[ -f "$f" ] && [ -r "$f" ] || die "cannot read session file: $f"
	done
	TMP=$(mktemp "${TMPDIR:-/tmp}/context-budget-gate.XXXXXX") || die "cannot create temp file"
	trap 'rm -f -- "$TMP"' EXIT
	if ! node "$BASELINE" --json "${SESSIONS[@]}" >"$TMP" 2>"$TMP.err"; then
		err=$(tr '\n' ' ' <"$TMP.err")
		rm -f -- "$TMP.err"
		die "measurement failed: ${err:-context-baseline exited non-zero}"
	fi
	rm -f -- "$TMP.err"
	MEASUREMENT=$TMP
fi

node - "$MEASUREMENT" "$MAX_CONTEXT" "$MAX_COST" "$MODE" "$PROG" <<'NODE'
const fs = require("node:fs");

const [file, maxContextRaw, maxCostRaw, mode, prog] = process.argv.slice(2);
function fail(message) {
  process.stderr.write(`${prog}: ${message}\n`);
  process.exit(2);
}
function isNumber(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}
let parsed;
try {
  parsed = JSON.parse(fs.readFileSync(file, "utf8"));
} catch (err) {
  fail(`corrupt input: ${err.message}`);
}
if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
  fail("corrupt input: expected a JSON object");
}
if (parsed.records && typeof parsed.records === "object") {
  const bad = parsed.records.malformedLines;
  if (typeof bad === "number" && bad > 0) fail(`corrupt input: ${bad} malformed line(s) in measurement`);
}
let contextTokens;
let costUsd;
if (parsed.tokens && typeof parsed.tokens === "object" && parsed.tokens.actual && typeof parsed.tokens.actual === "object") {
  contextTokens = parsed.tokens.actual.total;
}
if (parsed.cost && typeof parsed.cost === "object") {
  costUsd = parsed.cost.loggedUsd;
}
if (contextTokens === undefined && Object.prototype.hasOwnProperty.call(parsed, "contextTokens")) {
  contextTokens = parsed.contextTokens;
}
if (costUsd === undefined && Object.prototype.hasOwnProperty.call(parsed, "costUsd")) {
  costUsd = parsed.costUsd;
}
const missing = [];
if (contextTokens === undefined) missing.push("contextTokens");
if (costUsd === undefined) missing.push("costUsd");
if (missing.length) fail(`missing data: ${missing.join(", ")}`);
if (!isNumber(contextTokens)) fail("corrupt input: contextTokens must be a finite non-negative number");
if (!isNumber(costUsd)) fail("corrupt input: costUsd must be a finite non-negative number");

const maxContext = Number(maxContextRaw);
const maxCost = Number(maxCostRaw);
const overContext = contextTokens > maxContext;
const overCost = costUsd > maxCost;
const over = overContext || overCost;
const verdict = over ? (mode === "warn" ? "WARN" : "FAIL") : "PASS";
const lines = [
  `${prog}: ${verdict} (mode=${mode})`,
  `context_tokens=${contextTokens} budget=${maxContext} status=${overContext ? "over" : "ok"}`,
  `cost_usd=${costUsd.toFixed(6)} budget=${maxCost.toFixed(6)} status=${overCost ? "over" : "ok"}`,
];
process.stdout.write(`${lines.join("\n")}\n`);
if (over && mode !== "warn") process.exit(1);
process.exit(0);
NODE
