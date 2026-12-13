/**
 * Relay-Redundancy Guard — facade (docs/todos/relay-redundancy-guard.md
 * §3.1 + §3.4). "Rißleinen" (last resort): fires ONLY when full reliable
 * functionality is at risk from a self-inflicted too-thin relay set —
 * write < 2 (publish persistence) or published DM-inbox < 2 (cross-client
 * reachability). Read side is structurally covered by the aggregator
 * union (plan §2.3) and intentionally NOT checked.
 *
 * ══ KILL-SWITCH (§3.4) ═══════════════════════════════════════════════
 * RELAY_REDUNDANCY_ENABLED below is the ONE switch for the ENTIRE
 * feature. false = complete revert to pre-guard behaviour: no listeners,
 * no modal, no emits, no apply/decline, wizard gates off. NOTHING else
 * in the codebase may read this flag (verification: grep proves it only
 * exists here) — hooks call this facade, only the facade knows the flag.
 * ══════════════════════════════════════════════════════════════════════
 *
 * No timers of its own (machinery rule): evaluation runs off existing
 * settle-points via events — 'relays:sync-settled' (RelayConfig sync
 * passes), 'relays:updated' (config mutations incl. settings save &
 * wizard finish), 'relay:error' / 'relay:health:updated' (health drops).
 *
 * Wizard suspension: while NEEDS_PROFILE_SETUP is set for the current
 * account (onboarding wizard still pending), evaluate() returns early —
 * no modal during onboarding. The wizard's finish hook is the first
 * settle point after the flag clears.
 */

import { TypedEventBus } from '../../core/TypedEventBus';
import type {
  RelayReachabilityPayload,
  RelayRedundancyPayload,
  RelayRedundancySuggestion,
} from '../../core/events';
import { diagLog } from '../DiagnosticLogger';
import { _ } from '../../i18n';
import { shuffle } from '../../helpers/shuffle';
import { AuthService } from '../AuthService';
import { PerAccountLocalStorage, StorageKeys } from '../PerAccountLocalStorage';
import { RelayConfig, type RelayInfo } from '../RelayConfig';
import { ToastService } from '../ToastService';
import {
  computeSuggestions,
  evaluateRelayRedundancy,
  RELAY_REDUNDANCY_MIN,
} from './evaluate';
import * as decline from './decline';
import { RELAY_POOL } from './relayPool';
import {
  collectUnreachableGuarded,
  computeLiveAddSuggestions,
  computeReplaceSuggestion,
  dayStringOf,
  evaluateLiveReachability,
  pruneUnreachableState,
  type UnreachableStateMap,
} from './reachability';
import { probeRelayReachability } from '../RelayHealthMonitor';

/** Live reachability probe — centralized in the health service (shared
 *  status model + TTL cache); re-exported for the modal (component layer
 *  must not import the probe's WebSocket plumbing directly). */
export { checkRelayReachable } from '../RelayHealthMonitor';

/** THE kill-switch — see header. Flip to false to disable everything. */
export const RELAY_REDUNDANCY_ENABLED = true;

const MAX_SUGGESTIONS = 3;

/** Guard live check cadence (user decision 2026-12-09, toggle in
 *  Relay Settings, default ON; runs only logged-in, stopped on logout). */
const LIVE_CHECK_INTERVAL_MS = 30 * 60 * 1000;

/** Throttle for the silent published-copy repair (quiet republish) —
 *  evaluation re-runs every second on health events; one attempt per
 *  ~10 min until an ACK-confirmed publish succeeds. */
const QUIET_REPUBLISH_THROTTLE_MS = 10 * 60 * 1000;

class RelayRedundancyFacade {
  private subIds: string[] = [];

  private eventBus = TypedEventBus.getInstance();

  /** Candidates whose publish was rejected/not ACKed — excluded from
   *  suggestions until the user changes the set manually or an apply
   *  succeeds (a retry must suggest a DIFFERENT relay). */
  private failedUrls: Set<string> = new Set();
  /** One-shot flag: the next emitted payload carries retryAfterFailure. */
  private lastFailure = false;
  /** Signature of the last emitted payload — unchanged state re-emits nothing. */
  private lastSignature: string | null = null;
  /** Last silent published-copy repair attempt (throttle, see constant). */
  private lastQuietRepublishAt = 0;

