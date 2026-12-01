/**
 * SusSpamService — auto-classification of spam-bot commenters (0 follows).
 *
 * Bots create a fresh npub per spam attack and follow nobody. A "reply"
 * notification (kind 1 / kind 1111 direct comment on own content) whose
 * author follows zero users is routed to the NAV "Sus Spam" tab instead of
 * the normal notifications, and their comments stay hidden in SNV threads —
 * all WITHOUT touching the NIP-51 mute list. Real mutes only happen when
 * the user empties the Sus tab ("Delete all").
 *
 * Registry: Record<pubkey, SusEntry> (sus; mutedAt + manual flag +
 * per-entry criteria stamp) + string[] (whitelist — "Not spam" authors,
 * never classified again). Local cache in
 * PerAccountLocalStorage for fast synchronous reads; relay persistence via
 * NIP-78 (kind:30078), NIP-44 self-encrypted — mute relationships leak
 * social graph, so sensitive (same reasoning as SoftMuteService).
 * d-tag: "noornote:sus-spam".
 *
 * Recycling: bots never reuse npubs, so sus entries expire after
 * SUS_TTL_DAYS (lazy prune on read — no timer) and the cap (SUS_CAP) drops
 * the oldest entries first. Manual mutes are NOT in this registry and
 * therefore never expire.
 *
 * @service SusSpamService
 * @purpose Spam-bot author registry, cross-device-synced
 */

import { Nip78EncryptedListService } from './Nip78EncryptedListService';
import { StorageKeys } from './PerAccountLocalStorage';
import { TypedEventBus } from '../core/TypedEventBus';
import { diagLog } from './DiagnosticLogger';
import type { FollowVerdict } from './FollowVerificationService';

/** Sus entries expire after this many days (bots are single-use npubs). */
export const SUS_TTL_DAYS = 14;

/** Safety net: above this many sus entries, the oldest are dropped first. */
export const SUS_CAP = 1000;

/**
 * Recycling (fall-specific, on every "Delete & mute all"): when the
 * existing mute list plus the incoming mutes would reach this many user
 * mutes, the oldest spam mutes are unmuted first (NIP-51 kind 10000
 * grows unwieldy past ~1000 p-tags). No periodic recycling — this runs
 * only when a Delete & Mute actually crosses the line.
 */
export const MUTE_RECYCLE_THRESHOLD = 1000;
/** How many of the OLDEST spam mutes to recycle once the threshold hits. */
export const MUTE_RECYCLE_COUNT = 100;

const PUBLISH_DEBOUNCE_MS = 1500;

export interface SusEntry {
  mutedAt: number;
  /** Set by manual "Mark as spam" — explicit user intent, never dropped by the migration sweep. */
  manual?: boolean;
  /**
   * SUS_CRITERIA_VERSION this entry was validated under. Absent = legacy
   * (marked under the false-positive "kind:3 not found → sus" rule) —
   * migrateIfNeeded() re-verifies it: qualifying entries get re-stamped,
   * non-qualifying ones dropped.
   */
  criteria?: number;
}

export interface SusSpamRegistry {
  sus: Record<string, SusEntry>;
  whitelist: string[];
}

export const EMPTY_REGISTRY: SusSpamRegistry = { sus: {}, whitelist: [] };

/** Current classification-rule version (strict: positive evidence only). */
export const SUS_CRITERIA_VERSION = 2;

/**
 * Pure: drop sus entries older than SUS_TTL_DAYS. Returns a new registry
 * plus whether anything was removed.
 */
export function pruneExpiredSus(
  registry: SusSpamRegistry,
  now: number = Date.now()
): { registry: SusSpamRegistry; pruned: string[] } {
  const cutoff = now - SUS_TTL_DAYS * 24 * 60 * 60 * 1000;
  const sus: Record<string, SusEntry> = {};
  const pruned: string[] = [];
  for (const [pubkey, entry] of Object.entries(registry.sus)) {
    if (entry.mutedAt <= cutoff) {
      pruned.push(pubkey);
    } else {
      sus[pubkey] = entry;
    }
  }
  return { registry: { sus, whitelist: [...registry.whitelist] }, pruned };
}

