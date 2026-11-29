#!/usr/bin/env bun
// Sync the index.html boot theme map from $theme-palettes (_variables.scss).
// The pre-bundle loading screen must show the user's theme without a flash
// of the old default. The inline boot script needs color-1 (background),
// color-4 (logo tint) and color-5 (text) per theme — generated here so a
// theme change in SCSS propagates with one command, not by hand-editing HTML.
// Usage: bun scripts/sync-boot-theme.ts [--check]
//   --check  exit 1 if index.html would change (CI / build-validate mode)

import { readFileSync, writeFileSync } from 'fs';
import { join } from 'path';

const ROOT = join(import.meta.dir, '..');
const SCSS = join(ROOT, 'src/styles/abstracts/_variables.scss');
const HTML = join(ROOT, 'index.html');
const CHECK_MODE = process.argv.includes('--check');

const scss = readFileSync(SCSS, 'utf8');

// Only the $theme-palettes block — other variables (static pages, alpha
// tokens) stay out of the boot map.
const start = scss.indexOf('$theme-palettes:');
if (start === -1) throw new Error('$theme-palettes not found');
const end = scss.indexOf('$static-page-palette', start);
const block = scss
  .slice(start, end === -1 ? undefined : end)
  // Comments may contain parens (e.g. "(mixed toward white)") that would
  // truncate the lazy capture below.
  .replace(/\/\/.*$/gm, '');

type BootTheme = { id: string; bg: string; logo: string; text: string };
const themes: BootTheme[] = [];

// rgba() values inside a palette contain their own ')', so capture lazily up
// to the first close paren — color-1/4/5 always sit before surface-tint.
const themeRe = /'([a-z0-9-]+)':\s*\(([^)]*)\)/g;
for (const [, id, body] of block.matchAll(themeRe)) {
  const pick = (n: string): string => {
    const m = body.match(new RegExp(`'color-${n}':\\s*(#[0-9a-fA-F]{6})`));
    if (!m) throw new Error(`theme '${id}': color-${n} is not a plain hex literal`);
    return m[1].toLowerCase();
  };
  themes.push({ id, bg: pick('1'), logo: pick('4'), text: pick('5') });
}
if (!themes.length) throw new Error('no themes parsed from $theme-palettes');

// Deep Purple ('default') is not in $theme-palettes — it is the :root palette
// defined by the top-level $color-* variables. Prepend it so the boot map
// covers every selectable theme.
const rootColors: Record<string, string> = {};
for (const [, name, hex] of scss.matchAll(/^\$color-([145]):\s*(#[0-9a-fA-F]{6})/gm)) {
  rootColors[name] = hex.toLowerCase();
}
if (!rootColors['1'] || !rootColors['4'] || !rootColors['5']) {
  throw new Error('top-level $color-1/4/5 (Deep Purple :root palette) not found');
}
themes.unshift({
  id: 'default',
  bg: rootColors['1'],
  logo: rootColors['4'],
  text: rootColors['5']
});

const mapJs = themes
  .map(t => `        '${t.id}': { bg: '${t.bg}', logo: '${t.logo}', text: '${t.text}' }`)
  .join(',\n');
const generated = `var BOOT_COLORS = {\n${mapJs}\n      };`;

const html = readFileSync(HTML, 'utf8');
const markerRe = /(<!-- boot-themes:sync[^>]*-->)([\s\S]*?)(<!-- \/boot-themes:sync[^>]*-->)/;
if (!markerRe.test(html)) throw new Error('boot-themes:sync markers missing in index.html');

const updated = html.replace(markerRe, `$1\n      ${generated}\n      $3`);
if (updated === html) {
  console.log('boot-themes: up to date');
} else if (CHECK_MODE) {
  console.error('boot-themes: index.html out of date — run bun scripts/sync-boot-theme.ts');
  process.exit(1);
} else {
  writeFileSync(HTML, updated);
  console.log(`boot-themes: synced ${themes.length} themes into index.html`);
}