  // ── Live check (30 min reachability probe, user-toggleable) ──
  private liveIntervalId: ReturnType<typeof setInterval> | null = null;
  private liveCheckRunning = false;
  /** Dedup for 'relays:reachability-issue' emits (30-min cadence). */
  private liveSignature: string | null = null;
  /** A formal redundancy-issue payload is unresolved — the live ADD
   *  prompt stays silent while the formal modal already covers it. */
  private formalIssueActive = false;

  init(): void {
    if (!RELAY_REDUNDANCY_ENABLED) return;
    if (this.subIds.length > 0) return; // already initialized

    // The modal is instantiated in App.ts (component layer — services
    // must not import components; RelayConsentModal precedent). It only
    // reacts to the event emitted below, so flag-off = no dialogs.

    this.subIds.push(
      this.eventBus.on('relays:sync-settled', () => this.evaluate()),
      this.eventBus.on('relays:updated', () => this.evaluate()),
      this.eventBus.on('relay:error', () => this.evaluate()),
      this.eventBus.on('relay:health:updated', () => this.evaluate()),
      this.eventBus.on('user:login', () => this.maybeStartLiveCheck()),
      this.eventBus.on('user:logout', () => this.stopLiveCheck())
    );
    // Facade init can lag the login event (module timing) — sync once.
    this.maybeStartLiveCheck();
  }

  destroy(): void {
    for (const id of this.subIds) this.eventBus.off(id);
    this.subIds = [];
    this.failedUrls.clear();
    this.lastFailure = false;
    this.lastSignature = null;
    this.stopLiveCheck();
  }

  /**
   * Explicit hook for manual relay-set changes (settings save, wizard
   * finish): clears a previous decline — the user touched it, fresh
   * evaluation is wanted — then re-evaluates.
   */
  noteRelaySetChanged(): void {
    if (!RELAY_REDUNDANCY_ENABLED) return;
    decline.clearDecline();
    // Manual change = fresh assessment: previously failed candidates may
    // be suggested again, and the next evaluation may re-emit even a
    // signature the user has already seen.
    this.failedUrls.clear();
    this.lastFailure = false;
    this.lastSignature = null;
    this.formalIssueActive = false;
    // The user touched the set: live-check state follows the NEW set —
    // stale counters/declines for no-longer-configured relays are gone,
    // the live decline baseline is reset, the cadence re-syncs (toggle
    // default may still have changed since).
    this.pruneLiveState();
    decline.clearLiveDecline();
    this.liveSignature = null;
    this.maybeStartLiveCheck();
    this.evaluate();
  }