/**
 * Pure: enforce SUS_CAP by dropping the OLDEST sus entries first (bots
 * never reuse npubs — old entries are the least valuable).
 */
export function capSus(
  registry: SusSpamRegistry,
  cap: number = SUS_CAP
): { registry: SusSpamRegistry; dropped: string[] } {
  const pubkeys = Object.keys(registry.sus);
  if (pubkeys.length <= cap) {
    return { registry, dropped: [] };
  }
  const byAge = [...pubkeys].sort(
    (a, b) => (registry.sus[a]?.mutedAt ?? 0) - (registry.sus[b]?.mutedAt ?? 0)
  );
  const dropped = byAge.slice(0, pubkeys.length - cap);
  const sus: Record<string, SusEntry> = {};
  for (const pk of byAge.slice(dropped.length)) {
    const entry = registry.sus[pk];
    if (entry) sus[pk] = entry;
  }
  return { registry: { sus, whitelist: [...registry.whitelist] }, dropped };
}

/**
 * Pure: pick the spam mutes to recycle — registry entries that are
 * ACTUALLY in the mute list, oldest mutedAt first. Registry membership is
 * the safety net: real user mutes never join this registry, so they can
 * never be picked.
 */
export function pickRecyclableSusMutes(
  registry: SusSpamRegistry,
  mutedPubkeys: ReadonlySet<string>,
  count: number
): string[] {
  return Object.keys(registry.sus)
    .filter(pk => mutedPubkeys.has(pk))
    .sort(
      (a, b) =>
        (registry.sus[a]?.mutedAt ?? 0) - (registry.sus[b]?.mutedAt ?? 0)
    )
    .slice(0, count);
}

/**
 * Pure: sanitize + merge a remote registry into the local one.
 * LWW per sus entry (newer mutedAt wins); whitelist = union. Unknown
 * shapes are skipped (never throw on relay data).
 */
export function mergeSusRegistries(
  local: SusSpamRegistry,
  remote: Record<string, unknown>
): { registry: SusSpamRegistry; changed: boolean } {
  const registry: SusSpamRegistry = {
    sus: { ...local.sus },
    whitelist: [...local.whitelist],
  };
  let changed = false;

  const remoteSus = remote['sus'];
  if (remoteSus && typeof remoteSus === 'object' && remoteSus !== null) {
    for (const [pubkey, entry] of Object.entries(
      remoteSus as Record<string, unknown>
    )) {
      if (
        typeof entry === 'object' &&
        entry !== null &&
        typeof (entry as SusEntry).mutedAt === 'number'
      ) {
        const remoteEntry = entry as SusEntry;
        const localEntry = registry.sus[pubkey];
        if (!localEntry || remoteEntry.mutedAt > localEntry.mutedAt) {
          registry.sus[pubkey] = remoteEntry;
          changed = true;
        }
      }
    }
  }

  const remoteWhitelist = remote['whitelist'];
  if (Array.isArray(remoteWhitelist)) {
    for (const pk of remoteWhitelist) {
      if (typeof pk === 'string' && !registry.whitelist.includes(pk)) {
        registry.whitelist.push(pk);
        changed = true;
      }
    }
  }

  return { registry, changed };
}

/**
 * Pure: does a follow verdict mark the author as a spam bot?
 * - 'follows' → no (follows the user).
 * - 'does-not-follow' → sus iff their follow list is EMPTY (they follow
 *   NOBODY — the spam-bot signature).
 * - 'unknown' → NEVER sus. A missing kind:3 only means "not found on the
 *   queried relays" (write-relays + metadata safety net), not "follows
 *   nobody" — legitimate users with off-relay contact lists were landing
 *   here (false positives, 2026-11-30). Fetch failures (timeout/error/
 *   no-write-relays) and stale snapshots never classify either — false
 *   positives auto-hide real comments.
 */
export function verdictMarksSus(verdict: FollowVerdict): boolean {
  if (verdict.status === 'follows') return false;
  if (verdict.status === 'does-not-follow')
    return verdict.theirFollowCount === 0;
  return false;
}

