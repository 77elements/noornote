/**
 * Boot route resolution — decides which URL the app opens at startup.
 *
 * Priority: ?r= relay-browser override > explicit address-bar path (web) >
 * last-URL restore (mobile only) > fresh start at '/'.
 *
 * "Remember where I left" is a MOBILE-only feature (docs/features/
 * remember-where-i-left-phone.md): a phone has no real multitasking, so users
 * app-switch to look something up (copy text, check a profile) and NoorNote's
 * process may be killed in the background. On return, the app must reopen the
 * path they were on (e.g. the SNV they wanted to reply to). Restore sources:
 * sessionStorage (survives in-process webview reloads) and the recency-gated
 * localStorage fallback (survives Android killing the backgrounded process).
 *
 * Web and desktop run on real multitasking OSes — no process kills to paper
 * over — so the address bar is the single source of truth there: F5 on
 * '/note/X' reopens the note, F5 on '/' starts fresh (SV). Electron has no
 * address bar at all (browserPath is always '/'), so it boots to '/'.
 */
export function resolveIntendedUrl(options: {
  /** Resolved ?r= relay-browser parameter (already path-shaped), or null. */
  relayPath: string | null;
  /** Address-bar path on web; '/' on Capacitor/Electron (no SPA pathname). */
  browserPath: string;
  /** Last route from sessionStorage / persisted mobile fallback, or null. */
  lastURL: string | null;
  /** True on the mobile APK (Capacitor) — restore applies. */
  isMobile: boolean;
}): string | null {
  const { relayPath, browserPath, lastURL, isMobile } = options;

  if (relayPath) return relayPath;
  // A specific address-bar path is the user's explicit intent and must beat
  // any stored lastURL — otherwise pasting /note/X after landing on /login or
  // /welcome keeps the stale path and the user is stuck.
  if (browserPath !== '/') return browserPath;
  if (isMobile) return lastURL;
  return null;
}
