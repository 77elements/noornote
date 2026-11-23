/**
 * Session-scoped scroll memory for note threads (SingleNoteView).
 *
 * SNVs are NOT kept-alive: every navigation creates a fresh instance, so a
 * user who scrolls deep into a long reply thread, opens a reply far down and
 * comes back lands at the top again. This memory keeps the last scroll
 * offset per note id for the session so the fresh instance can restore it
 * after the thread has rendered.
 *
 * Deliberately session-only (no persistence): threads change between
 * sessions, a stale offset would be misleading.
 */

const MAX_ENTRIES = 50;

/** noteId → last observed scrollTop of the SNV's scroll container. */
const memory = new Map<string, number>();

/**
 * Remember `scrollTop` for `noteId`. Re-saving refreshes recency; the oldest
 * entry is evicted once the cap is exceeded so long browsing sessions don't
 * grow the map unboundedly.
 */
export function saveScrollPosition(noteId: string, scrollTop: number): void {
  if (!noteId) return;
  memory.delete(noteId);
  memory.set(noteId, scrollTop);
  while (memory.size > MAX_ENTRIES) {
    const oldest = memory.keys().next().value;
    if (oldest === undefined) break;
    memory.delete(oldest);
  }
}

/** Last saved offset for `noteId`, or undefined when none was saved. */
export function getScrollPosition(noteId: string): number | undefined {
  return memory.get(noteId);
}

/** Forget one note's offset — or the whole memory when no id is given. */
export function clearScrollPosition(noteId?: string): void {
  if (noteId === undefined) {
    memory.clear();
  } else {
    memory.delete(noteId);
  }
}

/**
 * Walk up from `el` and return the first ancestor that actually scrolls
 * vertically (overflow-y auto/scroll AND content overflows). Falls back to
 * the document scroller for window-scrolling layouts.
 *
 * Necessary because the SNV's scroll container varies by layout (classic
 * `.primary-content`, v2 focus column, window) — the view must not encode
 * layout specifics.
 */
export function findScrollableAncestor(el: HTMLElement | null): Element {
  let node = el?.parentElement ?? null;
  while (node && node !== document.body) {
    const style = getComputedStyle(node);
    if (
      (style.overflowY === 'auto' || style.overflowY === 'scroll') &&
      node.scrollHeight > node.clientHeight
    ) {
      return node;
    }
    node = node.parentElement;
  }
  return document.scrollingElement ?? document.documentElement;
}

/**
 * Scroll snapshots for kept-alive list views (v2 focus surfaces): a list
 * whose element is detached on a detail swap loses every scroll offset —
 * the column slot resets, internal scrollers (timeline, media feed)
 * reset with it. One mechanism covers both shapes: capture the offsets
 * of the slot-independent scrollers BEFORE the swap (the element is
 * still attached — a detached scroller reads 0), re-collect the same
 * elements after re-attach and write them back. Element identity makes
 * the mapping exact: kept-alive views keep their DOM.
 *
 * Collect is cheap despite large lists: `scrollHeight > clientHeight`
 * pre-filters in one layout pass (reads are cached after the first
 * reflow), getComputedStyle runs only on the actually-overflowing
 * subset — a few scrollers, never the whole card tree.
 */

export interface ScrollSnapshot {
  /** Captured scrollers with their offsets, document order. */
  entries: Array<{ el: HTMLElement; top: number }>;
}

/** Every vertically scrollable element within `root` (inclusive). */
function collectScrollables(root: HTMLElement): HTMLElement[] {
  const out: HTMLElement[] = [];
  const candidates: HTMLElement[] = [
    root,
    ...root.querySelectorAll<HTMLElement>('*'),
  ];
  for (const el of candidates) {
    if (el.scrollHeight <= el.clientHeight) continue;
    const style = getComputedStyle(el);
    if (style.overflowY === 'auto' || style.overflowY === 'scroll') {
      out.push(el);
    }
  }
  return out;
}

/** Capture the current offsets of all scrollers under `root`. */
export function captureScrollState(root: HTMLElement | null): ScrollSnapshot {
  const entries: ScrollSnapshot['entries'] = [];
  if (root && root.isConnected) {
    for (const el of collectScrollables(root)) {
      entries.push({ el, top: el.scrollTop });
    }
  }
  return { entries };
}

/** Write a snapshot back — detached elements are skipped (stale target). */
export function applyScrollState(snapshot: ScrollSnapshot): void {
  for (const { el, top } of snapshot.entries) {
    if (el.isConnected) el.scrollTop = top;
  }
}