/**
 * Pure: which sus-registry pubkeys still carry a PRIVATE mute? The DM
 * spam flow (deleteAndMute / deleteAndMuteSusSpam) used to mute sus
 * senders privately — sus mutes are public by rule (user decision after
 * the private-mute bug report, 2026-12-01). The one-time conversion
 * (convertLegacyPrivateMutes) unmutes these privately and, when no
 * public mute exists yet, re-mutes publicly; a pubkey listed in BOTH
 * halves only drops its private half.
 */
export function privateSusMuteTargets(
  registry: SusSpamRegistry,
  muteStatus: Map<string, { public: boolean; private: boolean }>
): string[] {
  return Object.keys(registry.sus).filter(pk => {
    const status = muteStatus.get(pk);
    return !!status?.private;
  });
}

/**
 * Pure: enforce the strict criteria on a registry (SUS_CRITERIA_VERSION).
 * Legacy entries (no criteria stamp — marked under the false-positive
 * "kind:3 not found → sus" rule) are re-verified against their follow
 * verdict: only POSITIVE evidence survives (a FOUND kind:3 with 0 p-tags)
 * and survivors get re-stamped. Manual entries are explicit user intent
 * and never touched; entries already validated under the current version
 * skip the sweep. Whitelist untouched.
 */
export function applyStrictMigration(
  registry: SusSpamRegistry,
  verdicts: Record<string, FollowVerdict>
): { registry: SusSpamRegistry; dropped: string[] } {
  const sus: Record<string, SusEntry> = {};
  const dropped: string[] = [];
  for (const [pubkey, entry] of Object.entries(registry.sus)) {
    // Manual entries are explicit user intent — never re-verified.
    // Entries already validated under the current criteria skip the sweep.
    if (entry.manual || (entry.criteria ?? 0) >= SUS_CRITERIA_VERSION) {
      sus[pubkey] = entry;
      continue;
    }
    const verdict = verdicts[pubkey];
    if (verdict && verdictMarksSus(verdict)) {
      sus[pubkey] = { ...entry, criteria: SUS_CRITERIA_VERSION };
    } else {
      dropped.push(pubkey);
    }
  }
  return { registry: { sus, whitelist: [...registry.whitelist] }, dropped };
}

export class SusSpamService extends Nip78EncryptedListService {
  private static instance: SusSpamService | null = null;

  /** In-memory mirror for O(1) synchronous lookups from filter paths. */
  private cache: SusSpamRegistry = { ...EMPTY_REGISTRY };

  /** Pubkey owning `cache` — reload trigger on account switch. */
  private cacheOwner: string | null = null;

  private eventBus: TypedEventBus = TypedEventBus.getInstance();

  /** Debounce timer batching rapid mutations into one relay publish. */
  private publishTimer: ReturnType<typeof setTimeout> | null = null;

  /** Migration in-flight guard (3 triggers may fire simultaneously). */
  private migrating = false;

  protected get dTag(): string {
    return 'noornote:sus-spam';
  }

  protected get logTag(): string {
    return 'SusSpamSvc';
  }

  protected override get diagTag(): string {
    return 'SusSpamService';
  }

  private constructor() {
    super();
  }

  public static getInstance(): SusSpamService {
    if (!SusSpamService.instance) {
      SusSpamService.instance = new SusSpamService();
    }
    return SusSpamService.instance;
  }

  public destroy(): void {
    if (this.publishTimer) {
      clearTimeout(this.publishTimer);
      this.publishTimer = null;
    }
    this.cache = { ...EMPTY_REGISTRY };
    this.cacheOwner = null;
    SusSpamService.instance = null;
  }

  // ── Reads (sync, cache-first) ────────────────────────────────

  /**
   * Per-account cache guard (PetnameService pattern): the singleton survives
   * account switches — the mirror is reloaded lazily when the owning pubkey
   * changes, so another account's registry can never leak across.
   */
  private ensureCache(): void {
    const pubkey = this.auth.getCurrentUser()?.pubkey ?? null;
    if (this.cacheOwner !== pubkey) {
      this.cacheOwner = pubkey;
      this.cache = this.loadFromStorage();
    }
  }

