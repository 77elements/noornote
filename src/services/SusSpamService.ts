/**
 * SusSpamService — auto-classification of spam-bot commenters (0 follows).
 *
 * Single criterion: the author follows NOBODY. Bots are fresh npubs that
 * never built a contact list. The probe reads kind:3 per relay over the
 * user's relays + metadata indexers and returns one of:
 *   - found(n)       → newest kind:3 has n p-tags (n === 0 → sus)
 *   - emptyConfirmed → no kind:3 anywhere, but >= MIN_CONFIRMING_RELAYS
 *                      relays answered with a clean EOSE (definitive
 *                      "follows nobody" → sus)
 *   - inconclusive   → too few clean answers (timeouts/errors) → NEVER sus
 *
 * The classification NEVER expires: an entry stays in the Sus tab until the
 * user says "Not spam" (whitelist) or empties the tab ("Delete & mute all").
 *
 * Registry: Record<pubkey, SusEntry> (mutedAt = when classified,
 * muteAppliedAt = when the user muted it via "Delete & mute all", manual
 * flag, per-entry criteria stamp) + string[] (whitelist). Local cache in
 * PerAccountLocalStorage; relay persistence via NIP-78 (kind:30078),
 * NIP-44 self-encrypted — mute relationships leak social graph, so
 * sensitive (same reasoning as SoftMuteService). d-tag: "noornote:sus-spam".
 *
 * Mute origin / recycling: only entries carrying muteAppliedAt are ever
 * recycled (unmuted) — manual mutes never enter the registry. Origins
 * expire after MUTE_ORIGIN_TTL_DAYS (7) or when the mute list reaches
 * MUTE_RECYCLE_THRESHOLD (1000). The classification itself survives
 * recycling; only the mute-origin stamp is dropped.
 *
 * @service SusSpamService
 * @purpose Spam-bot author registry, cross-device-synced
 */

import type { NostrEvent } from '@nostr-dev-kit/ndk';
import { Nip78EncryptedListService } from './Nip78EncryptedListService';
import { StorageKeys } from './PerAccountLocalStorage';
import { TypedEventBus } from '../core/TypedEventBus';
import { RelayConfig } from './RelayConfig';
import { diagLog } from './DiagnosticLogger';

/** Safety net: above this many sus entries, the oldest are dropped first. */
export const SUS_CAP = 1000;

/**
 * Recycling threshold (on every "Delete & mute all"): when the existing
 * mute list plus the incoming mutes would reach this many user mutes, the
 * oldest spam mutes are unmuted first (NIP-51 kind 10000 grows unwieldy
 * past ~1000 p-tags).
 */
export const MUTE_RECYCLE_THRESHOLD = 1000;
/** How many of the OLDEST spam mutes to recycle once the threshold hits. */
export const MUTE_RECYCLE_COUNT = 100;

/** Spam mute origins (muteAppliedAt) expire after this many days. */
export const MUTE_ORIGIN_TTL_DAYS = 7;

/** Minimum clean EOSE answers before "no kind:3 anywhere" counts as 0 follows. */
export const MIN_CONFIRMING_RELAYS = 3;

/** Per-probe relay budget (waitForAll: slow relays burn the full budget). */
const PROBE_TIMEOUT_MS = 4000;
/** How long a definitive probe verdict is reused (in-memory only). */
const PROBE_CACHE_MS = 30 * 60 * 1000;
/** Concurrent probes per batch — keeps relay load calm. */
const PROBE_CONCURRENCY = 3;

/** Always-on public relays in the probe set (safety net beyond user relays). */
const PUBLIC_PROBE_RELAYS = [
  'wss://relay.primal.net',
  'wss://relay.snort.social',
  'wss://purplepag.es',
  'wss://nos.lol',
  'wss://relay.damus.io',
  'wss://nostr.mom',
];

const PUBLISH_DEBOUNCE_MS = 1500;

export interface SusEntry {
  /** When the author was classified as sus (ordering for cap/recycling). */
  mutedAt: number;
  /**
   * When the user muted this author through a spam flow ("Delete & mute
   * all"). ONLY entries with this stamp are recycled (unmuted) — manual
   * mutes never carry it. Cleared when recycled; the classification stays.
   */
  muteAppliedAt?: number;
  /** Set by manual "Mark as spam" — explicit user intent, never dropped by the migration sweep. */
  manual?: boolean;
  /**
   * SUS_CRITERIA_VERSION this entry was validated under. Absent = legacy
   * (marked under an older, false-positive-prone rule) — migrateIfNeeded()
   * re-verifies it: qualifying entries get re-stamped, non-qualifying ones
   * dropped.
   */
  criteria?: number;
}

