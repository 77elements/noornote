/**
 * Shared collision logic for the inline nn-dropdown pattern (markup +
 * own toggle, no NnDropdown instance — RelaySelector, list headers).
 *
 * The menu is CSS-positioned (drop-down, right-anchored by default);
 * this helper flips it toward the free space on open: `--align-left`
 * when right-anchoring would overflow the left edge, `--drop-up` when
 * dropping down would clip the bottom and there is room above. The
 * boundary is the nearest clipping ancestor (e.g. the scrollable
 * content column), not the raw viewport — a menu inside a column is
 * cut at the column edge, which sits well inside the window.
 *
 * The NnDropdown component calls the same helpers (positionMenu),
 * so every .nn-dropdown menu in the app resolves collisions the same
 * way. Fixed-viewport menus (NnDropdown menuPortal / AccountSwitcher)
 * position themselves with explicit coordinates instead.
 */

/** The rectangle the menu must stay inside, from the nearest clip ancestor. */
export interface DropdownClipRect {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

const EDGE_MARGIN = 8;

/**
 * The rectangle the menu must stay inside: the nearest ancestor of
 * `startNode` that actually clips (any non-visible overflow, or paint
 * containment), else the viewport.
 */
export function getMenuClipRect(startNode: Element | null): DropdownClipRect {
  let node = startNode?.parentElement ?? null;
  while (node && node !== document.body && node !== document.documentElement) {
    const s = getComputedStyle(node);
    if (
      s.overflowX !== 'visible' ||
      s.overflowY !== 'visible' ||
      s.contain.includes('paint')
    ) {
      const r = node.getBoundingClientRect();
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
    }
    node = node.parentElement;
  }
  return {
    left: 0,
    right: window.innerWidth,
    top: 0,
    bottom: window.innerHeight,
  };
}

/**
 * Position a body-portaled (position: fixed) menu at its trigger with
 * full collision handling — the NoteMenu pattern, shared by every menu
 * that anchors to a trigger with explicit coordinates: prefer below /
 * right-aligned; flip up only when the space above is actually larger;
 * clamp inside the clip rect on both axes (a menu near the left screen
 * edge re-anchors to the trigger's LEFT edge instead of painting
 * off-screen). Must run AFTER the menu became visible (display: block)
 * — the flips are measured from the menu's own box.
 */
/** The anchor box a fixed menu positions itself against. */
export interface FixedMenuAnchorRect {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

export function positionFixedMenuToFreeSpace(
  trigger: HTMLElement,
  menu: HTMLElement,
  gap = 4
): void {
  positionFixedMenuAtRect(trigger.getBoundingClientRect(), menu, gap);
}

/**
 * Rect-anchored variant (e.g. the mention autocomplete's caret box):
 * same collision rules, arbitrary anchor. The default horizontal anchor
 * is the rect's RIGHT edge (menus right-align to their trigger); pass a
 * zero-width rect (left = right = x) to grow the menu left from a point,
 * or use leftAlign for caret-style menus that extend to the right.
 */
export function positionFixedMenuAtRect(
  anchor: FixedMenuAnchorRect,
  menu: HTMLElement,
  gap = 4,
  leftAlign = false
): void {
  const menuRect = menu.getBoundingClientRect();
  const clip = getMenuClipRect(menu);
  const MARGIN = 8;

  // Default: below the anchor, right-aligned to its right edge.
  let top = anchor.bottom + gap;
  let left = leftAlign ? anchor.left : anchor.right - menuRect.width;

  if (top + menuRect.height > clip.bottom) {
    const aboveTop = anchor.top - menuRect.height - gap;
    const aboveFree = anchor.top - clip.top;
    const belowFree = clip.bottom - anchor.bottom;
    if (aboveFree > belowFree) {
      // Roomier above: flip up, but never past the top edge.
      top = Math.max(aboveTop, clip.top + MARGIN);
    } else {
      // Stay below, clamped to the bottom edge.
      top = Math.min(top, clip.bottom - menuRect.height - MARGIN);
    }
  }

  // Right-aligned overflows the left edge: re-anchor to the anchor's
  // left edge (opens toward the free right side).
  if (left < clip.left) {
    left = Math.max(anchor.left, clip.left);
  }
  if (left + menuRect.width > clip.right) {
    left = clip.right - menuRect.width;
  }

  menu.style.position = 'fixed';
  menu.style.top = `${top}px`;
  menu.style.left = `${left}px`;
  menu.style.zIndex = '1000';
}

/**
 * Flip an inline dropdown menu toward the free space: right-anchored /
 * drop-down by default (see _nn-dropdown.scss); flip when that would
 * overflow. Clears both flip classes first, so repeated opens re-measure.
 * Must run AFTER the menu became visible (display: block) — the flip is
 * measured from the menu's own box.
 */
export function flipMenuToFreeSpace(
  wrapper: HTMLElement,
  menu: HTMLElement
): void {
  wrapper.classList.remove('nn-dropdown--align-left', 'nn-dropdown--drop-up');
  // Clear a previous inside-the-column shift (set below when neither
  // anchor fits) so every open re-measures from the CSS default.
  menu.style.removeProperty('left');
  menu.style.removeProperty('right');
  menu.style.removeProperty('top');

  const trigger = wrapper.querySelector('.nn-dropdown__trigger');
  if (!trigger) return;

  const t = trigger.getBoundingClientRect();
  const clip = getMenuClipRect(wrapper);
  const menuW = menu.offsetWidth;
  const menuH = menu.offsetHeight;
  const m = EDGE_MARGIN;

  // Horizontal: the menu extends left from the trigger's right edge by
  // default (spans [t.right - menuW, t.right]). Compare the overflow of
  // BOTH anchors and flip to left-anchoring when it is the better fit —
  // also when neither anchor fits cleanly (trigger near an edge, menu
  // wider than the remaining column), so the smaller cut wins.
  const rightAnchoredOverflow = clip.left + m - (t.right - menuW); // >0: cut on the left
  const leftAnchoredOverflow = t.left + menuW - (clip.right - m); // >0: cut on the right
  const leftAnchorWins = leftAnchoredOverflow < rightAnchoredOverflow;
  if (rightAnchoredOverflow > 0 && leftAnchorWins) {
    wrapper.classList.add('nn-dropdown--align-left');
  }

  // Neither anchor fits inside the clip rect: slide the menu back inside
  // with an explicit offset past the wrapper's edge (the absolute
  // position is trigger-relative, so a negative left/right shifts it).
  if (leftAnchorWins && leftAnchoredOverflow > 0) {
    menu.style.left = `${Math.round(clip.left + m - t.left)}px`;
  } else if (!leftAnchorWins && rightAnchoredOverflow > 0) {
    menu.style.right = `${Math.round(t.right - (clip.right - m))}px`;
  }

  // Vertical: drop up when the menu would clip the bottom and there's
  // room above the trigger. When NEITHER side fits (long menu near the
  // viewport bottom), clamp the menu inside the clip rect via an explicit
  // trigger-relative top — its body scrolls (max-height + overflow-y).
  if (t.bottom + menuH > clip.bottom - m) {
    if (t.top - menuH > clip.top + m) {
      wrapper.classList.add('nn-dropdown--drop-up');
    } else {
      const desiredTop = Math.max(clip.top + m, clip.bottom - m - menuH);
      menu.style.top = `${Math.round(desiredTop - wrapper.getBoundingClientRect().top)}px`;
    }
  }
}
