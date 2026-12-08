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

/** Live reachability probe — centralized in the health service (shared
 *  status model + TTL cache); re-exported for the modal (component layer
 *  must not import the probe's WebSocket plumbing directly). */
export { checkRelayReachable } from '../RelayHealthMonitor';

/** THE kill-switch — see header. Flip to false to disable everything. */
export const RELAY_REDUNDANCY_ENABLED = true;

const MAX_SUGGESTIONS = 3;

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
      this.eventBus.on('relay:health:updated', () => this.evaluate())
    );
  }

  destroy(): void {
    for (const id of this.subIds) this.eventBus.off(id);
    this.subIds = [];
    this.failedUrls.clear();
    this.lastFailure = false;
    this.lastSignature = null;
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

    // Kind 10002: full NIP-65 list from the current config.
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

    const normalize = (url: string) => url.replace(/\/+$/, '');

    // ACK-based feedback (optimistic rollback): publishEverywhere
    // resolves with the set of relays that ACCEPTED the event.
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

    // Kind 10050: configured inbox set (additions carry inbox).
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

/**
 * Persist "declined" for the state described by the payload (modal
 * "Decline"). Single source of the baseline formula — the modal never
 * computes it itself.
 */
export function declineCurrentIssue(payload: RelayRedundancyPayload): void {
  if (!RELAY_REDUNDANCY_ENABLED) return;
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