/** Result of the kind:3 follow probe for one author. */
export interface FollowProbe {
  status: 'found' | 'emptyConfirmed' | 'inconclusive';
  /** Newest kind:3 p-tag count (0 for emptyConfirmed, null when inconclusive). */
  followCount: number | null;
  /** Relays that answered with a clean EOSE (definitive answer). */
  eosedRelays: number;
}

export interface SusSpamRegistry {
  sus: Record<string, SusEntry>;
  whitelist: string[];
}

export const EMPTY_REGISTRY: SusSpamRegistry = { sus: {}, whitelist: [] };

/** Current classification-rule version (per-relay kind:3 probe). */
export const SUS_CRITERIA_VERSION = 3;

/**
 * Pure: evaluate the kind:3 probe.
 * - Any kind:3 → newest one wins; its p-tag count is the follow count.
 * - No kind:3 at all → only "0 follows" when at least
 *   MIN_CONFIRMING_RELAYS relays answered with a clean EOSE. Fewer clean
 *   answers means the relays were unreachable (timeouts/errors), NOT that
 *   the author follows nobody → inconclusive.
 */
export function evaluateFollowProbe(
  kind3Events: NostrEvent[],
  perRelay: Record<string, { eosed: boolean }>
): FollowProbe {
  if (kind3Events.length > 0) {
    const newest = [...kind3Events].sort(
      (a, b) => (b.created_at ?? 0) - (a.created_at ?? 0)
    )[0]!;
    return {
      status: 'found',
      followCount: newest.tags.filter(t => t[0] === 'p').length,
      eosedRelays: Object.values(perRelay).filter(r => r.eosed).length,
    };
  }
  const eosedRelays = Object.values(perRelay).filter(r => r.eosed).length;
  if (eosedRelays >= MIN_CONFIRMING_RELAYS) {
    return { status: 'emptyConfirmed', followCount: 0, eosedRelays };
  }
  return { status: 'inconclusive', followCount: null, eosedRelays };
}

