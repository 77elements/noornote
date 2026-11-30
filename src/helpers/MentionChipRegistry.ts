/**
 * MentionChipRegistry - self-healing mention chips, everywhere.
 *
 * npubToUsername's html-multi mode bakes mention chips into note HTML at
 * process time. When the mentioned profile is not resolvable at that moment,
 * the chip is rendered as a "…" placeholder (`data-mention data-loading`).
 * Whether that placeholder ever gets fixed must NOT depend on which render
 * path produced the HTML: cached HTML (NoteProcessor memo) or renderers with
 * their own resolvers (notifications preview, thread context) previously left
 * the chip stuck forever — the profile could be sitting in the LRU and the
 * chip would still never update (fixed point-wise in 0db7a13f; this registry
 * is the generic replacement).
 *
 * Single ownership (DRY): this registry is the ONLY code that updates chips
 * in the DOM. A single delegated MutationObserver watches for inserted chips
 * and subscribes each loading chip to UserProfileService.subscribeToProfile;
 * the chip rewrites itself (name, picture, Profile Recognition blink) when
 * the profile arrives and unsubscribes when it leaves the DOM. Resolvers
 * that already return real profiles keep producing resolved chips instantly —
 * hydration is only the safety net, so there is no flicker on the warm path.
 *
 * ContentProcessor.getNonBlockingProfile stays the single RESOLUTION source
 * for html-multi resolvers; fetching is armed by the chip subscriptions here
 * (subscribeToProfile fetches when uncached) or by explicit callers.
 *
 * Load note (DevLoadExpectations): one always-on document MutationObserver,
 * callback cost is a cheap `[data-mention][data-loading]` check on inserted
 * nodes only — mentions are rare in feeds, so steady-state cost is ~zero.
 * The blinker sweep interval runs only while blinker instances exist.
 */

import { AddonLoader } from '../addons/AddonLoader';
import type { ProfileRecognitionRuntime } from '../addons/profile-recognition/runtime';
import type {
  ProfileBlinker as ProfileBlinkerT,
  TextBlinker as TextBlinkerT,
} from '../addons/profile-recognition/profileBlinking';
import {
  UserProfileService,
  type UserProfile,
} from '../services/UserProfileService';
import { npubToHex } from './nip19';

export class MentionChipRegistry {
  private static instance: MentionChipRegistry;

  /** Chips that already have a subscription or are resolved. */
  private hydrated = new WeakSet<HTMLAnchorElement>();
  private observer: MutationObserver | null = null;

  // Profile Recognition blinker instances, keyed by mention element id.
  // The ProfileRecognitionService + blinker classes live in the addon
  // runtime; looked up fresh via AddonLoader at use time. Blinker instances
  // are tracked here because they are tied to the DOM nodes this registry
  // updates. (Moved here from ContentProcessor — chip presentation has ONE
  // owner now.)
  private mentionBlinkers: Map<
    string,
    { avatar: ProfileBlinkerT; name: TextBlinkerT; el: HTMLElement }
  > = new Map();
  // Periodic sweep that destroys blinkers whose mention element has left the
  // DOM (feed trimming / view teardown). Without it the map + the blinkers'
  // 2s intervals grow unbounded and pin detached DOM nodes. Lazily started on
  // the first blinker, stopped when the map empties.
  private blinkerSweepInterval: ReturnType<typeof setInterval> | null = null;
  private static readonly BLINKER_SWEEP_MS = 20000;

  private constructor() {}

  public static getInstance(): MentionChipRegistry {
    if (!MentionChipRegistry.instance) {
      MentionChipRegistry.instance = new MentionChipRegistry();
    }
    return MentionChipRegistry.instance;
  }

  /**
   * Start the global delegated observer. Called once at app startup —
   * after this, EVERY chip inserted anywhere hydrates itself, no matter
   * which view/renderer/cacher produced the HTML.
   */
  public init(): void {
    if (this.observer) return;

    this.observer = new MutationObserver(mutations => {
      for (const mutation of mutations) {
        for (const node of mutation.addedNodes) {
          if (node.nodeType !== Node.ELEMENT_NODE) continue;
          const el = node as Element;
          // Cheap pre-filter: chips are rare, skip subtrees without any.
          if (
            el.matches?.('a[data-mention][data-loading]') ||
            el.querySelector?.('a[data-mention][data-loading]')
          ) {
            this.hydrate(el as HTMLElement);
          }
        }
      }
    });
    this.observer.observe(document.body, { childList: true, subtree: true });

    // Chips already in the DOM at init time (restored views).
    this.hydrate(document.body);
  }