  /**
   * Apply the suggested changes (modal "Modify & publish" / "Add &
   * publish") — OPTIMISTIC: config is mutated and views are refreshed
   * FIRST, then the kinds 10002/10050 are published and checked against
   * the relay ACKs (publishEverywhere returns the set of relays that
   * accepted the event). Relays that did NOT acknowledge their new role
   * are ROLLED BACK (promote → previous types, add → removed), marked
   * as failed candidates and the guard re-evaluates: the modal re-opens
   * with a failure note suggesting a DIFFERENT relay. Publish failures
   * never throw to the modal in this path — the retry flow IS the
   * failure UI.
   */
  async applySuggestions(
    suggestions: RelayRedundancySuggestion[]
  ): Promise<void> {
    if (!RELAY_REDUNDANCY_ENABLED) return;
    if (suggestions.length === 0) return;
    this.formalIssueActive = false;

    const cfg = RelayConfig.getInstance();
    const auth = AuthService.getInstance();
    const user = auth.getCurrentUser();
    if (!user) throw new Error(_('Please log in first'));

    const byUrl = new Map(RELAY_POOL.map(entry => [entry.url, entry]));
    const existing = new Map(
      cfg.getAllRelays().map(relay => [relay.url, relay])
    );
    const newlyWrite: string[] = [];
    const newlyInbox: string[] = [];

    const additions: RelayInfo[] = [];
    for (const suggestion of suggestions) {
      const current = existing.get(suggestion.url);
      if (suggestion.kind === 'promote' && current) {
        // Merge: keep existing flags, add the missing wanted roles.
        const types = new Set(current.types);
        suggestion.roles.forEach(role => {
          if (!types.has(role)) {
            types.add(role);
            if (role === 'write') newlyWrite.push(suggestion.url);
            if (role === 'inbox') newlyInbox.push(suggestion.url);
          }
        });
        additions.push({
          ...current,
          types: Array.from(types) as RelayInfo['types'],
        });
      } else {
        if (suggestion.roles.includes('write')) newlyWrite.push(suggestion.url);
        if (suggestion.roles.includes('inbox')) newlyInbox.push(suggestion.url);
        const name = suggestion.name ?? byUrl.get(suggestion.url)?.name;
        additions.push({
          url: suggestion.url,
          ...(name !== undefined ? { name } : {}),
          types: [...suggestion.roles],
          isPaid: false,
          requiresAuth: false,
          isActive: true,
        });
      }
    }

    // Optimistic: register locally first, then push the state to open
    // views immediately (RelaySettingsSection re-renders on
    // 'relays:loaded') — no waiting for the relay round-trip.
    additions.forEach(relay => cfg.addRelay(relay));
    this.eventBus.emit('relays:updated');
    this.eventBus.emit('relays:loaded');

    // ACK-based feedback (optimistic rollback): publishEverywhere
    // resolves with the set of relays that ACCEPTED the event.
    const { acked10002, acked10050, publishFailed, transport } =
      await this.publishIdentityLists(cfg, auth, user);

    // Same convention as src/helpers/normalizeRelayUrl (canonical form,
    // no trailing slash) — but as a local const: relayRedundancy is
    // infrastructure-free at module level and this is inside a function.
    const normalize = (url: string) => url.replace(/\/+$/, '');

    // Which changed relays did NOT confirm their new role?
    const acked02 = new Set(Array.from(acked10002).map(normalize));
    const acked50 = new Set(Array.from(acked10050).map(normalize));
    const failedUrls = new Set<string>(
      publishFailed
        ? additions.map(relay => relay.url)
        : [
            ...newlyWrite.filter(url => !acked02.has(normalize(url))),
            ...newlyInbox.filter(url => !acked50.has(normalize(url))),
          ]
    );

    if (failedUrls.size > 0) {
      // Rollback the unconfirmed changes (relay feedback was negative).
      for (const url of failedUrls) {
        const previous = existing.get(url);
        if (previous) {
          cfg.addRelay(previous);
        } else {
          cfg.removeRelay(url);
        }
      }
      failedUrls.forEach(url => this.failedUrls.add(url));
      this.lastFailure = true;
      diagLog('relays', 'Relay redundancy apply rolled back', {
        failed: Array.from(failedUrls),
        acked10002: Array.from(acked10002),
        acked10050: Array.from(acked10050),
        publishFailed,
      });
      this.eventBus.emit('relays:updated');
      this.eventBus.emit('relays:loaded');
      this.evaluate();
      return;
    }

    // Account essentials (kind 0 / kind 3) to relays that NEWLY became
    // write targets — fire-and-forget (soft warning, settings-save
    // precedent ~723).
    if (newlyWrite.length > 0) {
      void this.republishEssentialsTo(transport, user.pubkey, newlyWrite);
    }

    decline.clearDecline();
    this.lastSignature = null;
    diagLog('relays', 'Relay redundancy suggestions applied', {
      promoted: suggestions
        .filter(suggestion => suggestion.kind === 'promote')
        .map(suggestion => suggestion.url),
      added: suggestions
        .filter(suggestion => suggestion.kind === 'add')
        .map(suggestion => suggestion.url),
      acked10002: Array.from(acked10002),
      acked10050: Array.from(acked10050),
      essentialsRepublish: newlyWrite,
    });
    ToastService.show(_('Relays added and published'), 'success');
    this.evaluate();
  }

  /**
   * Build + publish the current local identity lists (kind 10002
   * read/write, kind 10050 inbox) via publishEverywhere. Shared by
   * applySuggestions (apply relay changes, then publish) and
   * republishListsCore (publish only) — one central implementation.
   * ACK sets = relays that ACCEPTED each event; publishFailed = full
   * broadcast failure (e.g. timeout).
   */
  private async publishIdentityLists(
    cfg: RelayConfig,
    auth: AuthService,
    user: { pubkey: string }
  ): Promise<{
    acked10002: Set<string>;
    acked10050: Set<string>;
    publishFailed: boolean;
    transport: import('../transport/NostrTransport').NostrTransport;
  }> {
    const { NostrTransport } = await import('../transport/NostrTransport');
    const transport = NostrTransport.getInstance();
    const relayInfos = cfg.getAllRelays();
    const { RelayListOrchestrator } = await import(
      '../orchestration/RelayListOrchestrator'
    );
    const unsigned10002 = {
      kind: 10002,
      created_at: Math.floor(Date.now() / 1000),
      tags: RelayListOrchestrator.relayInfosToTags(relayInfos),
      content: '',
      pubkey: user.pubkey,
    };
    const signed10002 = await auth.signEvent(unsigned10002);

    let acked10002 = new Set<string>();
    let acked10050 = new Set<string>();
    let publishFailed = false;
    try {
      acked10002 = await transport.publishEverywhere(signed10002);
    } catch (error) {
      // Full broadcast failure (e.g. timeout) — every changed relay
      // counts as not confirmed.
      publishFailed = true;
      console.debug('[RelayRedundancy] 10002 publish failed:', error);
    }

    // Kind 10050: configured inbox set.
    const inboxUrls = Array.from(
      new Set(cfg.getRelaysByType('inbox').map(relay => relay.url))
    );
    if (inboxUrls.length > 0 && !publishFailed) {
      const unsigned10050 = {
        kind: 10050,
        created_at: Math.floor(Date.now() / 1000),
        tags: inboxUrls.map(url => ['relay', url]),
        content: '',
        pubkey: user.pubkey,
      };
      const signed10050 = await auth.signEvent(unsigned10050);
      try {
        acked10050 = await transport.publishEverywhere(signed10050);
      } catch (error) {
        publishFailed = true;
        console.debug('[RelayRedundancy] 10050 publish failed:', error);
      }
    }
    return { acked10002, acked10050, publishFailed, transport };
  }

