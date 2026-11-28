/**
 * Flexbox Ban — hard gate, ALL occurrences (AGENTS.md PLATFORMS + scss skill
 * "FLEXBOX-EINSCHRÄNKUNG").
 *
 * Blocks `bun run build` on EVERY "flex" in tracked *.scss (ANY line —
 * properties, comments, selectors, class names) and every flexbox style
 * occurrence in tracked *.ts (inline styles, camelCase included).
 * NO exceptions — the build stays red until every occurrence is migrated
 * to Grid/inline pattern.
 */
import { existsSync } from "fs";
const ls = Bun.spawnSync(["git", "ls-files", "*.scss", "*.ts"]);
const files = ls.stdout
  .toString()
  .split("\n")
  .filter(
    file =>
      file.endsWith(".scss") ||
      (file.endsWith(".ts") && !file.endsWith(".test.ts"))
  )
  // Skip index entries whose file no longer exists on disk (staged/
  // unstaged deletions — git ls-files is stale until the next commit).
  .filter(file => existsSync(file));

const hits: string[] = [];
for (const file of files) {
  // The gate file itself documents and prints the ban — skip it.
  if (file === "scripts/flexbox-ban.ts") continue;
  const content = await Bun.file(file).text();
  content.split("\n").forEach((line, index) => {
    // ANY line containing "flex" (case-insensitive) — properties, comments,
    // selectors, class names, identifiers, words like "flexible". In .scss
    // and .ts alike.
    if (/flex/i.test(line)) {
      hits.push(`${file}:${index + 1}: ${line.trim().slice(0, 160)}`);
    }
  });
}

if (hits.length > 0) {
  console.error(
    `❌ FLEXBOX BAN — ${hits.length} flexbox occurrence(s) in src (use Grid or inline pattern):`
  );
  for (const hit of hits.slice(0, 30)) console.error("  " + hit);
  if (hits.length > 30) console.error(`  … and ${hits.length - 30} more`);
  process.exit(1);
}
console.log("flexbox-ban: passed (zero flex in src)");
