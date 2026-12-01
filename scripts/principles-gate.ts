/**
 * Principles Gate — the Focus/Inventory Principles at OBJECT level
 * (complements scripts/machinery-gate.ts, which enforces them at the
 * MACHINERY layer: no ensureLoaded/setInterval outside the two
 * entitlements). This gate makes every SV circle — every focus object —
 * subject to the principles and fails the build on violation, so a
 * regressions is a RED BUILD instead of a silent drift.
 *
 * Source of truth: src/shell/focusDomains.ts. Every domain whose entry
 * carries `addon: true` must map to an addon view (its surface imports
 * `../addons/<dir>/<View>`); core domains (timeline, messages, …) have no
 * addon flag and are covered by machinery-gate + the live load guard.
 *
 * Per addon-backed object, the view file plus its sibling *View/*Settings
 * files in the same addon dir are checked:
 *
 *   A) NO in-view enable-switch markup (`setting__label">${_('Enable ……`)
 *      — activation = hide/unhide in the SV (v2); the switch was the v1
 *      relic, stripped from Badges, Follower Alerts, Nostr-Majlis,
 *      Feedback Board, Calendar, Live Streams (2026-12-01).
 *   B) NO flag mutation (`set…Enabled()`) in object view/settings code —
 *      the flag is machinery state owned by the hide/unhide layer.
 *   C) Ephemeral objects (`ephemeral: true`): the on-demand PAIR must be
 *      intact — `ensureLoaded('<id>')` on enter AND `deactivateOnDemand()`
 *      in destroy() (unless a documented always-on reason survives;
 *      exceptions in RELEASE_EXCEPTIONS with a rationale).
 *   D) NO `AddonToggleView` — the v1 toggle-only view helper (renders
 *      "Enable %s").
 *
 * Out of scope (deliberate): sub-feature switches in non-View/Settings
 * files (e.g. the calendar's BookingManager "Enable booking page" — a
 * functional per-feature toggle, not an object enable).
 *
 * Allowlist discipline mirrors machinery-gate.ts: every exception carries
 * a one-line rationale; stale entries (file gone or no longer violating)
 * fail the build so the list stays minimal.
 */
import { existsSync, readdirSync, readFileSync } from "fs";
import { join } from "node:path";

const DOMAINS_FILE = "src/shell/focusDomains.ts";

/**
 * Files exempt from checks A/B/D (in-view enable switch / flag mutation /
 * AddonToggleView). File path → one-line rationale.
 */
const OBJECT_ALLOWLIST: Readonly<Record<string, string>> = {
  "src/addons/group-chats/GroupChatsSettings.ts":
    "Nostrord/Armada are PER-GROUP-CHAT provider switches (sub-protocol choice), not the object enable — user-confirmed 2026-12-01",
};

/**
 * Ephemeral views whose destroy() intentionally does NOT call
 * deactivateOnDemand() (an always-on reason survives leaving the object).
 * View file → one-line rationale.
 */
const RELEASE_EXCEPTIONS: Readonly<Record<string, string>> = {};

interface Mapping {
  domain: string;
  dir: string;
  viewBase: string;
  ephemeral: boolean;
  viewPath: string;
}

const src = readFileSync(DOMAINS_FILE, "utf8");

// Split the file into per-domain blocks (top-level entries carry a
// 4-space-indented `id: '…',` line).
const idRe = /\n {4}id: '([^']+)',/g;
const marks: { id: string; start: number }[] = [];
let m: RegExpExecArray | null;
while ((m = idRe.exec(src)) !== null) {
  marks.push({ id: m[1], start: m.index });
}

const mappings: Mapping[] = [];
const unmapped: string[] = [];
let coreDomains = 0;

/** Find the src/shell file that exports `export const <identifier>`. */
function surfaceFileFor(identifier: string): string | null {
  const shellDir = "src/shell";
  for (const f of readdirSync(shellDir)) {
    if (!f.endsWith(".ts")) continue;
    const path = join(shellDir, f);
    const content = readFileSync(path, "utf8");
    if (new RegExp(`export const ${identifier}\\b`).test(content)) {
      return path;
    }
  }
  return null;
}

