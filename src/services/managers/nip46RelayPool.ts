/**
 * NIP-46 relay pool for the nostrconnect flow.
 *
 * The nostrconnect URI lists the relays BOTH sides use for the kind:24133
 * RPC handshake — the remote signer (Amber etc.) subscribes on exactly
 * those. Hardcoding a fixed list made the handshake time out whenever part
 * of the pool was down (2026-12-04: nos.lol + nostr.mom share ONE Hetzner
 * box, 142.132.206.70; both were unreachable for hours from several
 * vantages while the relays stayed top-listed in NIP-65 stats — popularity
 * is not uptime). The pool is therefore probed at flow start and only
 * relays whose websocket handshake completes go into the URI.
 *
 * Keep the pool redundant across HOSTERS, not just across names.
 */

/** Handshake-probe candidates, alive ones first (some signers only honor
 *  the first relay param). nos.lol/nostr.mom stay in the pool — they are
 *  two of the biggest relays and come back when their box does. */
export const NIP46_RELAY_POOL = [
  'wss://relay.primal.net',
  'wss://relay.snort.social',
  'wss://nos.lol',
  'wss://nostr.mom',
];

/** Resolve when the relay's websocket handshake completes, false on error
 *  or timeout. Open-only — no REQ, kind:24133 readability differs per relay
 *  and says nothing about the handshake the signer needs. */
export function probeRelayHandshake(
  url: string,
  timeoutMs = 3000
): Promise<boolean> {
  return new Promise(resolve => {
    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch {
      resolve(false);
      return;
    }
    let settled = false;
    const done = (reachable: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.close();
      } catch {
        // already closed — nothing to release
      }
      resolve(reachable);
    };
    const timer = setTimeout(() => done(false), timeoutMs);
    ws.onopen = () => done(true);
    ws.onerror = () => done(false);
  });
}

/**
 * Keep only pool members that answer the handshake probe right now. If
 * NONE answer (e.g. the device is offline), return the full pool — NDK's
 * RPC pool retries in the background and an empty relay list would break
 * the URI outright.
 */
export async function pickReachableRelays(
  pool: string[],
  probe: (
    url: string,
    timeoutMs?: number
  ) => Promise<boolean> = probeRelayHandshake
): Promise<string[]> {
  const probes = await Promise.all(pool.map(url => probe(url)));
  const reachable = pool.filter((_, i) => probes[i]);
  return reachable.length ? reachable : pool;
}
