/**
 * Style Token Gate — hard gates, NO exceptions (AGENTS.md + scss skill).
 *
 * 1. COLOR BAN: every color literal (hex, rgb()/rgba(), hsl()/hsla(), named
 *    colors) in tracked *.scss outside _variables.scss is a build error.
 *    Colors must be defined in _variables.scss (SASS variable or theme-map
 *    entry) and referenced via $var / var(--…) / rgba($var, a).
 * 2. FONT-SIZE BAN: every `font-size:` outside _typography.scss and
 *    _variables.scss must use one of the type-scale px values defined in
 *    _typography.scss (48/35/27/23/19/16/14/12/11/9), `inherit`, or the
 *    documented `0` text-collapse technique.
 *
 * The build stays red until every occurrence is migrated to a token.
 */
const ls = Bun.spawnSync(["git", "ls-files", "*.scss"]);
const files = ls.stdout
  .toString()
  .split("\n")
  .filter(file => file.endsWith(".scss"));

const COLOR_SOURCE = "src/styles/abstracts/_variables.scss";
const TYPO_SOURCE = "src/styles/base/_typography.scss";

// Colors defined ONCE here (SASS vars, theme maps, static-page palette).
const colorHits: string[] = [];
// Type scale values from _typography.scss (+ inherit / 0 technique).
const fontHits: string[] = [];

const HEX = /#[0-9a-fA-F]{3,8}\b/;
const RGB_FN = /(?:rgba?|hsla?)\(\s*[0-9#]/;
// Named colors used as a property VALUE (no quotes, no $var prefix).
const NAMED_COLOR =
  /:\s*(white|black|red|green|blue|orange|yellow|gray|grey|silver|purple|pink|brown|gold|navy|teal|lime|maroon|olive|aqua|fuchsia)\s*[;!]/;
const FS_ALLOWED =
  /^font-size:\s*(?:(?:48|35|27|23|19|16|14|12|11|9)px|inherit|0)\s*;(?:\s*\/\/.*)?$/;
const FS_DECLARE = /font-size\s*:/;

for (const file of files) {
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
if (failed) process.exit(1);
console.log("style-token-gate: passed (colors from _variables.scss, font sizes from _typography.scss)");