  /** Is this author currently flagged as sus? Lazy-expires old entries. */
  public isSus(pubkey: string): boolean {
    this.ensureCache();
    this.pruneExpired();
    return this.cache.sus[pubkey] !== undefined;
  }

  public isWhitelisted(pubkey: string): boolean {
    this.ensureCache();
    return this.cache.whitelist.includes(pubkey);
  }

  /** Needs a background classification? (not sus, not whitelisted) */
  public needsClassification(pubkey: string): boolean {
    return !this.isSus(pubkey) && !this.isWhitelisted(pubkey);
  }

  /** All current sus pubkeys (expired entries pruned first). */
  public getSusPubkeys(): string[] {
    this.ensureCache();
    this.pruneExpired();
    return Object.keys(this.cache.sus);
  }

  /**
   * Recycling picker for the fall-specific mute-list recycling (see
   * MUTE_RECYCLE_THRESHOLD): up to `count` oldest registry entries that
   * are actually muted. Real user mutes are never returned — they are
   * not in this registry.
   */
  public getOldestSusMutes(
    count: number,
    mutedPubkeys: ReadonlySet<string>
  ): string[] {
    this.ensureCache();
    this.pruneExpired();
    return pickRecyclableSusMutes(this.cache, mutedPubkeys, count);
  }

  // ── Mutations ────────────────────────────────────────────────

  /** Flag an author as sus (classification landed / relay merge). */
  public markSus(pubkey: string): void {
    if (!pubkey) return;
    this.ensureCache();
    this.pruneExpired();
    if (this.cache.sus[pubkey]) return;

    this.cache.sus[pubkey] = {
      mutedAt: Date.now(),
      criteria: SUS_CRITERIA_VERSION,
    };
    const capped = capSus(this.cache);
    this.cache = capped.registry;
    this.persistLocal();
    this.eventBus.emit('sus-spam:changed');
    this.schedulePublish();
    diagLog('system', 'SusSpamService: author flagged sus', {
      pubkey,
      count: Object.keys(this.cache.sus).length,
    });
  }

  /**
   * "Mark as spam" (manual): the user flags this author by hand from the
   * All/Replies tabs. Overrides a previous "Not spam" — newest explicit
   * user intent wins. Same registry entry as auto-classification (14-day
   * lazy expiry, NIP-78 sync), so "Delete all" covers it like any sus.
   */
  public markSusManually(pubkey: string): void {
    if (!pubkey) return;
    this.ensureCache();
    this.cache.whitelist = this.cache.whitelist.filter(pk => pk !== pubkey);
    this.cache.sus[pubkey] = { mutedAt: Date.now(), manual: true };
    const capped = capSus(this.cache);
    this.cache = capped.registry;
    this.persistLocal();
    this.eventBus.emit('sus-spam:changed');
    this.schedulePublish();
    diagLog('system', 'SusSpamService: author marked spam manually', {
      pubkey,
      count: Object.keys(this.cache.sus).length,
    });
  }

  /** "Not spam": author moves to the whitelist, comments reappear. */
  public notSpam(pubkey: string): void {
    if (!pubkey) return;
    this.ensureCache();
    const wasSus = this.cache.sus[pubkey] !== undefined;
    if (!wasSus && this.cache.whitelist.includes(pubkey)) return;

    if (!this.cache.whitelist.includes(pubkey)) {
      this.cache.whitelist.push(pubkey);
    }
    delete this.cache.sus[pubkey];
    this.persistLocal();
    this.eventBus.emit('sus-spam:changed');
    this.schedulePublish();
  }

  /** Remove all sus entries — called after "Delete all" muted them. */
  public clearSus(): void {
    this.ensureCache();
    if (Object.keys(this.cache.sus).length === 0) return;
    this.cache.sus = {};
    this.persistLocal();
    this.eventBus.emit('sus-spam:changed');
    this.schedulePublish();
    diagLog('system', 'SusSpamService: registry cleared', {
      whitelist: this.cache.whitelist.length,
    });
  }

