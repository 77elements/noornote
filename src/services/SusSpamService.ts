/**
 * SusSpamService — auto-classification of spam-bot commenters (0 follows).
 *
 * Single criterion: the author follows NOBODY. Bots are fresh npubs that
 * never built a contact list. The probe mirrors the profile page's proven
 * kind:3 path (UserService.getOtherUserFollowing): resolve the author's
 * NIP-65 write relays (kind:10002) first, then ask THOSE relays for kind:3.
 * Returns one of:
 *   - found(n)       → newest kind:3 has n p-tags (n === 0 → sus)
 *   - emptyConfirmed → no kind:3 on any relay authoritative for the author
 *                      (their own write relays, or — without a relay list —
 *                      the relays that actually delivered their events) and
 *                      every one of those answered with a clean EOSE
 *   - inconclusive   → any authoritative relay failed/timed out → NEVER sus
 *
 * "No kind:3" alone proves nothing: relays routinely answer EOSE without an
 * author they do not index (2026-12-02 false positive — sha follows 103, but
 * only one relay carried the contact list while 12 others answered empty).
 *
 * Classifications are pruned after SUS_ENTRY_TTL_DAYS (7) — spam npubs are
 * single-use, so old entries are worthless. Pruning never touches an author
 * who is still muted (the mute-origin sweep unmutes those first) and never
 * touches the whitelist. Manual "Mark as spam" entries expire like any other.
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
 * MUTE_RECYCLE_THRESHOLD (1000). Classifications themselves expire after
 * SUS_ENTRY_TTL_DAYS (7) and are capped at SUS_CAP (oldest first); the
 * whitelist is never pruned.
 *
 * @service SusSpamService
 * @purpose Spam-bot author registry, cross-device-synced
 */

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

/**
 * Sus classifications (mutedAt) expire after this many days. Spam npubs are
 * single-use throwaways — keeping them forever only bloats the NIP-78 event.
 * An entry is only pruned once its author is no longer muted.
 */
export const SUS_ENTRY_TTL_DAYS = 7;

/** Per-probe relay budget (waitForAll: slow relays burn the full budget). */
const PROBE_TIMEOUT_MS = 5000;
/** Pause between the two independent follow reads. */
const PROBE_RETRY_MS = 600;
/** Cap on an author's own relays per read (socket budget). */
const MAX_AUTHOR_RELAYS = 8;
/** How long a definitive probe verdict is reused (in-memory only). */
const PROBE_CACHE_MS = 30 * 60 * 1000;
/** Concurrent probes per batch — keeps relay load calm. */
const PROBE_CONCURRENCY = 3;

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
  /** Set by manual "Mark as spam" — explicit user intent, so the criteria-migration sweep never drops it. The 7-day TTL prune applies to every entry. */
  manual?: boolean;
  /**
   * SUS_CRITERIA_VERSION this entry was validated under. Absent = legacy
   * (marked under an older, false-positive-prone rule) — migrateIfNeeded()
   * re-verifies it: qualifying entries get re-stamped, non-qualifying ones
   * dropped.
   */
  criteria?: number;
}

/** Result of the follow read for one author (profile-page path). */
export interface FollowProbe {
  status: 'found' | 'emptyConfirmed' | 'inconclusive';
  /** Follow count (0 for emptyConfirmed, null when inconclusive). */
  followCount: number | null;
  /** Independent reads that produced this verdict. */
  reads: number;
}

export interface SusSpamRegistry {
  sus: Record<string, SusEntry>;
  whitelist: string[];
}

export const EMPTY_REGISTRY: SusSpamRegistry = { sus: {}, whitelist: [] };

/**
 * Current classification-rule version (author-relay evidence read).
 * Bumped 2026-12-02 (v5): v4 read the follow list through a helper that
 * returned `[]` both for "no contact list" and for "the relays never
 * answered", so every network hiccup turned into a spam verdict.
 */