  /**
   * Silent repair for a thin PUBLISHED copy whose local set meets the
   * minimum (e.g. a stale 10002/10050 published from another device with
   * a smaller list; user decision 2026-12-13: published drift is never a
   * user prompt). Republishes the unchanged local lists and refreshes the
   * guard's published counts. Re-evaluation runs every second on health
   * events — the throttle keeps the automatic publish to one attempt per
   * ~10 min until an ACK-confirmed publish succeeds.
   */
  private async republishPublishedListsQuietly(): Promise<void> {
    if (!RELAY_REDUNDANCY_ENABLED) return;
    const now = Date.now();
    if (now - this.lastQuietRepublishAt < QUIET_REPUBLISH_THROTTLE_MS) return;
    this.lastQuietRepublishAt = now;
    try {
      await this.republishListsCore();
    } catch (error) {
      console.debug('[RelayRedundancy] quiet republish failed:', error);
    }
  }

  /** Publish the current local identity lists + refresh the guard's
   *  published counts so the next evaluation sees the fresh numbers. */
  private async republishListsCore(): Promise<void> {
    const cfg = RelayConfig.getInstance();
    const auth = AuthService.getInstance();
    const user = auth.getCurrentUser();
    if (!user) return;
    const { acked10002, publishFailed } = await this.publishIdentityLists(
      cfg,
      auth,
      user
    );
    if (publishFailed || acked10002.size === 0) {
      throw new Error(_('Publishing the relay lists failed'));
    }
    // The network now serves the freshly published lists — the guard's
    // published counts must reflect that or the next evaluation
    // re-prompts on the stale numbers.
    cfg.markLocalListsPublished(
      cfg.getWriteRelays().length,
      cfg.getRelaysByType('inbox').length
    );
    diagLog('relays', 'Local relay lists republished', {
      acked10002: Array.from(acked10002),
    });
  }

  private async republishEssentialsTo(
    transport: import('../transport/NostrTransport').NostrTransport,
    pubkey: string,
    targetRelays: string[]
  ): Promise<void> {
    try {
      const cfg = RelayConfig.getInstance();
      const sourceRelays = Array.from(
        new Set([...cfg.getWriteRelays(), ...cfg.getReadRelays()])
      );
      const events = await transport.fetch(
        sourceRelays,
        [{ authors: [pubkey], kinds: [0, 3], limit: 2 }],
        5000,
        false,
        'RelayRedundancyRepublish'
      );
      for (const event of events) {
        try {
          await transport.publish(targetRelays, event);
        } catch {
          // per-event failure: partial republish is better than none
        }
      }
    } catch (err) {
      console.debug('[RelayRedundancy] essentials republish failed:', err);
    }
  }

  // ── Evaluation ───────────────────────────────────────────

