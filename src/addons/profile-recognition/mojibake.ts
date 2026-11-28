/**
 * Mojibake detection for profile encounter names.
 *
 * Historical recording bug (bug window Dec 2025 – May 2026, closed by the
 * profile-cache refactors): some name pipelines corrupted non-ASCII profile
 * names — UTF-8 bytes of U+FFFD replacement characters got mispaired as
 * UTF-16 code units, producing exactly two garbage Hangul syllables
 * (붿 U+BDBF, 뿯 U+BFEF) plus lone surrogates from destroyed astral pairs
 * (𝑠𝑜𝑙𝑜, emoji, flags). Records like "Erik₿" became "Erik뿯₽".
 *
 * The signature is data-verified against the entire corrupted corpus:
 * every corrupted record contains U+BDBF or U+BFEF, no clean record does.
 * 뿯/붿 are obscure syllables that do not occur in real Korean names, so a
 * legitimate name can never trip the syllable check. Lone surrogates are
 * equally impossible in a genuine name — they only arise from broken
 * UTF-16 handling (legit astral chars like 𝙰𝚂𝙲𝙾𝚃 or 🦁 are properly
 * paired and stay clean).
 */

/** The two garbage Hangul syllables produced by the historical mispairing. */
const MOJIBAKE_SYLLABLES = /[\uBDBF\uBFEF]/;

/**
 * True if the string contains a lone (unpaired) UTF-16 surrogate code unit.
 * Proper astral characters (emoji, math alphanumerics) are surrogate PAIRS
 * and return false — only destroyed pairs have lone units.
 */
function hasLoneSurrogate(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i++; // skip the valid low surrogate
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return true; // unpaired low surrogate
    }
  }
  return false;
}

/**
 * Detect the historical mojibake signature in a profile name.
 * Conservative by design: only definite corruption signatures match.
 */
export function isMojibakeName(name: string): boolean {
  if (!name) return false;
  return MOJIBAKE_SYLLABLES.test(name) || hasLoneSurrogate(name);
}
