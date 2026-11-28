/**
 * The FV header contract — ONE shape for every focused view on EVERY
 * breakpoint, regardless of whether a composer affordance exists (an
 * empty cell stays): the row is the l-row--split molecule with BOTH
 * cells always present — the control cluster (`__nav`) on one side,
 * the composer quill (list state) or the detail lead (`__action`) on
 * the other.
 *
 * THE structural exception: the social timeline's list state mounts
 * the .fv-header-timeline instead (tools row + object chrome).
 *
 * The sidebar mirror is ONE container flip in the CSS (the
 * `.fv-header__nav` direction flip; the composer cell rides the
 * molecule's tracks) — DOM order stays static.
 */

/** The unified row (the l-row--split molecule carries the two-group
 * split; never wraps). */
export const FV_HEADER_ROW_CLASS = 'fv-header l-row--split';

/** The control cluster's DOM order, left→right — the sidebar-LEFT
 * reading: Settings, Scroll-to-top, Back, Close (Close outermost, on
 * the drawer-opposite edge). Sidebar right renders the mirrored
 * reading (Close, Back, Scroll-to-top, Settings) via the direction
 * flip. Empty slots (scroll-top, back) drop out in CSS. */
export const FV_HEADER_CONTROLS_ORDER = [
  'settings',
  'scroll-top',
  'back',
  'close',
] as const;

/** The timeline exception (social object's list state only). */
export const FV_HEADER_TIMELINE_CLASS = 'fv-header-timeline';