  private evaluate(): void {
    if (!RELAY_REDUNDANCY_ENABLED) return;

    const cfg = RelayConfig.getInstance();
    const auth = AuthService.getInstance();
    const loggedIn = !!auth.getCurrentUser();

    // Wizard suspension: while the onboarding wizard is still pending for
    // this account (NEEDS_PROFILE_SETUP — the SAME flag that routes the
    // login into '/setup'), the guard stays silent. The user may not even
    // have reached a relay step yet; login-sync settle points and health
    // drops during the wizard must not open the modal. The wizard's finish
    // hook (noteRelaySetChanged, after the flag is cleared) is the first
    // post-wizard settle point; a cancelled wizard discards the account
    // entirely (no user → guard inert anyway).
    if (
      loggedIn &&
      PerAccountLocalStorage.getInstance().getForPubkey<boolean>(
        StorageKeys.NEEDS_PROFILE_SETUP,
        auth.getCurrentUser()!.pubkey,
        false
      )
    ) {
      return;
    }

    const localRelayMode = cfg.loadLocalRelaySettings().enabled;
    const configWriteCount = cfg.getWriteRelays().length;
    const configInboxCount = cfg.getRelaysByType('inbox').length;
    const published = cfg.getPublishedRelayCounts();

    const issues = evaluateRelayRedundancy({
      configWriteCount,
      configInboxCount,
      ...(published.write !== undefined
        ? { publishedWriteCount: published.write }
        : {}),
      ...(published.inbox !== undefined
        ? { publishedInboxCount: published.inbox }
        : {}),
      localRelayMode,
      loggedIn,
    });
    if (!issues) return;

    // Consent has priority: its outcome changes the lists — never two
    // relay modals at once; the guard re-evaluates after resolution.
    if (cfg.getPendingRelayConsent()) return;

    // Published-copy drift (user decision 2026-12-13): the local config is
    // the source of truth. When it meets the minimum on BOTH guarded
    // roles, any remaining issue can only be a thin/missing PUBLISHED
    // copy (e.g. another device published a smaller list) — a sync-state
    // problem, never a user problem. Repair silently: republish the local
    // lists and refresh the published counts — no modal, no decline
    // bookkeeping. The guard only speaks when the USER's config is thin.
    if (
      configWriteCount >= RELAY_REDUNDANCY_MIN &&
      configInboxCount >= RELAY_REDUNDANCY_MIN
    ) {
      void this.republishPublishedListsQuietly();
      return;
    }

    // Effective current state for the decline baseline: the WORST of
    // configured and published (published-unknown falls back to config).
    const currentWrite =
      published.write !== undefined
        ? Math.min(configWriteCount, published.write)
        : configWriteCount;
    const currentInbox = published.inbox;

    if (
      !decline.shouldRepromptAfterDecline({
        write: issues.writeIssue ? currentWrite : null,
        inbox:
          issues.inboxIssue && currentInbox !== undefined ? currentInbox : null,
      })
    ) {
      return;
    }

    // Random pool order (user decision 2026-12-07): every thin-relay user
    // gets a DIFFERENT vetted candidate set instead of always the same
    // top-of-list relays — no herding onto primal/nos.lol. Promote-first,
    // excludeUrls and the live-check still apply on top.
    const suggestions = computeSuggestions(
      Array.from(cfg.getAllRelays())
        .filter(relay => !this.failedUrls.has(relay.url))
        .map(relay => ({
          url: relay.url,
          types: [...relay.types],
        })),
      issues.writeIssue,
      issues.inboxIssue,
      shuffle(RELAY_POOL),
      MAX_SUGGESTIONS,
      this.failedUrls
    );

    const payload: RelayRedundancyPayload = {
      writeIssue: issues.writeIssue,
      inboxIssue: issues.inboxIssue,
      configWriteCount,
      configInboxCount,
      publishedWriteCount: published.write ?? configWriteCount,
      publishedInboxCount: currentInbox ?? 0,
      suggestions,
      ...(this.lastFailure ? { retryAfterFailure: true } : {}),
    };
    this.lastFailure = false;

    // Dedup: trigger events (health updates per relay, sync passes)
    // re-run evaluate() every second. Emitting an unchanged payload
    // each time made the modal flicker and spammed the diag log.
    const signature = JSON.stringify([
      payload.writeIssue,
      payload.inboxIssue,
      payload.configWriteCount,
      payload.configInboxCount,
      payload.publishedWriteCount,
      payload.publishedInboxCount,
      payload.suggestions.map(suggestion => [suggestion.url, suggestion.kind]),
      payload.retryAfterFailure === true,
    ]);
    if (signature === this.lastSignature) return;
    this.lastSignature = signature;

    diagLog('relays', 'Relay redundancy issue detected', {
      writeIssue: payload.writeIssue,
      inboxIssue: payload.inboxIssue,
      configWrite: configWriteCount,
      publishedWrite: payload.publishedWriteCount,
      publishedInbox: payload.publishedInboxCount,
      suggestions: suggestions.map(suggestion => suggestion.url),
    });
    this.formalIssueActive = true;
    this.eventBus.emit('relays:redundancy-issue', payload);
  }

