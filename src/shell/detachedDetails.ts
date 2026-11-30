/**
 * Detached details (v2) — Phase 5 of the hidden objects feature
 * (docs/todos/hidden-objects.md).
 *
 * A hidden owner's detail view must still be reachable from VISIBLE
 * surfaces: a quoted note clicked in the articles column (social hidden)
 * or an article embed clicked in the timeline (articles hidden) renders
 * the detail DIRECTLY in the active column, as a detached component —
 * without the owner object (no surface, no list, no settings, no addon
 * runtime). This is a FEATURE, not a dependency error (the user's
 * explicit SNV-detach decision).
 *
 * Each factory mirrors the owner surface's createDetail import; the
 * component contract (el + destroy) matches a classic view handle. The
 * stage owns the swap into/out of the active column (see
 * FocusStage.openDetachedDetail) — including the history entry, so the
 * global back button unwinds it.
 *
 * Ownerless meta pages (About … — NO focus domain exists for them, the
 * classic layer is display:none under the shell) detach the same way:
 * the !def branch of handleFocusNav admits them without an owner.
 */

import type { SingleNoteView } from '../components/views/SingleNoteView';
import type { ArticleView } from '../components/views/ArticleView';
import { decodeNip19 } from '../services/NostrToolsAdapter';

export interface DetachedDetailComponent {
  el: HTMLElement;
  destroy(): void;
}

type DetachedDetailFactory = (
  param?: string
) => Promise<DetachedDetailComponent>;

/**
 * Decode a user-list param pubkey: deep links carry npub/nprofile (the
 * /profile/:npub URL convention) while ExternalFollowListManager needs
 * the raw hex pubkey. Unknown shapes pass through — the sweep resolves
 * them to an empty list, never an error dialog.
 */
function decodeListPubkey(key: string): string {
  if (!key.startsWith('npub1') && !key.startsWith('nprofile1')) return key;
  try {
    const decoded = decodeNip19(key);
    return decoded.type === 'nprofile'
      ? (decoded.data as { pubkey: string }).pubkey
      : (decoded.data as string);
  } catch {
    return key;
  }
}

/** View types whose owner can be hidden, keyed by seam view type. */
export const DETACHED_DETAILS: Record<string, DetachedDetailFactory> = {
  'single-note': async param => {
    const { SingleNoteView: SNV } = await import(
      '../components/views/SingleNoteView'
    );
    const view: SingleNoteView = new SNV(param as string);
    return { el: view.getElement(), destroy: () => view.destroy() };
  },
  article: async param => {
    const { ArticleView: AV } = await import('../components/views/ArticleView');
    const view: ArticleView = new AV(param as string);
    return { el: view.getElement(), destroy: () => view.destroy() };
  },
  about: async () => {
    const { AboutView } = await import('../components/views/AboutView');
    const view = new AboutView();
    return { el: view.getElement(), destroy: () => view.destroy() };
  },
  // Ownerless classic DETAILS reachable under the shell from shared
  // surfaces (profile tab cards, note media cards) and by their deep
  // links (see parseDetachedUrl) — they own no focus object. Feature
  // docs: zapstore-integration.md, epub-reader.md, booking-calendar.md,
  // relay-browser.md.
  zapstore: async param => {
    const { ZapstoreAppView } = await import(
      '../components/views/ZapstoreAppView'
    );
    const view = new ZapstoreAppView(param as string);
    return { el: view.getElement(), destroy: () => view.destroy() };
  },
  'epub-reader': async param => {
    const { EpubReaderView } = await import(
      '../components/views/EpubReaderView'
    );
    const view = new EpubReaderView(param as string);
    return { el: view.getElement(), destroy: () => view.destroy() };
  },
  'profile-booking': async param => {
    const { ProfileBookingView } = await import(
      '../components/views/ProfileBookingView'
    );
    const view = new ProfileBookingView(param as string);
    return { el: view.getElement(), destroy: () => view.destroy() };
  },
  'relay-browser': async param => {
    const { RelayBrowserView } = await import(
      '../components/views/RelayBrowserView'
    );
    const view = new RelayBrowserView(param as string);
    return { el: view.getElement(), destroy: () => view.destroy() };
  },
  // A target's user list (PV following/followers count click, deep link
  // /list/:mode/:pubkey) — read-only ExternalFollowListManager rendering
  // header + progressive list into the bare column slot (the same
  // container contract as its classic scc tab). Param = `mode:pubkey`.
  'user-list': async param => {
    const { ExternalFollowListManager } = await import('../lists/follows');
    const sep = param?.indexOf(':') ?? -1;
    const mode =
      sep > 0 && param!.slice(0, sep) === 'followers'
        ? ('followers' as const)
        : ('follows' as const);
    const pubkey = sep > 0 ? param!.slice(sep + 1) : '';
    const manager = ExternalFollowListManager.create(
      decodeListPubkey(pubkey),
      mode
    );
    const el = document.createElement('div');
    // Progressive mount: renderListTab paints its loading shell
    // synchronously and streams rows as the sweep delivers them.
    // Awaiting the full sweep here would leave the column empty for the
    // whole relay walk (minutes on flaky relays) — the factory must
    // resolve as soon as the element is live, the stream continues
    // detached. destroy() mid-stream is safe: the manager's destroyed
    // guards short-circuit every stage (error text is rendered in-DOM).
    manager.renderListTab(el).catch(() => undefined);
    return { el, destroy: () => manager.destroy() };
  },
};

/**
 * History route per detached view type — pushFocusUrl on open (the
 * global back unwinds via syncFromUrl). Routes mirror the classic ones
 * (the Router route callbacks stay for the guard/Logged-out parity);
 * factory params are the raw/decoded values, encoding happens only here.
 */
export const DETACHED_ROUTES: Record<string, (param?: string) => string> = {
  'single-note': param => `/note/${param}`,
  article: param => `/article/${param}`,
  about: () => '/about',
  zapstore: param => `/zapstore/${param}`,
  'epub-reader': param => `/reader/${encodeURIComponent(param ?? '')}`,
  'profile-booking': param => `/profile/${param}/book`,
  'relay-browser': param => `/relay/${encodeURIComponent(param ?? '')}`,
  // 'user-list' has NO route: it hosts URL-less in the active column (the
  // URL stays the hosting profile's /profile/:npub — the list is a
  // transient state of that profile view, never a /list/ URL).
};
