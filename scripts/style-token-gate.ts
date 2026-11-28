/**
 * Style Token Gate — hard gates, NO exceptions (AGENTS.md + scss skill).
 *
 * SCSS:
 * 1. COLOR BAN: every color literal (hex, rgb()/rgba(), hsl()/hsla(), named
 *    colors) in tracked *.scss outside _variables.scss is a build error.
 *    Colors must be defined in _variables.scss (SASS variable or theme-map
 *    entry) and referenced via $var / var(--…) / rgba($var, a).
 * 2. FONT-SIZE BAN: every `font-size:` outside _typography.scss and
 *    _variables.scss must use one of the type-scale px values defined in
 *    _typography.scss (48/35/27/23/19/16/14/12/11/9), `inherit`, or the
 *    documented `0` text-collapse technique.
 * 3. BORDER-RADIUS BAN: px/rem/em radius literals outside _variables.scss.
 *    Use the $radius-* tokens ($radius-xl, $radius-pill, …); percentage
 *    values (circles, e.g. 50%) stay allowed.
 * 4. TODO BAN: no TODO/FIXME/HACK markers in any tracked *.scss.
 * 5. CHECKBOX SELECTOR BAN: `input[type="checkbox"]` selectors live ONLY in
 *    _forms.scss (the canonical .nn-checkbox styling). Custom checkbox
 *    restyles elsewhere are banned — use .nn-checkbox variants.
 *
 * TS:
 * 6. RAW <select> BAN: no native `<select` templates in *.ts — use
 *    NnDropdown ([data-*-mount] + mount + destroy, see ListingEditorView).
 * 7. RAW CHECKBOX BAN: `type="checkbox"` inputs in *.ts templates must sit
 *    inside an .nn-checkbox (or the canonical .switch) label — checked with
 *    a ±line window so multi-line templates pass. querySelector reads are
 *    not element creation and are skipped.
 *
 * The build stays red until every occurrence is migrated to a token/component.
 */
import { existsSync } from "fs";

const lsScss = Bun.spawnSync(["git", "ls-files", "*.scss"]);
const scssFiles = lsScss.stdout
  .toString()
  .split("\n")
  .filter(file => file.endsWith(".scss"))
  // Skip index entries whose file no longer exists on disk (staged/
  // unstaged deletions — git ls-files is stale until the next commit).
  .filter(file => existsSync(file));
const lsTs = Bun.spawnSync(["git", "ls-files", "*.ts"]);
const tsFiles = lsTs.stdout
  .toString()
  .split("\n")
  .filter(
    file =>
      file.startsWith("src/") &&
      file.endsWith(".ts") &&
      !file.endsWith(".test.ts")
  )
  // Skip index entries whose file no longer exists on disk (staged/
  // unstaged deletions — git ls-files is stale until the next commit).
  .filter(file => existsSync(file));

const COLOR_SOURCE = "src/styles/abstracts/_variables.scss";
const TYPO_SOURCE = "src/styles/base/_typography.scss";
const FORMS_SOURCE = "src/styles/molecules/_forms.scss";

