/**
 * THE central curated relay pool (docs/todos/relay-redundancy-guard.md §4).
 *
 * SINGLE SOURCE for every module that suggests/offers relays to the user:
 * - Relay-Redundancy Guard (modal candidates),
 * - Onboarding wizard defaults (content relays + NIP-17 inbox seeding),
 * - DMService fallback inbox (mirrors the wizard seeding).
 *
 * The reachability CHECK does not live here — it is owned by the central
 * health service (`RelayHealthMonitor.checkRelayReachable` /
 * `probeRelayReachability`, probe results feed back into the shared status
 * model + 30 s cache so Settings/modal/wizard all see the same answer).
 * See docs/todos/relay-health-centralization.md.
 *
 * STATIC list — no runtime outbound fetch for curation (privacy rule).
 * Relays stay in the list even when temporarily unreachable (a relay can
 * be down for an hour); instead every module runs a SHORT LIVE CHECK via
 * the health service right before offering — so dead-at-this-moment
 * relays are never suggested. Curation policy (precedents in comments):
 * - free only (no paid relays — nostr.wine precedent, user decision
 *   2026-12-07),
 * - no NIP-42 auth requirement (eden.nostr.land / nostr.land /
 *   relay.zapclub.io / relay.momostr.pink precedents: bad candidates for
 *   FOREIGN users, reject unauthenticated reads/writes),
 * - no operator-conduct problems (damus.io precedent, removed
 *   2026-06-10), no known-dead relays (see dead list below),
 * - no WoT relays (nostrelites.org / wot.nostr.net precedents: user does
 *   not want web-of-trust filtering endorsed — 2026-12-07),
 * - no indexer/profile/search specials (purplepag.es, directory.yabu.me,
 *   user.kindpag.es, indexer.coracle.social, relay.nostrfeed.com,
 *   search.nos.today precedents: restricted writes or REQ-filtering, not
 *   general purpose),
 * - no write-only relays (sendit.nosflare.com precedent: denies REQs —
 *   useless as inbox/read target),
 * - no NIP-29 group relays (groups.0xchat.com, groups.satsdisco.com),
 * - general-purpose only (feature-local relays stay out: Wavlake/Zapstore
 *   precedent; added 2026-12-07: relay.fountain.fm (podcast),
 *   chat.wisp.talk, livechat.livelier.live, news.utxo.one,
 *   relay.highlighter.com) — platform relays COUNT as general purpose
 *   when verified open (accept writes from any pubkey): relay.divine.video
 *   and nostr-01.yakihonne.com are in on that basis (write-tested with
 *   throwaway keys, 2026-12-07). One entry per operator (user decision
 *   2026-12-07): nostr-02.yakihonne.com stays OUT — with random pair
 *   selection it could form an operator-coupled duo (one outage takes
 *   both).
 *
 * DEAD/broken at review time (2026-12-07, live WS probe ×2 + external
 * daily audits): relay.current.fyi (DNS gone), nostr.lol (HTTP 200
 * reject), relay.mostr.pink (host gone; live sister momostr.pink is
 * auth-gated), relay.mostr.pub (0% uptime 90d), relayable.org (unreachable
 * from 2 vantage points), nostr.oxtr.dev (flapping; dead-precedent kept),
 * relay.0xchat.com, nostr21.com, relay.nostrati.com, relay.nostr.bg,
 * nostr-pub.wellorder.net. relay.0xchat.com + auth.nostr1.com were the
 * old hard-coded inbox defaults — replaced by pool relays 2026-12-07.
 *
 * supportsNip40: relay-verified (NIP-11) 2026-12-07 — inbox seeding picks
 * only these so NIP-40 disappearing DMs keep working out of the box.
 *
 * nip17Verified (2026-12-08 functional probe, throwaway-key kind-1059
 * write test + expired-event purge check): the relay ACCEPTS NIP-17 gift
 * wraps from a fresh unknown pubkey AND enforces NIP-40 expiration. NIP-11
 * "supported_nips" is NOT sufficient evidence — bitcoinmajlis/theforest
 * .nostr1.com advertise 17+40 but reject unknown-key writes
 * (payment_required), and offchain.pub rejected the write entirely
 * ("pubkey is not in our web of trust" — WoT filtering violates the
 * no-WoT pool rule, so offchain.pub is OUT of the pool). Inbox seeding
 * picks ONLY nip17Verified + reachable entries; the static inbox fallback
 * pins a verified pair. relay.0xchat.com re-confirmed dead (WS error).
 *
 * Order = curated priority. Every relay here is offered for BOTH roles
 * (write + inbox): gift wraps (kind 1059) are regular events, so any
 * write relay doubles as inbox.
 *
 * reviewed 2026-12-07 (live-probed + audit cross-check; re-review before
 * each release that touches this file).
 */

