/**
 * Focus UI (v2-only since the 2.0 flip) — shell mount + hidden-object /
 * addon-affordance gates. The classic interface is gone
 * (docs/todos/v2-focus-ui.md); what remains here is v2 infrastructure,
 * not a mode switch.
 *
 * The shell is a mount layer over the existing views: all primary domains
 * are equal surfaces, one takes the central focus. The classic layout
 * modes (default / right-pane / wide / phone) have NO effect — the shell
 * owns the layout and is responsive on its own.
 *
 * Gating works via the `ui--focus` class on <html> (set by applyFocusUi)
 * plus the layout-class skip in LayoutService.applyLayoutClass() (reads
 * isFocusUiActive).
 */

import { mountFocusShell, unmountFocusShell } from '../shell/focusShell';
import { isDomainHidden } from '../shell/hiddenObjectsStore';
import { TypedEventBus } from '../core/TypedEventBus';
import { isBookmarksEnabled } from '../addons/bookmarks/index';
import { isTribesEnabled } from '../addons/tribes/index';
import { isCustomEmojisEnabled } from '../addons/custom-emojis/index';
import { isScheduledPostsEnabled } from '../addons/scheduled-posts/index';

/**
 * Secret typed switch `loadmon`: opens the Load HUD (the terminal-style
 * proof widget for the hidden-objects load promise, src/shell/loadHud.ts)
 * — demo surface to show non-developers that hidden objects shed their
 * relay/addon machinery live. Dynamic import keeps the widget out of the
 * boot path entirely; typed again while open just refreshes it.
 * Registered once at boot (MainLayout init).
 */
const LOAD_HUD_TRIGGER_WORD = 'loadmon';

export function registerLoadHudTrigger(): void {
  let buffer = '';
  document.addEventListener('keydown', event => {
    const target = event.target as HTMLElement | null;
    if (
      target &&
      (target.tagName === 'INPUT' ||
        target.tagName === 'TEXTAREA' ||
        target.tagName === 'SELECT' ||
        target.isContentEditable)
    ) {
      buffer = ''; // typing in a field must never accumulate the buffer
      return;
    }
    if (event.key.length !== 1) return; // ignore modifiers/Enter/arrows
    buffer = (buffer + event.key.toLowerCase()).slice(
      -LOAD_HUD_TRIGGER_WORD.length
    );
    if (buffer === LOAD_HUD_TRIGGER_WORD) {
      buffer = '';
      void import('../shell/loadHud').then(m => m.openLoadHud());
    }
  });
}

/**
 * Tombstone during the v1 dismantling sweep: the stored flag/URL-param
 * era is over — the answer is always "on". Kept as a function so the
 * ~30 consumer files can drop their dead branches one commit at a time;
 * deleted when the last call site is gone.
 */
export function isFocusUiEnabled(): boolean {
  return true;
}

/**
 * The APPLIED interface mode (the `ui--focus` gate class on <html>) —
 * what the user actually sees. Consumers that must match the mounted
 * reality read this instead of the (always-true) preference tombstone.
 */
export function isFocusUiActive(): boolean {
  return document.documentElement.classList.contains('ui--focus');
}

/**
 * Hidden-objects probe (v2) — the sanctioned v1-side seam for "is this
 * focus domain hidden?" (docs/todos/hidden-objects.md). Classic machinery
 * that must stay down while a domain is hidden (e.g. DM toasts) gates
 * through here instead of importing the shell directly.
 */
export function isFocusDomainHidden(domainId: string): boolean {
  return isFocusUiActive() && isDomainHidden(domainId);
}

/**
 * Factory for the addon-affordance gates: affordances that live inside
 * OTHER surfaces (ISL actions, note-menu items, composer icons) are
 * active when the addon flag is on AND the object is not hidden in v2 —
 * a hidden object makes the feature unreachable, so its affordances
 * vanish there too (v1: addon flag only). The per-addon wrappers below
 * keep the call sites named and documented; the gate logic lives once.
 */
const addonUiGate =
  (domainId: string, isEnabled: () => boolean) => (): boolean =>
    isEnabled() && !isFocusDomainHidden(domainId);

/**
 * Bookmark affordances that live inside OTHER objects' surfaces (the ISL
 * bookmark action, the note-menu bookmark items).
 */
export const isBookmarksUiActive = addonUiGate('bookmarks', isBookmarksEnabled);

/**
 * Tribes affordances that live inside OTHER surfaces (the timeline's
 * tribe tabs + "Edit tribes" link, the note-menu tribe item). The
 * `lists/tribes` module must not even load when the object is hidden —
 * RAM principle.
 */
export const isTribesUiActive = addonUiGate('tribes', isTribesEnabled);

/**
 * Custom-emojis affordances outside the object's own surface (the
 * composer's picker pack + `:shortcode:` autocomplete). NOTE the
 * composer's ON-DEMAND paths are flag-independent by design (session
 * load while the stored preference is OFF) — those gate on the hidden
 * probe alone.
 */
export const isCustomEmojisUiActive = addonUiGate(
  'custom-emojis',
  isCustomEmojisEnabled
);

/**
 * Scheduled-posts affordances outside the object's own surface (the
 * composer's schedule icon). The v2 on-demand icon visibility is
 * flag-independent by design — there the hidden probe alone is the gate.
 */
export const isScheduledPostsUiActive = addonUiGate(
  'scheduled-posts',
  isScheduledPostsEnabled
);

/**
 * Sync the `ui--focus` gate class on <html> AND the shell mount. Called
 * at boot (MainLayout init). Emits `settings:focus-ui-changed` on the
 * boot CHANGE so listeners (AutoSync gate, transport sweep, AddonLoader)
 * run their v2 setup once.
 */
export function applyFocusUi(): void {
  const enabled = isFocusUiEnabled();
  const changed =
    document.documentElement.classList.contains('ui--focus') !== enabled;
  document.documentElement.classList.toggle('ui--focus', enabled);
  if (enabled) mountFocusShell();
  else unmountFocusShell();
  if (changed) {
    TypedEventBus.getInstance().emit('settings:focus-ui-changed', { enabled });
  }
}