  /**
   * Hydrate every loading chip inside root (imperative, also used by the
   * observer callback). Idempotent — hydrated chips are skipped.
   */
  public hydrate(root: ParentNode): void {
    const chips = root.querySelectorAll<HTMLAnchorElement>(
      'a[data-mention][data-loading]'
    );
    chips.forEach(chip => this.hydrateChip(chip));
  }

  private hydrateChip(anchor: HTMLAnchorElement): void {
    if (this.hydrated.has(anchor)) return;
    this.hydrated.add(anchor);

    const hex = this.extractHex(anchor);
    if (!hex) return;

    const ups = UserProfileService.getInstance();

    // Warm path: profile already in the LRU — resolve synchronously,
    // no subscription needed.
    const cached = ups.getCachedProfile(hex);
    if (cached && (cached.name || cached.display_name)) {
      this.applyProfile(anchor, hex, cached);
      return;
    }

    // Cold path: subscribe — the UPS subscription carries the bounded retry
    // loop + connectivity sweep, and its cache-miss branch triggers the
    // fetch itself. Unsubscribe once the chip left the DOM or a named
    // profile arrived.
    const unsubscribe = ups.subscribeToProfile(hex, profile => {
      if (!anchor.isConnected) {
        unsubscribe();
        return;
      }
      if (profile && (profile.name || profile.display_name)) {
        this.applyProfile(anchor, hex, profile);
        unsubscribe();
      }
      // Nameless resolve (cold relay pool): keep the subscription — the
      // retry loop re-notifies; the chip stays on "…" until then.
    });
  }

  /** Hex pubkey from the chip's img data-pubkey (full mode) or href npub. */
  private extractHex(anchor: HTMLAnchorElement): string | null {
    const fromImg = anchor
      .querySelector('img[data-pubkey]')
      ?.getAttribute('data-pubkey');
    if (fromImg) return fromImg;

    const href = anchor.getAttribute('href') ?? '';
    if (!href.startsWith('/profile/')) return null;
    // Mention hrefs keep the npub casing found in the note text; bech32
    // decoding requires lowercase (same rule as ContentProcessor's
    // case-insensitive href matching).
    return npubToHex(href.slice('/profile/'.length).toLowerCase());
  }

