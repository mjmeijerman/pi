#!/usr/bin/env bash
# The rustig chat theme must stay readable on herdr's terminal background #221a30.
#
# Radar blip 29 — harness quality evaluation: the contrast was a taste claim until
# this test measures every role with WCAG relative luminance. Body text >= 10:1,
# muted >= 6:1, every other text/markdown role >= 4.5:1 on #221a30 and on the
# message bubble backgrounds.
set -uo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
THEME="$ROOT_DIR/agent/themes/rustig.json"
VROLIJK="$ROOT_DIR/agent/themes/vrolijk.json"

node - "$THEME" "$VROLIJK" <<'NODE'
const fs = require('fs');
const [themePath, vrolijkPath] = process.argv.slice(2);
const theme = JSON.parse(fs.readFileSync(themePath, 'utf8'));
const vrolijk = JSON.parse(fs.readFileSync(vrolijkPath, 'utf8'));

const fail = [];
if (theme.name !== 'rustig') fail.push(`name is ${theme.name}, expected rustig`);
if (theme.appearance !== 'dark') fail.push(`appearance is ${theme.appearance}, expected dark`);
for (const key of Object.keys(vrolijk.colors)) {
  if (typeof theme.colors[key] !== 'string' || !/^#[0-9a-f]{6}$/i.test(theme.colors[key])) {
    fail.push(`missing or invalid color role: ${key}`);
  }
}

const lum = (hex) => {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
};
const ratio = (a, b) => {
  const x = lum(a), y = lum(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
};
const check = (role, bg, min) => {
  const fg = theme.colors[role];
  if (typeof fg !== 'string') return;
  const r = ratio(fg, bg);
  if (r < min) fail.push(`${role} ${fg} on ${bg} is ${r.toFixed(2)}:1, needs ${min}:1`);
};

const BG = '#221a30';
const BUBBLES = [theme.colors.userMessageBg, theme.colors.customMessageBg];
const high = ['text', 'userMessageText', 'customMessageText', 'toolTitle', 'searchMatchText', 'syntaxVariable', 'thinkingMax'];
const six = ['muted'];
const allText = [
  'dim', 'thinkingText', 'thinkingOff', 'thinkingMinimal', 'thinkingLow', 'thinkingMedium',
  'thinkingHigh', 'thinkingXhigh', 'accent', 'success', 'error', 'warning', 'toolOutput',
  'customMessageLabel', 'mdHeading', 'mdLink', 'mdLinkUrl', 'mdCode', 'mdCodeBlock',
  'mdQuote', 'mdListBullet', 'toolDiffAdded', 'toolDiffRemoved', 'toolDiffContext',
  'syntaxComment', 'syntaxKeyword', 'syntaxFunction', 'syntaxString', 'syntaxNumber',
  'syntaxType', 'syntaxOperator', 'syntaxPunctuation', 'bashMode',
];
for (const role of high) check(role, BG, 10);
for (const role of six) check(role, BG, 6);
for (const role of allText) check(role, BG, 4.5);
for (const bg of BUBBLES) {
  check('userMessageText', bg, 10);
  check('customMessageText', bg, 10);
  for (const role of ['mdHeading', 'mdLink', 'mdCode', 'mdCodeBlock', 'mdListBullet', 'mdQuote']) {
    check(role, bg, 4.5);
  }
}
if (theme.colors.userMessageBg === BG) fail.push('userMessageBg equals the terminal background');
if (theme.colors.customMessageBg === BG) fail.push('customMessageBg equals the terminal background');

if (fail.length) {
  for (const f of fail) console.log(`FAIL ${f}`);
  process.exit(1);
}
console.log(`ok rustig theme: ${Object.keys(theme.colors).length} roles readable on ${BG}`);
NODE