  // ── Classification (async, verdict-based) ────────────────────

  /**
   * Classify one author via FollowVerificationService (shared 30-min
   * verdict cache — one kind:3 fetch per author, not per notification).
   * Resolves true when the author is sus; flags them in the registry.
   */
  public async classify(pubkey: string): Promise<boolean> {
    const { FollowVerificationService } = await import(
      './FollowVerificationService'
    );
    const verdict =
      await FollowVerificationService.getInstance().verifyFollowsBack(pubkey);
    const sus = verdictMarksSus(verdict);
    if (sus) {
      this.markSus(pubkey);
    }
    diagLog('system', 'SusSpamService: classified comment author', {
      sus,
      verdictStatus: verdict.status,
    });
    return sus;
  }

  // ── Migration (one-time, strict criteria) ────────────────────

  /**
   * One-time migration to the strict criteria: legacy registries were
   * built with "kind:3 not found → sus", which flagged legitimate users
   * whose contact list simply wasn't on the queried relays (2026-11-30).
   * Re-verifies legacy entries (no per-entry criteria stamp) via the
   * throttled batch verdict check and drops entries without positive
   * evidence (found kind:3 + 0 follows). Manual entries survive; the
   * cleaned registry is published so relay sync can't resurrect the
   * dropped entries from the remote copy. Fire-and-forget from the
   * registry load paths (NAV, DM conversations, relay sync). Tradeoff
   * (accepted): bots whose kind:3 is never found resurface — the user
   * re-marks them manually ("Mark as spam").
   */
  public async migrateIfNeeded(): Promise<void> {
    if (this.migrating) return;
    this.migrating = true;
    // Recurring touchpoint for the legacy private-mute conversion (the
    // registry load paths) — cheap, idempotent, fire-and-forget.
    void this.convertLegacyPrivateMutes();
    try {
      this.ensureCache();
      const registry = this.loadFromStorage();
      const stale = Object.keys(registry.sus).filter(
        pk =>
          !registry.sus[pk]?.manual &&
          (registry.sus[pk]?.criteria ?? 0) < SUS_CRITERIA_VERSION
      );
      if (stale.length === 0) return;
      const verdicts = await this.fetchVerdicts(stale);
      const { dropped } = applyStrictMigration(registry, verdicts);
      this.ensureCache();
      for (const pk of dropped) {
        const live = this.cache.sus[pk];
        if (live && !live.manual) delete this.cache.sus[pk];
      }
      this.persistLocal();
      if (dropped.length > 0) {
        // Publish the cleaned registry — otherwise the next relay sync
        // resurrects the dropped false positives from the remote copy.
        this.schedulePublish();
        this.eventBus.emit('sus-spam:changed');
        diagLog('system', 'SusSpamService: strict-criteria migration', {
          dropped: dropped.length,
          kept: Object.keys(this.cache.sus).length,
        });
      }
    } finally {
      this.migrating = false;
    }
  }

  /** Verdicts for the migration sweep — throttled batch, shared 30-min cache. */
  private async fetchVerdicts(
    pubkeys: string[]
  ): Promise<Record<string, FollowVerdict>> {
    const { FollowVerificationService } = await import(
      './FollowVerificationService'
    );
    const results =
      await FollowVerificationService.getInstance().verifyFollowsBackBatch(
        pubkeys
      );
    return Object.fromEntries(results);
  }

  // ── Legacy private-mute conversion ───────────────────────────