  getMinRequired(): number {
    return RELAY_REDUNDANCY_MIN;
  }

  /** Clear the payload signature (decline/apply) so the next evaluation
   *  can re-emit a fresh prompt instead of being deduped away. */
  resetEmitDedup(): void {
    this.lastSignature = null;
  }

  /** Formal issue resolved (decline path) — live ADD prompts may speak. */
  markFormalResolved(): void {
    this.formalIssueActive = false;
  }

  // ── Live check: 30-min reachability probe (docs plan, live-check §) ──

  /** User toggle (Relay Settings), default ON (user decision 2026-12-09). */
  isLiveCheckEnabled(): boolean {
    return PerAccountLocalStorage.getInstance().get<boolean>(
      StorageKeys.RELAY_LIVE_CHECK_ENABLED,
      true
    );
  }

  setLiveCheckEnabled(enabled: boolean): void {
    PerAccountLocalStorage.getInstance().set(
      StorageKeys.RELAY_LIVE_CHECK_ENABLED,
      enabled
    );
    diagLog('relays', 'Relay guard live check toggled', { enabled });
    if (enabled) {
      this.maybeStartLiveCheck();
    } else {
      this.stopLiveCheck();
    }
  }

  /**
   * Start the 30-min interval iff the guard is on, a user is logged in
   * and the toggle is ON; otherwise stop. Idempotent (delta-safe).
   */
  private maybeStartLiveCheck(): void {
    if (!RELAY_REDUNDANCY_ENABLED) return;
    const shouldRun =
      !!AuthService.getInstance().getCurrentUser() && this.isLiveCheckEnabled();
    if (shouldRun) {
      if (this.liveIntervalId === null) {
        this.liveIntervalId = setInterval(() => {
          void this.runLiveCheck();
        }, LIVE_CHECK_INTERVAL_MS);
        void this.runLiveCheck();
      }
    } else {
      this.stopLiveCheck();
    }
  }

  private stopLiveCheck(): void {
    if (this.liveIntervalId !== null) {
      clearInterval(this.liveIntervalId);
      this.liveIntervalId = null;
    }
  }

  /** Drop live state for relays no longer configured (manual set change,
   *  apply rollback). Cheap, only on real mutations. */
  private pruneLiveState(): void {
    const storage = PerAccountLocalStorage.getInstance();
    const cfg = RelayConfig.getInstance();
    const configuredUrls = cfg.getAllRelays().map(relay => relay.url);
    const state = storage.get<UnreachableStateMap>(
      StorageKeys.RELAY_UNREACHABLE_DAYS,
      {}
    );
    const pruned = pruneUnreachableState(state, configuredUrls);
    if (Object.keys(pruned).length !== Object.keys(state).length) {
      storage.set(StorageKeys.RELAY_UNREACHABLE_DAYS, pruned);
    }
    const declined = storage.get<Record<string, number>>(
      StorageKeys.RELAY_REDUNDANCY_LIVE_DECLINED,
      {}
    );
    const declinedPruned: Record<string, number> = {};
    for (const url of Object.keys(declined)) {
      if (configuredUrls.includes(url)) declinedPruned[url] = declined[url]!;
    }
    if (Object.keys(declinedPruned).length !== Object.keys(declined).length) {
      storage.set(StorageKeys.RELAY_REDUNDANCY_LIVE_DECLINED, declinedPruned);
    }
  }

  private async runLiveCheck(): Promise<void> {
    if (!RELAY_REDUNDANCY_ENABLED || this.liveCheckRunning) return;
    const auth = AuthService.getInstance();
    if (!auth.getCurrentUser()) return;
    const cfg = RelayConfig.getInstance();
    if (cfg.loadLocalRelaySettings().enabled) return; // local relay mode

    // Same suspensions as the formal guard: no prompts during onboarding
    // or while the relay-consent dialog owns the relay surface.
    if (
      PerAccountLocalStorage.getInstance().getForPubkey<boolean>(
        StorageKeys.NEEDS_PROFILE_SETUP,
        auth.getCurrentUser()!.pubkey,
        false
      ) ||
      cfg.getPendingRelayConsent()
    ) {
      return;
    }

    this.liveCheckRunning = true;
    try {
      await this.liveCheckBody();
    } finally {
      this.liveCheckRunning = false;
    }
  }