const HEX = /#[0-9a-fA-F]{3,8}\b/;
const RGB_FN = /(?:rgba?|hsla?)\(\s*[0-9#]/;
// Named colors used as a property VALUE (no quotes, no $var prefix).
const NAMED_COLOR =
  /:\s*(white|black|red|green|blue|orange|yellow|gray|grey|silver|purple|pink|brown|gold|navy|teal|lime|maroon|olive|aqua|fuchsia)\s*[;!]/;
const FS_ALLOWED =
  /^font-size:\s*(?:(?:48|35|27|23|19|16|14|12|11|9)px|inherit|0)\s*;(?:\s*\/\/.*)?$/;
const FS_DECLARE = /font-size\s*:/;
const RADIUS_PX = /border-radius:\s*[^;]*\d+(?:px|rem|em)/;
const SCSS_TODO = /\b(?:TODO|FIXME|HACK)\b/;
const CHECKBOX_SELECTOR = /input\s*\[\s*type\s*=\s*["']checkbox["']\s*\]/;
const SELECT_TEMPLATE = /<select[\s>]/;
const CHECKBOX_TEMPLATE = /type=["']checkbox["']/;
const INPUT_OPEN = /<input\b/;
// Label context that legitimizes a checkbox: nn-checkbox or the canonical switch.
const CHECKBOX_CONTEXT = /nn-checkbox|switch-input|class="switch/;

const colorHits: string[] = [];
const fontHits: string[] = [];
const radiusHits: string[] = [];
const scssTodoHits: string[] = [];
const checkboxSelectorHits: string[] = [];
const selectHits: string[] = [];
const checkboxHits: string[] = [];

for (const file of scssFiles) {
  const content = await Bun.file(file).text();
  content.split("\n").forEach((line, index) => {
    const trimmed = line.trim();
    if (file !== COLOR_SOURCE) {
      if (HEX.test(line) || RGB_FN.test(line) || NAMED_COLOR.test(line)) {
        colorHits.push(`${file}:${index + 1}: ${trimmed.slice(0, 160)}`);
      }
    }
    if (file !== TYPO_SOURCE && file !== COLOR_SOURCE) {
      if (FS_DECLARE.test(line) && !FS_ALLOWED.test(trimmed)) {
        fontHits.push(`${file}:${index + 1}: ${trimmed.slice(0, 160)}`);
      }
    }
    if (file !== COLOR_SOURCE && RADIUS_PX.test(line)) {
      radiusHits.push(`${file}:${index + 1}: ${trimmed.slice(0, 160)}`);
    }
    if (SCSS_TODO.test(trimmed)) {
      scssTodoHits.push(`${file}:${index + 1}: ${trimmed.slice(0, 160)}`);
    }
    if (file !== FORMS_SOURCE && CHECKBOX_SELECTOR.test(line)) {
      checkboxSelectorHits.push(`${file}:${index + 1}: ${trimmed.slice(0, 160)}`);
    }
  });
}

for (const file of tsFiles) {
  const lines = (await Bun.file(file).text()).split("\n");
  lines.forEach((line, index) => {
    const trimmed = line.trim();
    if (SELECT_TEMPLATE.test(line)) {
      selectHits.push(`${file}:${index + 1}: ${trimmed.slice(0, 160)}`);
    }
    if (CHECKBOX_TEMPLATE.test(line)) {
      // Only element creation counts; querySelector(All) reads are fine.
      const before = lines.slice(Math.max(0, index - 2), index);
      const after = lines.slice(index + 1, index + 3);
      if (!INPUT_OPEN.test(line) && !before.some(l => INPUT_OPEN.test(l))) {
        return;
      }
      if (after.some(l => INPUT_OPEN.test(l))) return; // attribute of a later <input
      const window = lines
        .slice(Math.max(0, index - 8), index + 3)
        .join("\n");
      if (!CHECKBOX_CONTEXT.test(window)) {
        checkboxHits.push(`${file}:${index + 1}: ${trimmed.slice(0, 160)}`);
      }
    }
  });
}

let failed = false;
if (colorHits.length > 0) {
  failed = true;
  console.error(
    `❌ COLOR TOKEN GATE — ${colorHits.length} color literal(s) outside ${COLOR_SOURCE} (define in _variables.scss, reference via $var/var()/rgba($var, a)):`
  );
  for (const hit of colorHits.slice(0, 30)) console.error("  " + hit);
  if (colorHits.length > 30) console.error(`  … and ${colorHits.length - 30} more`);
}
if (fontHits.length > 0) {
  failed = true;
  console.error(
    `❌ FONT-SIZE GATE — ${fontHits.length} font-size declaration(s) outside the type scale (allowed: 48/35/27/23/19/16/14/12/11/9px, inherit, 0; scaled text via scaled-font-size()):`
  );
  for (const hit of fontHits.slice(0, 30)) console.error("  " + hit);
  if (fontHits.length > 30) console.error(`  … and ${fontHits.length - 30} more`);
}
if (radiusHits.length > 0) {
  failed = true;
  console.error(
    `❌ BORDER-RADIUS GATE — ${radiusHits.length} px/rem/em radius literal(s) outside ${COLOR_SOURCE} (use $radius-* tokens; % values stay allowed):`
  );
  for (const hit of radiusHits.slice(0, 30)) console.error("  " + hit);
  if (radiusHits.length > 30) console.error(`  … and ${radiusHits.length - 30} more`);
}
if (scssTodoHits.length > 0) {
  failed = true;
  console.error(
    `❌ SCSS TODO GATE — ${scssTodoHits.length} TODO/FIXME/HACK marker(s) in stylesheets (no TODOs in code):`
  );
  for (const hit of scssTodoHits.slice(0, 30)) console.error("  " + hit);
}
if (checkboxSelectorHits.length > 0) {
  failed = true;
  console.error(
    `❌ CHECKBOX SELECTOR GATE — ${checkboxSelectorHits.length} input[type=checkbox] selector(s) outside ${FORMS_SOURCE} (use .nn-checkbox / its variants):`
  );
  for (const hit of checkboxSelectorHits.slice(0, 30)) console.error("  " + hit);
}
if (selectHits.length > 0) {
  failed = true;
  console.error(
    `❌ RAW <select> GATE — ${selectHits.length} native select template(s) in TS (use NnDropdown via [data-*-mount] + mount + destroy):`
  );
  for (const hit of selectHits.slice(0, 30)) console.error("  " + hit);
}
if (checkboxHits.length > 0) {
  failed = true;
  console.error(
    `❌ RAW CHECKBOX GATE — ${checkboxHits.length} checkbox input(s) outside an .nn-checkbox/.switch label (wrap in <label class="nn-checkbox">…):`
  );
  for (const hit of checkboxHits.slice(0, 30)) console.error("  " + hit);
  if (checkboxHits.length > 30) console.error(`  … and ${checkboxHits.length - 30} more`);
}
if (failed) process.exit(1);
console.log(
  "style-token-gate: passed (colors/radii from _variables.scss, font sizes from _typography.scss, no TODOs, checkbox selectors only in _forms.scss, no raw <select>/raw checkboxes in TS)"
);
