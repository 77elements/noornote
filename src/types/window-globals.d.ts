/**
 * Global window fields NoorNote sets at boot (index.html/main.ts) before the
 * app bundle runs. Typed here so consumers don't need `(window as any)`.
 */

interface Window {
  /** Captured ?scc= param before the router strips it (restored in MainLayout). */
  __noornote_scc_param?: string;
  /** Captured ?q= search deep link before the router strips it (Search object). */
  __noornote_search_param?: string;
  /** Profile search handoff: the PV "search in this user's timeline" flow
   * stashes its result payload before navigating to the Search object —
   * consumed there on attach (no persistent search listener under the shell). */
  __noornote_profile_search?: {
    query: string;
    results: import('@nostr-dev-kit/ndk').NostrEvent[];
    meta: string;
  };
  /** Captured relay param pre-router (deep-link handling in App.ts). */
  __noornote_relay_param?: string;
  /** Dev-console debug handles (diagnose helpers, dev builds only). */
  __MUTUAL_CHECK_DEBUG_LOG__?: Record<string, unknown>;
  __MUTUAL_CHANGE_STORAGE__?: Record<string, unknown>;
  __FOLLOWER_CHANGE_DETECTOR__?: Record<string, unknown>;
}

interface Window {
  /** File System Access API (Chromium/Electron) — absent in Firefox/Safari. */
  showSaveFilePicker?: (options?: {
    suggestedName?: string;
    types?: { description?: string; accept: Record<string, string[]> }[];
  }) => Promise<{
    createWritable(): Promise<{
      write(data: string): Promise<void>;
      close(): Promise<void>;
    }>;
  }>;
}