export interface PoolRelayEntry {
  url: string;
  name?: string;
  roles: Array<'read' | 'write' | 'inbox'>;
  /** Relay supports NIP-40 expiration (NIP-11 verified 2026-12-07).
   *  Inbox seeding picks only these. */
  supportsNip40?: boolean;
  /** Functionally verified NIP-17-capable: kind-1059 gift-wrap write from
   *  a fresh unknown pubkey accepted + expired events purged (2026-12-08
   *  throwaway-key probe). Inbox seeding picks only these. */
  nip17Verified?: boolean;
  note?: string;
}

export const RELAY_POOL: PoolRelayEntry[] = [
  {
    url: 'wss://relay.primal.net',
    name: 'Primal',
    roles: ['read', 'write', 'inbox'],
    supportsNip40: true,
    nip17Verified: true,
    note: 'Free, Primal, onboarding content default. NIP-17-inbox capable: kind 1059 (gift wrap) write + read-back live-probed 2026-12-07 (2026-12-08 probe: no OK answer within 28 s from one vantage point — flaky, not disproven)',
  },
  {
    url: 'wss://nos.lol',
    name: 'nos.lol',
    roles: ['read', 'write', 'inbox'],
    supportsNip40: true,
    note: 'Free, established, onboarding content default (serving globally per daily audit; flaky from some vantage points)',
  },
  {
    url: 'wss://nostr.mom',
    name: 'nostr.mom',
    roles: ['read', 'write', 'inbox'],
    note: 'Free, established (slow from some vantage points; NIP-11 unreachable — no nip40 flag)',
  },
  {
    url: 'wss://relay.snort.social',
    name: 'Snort',
    roles: ['read', 'write', 'inbox'],
    note: 'No NIP-40 per NIP-11 (never seeded as inbox default)',
  },
  {
    url: 'wss://relay.nostr.com',
    name: 'nostr.com',
    roles: ['read', 'write', 'inbox'],
    supportsNip40: true,
    note: 'Snort live relay, free',
  },
  {
    url: 'wss://relay.nostr.net',
    name: 'nostr.net',
    roles: ['read', 'write', 'inbox'],
    supportsNip40: true,
    note: 'Free, general purpose. nip17: kind-1059 write accepted 2026-12-08 but expiry purge unconfirmed (probe race) — NOT nip17Verified',
  },
  {
    url: 'wss://relay.ditto.pub',
    name: 'Ditto',
    roles: ['read', 'write', 'inbox'],
    supportsNip40: true,
    nip17Verified: true,
    note: 'Ditto social server relay, free, general purpose. nip17Verified 2026-12-08 (1059 write accepted + expired purged)',
  },
  {
    url: 'wss://relay.divine.video',
    name: 'diVine',
    roles: ['read', 'write', 'inbox'],
    supportsNip40: true,
    nip17Verified: true,
    note: 'diVine video app relay BUT general purpose (accepts any pubkey, catalogued as global feed; verified 2026-12-07). nip17Verified 2026-12-08 (1059 write accepted + expired purged)',
  },
  {
    url: 'wss://nostr.data.haus',
    name: 'data.haus',
    roles: ['read', 'write', 'inbox'],
    supportsNip40: true,
    note: 'Free, general purpose (slow handshake)',
  },
  {
    url: 'wss://nostr.bitcoiner.social',
    name: 'Bitcoiner Social',
    roles: ['read', 'write', 'inbox'],
    supportsNip40: true,
    note: 'bitcoiner.social community relay, open registration, free',
  },
  {
    url: 'wss://purplerelay.com',
    name: 'PurpleRelay',
    roles: ['read', 'write', 'inbox'],
    supportsNip40: true,
    note: 'Free forever, no account, no NIP-42 (operator: Broadway Media; verified 2026-12-07)',
  },
  {
    url: 'wss://nostr-01.yakihonne.com',
    name: 'YakiHonne',
    roles: ['read', 'write', 'inbox'],
    supportsNip40: true,
    nip17Verified: true,
    note: 'Yakihonne platform relay BUT general purpose (accepts any pubkey — kind-1 write-tested with throwaway key 2026-12-07, NIP-40 per NIP-11); same divine.video precedent. nip17Verified 2026-12-08 (1059 write accepted + expired purged)',
  },
];