/** Pure: does this probe mark the author as a spam bot? */
export function probeMarksSus(probe: FollowProbe): boolean {
  if (probe.status === 'found') return probe.followCount === 0;
  return probe.status === 'emptyConfirmed';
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
 * Pure: pick the spam mutes to recycle — registry entries that carry a
 * mute origin (muteAppliedAt) AND are ACTUALLY in the mute list, oldest
 * origin first. Manual mutes never carry the stamp, so they can never be
 * picked.
 */
export function pickRecyclableSusMutes(
  registry: SusSpamRegistry,
  mutedPubkeys: ReadonlySet<string>,
  count: number
): string[] {
  return Object.keys(registry.sus)
    .filter(pk => {
      const entry = registry.sus[pk];
      return entry?.muteAppliedAt !== undefined && mutedPubkeys.has(pk);
    })
    .sort(
      (a, b) =>
        (registry.sus[a]?.muteAppliedAt ?? 0) -
        (registry.sus[b]?.muteAppliedAt ?? 0)
    )
    .slice(0, count);
}

/**
 * Pure: mute origins older than MUTE_ORIGIN_TTL_DAYS. The classification
 * entry itself is kept — only the mute-origin stamp is due for removal.
 */
export function expiredMuteOrigins(
  registry: SusSpamRegistry,
  now: number = Date.now()
): string[] {
  const cutoff = now - MUTE_ORIGIN_TTL_DAYS * 24 * 60 * 60 * 1000;
  return Object.entries(registry.sus)
    .filter(
      ([, entry]) =>
        entry.muteAppliedAt !== undefined && entry.muteAppliedAt <= cutoff
    )
    .map(([pubkey]) => pubkey);
}

/** Pure: drop the mute-origin stamp (keep the sus classification). */
export function withoutMuteOrigins(
  registry: SusSpamRegistry,
  pubkeys: readonly string[]
): SusSpamRegistry {
  if (pubkeys.length === 0) return registry;
  const drop = new Set(pubkeys);
  const sus: Record<string, SusEntry> = {};
  for (const [pubkey, entry] of Object.entries(registry.sus)) {
    if (drop.has(pubkey)) {
      const rest: SusEntry = { ...entry };
      delete rest.muteAppliedAt;
      sus[pubkey] = rest;
    } else {
      sus[pubkey] = entry;
    }
  }
  return { sus, whitelist: [...registry.whitelist] };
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
          // Carry the mute origin across devices: max of both stamps. A
          // recycled (cleared) origin on one device can be re-applied by a
          // stale peer, but the next sweep self-heals (it only unmutes
          // pubkeys that are actually in the mute list).
          const merged: SusEntry = { ...remoteEntry };
          const localApplied = localEntry?.muteAppliedAt;
          const remoteApplied = remoteEntry.muteAppliedAt;
          if (localApplied !== undefined || remoteApplied !== undefined) {
            merged.muteAppliedAt = Math.max(
              localApplied ?? 0,
              remoteApplied ?? 0
            );
          }
          registry.sus[pubkey] = merged;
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

  /** 7-day mute-origin sweep guard. */
  private recycling = false;

  /** Definitive probe verdicts (in-memory, PROBE_CACHE_MS) — avoids re-probing. */
  private probeCache = new Map<string, { sus: boolean; at: number }>();

  /** Probe dedupe: one in-flight probe per author, no matter how many callers. */
  private probeInFlight = new Map<string, Promise<boolean>>();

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
    this.probeCache.clear();
    this.probeInFlight.clear();
    this.recycling = false;
    this.migrating = false;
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

  /** Is this author currently flagged as sus? The classification never expires. */
  public isSus(pubkey: string): boolean {
    this.ensureCache();
    return this.cache.sus[pubkey] !== undefined;
  }

  public isWhitelisted(pubkey: string): boolean {
    this.ensureCache();
    return this.cache.whitelist.includes(pubkey);
  }

  /**
   * Needs a background classification? Not sus, not whitelisted, and no
   * fresh definitive probe verdict in memory.
   */
  public needsClassification(pubkey: string): boolean {
    if (!pubkey) return false;
    if (this.isSus(pubkey)) return false;
    if (this.isWhitelisted(pubkey)) return false;
    return this.getCachedProbe(pubkey) === null;
  }

  /** All current sus pubkeys (never expires). */
  public getSusPubkeys(): string[] {
    this.ensureCache();
    return Object.keys(this.cache.sus);
  }

  /**
   * Recycling picker for the mute-list recycling (see
   * MUTE_RECYCLE_THRESHOLD): up to `count` oldest mute ORIGINS that are
   * actually muted. Manual mutes never carry a mute origin, so they are
   * never returned.
   */
  public getOldestSusMutes(
    count: number,
    mutedPubkeys: ReadonlySet<string>
  ): string[] {
    this.ensureCache();
    return pickRecyclableSusMutes(this.cache, mutedPubkeys, count);
  }

  // ── Mutations ────────────────────────────────────────────────

  /** Flag an author as sus (classification landed / relay merge). */
  public markSus(pubkey: string): void {
    if (!pubkey) return;
    this.ensureCache();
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
   * user intent wins. Same registry entry as auto-classification (NIP-78
   * sync), so "Delete all" covers it like any sus.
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

  /**
   * Stamp the spam mute origin after a "Delete & mute all" (or single
   * DM delete & mute): ONLY stamped authors are eligible for recycling.
   * The classification entry itself is kept — never cleared here.
   */
  public markMutesApplied(pubkeys: readonly string[]): void {
    if (pubkeys.length === 0) return;
    this.ensureCache();
    const now = Date.now();
    let changed = false;
    for (const pubkey of pubkeys) {
      const entry = this.cache.sus[pubkey];
      if (!entry) continue;
      entry.muteAppliedAt = now;
      changed = true;
    }
    if (!changed) return;
    this.persistLocal();
    this.schedulePublish();
  }

  /**
   * Drop mute-origin stamps (recycled / no longer muted). The sus
   * classification stays in the registry.
   */
  public clearMuteOrigins(pubkeys: readonly string[]): void {
    if (pubkeys.length === 0) return;
    this.ensureCache();
    const next = withoutMuteOrigins(this.cache, pubkeys);
    if (next === this.cache) return;
    this.cache = next;
    this.persistLocal();
    this.schedulePublish();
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
    this.probeCache.set(pubkey, { sus: false, at: Date.now() });
    this.persistLocal();
    this.eventBus.emit('sus-spam:changed');
    this.schedulePublish();
  }

  // ── Classification (async, per-relay kind:3 probe) ───────────

  /**
   * Classify one author: per-relay kind:3 probe → sus when the newest
   * contact list has 0 p-tags OR no contact list exists at all while
   * >= MIN_CONFIRMING_RELAYS relays answered cleanly. Definitive results
   * are memoized for PROBE_CACHE_MS; in-flight probes are shared.
   */
  public async classify(pubkey: string): Promise<boolean> {
    if (!pubkey) return false;
    const cached = this.getCachedProbe(pubkey);
    if (cached !== null) return cached;
    const inFlight = this.probeInFlight.get(pubkey);
    if (inFlight) return inFlight;

    const task = this.runClassification(pubkey).finally(() => {
      this.probeInFlight.delete(pubkey);
    });
    this.probeInFlight.set(pubkey, task);
    return task;
  }

  /**
   * Batched, throttled classification for a notification / DM load. Dedupes,
   * skips authors already sus/whitelisted/freshly probed, and runs at most
   * PROBE_CONCURRENCY probes at a time.
   */
  public async classifyBatch(pubkeys: readonly string[]): Promise<void> {
    const queue = [...new Set(pubkeys)].filter(pk =>
      this.needsClassification(pk)
    );
    if (queue.length === 0) return;

    let cursor = 0;
    const workers = Array.from(
      { length: Math.min(PROBE_CONCURRENCY, queue.length) },
      async () => {
        while (cursor < queue.length) {
          const pubkey = queue[cursor++]!;
          try {
            await this.classify(pubkey);
          } catch (error) {
            diagLog('system', 'SusSpamService: classification failed', {
              pubkey,
              error: String(error),
            });
          }
        }
      }
    );
    await Promise.all(workers);
  }

  private async runClassification(pubkey: string): Promise<boolean> {
    if (this.isWhitelisted(pubkey)) return false;
    if (this.isSus(pubkey)) return true;

    const probe = await this.probeFollows(pubkey);
    const sus = probeMarksSus(probe);
    // Inconclusive (too few clean relay answers) is NOT memoized — the next
    // load retries instead of hiding a real bot for PROBE_CACHE_MS.
    if (probe.status !== 'inconclusive') {
      this.probeCache.set(pubkey, { sus, at: Date.now() });
    }
    if (sus) this.markSus(pubkey);
    diagLog('system', 'SusSpamService: classified comment author', {
      pubkey,
      sus,
      probe: probe.status,
      followCount: probe.followCount,
      eosedRelays: probe.eosedRelays,
    });
    return sus;
  }

  /** Newest definitive verdict, or null when absent/expired. */
  private getCachedProbe(pubkey: string): boolean | null {
    const hit = this.probeCache.get(pubkey);
    if (!hit) return null;
    if (Date.now() - hit.at > PROBE_CACHE_MS) {
      this.probeCache.delete(pubkey);
      return null;
    }
    return hit.sus;
  }

  /**
   * Relay set for the probe: user write + read relays, metadata indexers
   * (purplepag.es etc. specialise in kind:3), plus a public safety net.
   */
  private getProbeRelays(): string[] {
    const relays = new Set<string>(PUBLIC_PROBE_RELAYS);
    try {
      const config = RelayConfig.getInstance();
      for (const relay of config.getRelaysByType('write')) {
        relays.add(relay.url);
      }
      for (const relay of config.getRelaysByType('read')) {
        relays.add(relay.url);
      }
      for (const url of config.getMetadataRelays()) {
        relays.add(url);
      }
    } catch {
      // RelayConfig unavailable (non-DOM context) — public safety net only.
    }
    return Array.from(relays);
  }

  /** Per-relay kind:3 probe with waitForAll (completeness over speed). */
  private async probeFollows(pubkey: string): Promise<FollowProbe> {
    const { events, perRelay } = await this.transport.fetchDirectPaged(
      this.getProbeRelays(),
      [{ authors: [pubkey], kinds: [3] }],
      {},
      PROBE_TIMEOUT_MS,
      'SusProbe',
      true
    );
    const kind3 = events.filter(e => e.kind === 3 && e.pubkey === pubkey);
    return evaluateFollowProbe(kind3, perRelay);
  }

  // ── Migration (one-time, per-relay criteria) ─────────────────

  /**
   * One-time migration to SUS_CRITERIA_VERSION: legacy registries were
   * built under older rules that flagged legitimate users. Re-verifies
   * every un-stamped entry with the new probe: positive evidence (0
   * follows / confirmed empty) or an inconclusive probe keeps the entry
   * and stamps it; only a FOUND contact list with follows drops it.
   * Manual entries survive untouched; the cleaned registry is published
   * so relay sync can't resurrect dropped entries from the remote copy.
   * Fire-and-forget from the registry load paths.
   */
  public async migrateIfNeeded(): Promise<void> {
    if (this.migrating) return;
    this.migrating = true;
    // Recurring touchpoint for the legacy private-mute conversion (the
    // registry load paths) — cheap, idempotent, fire-and-forget.
    void this.convertLegacyPrivateMutes();
    try {
      this.ensureCache();
      const stale = Object.keys(this.cache.sus).filter(
        pk =>
          !this.cache.sus[pk]?.manual &&
          (this.cache.sus[pk]?.criteria ?? 0) < SUS_CRITERIA_VERSION
      );
      if (stale.length === 0) return;

      const probes = new Map<string, FollowProbe>();
      let cursor = 0;
      const workers = Array.from(
        { length: Math.min(PROBE_CONCURRENCY, stale.length) },
        async () => {
          while (cursor < stale.length) {
            const pubkey = stale[cursor++]!;
            try {
              probes.set(pubkey, await this.probeFollows(pubkey));
            } catch {
              // Probe failure = inconclusive → keep (no positive evidence
              // of a real follow list, so do not destroy user intent).
            }
          }
        }
      );
      await Promise.all(workers);

      this.ensureCache();
      const dropped: string[] = [];
      for (const pubkey of stale) {
        const entry = this.cache.sus[pubkey];
        if (!entry || entry.manual) continue;
        const probe = probes.get(pubkey);
        const keep =
          !probe || probe.status === 'inconclusive' || probeMarksSus(probe);
        if (keep) {
          entry.criteria = SUS_CRITERIA_VERSION;
        } else {
          delete this.cache.sus[pubkey];
          dropped.push(pubkey);
        }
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

  // ── Mute-origin recycling (7 days / 1000 mutes) ──────────────

  /**
   * 7-day sweep, fired when the mute list loads: unmute every spam mute
   * whose mute origin is older than MUTE_ORIGIN_TTL_DAYS and drop the
   * stamp. Only muteAppliedAt entries are touched — manual mutes never
   * carry the stamp. The classification entry survives; the mute list is
   * published detached.
   */
  public async recycleExpiredMuteOrigins(): Promise<number> {
    if (this.recycling) return 0;
    this.recycling = true;
    try {
      this.ensureCache();
      const expired = expiredMuteOrigins(this.cache);
      if (expired.length === 0) return 0;

      const { MuteOrchestrator, getAllMutedUsers } = await import(
        '../lists/mutes'
      );
      const muted = new Set(getAllMutedUsers());
      const targets = expired.filter(pk => muted.has(pk));

      // Stale origins for pubkeys that are no longer muted: drop the
      // stamps without touching the mute list.
      const stale = expired.filter(pk => !muted.has(pk));
      if (stale.length > 0) this.clearMuteOrigins(stale);

      if (targets.length === 0) return 0;

      const orchestrator = MuteOrchestrator.getInstance();
      const recycled: string[] = [];
      for (const pubkey of targets) {
        try {
          await orchestrator.unmuteUserCompletely(pubkey);
          recycled.push(pubkey);
        } catch (error) {
          diagLog('lists', 'Sus-spam mute-origin recycle FAILED', {
            pubkey,
            error: String(error),
          });
        }
      }
      if (recycled.length === 0) return 0;

      this.clearMuteOrigins(recycled);
      void orchestrator
        .publishToRelays()
        .then(() =>
          diagLog('lists', 'Sus-spam recycled mute list published', {
            recycled: recycled.length,
          })
        )
        .catch((error: unknown) =>
          diagLog('lists', 'Sus-spam recycled mute list publish FAILED', {
            error: String(error),
          })
        );
      diagLog('lists', 'Sus-spam mute origins recycled (7 days)', {
        recycled: recycled.length,
      });
      return recycled.length;
    } finally {
      this.recycling = false;
    }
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