  private async liveCheckBody(): Promise<void> {
    const storage = PerAccountLocalStorage.getInstance();
    const cfg = RelayConfig.getInstance();

    // EVERY active configured relay is probed and tracked (the user's
    // whole settings list — a 7-day-dead relay is reported regardless of
    // its roles). Probe the pool in the SAME call — the offline guard
    // (below) needs it, and the replacement/ADD candidates must be
    // reachable RIGHT NOW.
    const configured = cfg
      .getAllRelays()
      .filter(relay => relay.isActive)
      .map(relay => ({ url: relay.url, types: [...relay.types] }));
    if (configured.length === 0) return;
    const poolUrls = RELAY_POOL.map(entry => entry.url);
    const results = await probeRelayReachability(
      [...new Set([...configured.map(relay => relay.url), ...poolUrls])],
      4000
    );
    const reachable = new Set(
      [...results.entries()].filter(([, ok]) => ok).map(([url]) => url)
    );

    // Fully offline device: NOTHING is verifiable — advancing the dead-day
    // counters or prompting "add a relay" would be wrong. Silent skip.
    if (!poolUrls.some(url => reachable.has(url))) return;

    // Fold the check into the per-relay dead-day counters (see
    // reachability.ts for the counting rules).
    const state = storage.get<UnreachableStateMap>(
      StorageKeys.RELAY_UNREACHABLE_DAYS,
      {}
    );
    const today = dayStringOf(Date.now());
    const evaluation = evaluateLiveReachability({
      reachable,
      configured,
      state,
      today,
    });
    storage.set(StorageKeys.RELAY_UNREACHABLE_DAYS, evaluation.newState);

    const configuredUrls = configured.map(relay => relay.url);
    const reachablePool = RELAY_POOL.filter(entry =>
      reachable.has(entry.url)
    ).map(entry =>
      entry.name === undefined
        ? { url: entry.url }
        : { url: entry.url, name: entry.name }
    );

    // 1. REPLACE prompt: a relay crossed 7 consecutive verified days.
    //    Fixing the set beats widening it, and the replacement covers the
    //    dead relay's roles (so the ADD deficit usually resolves with it).
    const liveDeclinedUrls = Object.keys(
      storage.get<Record<string, number>>(
        StorageKeys.RELAY_REDUNDANCY_LIVE_DECLINED,
        {}
      )
    );
    const replaceCandidate = evaluation.replaceReady.find(
      dead => !liveDeclinedUrls.includes(dead.url)
    );
    if (replaceCandidate) {
      const suggestion = computeReplaceSuggestion({
        deadRoles: replaceCandidate.roles,
        candidates: reachablePool,
        configuredUrls,
        excludeUrls: this.failedUrls,
      });
      if (suggestion) {
        this.emitLivePayload(
          {
            kind: 'replace',
            url: replaceCandidate.url,
            days: replaceCandidate.days,
            roles: replaceCandidate.roles,
            suggestion,
          },
          `replace:${replaceCandidate.url}`
        );
        return;
      }
      diagLog(
        'relays',
        'Relay replace prompt skipped: no reachable candidate',
        {
          url: replaceCandidate.url,
          days: replaceCandidate.days,
        }
      );
      return;
    }

    // 2. ADD prompt: reachable write/inbox count fell to 1 or 0.
    const writeDeficit =
      RELAY_REDUNDANCY_MIN - evaluation.reachableWriteCount > 0;
    const inboxDeficit =
      RELAY_REDUNDANCY_MIN - evaluation.reachableInboxCount > 0;
    if (!writeDeficit && !inboxDeficit) return;

    // The formal guard's unresolved modal already covers a thin set —
    // never two relay modals at once (consent-gate precedent).
    if (this.formalIssueActive) return;

    // Decline baseline: silent until the reachable set got STRICTLY
    // smaller than at decline time (same last-resort rule, live flavor).
    const current = {
      write: writeDeficit ? evaluation.reachableWriteCount : null,
      inbox: inboxDeficit ? evaluation.reachableInboxCount : null,
    };
    if (!decline.shouldRepromptLive(current)) return;

    const suggestions = computeLiveAddSuggestions({
      reachableWriteCount: evaluation.reachableWriteCount,
      reachableInboxCount: evaluation.reachableInboxCount,
      candidates: reachablePool,
      configuredUrls,
      excludeUrls: this.failedUrls,
    });
    this.emitLivePayload(
      {
        kind: 'add',
        reachableWriteCount: evaluation.reachableWriteCount,
        reachableInboxCount: evaluation.reachableInboxCount,
        suggestions,
        unreachable: collectUnreachableGuarded(configured, reachable),
      },
      `add:${current.write}:${current.inbox}:${suggestions
        .map(suggestion => suggestion.url)
        .join(',')}`
    );
  }

