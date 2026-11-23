/**
 * Tab-button scope for the v2 composer. The row has TWO homes: the
 * composer flow (non-focus mounts and wide in-flow) and the stage header
 * the focus shell portals it into — phone: the fv-header sidebar cluster
 * (the lead). The wide content-header home is dormant since tab rows
 * stopped portaling on wide (v2 desktop keeps tab rows on their
 * surfaces) — and since both header variants now share the .fv-header
 * class, one entry covers the home if portaling returns. Every tab query
 * composes against ALL homes so wiring, active-class sync and the drafts
 * badge reach the buttons wherever they currently live.
 *
 * MUST stay an :is()-wrapped list: every consumer appends a descendant
 * (`${TABS_SCOPE} [data-tab]`, `[data-tab="drafts"]`, `[data-textarea]`),
 * and in a bare comma list the descendant combinator binds only to the
 * LAST entry — the earlier homes would match as THEMSELVES. Real-world
 * result of the bare variant: the click listener landed on the composer
 * div (a textarea tap bubbled into switchTab(undefined) → preview pane),
 * the tab buttons never got listeners (tabs dead) and the drafts-badge
 * query returned the composer div (innerHTML wipe on draft save).
 */
export const TABS_SCOPE =
  ':is(.new-note-view .post-note-composer, .fv-header .tabs)';