export const SUS_CRITERIA_VERSION = 5;

/**
 * How many independent empty follow reads confirm "0 follows". Each read must
 * additionally be *conclusive* (see FollowRead) — an unanswered read never
 * classifies anybody.
 */
export const MIN_CONFIRMING_READS = 2;

/** Minimum relays with a clean answer before "no kind:3" counts. */
export const MIN_AUTHORITATIVE_RELAYS = 2;

/** Which relay set had to answer before a "0" is trusted. */
export type FollowEvidenceSource = 'author-relays' | 'queried-relays';

/** One read of an author's follow list, with the evidence behind it. */
export interface FollowRead {
  /** Follow count (0 when no contact list was returned). */
  followCount: number;
  /** Relays that were asked and whose answers count as evidence. */
  authoritativeRelays: number;
  /** How many of those answered with a clean EOSE (= they really looked). */
  authoritativeEosed: number;
  /**
   * author-relays: the author's own relay list / observed relays (strict —
   * ONE of them may be the only place their contact list lives, so every
   * single one must answer).
   * queried-relays: fallback for authors without a relay list (bots); a
   * solid majority of our read/write + aggregator relays answering is
   * enough, since the contact list of a real author is replicated there.
   */
  evidence: FollowEvidenceSource;
}

/**
 * Pure: is a single read conclusive? A timeout means "we did not get to
 * look", not "the author follows nobody".
 */
export function followReadIsConclusive(
  read: FollowRead,
  minAuthoritative: number = MIN_AUTHORITATIVE_RELAYS
): boolean {
  if (read.followCount > 0) return false;
  if (read.authoritativeRelays < minAuthoritative) return false;
  if (read.authoritativeEosed < minAuthoritative) return false;
  if (read.evidence === 'author-relays') {
    return read.authoritativeEosed === read.authoritativeRelays;
  }
  // Fallback: majority of the queried relays must have finished answering.
  return read.authoritativeEosed * 2 >= read.authoritativeRelays;
}

/**
 * Pure: evaluate consecutive follow reads.
 * - Any read with follows → never sus (the profile would show them too).
 * - At least `minReads` reads, all conclusive-empty → 0 follows → sus.
 * - Anything else (no answer, too few relays, timeout) → inconclusive.
 */