  /**
   * Rewrite the chip in place: picture + name, drop data-loading. Applies
   * Profile Recognition blinking if the addon is loaded (moved verbatim from
   * ContentProcessor.patchMentionLinks — the blinker instances + sweep are
   * owned here now).
   */
  private applyProfile(
    anchor: HTMLAnchorElement,
    hexPubkey: string,
    profile: UserProfile
  ): void {
    // Render-ready values from the cache (real or fallback — see UPS).
    const rawUsername = profile.name || profile.display_name;
    const username = UserProfileService.displayNameOf(profile, hexPubkey);
    const picture = UserProfileService.displayPictureOf(profile, hexPubkey);

    // Profile Recognition: check if name/picture changed and should blink.
    // Runtime lookup is fresh per call — if the addon was toggled off or
    // reinitialized for a new account, we transparently pick up the new state.
    const recognitionRuntime = this.getRecognitionRuntime();
    const shouldBlink = rawUsername
      ? recognitionRuntime?.service?.checkRecognition(
          hexPubkey,
          username,
          picture
        )
      : null;

    const img = anchor.querySelector('img') as HTMLImageElement | null;

    // Get or create text container span (needed for blinking)
    let nameSpan = anchor.querySelector('.mention-name') as HTMLElement | null;
    if (!nameSpan) {
      // Wrap existing text node or create new span
      const textNode = Array.from(anchor.childNodes).find(
        node => node.nodeType === Node.TEXT_NODE
      ) as Text | undefined;
      nameSpan = document.createElement('span');
      nameSpan.className = 'mention-name';
      nameSpan.textContent = textNode?.textContent || '';

      if (textNode) {
        anchor.replaceChild(nameSpan, textNode);
      } else {
        anchor.appendChild(nameSpan);
      }
    }

    // Create a unique ID for this mention element if it doesn't have one
    if (!anchor.dataset.mentionId) {
      anchor.dataset.mentionId = `mention-${Math.random().toString(36).substr(2, 9)}`;
    }
    const mentionId = anchor.dataset.mentionId;

    if (
      shouldBlink &&
      img &&
      nameSpan &&
      recognitionRuntime?.ProfileBlinker &&
      recognitionRuntime.TextBlinker
    ) {
      // Get or create blinkers for this mention
      let blinkers = this.mentionBlinkers.get(mentionId);
      if (!blinkers) {
        blinkers = {
          avatar: new recognitionRuntime.ProfileBlinker(img),
          name: new recognitionRuntime.TextBlinker(nameSpan),
          el: anchor,
        };
        this.mentionBlinkers.set(mentionId, blinkers);
        this.ensureBlinkerSweep();
      }

      // Start blinking
      if (!blinkers.avatar.isBlinking()) {
        blinkers.avatar.start(picture, shouldBlink.firstPictureUrl);
      }
      if (!blinkers.name.isBlinking()) {
        blinkers.name.start(username, shouldBlink.firstName);
      }
    } else {
      // Stop blinking or update normally
      const blinkers = this.mentionBlinkers.get(mentionId);
      if (blinkers) {
        if (blinkers.avatar.isBlinking()) {
          blinkers.avatar.stop(picture);
        }
        if (blinkers.name.isBlinking()) {
          blinkers.name.stop(username);
        }
      } else {
        // No blinkers, just update directly. Simple-mode chips (no avatar
        // img) carry an "@name" text — keep the prefix; full-mode chips are
        // the bare name.
        if (img) {
          img.src = picture;
        }
        if (nameSpan) {
          nameSpan.textContent = img ? username : `@${username}`;
        }
      }
    }

    // Remove loading indicator
    anchor.removeAttribute('data-loading');
  }

  /** Fetch the current profile-recognition runtime, or null if addon is OFF/not-yet-loaded. */
  private getRecognitionRuntime(): ProfileRecognitionRuntime | null {
    return AddonLoader.getInstance().getRuntime<ProfileRecognitionRuntime>(
      'profile-recognition'
    );
  }

  /** Start the detached-blinker sweep once (lazy, on the first blinker). */
  private ensureBlinkerSweep(): void {
    if (this.blinkerSweepInterval) return;
    this.blinkerSweepInterval = setInterval(
      () => this.pruneDetachedBlinkers(),
      MentionChipRegistry.BLINKER_SWEEP_MS
    );
  }

  /**
   * Destroy + drop blinkers whose mention element is no longer in the DOM
   * (clears their 2s intervals and releases the pinned DOM nodes). Stops the
   * sweep timer once nothing is left to track.
   */
  private pruneDetachedBlinkers(): void {
    for (const [id, b] of this.mentionBlinkers) {
      if (!b.el.isConnected) {
        b.avatar.destroy();
        b.name.destroy();
        this.mentionBlinkers.delete(id);
      }
    }
    if (this.mentionBlinkers.size === 0 && this.blinkerSweepInterval) {
      clearInterval(this.blinkerSweepInterval);
      this.blinkerSweepInterval = null;
    }
  }

  /**
   * Stop + destroy ALL mention blinkers and the sweep timer. Called when the
   * Profile Recognition addon is torn down (toggle off / account switch) so its
   * blink intervals don't keep firing against stale DOM after the addon is gone.
   */
  public clearAllBlinkers(): void {
    for (const b of this.mentionBlinkers.values()) {
      b.avatar.destroy();
      b.name.destroy();
    }
    this.mentionBlinkers.clear();
    if (this.blinkerSweepInterval) {
      clearInterval(this.blinkerSweepInterval);
      this.blinkerSweepInterval = null;
    }
  }
}