  /**
   * One-time cleanup (2026-12-01): the DM spam flow (deleteAndMute /
   * deleteAndMuteSusSpam) used to mute sus senders PRIVATELY — sus mutes
   * must be public (user rule after private mutes showed up in the mute
   * list with "Use Private Mutes" off). Every registry pubkey still
   * privately muted is converted (private unmute → public mute unless a
   * public mute already exists) and the mute list is published detached.
   * Idempotent: no private sus mutes remain afterwards, repeat runs
   * no-op. Fired from the registry load paths (migrateIfNeeded) and
   * after relay sync.
   */
  public async convertLegacyPrivateMutes(): Promise<void> {
    this.ensureCache();
    // Dynamic import: mutes.ts drags DOM-dependent singletons
    // (SystemLogger) that must not load in non-DOM contexts.
    const { MuteOrchestrator, getAllMutedUsersWithStatus } = await import(
      '../lists/mutes'
    );
    const status = getAllMutedUsersWithStatus();
    const targets = privateSusMuteTargets(this.cache, status);
    if (targets.length === 0) return;
    const orch = MuteOrchestrator.getInstance();
    let converted = 0;
    for (const pk of targets) {
      try {
        await orch.unmuteUser(pk, true);
        if (!status.get(pk)?.public) {
          await orch.muteUser(pk);
        }
        converted++;
        diagLog('lists', 'Sus-spam legacy private mute converted to public', {
          pubkey: pk.slice(0, 8),
        });
      } catch (error) {
        diagLog('lists', 'Sus-spam private-mute conversion FAILED', {
          pubkey: pk.slice(0, 8),
          error: String(error),
        });
      }
    }
    if (converted > 0) {
      // Detached publish — same pattern as the sus "Delete all" flow:
      // the Focus-UI pause silences the event-driven AutoSync push, so
      // this explicit conversion must push itself.
      void orch
        .publishToRelays()
        .then(() =>
          diagLog('lists', 'Sus-spam converted mute list published', {
            converted,
          })
        )
        .catch((error: unknown) =>
          diagLog('lists', 'Sus-spam converted mute list publish FAILED', {
            error: String(error),
          })
        );
    }
  }

  // ── Relay sync ───────────────────────────────────────────────

  /**
   * Fetch the registry from relays and merge (LWW per sus entry, union
   * whitelist). Called on login / account switch.
   */
  public async syncFromRelays(): Promise<void> {
    const user = this.auth.getCurrentUser();
    if (!user) return;
    this.ensureCache();
    // Legacy private sus mutes (DM spam flow, fixed 2026-12-01) are
    // converted to public on every registry sync — independent of the
    // remote merge outcome below.
    void this.convertLegacyPrivateMutes();

    const remote = await this.fetchEncryptedMap();
    if (!remote) return;

    const { registry, changed } = mergeSusRegistries(this.cache, remote);
    if (!changed) return;

    this.cache = registry;
    this.persistLocal();
    this.eventBus.emit('sus-spam:changed');
    diagLog('system', 'SusSpamService synced from relays', {
      count: Object.keys(this.cache.sus).length,
    });
    void this.migrateIfNeeded();
  }

  // ── Storage ──────────────────────────────────────────────────

  private loadFromStorage(): SusSpamRegistry {
    const stored = this.pals.get<SusSpamRegistry>(
      StorageKeys.SUS_SPAM_REGISTRY,
      EMPTY_REGISTRY
    );
    if (
      !stored ||
      typeof stored !== 'object' ||
      typeof stored.sus !== 'object' ||
      stored.sus === null ||
      !Array.isArray(stored.whitelist)
    ) {
      return { ...EMPTY_REGISTRY };
    }
    return { sus: { ...stored.sus }, whitelist: [...stored.whitelist] };
  }

  private persistLocal(): void {
    this.pals.set(StorageKeys.SUS_SPAM_REGISTRY, this.cache);
  }

  /** Lazy expiry — no timer: prune on read, publish if anything dropped. */
  private pruneExpired(): void {
    const { registry, pruned } = pruneExpiredSus(this.cache);
    if (pruned.length === 0) return;
    this.cache = registry;
    this.persistLocal();
    this.eventBus.emit('sus-spam:changed');
    this.schedulePublish();
    diagLog('system', 'SusSpamService: expired sus entries pruned', {
      pruned: pruned.length,
    });
  }

  private schedulePublish(): void {
    if (this.publishTimer) clearTimeout(this.publishTimer);
    this.publishTimer = setTimeout(() => {
      this.publishTimer = null;
      void this.publishEncryptedMap(
        this.cache as unknown as Record<string, unknown>,
        'Failed to sync sus spam list'
      );
    }, PUBLISH_DEBOUNCE_MS);
  }
}
