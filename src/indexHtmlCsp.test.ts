/**
 * CSP ↔ boot-script consistency guard.
 *
 * index.html ships a Content-Security-Policy meta whose script-src whitelists
 * the inline boot-tint script by sha256 hash. scripts/sync-boot-theme.ts can
 * regenerate that script's content (palette sync) — if it changes without the
 * hash being updated, the browser silently BLOCKS the boot script (theme
 * flash regression). This test makes that drift loud.
 *
 * Also guards placement: the meta must appear before the boot <script> so the
 * policy is active before any script executes.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');

const metaMatch = html.match(
  /<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]+)"/
);

const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);

describe('index.html CSP meta', () => {
  it('exists', () => {
    expect(metaMatch).not.toBeNull();
  });

  it('whitelists the inline boot script by its exact sha256 hash', () => {
    expect(metaMatch).not.toBeNull();
    expect(scriptMatch).not.toBeNull();
    const hash = createHash('sha256').update(scriptMatch![1]).digest('base64');
    const expected = `'sha256-${hash}'`;
    expect(metaMatch![1]).toContain(expected);
  });

  it('keeps the eval + wss directives (tseep / relays)', () => {
    expect(metaMatch![1]).toContain("'unsafe-eval'");
    expect(metaMatch![1]).toContain('wss:');
  });

  it('is placed before the boot <script> so the policy applies to it', () => {
    expect(metaMatch!.index!).toBeLessThan(scriptMatch!.index!);
  });
});