export function evaluateFollowReads(
  reads: readonly FollowRead[],
  minReads: number = MIN_CONFIRMING_READS,
  minAuthoritative: number = MIN_AUTHORITATIVE_RELAYS
): FollowProbe {
  const withFollows = reads.filter(read => read.followCount > 0);
  if (withFollows.length > 0) {
    return {
      status: 'found',
      followCount: Math.max(...withFollows.map(read => read.followCount)),
      reads: reads.length,
    };
  }
  const conclusive = reads.filter(read =>
    followReadIsConclusive(read, minAuthoritative)
  );
  if (reads.length >= minReads && conclusive.length === reads.length) {
    return { status: 'emptyConfirmed', followCount: 0, reads: reads.length };
  }
  return { status: 'inconclusive', followCount: null, reads: reads.length };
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
 * Pure: classifications older than SUS_ENTRY_TTL_DAYS. Authors that are
 * STILL muted are excluded — the mute-origin sweep unmutes them first, so a
 * prune never orphans a mute stamp. Manual entries expire like any other;
 * the whitelist is not part of `sus` and is never returned.
 */
export function expiredSusEntries(
  registry: SusSpamRegistry,
  mutedPubkeys: ReadonlySet<string>,
  now: number = Date.now()
): string[] {
  const cutoff = now - SUS_ENTRY_TTL_DAYS * 24 * 60 * 60 * 1000;
  return Object.keys(registry.sus).filter(pubkey => {
    const entry = registry.sus[pubkey];
    if (!entry) return false;
    if (entry.mutedAt > cutoff) return false;
    return !mutedPubkeys.has(pubkey);
  });
}

/** Pure: drop whole sus classifications (TTL prune / cap). */
export function withoutSusEntries(
  registry: SusSpamRegistry,
  pubkeys: readonly string[]
): SusSpamRegistry {
  if (pubkeys.length === 0) return registry;
  const drop = new Set(pubkeys);
  const sus: Record<string, SusEntry> = {};
  for (const [pubkey, entry] of Object.entries(registry.sus)) {
    if (!drop.has(pubkey)) sus[pubkey] = entry;
  }
  return { sus, whitelist: [...registry.whitelist] };
}

/**
 * Pure: sanitize + merge a remote registry into the local one.
 * LWW per sus entry (newer mutedAt wins); whitelist = union. Unknown
 * shapes are skipped (never throw on relay data).
 *
 * Whitelist WINS (2026-12-06): a "Not spam" decision must never be undone
 * by a stale peer's sus entry. A remote sus classification for a pubkey the
 * local registry has whitelisted is dropped, and a local sus entry for a
 * whitelisted pubkey (stale pre-fix coexistence) is pruned — after the
 * merge, whitelisted pubkeys are NEVER sus.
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

  // Whitelist union FIRST — the sus handling below consults it.
  const remoteWhitelist = remote['whitelist'];
  if (Array.isArray(remoteWhitelist)) {
    for (const pk of remoteWhitelist) {
      if (typeof pk === 'string' && !registry.whitelist.includes(pk)) {
        registry.whitelist.push(pk);
        changed = true;
      }
    }
  }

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
        // "Not spam" beats a stale peer's classification.
        if (registry.whitelist.includes(pubkey)) continue;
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

  // Normalize stale coexistence: a whitelisted pubkey is never sus.
  for (const pk of registry.whitelist) {
    if (registry.sus[pk] !== undefined) {
      delete registry.sus[pk];
      changed = true;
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

  /**
   * Is this author currently flagged as sus? Classifications expire after
   * SUS_ENTRY_TTL_DAYS. Whitelisted authors ("Not spam") are NEVER sus —
   * the guard also shields against stale coexisting entries from an older
   * sync (display paths DMService/ThreadOrchestrator/notifications consult
   * only this method).
   */
  public isSus(pubkey: string): boolean {
    this.ensureCache();
    if (this.cache.whitelist.includes(pubkey)) return false;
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

  /** All current sus pubkeys (pruned after SUS_ENTRY_TTL_DAYS, capped at SUS_CAP). */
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
    // Defensive: "Not spam" wins — a whitelisted author is never re-flagged
    // (the classification path already guards this; belt-and-braces for
    // future callers).
    if (this.cache.whitelist.includes(pubkey)) return;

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

  /**
   * Drop whole sus classifications (7-day TTL or cap). The whitelist is
   * never touched; a dropped author is simply re-probed if they write again.
   */
  private dropSusEntries(
    pubkeys: readonly string[],
    reason: 'ttl' | 'cap'
  ): void {
    if (pubkeys.length === 0) return;
    this.ensureCache();
    const next = withoutSusEntries(this.cache, pubkeys);
    if (Object.keys(next.sus).length === Object.keys(this.cache.sus).length) {
      return;
    }
    this.cache = next;
    this.persistLocal();
    this.eventBus.emit('sus-spam:changed');
    this.schedulePublish();
    diagLog('system', 'SusSpamService: sus entries dropped', {
      reason,
      dropped: pubkeys.length,
      count: Object.keys(this.cache.sus).length,
    });
  }

  /**
   * Enforce SUS_CAP (oldest classifications first). Also applied after a
   * relay merge, where `capSus` in `markSus` never runs.
   */
  private enforceSusCap(): void {
    this.ensureCache();
    const capped = capSus(this.cache);
    if (capped.dropped.length === 0) return;
    this.cache = capped.registry;
    this.persistLocal();
    this.eventBus.emit('sus-spam:changed');
    this.schedulePublish();
    diagLog('system', 'SusSpamService: sus cap applied', {
      dropped: capped.dropped.length,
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
    this.probeCache.set(pubkey, { sus: false, at: Date.now() });
    this.persistLocal();
    this.eventBus.emit('sus-spam:changed');
    this.schedulePublish();
  }

  // ── Classification (async, profile-path follow read) ─────────

  /**
   * Classify one author: read their follow count the same way the profile
   * page does. Sus when the count is 0 on every independent read. Definitive
   * results are memoized for PROBE_CACHE_MS; in-flight probes are shared.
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
    // Inconclusive (too few independent reads) is NOT memoized — the next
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
      reads: probe.reads,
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
   * Read the author's follow list with the evidence that makes a "0"
   * trustworthy.
   *
   * Relay set, in order of authority:
   *   1. relays we OBSERVED this author on (NDK outbox tracker — the note we
   *      are reacting to actually arrived over them),
   *   2. the author's own NIP-65 write relays (kind:10002),
   *   3. bonus only: our own read/write relays + aggregators.
   *
   * A kind:3 from ANY relay is a definitive count. "No contact list" only
   * counts when every relay that can speak for this author answered with a
   * clean EOSE — a timeout there means we never got to look, which is NOT
   * "follows nobody". That was the 2026-12-02 false-positive bug.
   *
   * Who is held accountable for a "0":
   *   - 2+ authoritative relays (observed + NIP-65 write) → THEY decide. A
   *     timeout on any of them blocks the verdict (sha's contact list lived
   *     on exactly one such relay).
   *   - fewer than that (bots have no relay list at all) → the whole queried
   *     set (our read/write relays + aggregators) decides, and a majority
   *     of it must have answered. A bot that sent us a note is indexed by
   *     those relays, so their clean EOSE is real evidence; a real author's
   *     contact list is found there (verified: "Islamic Economy" → 8
   *     follows on our relays, both bots → 10/14 EOSE with no kind:3).
   */
  private async readFollowEvidence(pubkey: string): Promise<FollowRead> {
    const authoritative = await this.getAuthoritativeRelays(pubkey);
    const bonus = this.getBonusProbeRelays(authoritative);
    const relays = [...authoritative, ...bonus];

    if (relays.length === 0) {
      return {
        followCount: 0,
        authoritativeRelays: 0,
        authoritativeEosed: 0,
        evidence: 'author-relays',
      };
    }

    const { events, perRelay } = await this.transport.fetchDirectPaged(
      relays,
      [{ authors: [pubkey], kinds: [3], limit: 5 }],
      {},
      PROBE_TIMEOUT_MS,
      'SusProbe',
      true
    );

    const kind3 = events
      .filter(event => event.pubkey === pubkey && event.kind === 3)
      .sort((a, b) => (b.created_at ?? 0) - (a.created_at ?? 0));
    const newest = kind3[0];
    const followCount = newest
      ? newest.tags.filter(tag => tag[0] === 'p').length
      : 0;

    const hasAuthorRelays = authoritative.length >= MIN_AUTHORITATIVE_RELAYS;
    const evidence = hasAuthorRelays ? authoritative : relays;
    const evidenceEosed = evidence.filter(
      url => perRelay[url]?.eosed === true
    ).length;

    return {
      followCount,
      authoritativeRelays: evidence.length,
      authoritativeEosed: evidenceEosed,
      evidence: hasAuthorRelays ? 'author-relays' : 'queried-relays',
    };
  }

  /**
   * Relays that are authoritative for this author: where we observed their
   * events, plus their declared NIP-65 write relays. Empty when the author
   * has neither — the read then falls back to the full queried relay set
   * (see readFollowEvidence).
   */
  private async getAuthoritativeRelays(pubkey: string): Promise<string[]> {
    const relays = new Set<string>();

    for (const url of this.transport.getOutboxWriteRelays(pubkey)) {
      if (url.startsWith('wss://') || url.startsWith('ws://')) relays.add(url);
    }

    try {
      // Same resolver the profile/repost paths use (NIP-65 kind:10002).
      const { UserService } = await import('./UserService');
      for (const url of await UserService.getInstance().getAuthorWriteRelays(
        pubkey
      )) {
        if (url.startsWith('wss://') || url.startsWith('ws://')) {
          relays.add(url);
        }
      }
    } catch {
      // Relay-list lookup failed — the observed relays (if any) still count.
    }

    return Array.from(relays).slice(0, MAX_AUTHOR_RELAYS);
  }

  /**
   * Extra relays that may hold a copy of the contact list. They can only ever
   * CONFIRM follows (found > 0); they never count towards "no contact list"
   * evidence, because a relay that merely answers EOSE without indexing the
   * author proves nothing.
   */
  private getBonusProbeRelays(authoritative: readonly string[]): string[] {
    const skip = new Set(authoritative);
    const relays = new Set<string>();
    try {
      const config = RelayConfig.getInstance();
      for (const relay of config.getRelaysByType('read')) {
        relays.add(relay.url);
      }
      for (const relay of config.getRelaysByType('write')) {
        relays.add(relay.url);
      }
      for (const url of config.getAggregatorRelays()) {
        relays.add(url);
      }
    } catch {
      // RelayConfig unavailable (non-DOM context) — author relays only.
    }
    return Array.from(relays).filter(url => !skip.has(url));
  }

  /**
   * Two independent reads; both must be conclusive-empty before an author
   * counts as "follows nobody".
   */
  private async probeFollows(pubkey: string): Promise<FollowProbe> {
    const reads: FollowRead[] = [];
    for (let attempt = 0; attempt < MIN_CONFIRMING_READS; attempt++) {
      if (attempt > 0) {
        await new Promise(resolve => setTimeout(resolve, PROBE_RETRY_MS));
      }
      const read = await this.readFollowEvidence(pubkey);
      reads.push(read);
      if (read.followCount > 0) break;
    }
    return evaluateFollowReads(reads);
  }

  // ── Migration (one-time, per-relay criteria) ─────────────────

  /**
   * One-time migration to SUS_CRITERIA_VERSION: older rules flagged
   * legitimate users (the "no kind:3 on relays that EOSE" false positive).
   * Re-verifies every un-stamped entry through the profile-path read and
   * keeps it ONLY on positive confirmation (0 follows). A failed read keeps
   * the entry but leaves it stale, so the next load retries; a read with
   * follows drops it. Dropped entries that carried a spam mute origin are
   * unmuted again (a false positive must not stay muted).
   * Manual entries survive untouched; the cleaned registry is published so
   * relay sync can't resurrect dropped entries from the remote copy.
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
            } catch (error) {
              // Probe failure → keep the entry, do NOT stamp it: it stays
              // stale and the next registry load re-verifies it.
              diagLog('system', 'SusSpamService: migration probe failed', {
                pubkey,
                error: String(error),
              });
            }
          }
        }
      );
      await Promise.all(workers);

      this.ensureCache();
      const dropped: string[] = [];
      const unmuteTargets: string[] = [];
      for (const pubkey of stale) {
        const entry = this.cache.sus[pubkey];
        if (!entry || entry.manual) continue;
        const probe = probes.get(pubkey);
        if (!probe) continue; // no verdict → stays stale, retried later
        if (probeMarksSus(probe)) {
          entry.criteria = SUS_CRITERIA_VERSION;
          continue;
        }
        delete this.cache.sus[pubkey];
        this.probeCache.delete(pubkey);
        dropped.push(pubkey);
        if (entry.muteAppliedAt !== undefined) unmuteTargets.push(pubkey);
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
        if (unmuteTargets.length > 0) {
          void this.unmuteDroppedFalsePositives(unmuteTargets);
        }
      }
    } finally {
      this.migrating = false;
    }
  }

  /**
   * Undo the spam mutes of entries the migration dropped as false
   * positives. Only touches mutes that actually exist; publishes detached.
   */
  private async unmuteDroppedFalsePositives(
    pubkeys: readonly string[]
  ): Promise<void> {
    try {
      const { MuteOrchestrator, getAllMutedUsers } = await import(
        '../lists/mutes'
      );
      const muted = new Set(getAllMutedUsers());
      const targets = pubkeys.filter(pk => muted.has(pk));
      if (targets.length === 0) return;
      const orchestrator = MuteOrchestrator.getInstance();
      const unmuted: string[] = [];
      for (const pubkey of targets) {
        try {
          await orchestrator.unmuteUserCompletely(pubkey);
          unmuted.push(pubkey);
        } catch (error) {
          diagLog('lists', 'Sus-spam false-positive unmute FAILED', {
            pubkey,
            error: String(error),
          });
        }
      }
      if (unmuted.length === 0) return;
      void orchestrator.publishToRelays().catch((error: unknown) =>
        diagLog('lists', 'Sus-spam false-positive unmute publish FAILED', {
          error: String(error),
        })
      );
      diagLog('lists', 'Sus-spam false positives unmuted', {
        unmuted: unmuted.length,
      });
    } catch (error) {
      diagLog('lists', 'Sus-spam false-positive unmute skipped', {
        error: String(error),
      });
    }
  }

  // ── Registry maintenance (7 days / 1000 entries) ─────────────

  /**
   * Sweep fired when the mute list / notifications / DMs load:
   *   1. unmute every spam mute whose origin is older than
   *      MUTE_ORIGIN_TTL_DAYS and drop the stamp (manual mutes never carry
   *      it) — the mute list is published detached;
   *   2. prune sus classifications older than SUS_ENTRY_TTL_DAYS that are no
   *      longer muted (manual entries included; the whitelist is untouched);
   *   3. enforce SUS_CAP, oldest classifications first.
   * Step 1 runs first so step 2 never orphans a mute-origin stamp.
   * @returns number of recycled (unmuted) spam mutes.
   */
  public async recycleExpiredMuteOrigins(): Promise<number> {
    if (this.recycling) return 0;
    this.recycling = true;
    try {
      this.ensureCache();
      const { MuteOrchestrator, getAllMutedUsers } = await import(
        '../lists/mutes'
      );

      // 1. Recycle expired spam-mute origins.
      const expired = expiredMuteOrigins(this.cache);
      const muted = new Set(getAllMutedUsers());
      const targets = expired.filter(pk => muted.has(pk));

      // Stale origins for pubkeys that are no longer muted: drop the
      // stamps without touching the mute list.
      const stale = expired.filter(pk => !muted.has(pk));
      if (stale.length > 0) this.clearMuteOrigins(stale);

      let recycledCount = 0;
      if (targets.length > 0) {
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
        if (recycled.length > 0) {
          this.clearMuteOrigins(recycled);
          recycledCount = recycled.length;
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
        }
      }

      // 2. Prune expired classifications (never while still muted — re-read
      //    the mute list AFTER the unmutes above).
      const stillMuted = new Set(getAllMutedUsers());
      const expiredEntries = expiredSusEntries(this.cache, stillMuted);
      if (expiredEntries.length > 0) {
        this.dropSusEntries(expiredEntries, 'ttl');
      }

      // 3. Enforce the cap (oldest classifications first).
      this.enforceSusCap();

      return recycledCount;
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
    if (!changed) {
      // A peer may still push the local set above SUS_CAP.
      this.enforceSusCap();
      return;
    }

    this.cache = registry;
    this.persistLocal();
    this.eventBus.emit('sus-spam:changed');
    diagLog('system', 'SusSpamService synced from relays', {
      count: Object.keys(this.cache.sus).length,
    });
    this.enforceSusCap();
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
