/**
 * Focus surface: plain addon object (v2).
 *
 * The shared shape behind the addon domains whose classic view IS the
 * object's content (calendar, badges, word filter, …): load the classic
 * addon view lazily on the first visit, cache it, attach/detach into the
 * stage's column slot. No list/detail states — the views are single
 * surfaces; deep-link params they support run through their own
 * surface file (majlis tabs, feedback-board tickets).
 *
 * Ephemeral is for the on-demand addon objects (custom-emojis,
 * scheduled-posts, note-taking, analytics, bulk-delete,
 * follower-notification, group-chats): the stage destroys the surface on
 * leave and the view's destroy releases the addon runtime (AddonLoader
 * deactivateOnDemand — each view guards its always-on reasons). Always-on
 * addons keep a cached surface instead — their runtime is login-managed,
 * the view survives visits.
 */

import type { FocusDomainSurface } from './focusDomains';
import type { FocusUrlState } from './focusUrlState';
import type { SurfaceViewHandle } from './focusListDetailSurface';

export interface FocusAddonObjectSurfaceConfig {
  /** Create the classic addon view (called once, lazily). */
  load: () => Promise<SurfaceViewHandle>;
  /**
   * On-demand addon object: leaving the FV object destroys the view and
   * evicts the cached surface (the addon runtime unloads with it).
   */
  ephemeral?: boolean;
  /**
   * Deep-link restore (back/forward/reload): the surface has no list/
   * detail states of its own — a detail URL maps to a view-internal
   * state (e.g. the feedback-board ticket modal), opened here.
   */
  restore?: (handle: SurfaceViewHandle, state: FocusUrlState) => void;
}

export const focusAddonObjectSurface =
  (config: FocusAddonObjectSurfaceConfig) =>
  async (): Promise<FocusDomainSurface> => {
    let current: SurfaceViewHandle | null = await config.load();
    let el = current.getElement();
    let slot: HTMLElement | null = null;

    return {
      attach: s => {
        slot = s;
        s.appendChild(el);
      },
      detach: () => el.remove(),
      view: {
        restoreState(state: FocusUrlState): void {
          if (config.restore && current) config.restore(current, state);
        },
        destroy(): void {
          current?.destroy();
          current = null;
        },
        /**
         * Pull-to-refresh (Android): the view's own refresh when it has
         * one (cheap, widget-safe), otherwise destroy + recreate the
         * view (fresh relay fetch, v1 re-navigate equivalent). The addon
         * runtime itself stays loaded while the object is open.
         */
        async refresh(): Promise<void> {
          if (!current) return;
          if (current.refresh) {
            await current.refresh();
            return;
          }
          current.destroy();
          current = null;
          current = await config.load();
          el = current.getElement();
          slot?.appendChild(el);
        },
      },
      ...(config.ephemeral ? { ephemeral: true } : {}),
    };
  };