  private emitLivePayload(
    payload: RelayReachabilityPayload,
    signature: string
  ): void {
    if (signature === this.liveSignature) return;
    this.liveSignature = signature;
    diagLog('relays', 'Relay guard live check issue', payload);
    this.eventBus.emit('relays:reachability-issue', payload);
  }

  /** Live modal "Nein" — baseline/decline persistence per payload kind. */
  declineLiveIssue(payload: RelayReachabilityPayload): void {
    const storage = PerAccountLocalStorage.getInstance();
    if (payload.kind === 'add') {
      decline.setLiveDecline({
        write: payload.reachableWriteCount,
        inbox: payload.reachableInboxCount,
      });
    } else {
      const declined = storage.get<Record<string, number>>(
        StorageKeys.RELAY_REDUNDANCY_LIVE_DECLINED,
        {}
      );
      declined[payload.url] = Math.floor(Date.now() / 1000);
      storage.set(StorageKeys.RELAY_REDUNDANCY_LIVE_DECLINED, declined);
    }
    this.liveSignature = null;
  }

  /**
   * Replace a 7-days-dead relay with the suggested pool relay (modal
   * "Ok" on the replace prompt): remove + add, then the SHARED apply
   * path publishes the full NIP-65/10050 lists (the removal rides the
   * same publish). Addition failure rolls the addition back via
   * applySuggestions; the removal is restored here.
   */
  async replaceRelay(
    removeUrl: string,
    suggestion: RelayRedundancySuggestion
  ): Promise<void> {
    const cfg = RelayConfig.getInstance();
    const previous = cfg.getAllRelays().find(relay => relay.url === removeUrl);
    cfg.removeRelay(removeUrl);
    try {
      await this.applySuggestions([suggestion]);
    } catch (error) {
      if (previous) cfg.addRelay(previous);
      throw error;
    }
    // Dead relay gone: its counter/decline entries are meaningless now.
    this.pruneLiveState();
    this.liveSignature = null;
  }
}

const facade = new RelayRedundancyFacade();

/** Register listeners + modal. Exactly ONE call site: App.ts boot. */
export function initRelayRedundancy(): void {
  facade.init();
}

/** Full teardown (listeners; modal resets itself via its own reset). */
export function destroyRelayRedundancy(): void {
  facade.destroy();
}

/** Manual relay-set change (settings save / wizard finish). */
export function noteRelaySetChanged(): void {
  facade.noteRelaySetChanged();
}

/** Modal "modify & publish" / "add & publish" — apply. */
export function applySuggestions(
  suggestions: RelayRedundancySuggestion[]
): Promise<void> {
  return facade.applySuggestions(suggestions);
}

/** Wizard/Settings gates ask the facade, never the flag (§3.4). */
export function isRelayRedundancyEnabled(): boolean {
  return RELAY_REDUNDANCY_ENABLED;
}

/** Live-check toggle (Relay Settings). Persisted per-account, default ON. */
export function isRelayLiveCheckEnabled(): boolean {
  return facade.isLiveCheckEnabled();
}

export function setRelayLiveCheckEnabled(enabled: boolean): void {
  if (!RELAY_REDUNDANCY_ENABLED) return;
  facade.setLiveCheckEnabled(enabled);
}

/** Live modal "Nein" (add/replace decline persistence). */
export function declineLiveIssue(payload: RelayReachabilityPayload): void {
  if (!RELAY_REDUNDANCY_ENABLED) return;
  facade.declineLiveIssue(payload);
}

/** Live modal "Ok" on the replace prompt (remove dead + add pool relay). */
export function replaceRelay(
  removeUrl: string,
  suggestion: RelayRedundancySuggestion
): Promise<void> {
  return facade.replaceRelay(removeUrl, suggestion);
}

/**
 * Persist "declined" for the state described by the payload (modal
 * "Decline"). Single source of the baseline formula — the modal never
 * computes it itself.
 */
export function declineCurrentIssue(payload: RelayRedundancyPayload): void {
  if (!RELAY_REDUNDANCY_ENABLED) return;
  facade.markFormalResolved();
  const baseline = {
    write: payload.writeIssue
      ? Math.min(payload.configWriteCount, payload.publishedWriteCount)
      : null,
    inbox: payload.inboxIssue ? payload.publishedInboxCount : null,
  };
  diagLog('relays', 'Relay redundancy suggestion declined', { baseline });
  decline.setDecline(baseline);
  facade.resetEmitDedup();
}
