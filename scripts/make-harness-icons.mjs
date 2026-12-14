// Generates media/harness/<harness>-<status>-<theme>.svg: each harness logo with a status mark in its top-right corner.
// Run after changing a logo or status style: node scripts/make-harness-icons.mjs
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(root, 'media', 'harness');

function logoPath(file) {
  const svg = readFileSync(join(root, 'scripts', 'logos', file), 'utf8');
  const d = /\sd="([^"]+)"/.exec(svg)?.[1];
  if (!d) throw new Error(`No path data in ${file}`);
  return d;
}

const LOGOS = {
  claude: { name: 'Claude Code', d: logoPath('claude.svg'), fill: { light: '#D97757', dark: '#D97757' } },
  codex: { name: 'Codex', d: logoPath('codex.svg'), fill: { light: '#000000', dark: '#ffffff' } },
  antigravity: { name: 'Antigravity', d: logoPath('antigravity.svg'), fill: { light: '#4285F4', dark: '#4285F4' } },
};

const INFO = { light: '#6d28d9', dark: '#c4b5fd' };
const WARNING = { light: '#a16207', dark: '#facc15' };
const SUCCESS = { light: '#047857', dark: '#34d399' };
const NEUTRAL = { light: '#64748b', dark: '#94a3b8' };

const STATUSES = {
  starting: { label: 'Starting', ring: NEUTRAL, pulse: true },
  idle: { label: 'Idle' },
  working: { label: 'Working', dot: INFO, pulse: true },
  'needs-you': { label: 'Needs you', dot: WARNING },
  done: { label: 'Done', dot: SUCCESS },
  running: { label: 'Running', ring: INFO },
  stopped: { label: 'Stopped', dimmed: true },
};

const PULSE_STYLE =
  '<style>@keyframes pulse{50%{opacity:.35}}.pulse{animation:pulse 2s ease-in-out infinite}' +
  '@media (prefers-reduced-motion: reduce){.pulse{animation:none}}</style>';

function icon(logo, status, theme) {
  const pulse = status.pulse ? ' class="pulse"' : '';
  let mark = '';
  if (status.dot) mark = `<circle id="status"${pulse} cx="19.5" cy="4.5" r="4.5" fill="${status.dot[theme]}"/>`;
  if (status.ring)
    mark = `<circle id="status"${pulse} cx="19.5" cy="4.5" r="3.5" fill="none" stroke="${status.ring[theme]}" stroke-width="2"/>`;
  const path = `<path${mark ? ' mask="url(#cut)"' : ''} d="${logo.d}" fill="${logo.fill[theme]}"/>`;
  return [
    '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24">',
    `<title>${logo.name}: ${status.label}</title>`,
    status.pulse ? PULSE_STYLE : '',
    mark ? '<defs><mask id="cut"><rect width="24" height="24" fill="#fff"/><circle cx="19.5" cy="4.5" r="6.5" fill="#000"/></mask></defs>' : '',
    status.dimmed ? `<g opacity="0.4">${path}</g>` : path,
    mark,
    '</svg>',
    '',
  ].join('');
}

mkdirSync(outDir, { recursive: true });
for (const f of readdirSync(outDir)) if (f.endsWith('.svg')) rmSync(join(outDir, f));
let count = 0;
for (const [harness, logo] of Object.entries(LOGOS)) {
  for (const [id, status] of Object.entries(STATUSES)) {
    for (const theme of ['light', 'dark']) {
      writeFileSync(join(outDir, `${harness}-${id}-${theme}.svg`), icon(logo, status, theme));
      count++;
    }
  }
}
console.log(`Wrote ${count} icons to ${outDir}`);