for (let i = 0; i < marks.length; i++) {
  const block = src.slice(
    marks[i].start,
    i + 1 < marks.length ? marks[i + 1].start : src.length
  );
  const isAddon = /addon: true/.test(block);
  if (!isAddon) {
    coreDomains++;
    continue;
  }
  const ephemeral = /ephemeral: true/.test(block);
  let hits = [...block.matchAll(/\.\.\/addons\/([A-Za-z0-9_/\-]+)'/g)];
  // One-hop resolution: `createSurface: <identifier>` — the surface file
  // (e.g. focusMarketplaceSurface.ts) owns the addon view import.
  if (hits.length === 0) {
    const surf = block.match(/createSurface: ([A-Za-z0-9_]+),/);
    if (surf && surf[1] !== "focusAddonObjectSurface") {
      const surfacePath = surfaceFileFor(surf[1]);
      if (surfacePath) {
        hits = [
          ...readFileSync(surfacePath, "utf8").matchAll(
            /\.\.\/addons\/([A-Za-z0-9_/\-]+)'/g
          ),
        ];
      }
    }
  }
  if (hits.length === 0) {
    unmapped.push(marks[i].id);
    continue;
  }
  for (const hit of hits) {
    const rest = hit[1].replace(/\.ts$/, "");
    let viewPath = `src/addons/${rest}`;
    if (!existsSync(viewPath) && existsSync(`${viewPath}.ts`)) {
      viewPath = `${viewPath}.ts`;
    }
    const parts = rest.split("/");
    const dir = parts[0];
    const viewBase = parts[parts.length - 1];
    mappings.push({
      domain: marks[i].id,
      dir,
      viewBase,
      ephemeral,
      viewPath: existsSync(viewPath) ? viewPath : `${viewPath}.ts`,
    });
  }
}

interface Violation {
  file: string;
  line: number;
  what: string;
  domain: string;
}

const violations: Violation[] = [];
const allowlistedHits = new Set<string>();

for (const mapping of mappings) {
  const dirPath = `src/addons/${mapping.dir}`;
  const viewFile = `${dirPath}/${mapping.viewBase}.ts`;
  if (!existsSync(viewFile)) {
    violations.push({
      file: viewFile,
      line: 0,
      what: "object view file not found (focusDomains.ts import path mismatch?)",
      domain: mapping.domain,
    });
    continue;
  }

  // Scan scope: the object's own view + sibling View/Settings files in the
  // same addon dir (sub-feature logic in other files is out of scope —
  // see header).
  const siblings = readdirSync(dirPath).filter(
    f => /View\.ts$/.test(f) || /Settings\.ts$/.test(f)
  );
  const files = [...new Set([`${mapping.viewBase}.ts`, ...siblings])];

  for (const file of files) {
    const path = join(dirPath, file);
    const content = readFileSync(path, "utf8");
    const lineOf = (idx: number) =>
      content.slice(0, idx).split("\n").length;

    const allowlisted = Object.prototype.hasOwnProperty.call(
      OBJECT_ALLOWLIST,
      path
    );

    // A) in-view enable-switch markup
    const enableRe = /setting__label">\s*\$\{_\('Enable/g;
    let em: RegExpExecArray | null;
    while ((em = enableRe.exec(content)) !== null) {
      if (allowlisted) {
        allowlistedHits.add(path);
        break;
      }
      violations.push({
        file: path,
        line: lineOf(em.index),
        what: 'in-view "Enable …" switch markup (v1 relic — activation = hide/unhide)',
        domain: mapping.domain,
      });
    }

    // B) flag mutation in view/settings code
    const setterRe = /\bset[A-Z]\w*Enabled\s*\(/g;
    let sm: RegExpExecArray | null;
    while ((sm = setterRe.exec(content)) !== null) {
      if (allowlisted) {
        allowlistedHits.add(path);
        break;
      }
      violations.push({
        file: path,
        line: lineOf(sm.index),
        what: "set…Enabled() flag mutation in object view/settings code (flag is owned by the hide/unhide layer)",
        domain: mapping.domain,
      });
    }

    // D) v1 toggle-only helper
    if (/AddonToggleView/.test(content)) {
      if (allowlisted) {
        allowlistedHits.add(path);
      } else {
        const idx = content.search(/AddonToggleView/);
        violations.push({
          file: path,
          line: lineOf(idx),
          what: "AddonToggleView usage (v1 toggle-only view helper)",
          domain: mapping.domain,
        });
      }
    }
  }

  // C) ephemeral on-demand pair (checked on the view file itself)
  if (mapping.ephemeral) {
    const content = readFileSync(viewFile, "utf8");
    const hasEnsure = /ensureLoaded\(/.test(content);
    const hasRelease = /deactivateOnDemand\(/.test(content);
    if (hasEnsure && !hasRelease) {
      if (Object.prototype.hasOwnProperty.call(RELEASE_EXCEPTIONS, viewFile)) {
        // documented always-on reason — ok
      } else {
        violations.push({
          file: viewFile,
          line: content.split("\n").findIndex(l => l.includes("destroy(")) + 1,
          what: "ephemeral object: ensureLoaded() on enter but no deactivateOnDemand() in destroy() (on-demand pair broken — or document the always-on reason in RELEASE_EXCEPTIONS)",
          domain: mapping.domain,
        });
      }
    } else if (!hasEnsure) {
      violations.push({
        file: viewFile,
        line: 1,
        what: "ephemeral object view without ensureLoaded() — entering the object must load the addon",
        domain: mapping.domain,
      });
    }
  }
}

// Coverage: every addon:true domain must have mapped to an addon view.
let failed = false;
if (unmapped.length > 0) {
  failed = true;
  console.error(
    `❌ PRINCIPLES GATE — ${unmapped.length} focus domain(s) flagged "addon: true" without a resolvable addon view (no ../addons/<dir>/<View> import in the entry or its surface file) — either a stale addon flag or an unwired object:`
  );
  for (const hit of unmapped) console.error(`  ${hit}`);
}

if (violations.length > 0) {
  failed = true;
  console.error(
    `❌ PRINCIPLES GATE — ${violations.length} focus-object violation(s) against the Focus/Inventory Principles (/principles skill). In-view enable switches are the v1 relic: activation = hide/unhide; ephemeral objects must carry the ensureLoaded/deactivateOnDemand pair:`
  );
  for (const v of violations) {
    console.error(`  ${v.file}:${v.line} — ${v.what} [${v.domain}]`);
  }
}

// Allowlist hygiene: entries must point at scanned files that still violate
// (stale entries would silently mask cleanup).
const stale = Object.keys(OBJECT_ALLOWLIST).filter(
  f => !existsSync(f) || !allowlistedHits.has(f)
);
if (stale.length > 0) {
  failed = true;
  console.error(
    `❌ PRINCIPLES GATE — ${stale.length} stale OBJECT_ALLOWLIST entr(ies) (file missing or no longer violating — fix or remove):`
  );
  for (const hit of stale) console.error(`  ${hit}`);
}

if (failed) process.exit(1);
console.log(
  `principles-gate: passed (${marks.length} focus objects: ${mappings.length} addon-backed checked, ${coreDomains} core — no enable-switch relics, flag ownership + on-demand pairs intact)`
);
