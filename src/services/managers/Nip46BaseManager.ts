/**
 * Nip46BaseManager
 * Base class for NIP-46 remote signer managers.
 *
 * Shared functionality:
 * - Event signing via remote signer
 * - NIP-44/NIP-04 encrypt/decrypt delegation
 * - RPC relay health checks and reconnection
 * - Circuit breaker (prevents timeout floods when relay is down)
 * - encryptionType lock (prevents NDK auto-flip to nip44)
 * - Session persistence and restore
 *
 * Documented NDK exception: these managers ARE the NIP-46 signer layer —
 * NDKNip46Signer/NDKUser are the signer implementation itself, not event
 * transport, so routing them through NostrTransport is not possible by
 * design.
 */

import NDK, {
  NDKNip46Signer,
  NDKRelaySet,
  NDKUser,
  type NDKRelay,
  type NostrEvent,
  type NDKRpcResponse,
} from '@nostr-dev-kit/ndk';
import { SystemLogger } from '../SystemLogger';
import { errMessage } from '../../helpers/errorMessage';
import type { SignableEvent } from '../AuthService';

export const NIP46_STORAGE_KEY = 'noornote_nip46_payload';

// NDK relay status constants (mirrors NDKRelayStatus enum)
const RELAY_STATUS_CONNECTED = 5;

// Circuit breaker: reject immediately instead of waiting for timeouts
const CIRCUIT_COOLDOWN_MS = 30_000;

// Amethyst scheme (BunkerLoginUseCase): never send a connect request into
// a relay socket that is not actually open — wait for one live relay
// first. A request published into a dead socket is queued by NDK forever
// ("Relay not connected, waiting…") and was the boot publish-storm source.
const RELAY_CONNECT_WAIT_MS = 10_000;

// Technical debug logger (DevTools console only)
export const nip46Log = {
  info: (msg: string, ...args: unknown[]) =>
    console.debug(`[NIP-46] ${msg}`, ...args),
  warn: (msg: string, ...args: unknown[]) =>
    console.debug(`[NIP-46] ${msg}`, ...args),
  error: (msg: string, ...args: unknown[]) =>
    console.error(`[NIP-46] ${msg}`, ...args),
};

// User-facing System Log
const sysLog = () => SystemLogger.getInstance();

/**
 * Structural view of NDKNostrRpc's PRIVATE internals (pool/relays). NDK
 * declares `pool` as private and offers no API for pool-level health checks
 * or disconnects, so we reach in deliberately — typed here so every access
 * is visible and reviewed instead of hidden behind `as any`.
 */
interface Nip46RpcInternals {
  subscribe(filter: { kinds: number[]; '#p': string[] }): Promise<unknown>;
  pool?: {
    relays: Map<
      string,
      {
        status: number;
        disconnect(): void;
        on(event: string, cb: () => void): void;
        off(event: string, cb: () => void): void;
      }
    >;
    connect(timeoutMs?: number): Promise<void>;
  };
  /** NDKNostrRpc's publish target for every RPC request (public field). */
  relaySet?: { relays: Set<NDKRelay> };
  /** NDKNostrRpc's public ndk back-reference. */
  ndk: NDK;
  encryptionType: 'nip04' | 'nip44';
}

export interface Nip46AuthResult {
  success: boolean;
  npub?: string;
  pubkey?: string;
  error?: string;
}

export interface NostrConnectSession {
  uri: string;
  waitForConnection: () => Promise<Nip46AuthResult>;
  cancel: () => void;
}

export abstract class Nip46BaseManager {
  protected signer: NDKNip46Signer | null = null;
  /** In-flight connect handshake — parallel guardRpcReady callers (boot
   * decrypt/decrypt waves) share ONE handshake instead of each firing
   * their own connect publish into a not-yet-working RPC relay set
   * (22 parallel handshakes = publish-storm against dead RPC relays). */
  private connectInFlight: Promise<void> | null = null;
  /** 24133 response subscription alive? subscribeAndConnect() and the
   * ensureRpcRelayConnected() reconnect path would otherwise stack
   * duplicate subscriptions (each replays every response). */
  private rpcSubscribed = false;

  // NIP-46 session state: connect handshake completed?
  private sessionEstablished = false;

  /** Stale-payload identity healing done? One-shot after the first lazy
   * connect (moved out of restoreSession — the boot path no longer
   * handshakes under the focus-scoped machinery contract). */
  private identityHealed = false;

  // Circuit breaker state
  private circuitOpen = false;
  private circuitOpenSince = 0;

  /**
   * Lock encryptionType to 'nip04' using Object.defineProperty.
   * NDK's parseEvent auto-detects encryption type on every incoming event
   * and can flip it to 'nip44', which breaks sendRequest for signers
   * that only support NIP-04 on the RPC layer. This lock prevents that.
   */
  protected lockEncryptionType(signer: NDKNip46Signer): void {
    const rpc = signer.rpc as unknown as Nip46RpcInternals;
    const _encType: 'nip04' | 'nip44' = 'nip04';
    Object.defineProperty(rpc, 'encryptionType', {
      get: () => _encType,
      set: (val: 'nip04' | 'nip44') => {
        if (val !== _encType) {
          nip46Log.info(
            `Encryption locked to ${_encType} — rejected ${val} upgrade`
          );
        }
      },
      configurable: true,
      enumerable: true,
    });
    nip46Log.info('encryptionType locked to nip04');
  }

  /**
   * Fully stop a signer and disconnect its RPC relay pool.
   * NDKNip46Signer.stop() only stops the subscription —
   * the RPC pool stays alive with open WebSocket connections.
   */
  protected stopSignerAndPool(signer: NDKNip46Signer): void {
    signer.stop();
    this.sessionEstablished = false;
    this.rpcSubscribed = false;
    const rpc = signer.rpc as unknown as Nip46RpcInternals;
    if (rpc.pool) {
      for (const relay of rpc.pool.relays.values()) {
        relay.disconnect();
      }
    }
  }

  /**
   * Activate the RPC relay pool so NDK's auto-reconnection logic works.
   * NDK's RPC constructor connects relays individually but never calls
   * pool.connect(), leaving the pool in "idle" state where system-wide
   * reconnection is disabled.
   */
  protected activateRpcPool(signer: NDKNip46Signer): void {
    const rpc = signer.rpc as unknown as Nip46RpcInternals;
    const pool = rpc.pool;
    if (!pool) return;
    void pool.connect().catch(() => {
      // Swallow — ensureRpcRelayConnected() will retry before any operation.
    });
  }

  // ── Circuit breaker ────────────────────────────────────────────────

  /**
   * Check circuit breaker before any RPC operation.
   * If relay was recently unreachable, reject immediately instead of
   * waiting 15-30s for another timeout.
   */
  private checkCircuitBreaker(): void {
    if (!this.circuitOpen) return;

    const elapsed = Date.now() - this.circuitOpenSince;
    if (elapsed < CIRCUIT_COOLDOWN_MS) {
      const remaining = Math.ceil((CIRCUIT_COOLDOWN_MS - elapsed) / 1000);
      throw new Error(`Remote signer unreachable, retrying in ${remaining}s`);
    }

    // Cooldown elapsed — allow retry
    nip46Log.info('Circuit breaker cooldown elapsed, allowing retry');
    this.circuitOpen = false;
  }

  private openCircuit(): void {
    if (!this.circuitOpen) {
      nip46Log.warn(
        `Remote signer unreachable — suppressing further requests for ${CIRCUIT_COOLDOWN_MS / 1000}s`
      );
      sysLog().warn('Auth', 'Remote signer unreachable — retrying shortly');
    }
    this.circuitOpen = true;
    this.circuitOpenSince = Date.now();
  }

  private closeCircuit(): void {
    if (this.circuitOpen) {
      nip46Log.info('Remote signer reconnected — circuit breaker reset');
      sysLog().success('Auth', 'Remote signer reconnected');
    }
    this.circuitOpen = false;
  }

  // ── Relay health ───────────────────────────────────────────────────

  private hasConnectedRelay(
    pool: NonNullable<Nip46RpcInternals['pool']>
  ): boolean {
    for (const relay of pool.relays.values()) {
      if (relay.status >= RELAY_STATUS_CONNECTED) return true;
    }
    return false;
  }

  private async ensureRpcRelayConnected(): Promise<void> {
    if (!this.signer) return;

    const rpc = this.signer.rpc as unknown as Nip46RpcInternals;
    const pool = rpc.pool;
    if (!pool) return;

    if (this.hasConnectedRelay(pool)) {
      this.closeCircuit();
      return;
    }

    nip46Log.warn('RPC relay disconnected, reconnecting...');
    try {
      await pool.connect(5000);

      if (!this.hasConnectedRelay(pool)) {
        throw new Error('No relay connected after timeout');
      }

      // Dead relays must not sit in the publish set — NDK queues RPC
      // requests on them forever (see RELAY_CONNECT_WAIT_MS note).
      this.restrictRelaySetToConnected();

      if (!this.rpcSubscribed) {
        const localUser = await this.signer!.localSigner.user();
        await rpc.subscribe({
          kinds: [24133],
          '#p': [localUser.pubkey],
        });
        this.rpcSubscribed = true;
      }

      // Relay reconnected, but NIP-46 session needs re-establishment
      this.sessionEstablished = false;
      nip46Log.info('RPC relay reconnected and re-subscribed');
      this.closeCircuit();
    } catch (err) {
      this.openCircuit();
      throw new Error('Remote signer relay is not reachable');
    }
  }

  /**
   * Amethyst scheme: block until at least one RPC relay socket is REALLY
   * open (or fail fast). Kicks off pool.connect() itself so callers don't
   * need to distinguish cold-start from reconnect.
   */
  private async waitUntilRpcRelayConnected(timeoutMs: number): Promise<void> {
    const rpc = this.signer!.rpc as unknown as Nip46RpcInternals;
    const pool = rpc.pool;
    if (!pool) throw new Error('RPC relay pool unavailable');
    if (this.hasConnectedRelay(pool)) return;

    void pool.connect(timeoutMs).catch(() => undefined);

    await new Promise<void>((resolve, reject) => {
      const relays = Array.from(pool.relays.values());
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        for (const relay of relays) relay.off('connect', onConnect);
      };
      const onConnect = () => {
        if (settled || !this.hasConnectedRelay(pool)) return;
        settled = true;
        cleanup();
        resolve();
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error(`No RPC relay connected within ${timeoutMs / 1000}s`));
      }, timeoutMs);
      for (const relay of relays) relay.on('connect', onConnect);
      onConnect(); // race: a relay may have opened while we set up
    });
  }

  /**
   * Amethyst scheme step 2: publish RPC requests ONLY to relays that are
   * actually connected. Dead relays in NDK's relaySet hold every publish
   * until the socket opens — they must never receive requests. One live
   * relay is enough for NIP-46 (the signer listens on all of them); a
   * later-widening is unnecessary complexity, the reconnect path
   * re-restricts anyway.
   */
  private restrictRelaySetToConnected(): void {
    const rpc = this.signer!.rpc as unknown as Nip46RpcInternals;
    const pool = rpc.pool;
    if (!pool || !rpc.relaySet) return;

    const connected = Array.from(pool.relays.values()).filter(
      relay => relay.status >= RELAY_STATUS_CONNECTED
    ) as unknown as NDKRelay[];
    if (connected.length === 0) return;
    if (connected.length === rpc.relaySet.relays.size) return;

    rpc.relaySet = new NDKRelaySet(
      new Set(connected),
      rpc.ndk
    ) as unknown as NonNullable<Nip46RpcInternals['relaySet']>;
    nip46Log.info(
      `RPC publish set restricted to ${connected.length} connected relay(s)`
    );
  }

  /**
   * Wrap an RPC operation with a timeout.
   * NDK's sign/encrypt promises hang forever if no response arrives.
   */
  private withTimeout<T>(
    promise: Promise<T>,
    ms: number,
    operation: string
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.openCircuit();
        nip46Log.error(`${operation} TIMEOUT after ${ms / 1000}s`);
        reject(
          new Error(`Remote signer ${operation} timeout after ${ms / 1000}s`)
        );
      }, ms);

      promise.then(
        result => {
          clearTimeout(timeout);
          this.closeCircuit();
          resolve(result);
        },
        err => {
          clearTimeout(timeout);
          reject(err instanceof Error ? err : new Error(errMessage(err)));
        }
      );
    });
  }

  // ── Signer operations ──────────────────────────────────────────────

  /**
   * Ensure the signer is available, circuit breaker allows requests,
   * and at least one RPC relay is connected. Returns the verified signer.
   */
  private async guardRpcReady(): Promise<NDKNip46Signer> {
    if (!this.signer) throw new Error('NIP-46 signer not available');
    this.checkCircuitBreaker();
    await this.ensureRpcRelayConnected();

    // Lazy connect: if the NIP-46 handshake wasn't completed at startup
    // (remote signer was offline), attempt it now before any sign/encrypt.
    if (!this.sessionEstablished) {
      nip46Log.info(
        'NIP-46 session not established, attempting connect handshake...'
      );
      // Share the handshake: parallel encrypt/decrypt callers must not
      // each start their own connect publish (publish-storm).
      if (!this.connectInFlight) {
        this.connectInFlight = this.subscribeAndConnect(15000, 'Lazy connect')
          .then(() => {
            this.sessionEstablished = true;
            sysLog().success('Auth', 'Remote signer connected');
            void this.healIdentityOnce();
          })
          .finally(() => {
            this.connectInFlight = null;
          });
      }
      try {
        await this.connectInFlight;
      } catch {
        this.openCircuit();
        throw new Error(
          'Remote signer not responding, please check that it is running'
        );
      }
    }

    return this.signer;
  }

  /**
   * One-time stale-payload healing (moved from restoreSession): an
   * identity equal to the bunker pubkey is only trustworthy for hardware
   * signers — ask the signer once who it signs for; on failure the URI
   * pubkey stays, which is correct for single-key devices. Runs after
   * the FIRST lazy connect (guardRpcReady), never at boot.
   */
  private async healIdentityOnce(): Promise<void> {
    if (this.identityHealed) return;
    this.identityHealed = true;
    const signer = this.signer;
    const bunkerPubkey = signer?.bunkerPubkey;
    if (!signer || !bunkerPubkey) return;
    if (signer.userPubkey && signer.userPubkey !== bunkerPubkey) return;
    try {
      const resolved = await this.resolveUserPubkey(bunkerPubkey);
      if (resolved !== bunkerPubkey) {
        // Persist the healed identity — next boot restores correctly
        // without another get_public_key round-trip.
        localStorage.setItem(NIP46_STORAGE_KEY, signer.toPayload());
      }
    } catch {
      // URI pubkey stays — correct for single-key devices.
    }
  }

  private async encryptOrDecrypt(
    pubkey: string,
    text: string,
    method: 'encrypt' | 'decrypt',
    scheme: 'nip04' | 'nip44'
  ): Promise<string> {
    const signer = await this.guardRpcReady();
    const user = new NDKUser({ pubkey });
    const operation = `${scheme}_${method}`;
    return this.withTimeout(
      signer[method](user, text, scheme),
      15000,
      operation
    );
  }

  public async signEvent(event: SignableEvent): Promise<string> {
    const signer = await this.guardRpcReady();
    // Drafts from AuthService always carry pubkey/created_at by now; default
    // tags so the serialized event is well-formed for the remote signer.
    const complete = {
      ...event,
      tags: event.tags ?? [],
      created_at: event.created_at ?? Math.floor(Date.now() / 1000),
      pubkey: event.pubkey ?? '',
    } as NostrEvent;
    return this.withTimeout(signer.sign(complete), 30000, 'sign_event');
  }

  public async nip44Encrypt(
    plaintext: string,
    recipientPubkey: string
  ): Promise<string> {
    return this.encryptOrDecrypt(
      recipientPubkey,
      plaintext,
      'encrypt',
      'nip44'
    );
  }

  public async nip44Decrypt(
    ciphertext: string,
    senderPubkey: string
  ): Promise<string> {
    return this.encryptOrDecrypt(senderPubkey, ciphertext, 'decrypt', 'nip44');
  }

  public async nip04Encrypt(
    plaintext: string,
    recipientPubkey: string
  ): Promise<string> {
    return this.encryptOrDecrypt(
      recipientPubkey,
      plaintext,
      'encrypt',
      'nip04'
    );
  }

  public async nip04Decrypt(
    ciphertext: string,
    senderPubkey: string
  ): Promise<string> {
    return this.encryptOrDecrypt(senderPubkey, ciphertext, 'decrypt', 'nip04');
  }

  // ── State ──────────────────────────────────────────────────────────

  public isAvailable(): boolean {
    return this.signer !== null;
  }

  // ── Connect handshake ─────────────────────────────────────────────

  /**
   * Subscribe to RPC responses, send a 'connect' request, and wait
   * for the remote signer to confirm (result === secret or 'ack').
   * Shared by restoreSession() and BunkerSignerManager.authenticate().
   *
   * Amethyst scheme: wait for a live relay socket FIRST (fast-fail
   * instead of NDK queueing the request on dead relays forever), then
   * publish only to connected relays, then wait for the answer within
   * the caller's budget.
   */
  protected async subscribeAndConnect(
    timeoutMs: number,
    label: string
  ): Promise<void> {
    const signer = this.signer!;
    const secret = signer.secret;
    const bunkerPubkey = signer.bunkerPubkey!;

    await this.waitUntilRpcRelayConnected(RELAY_CONNECT_WAIT_MS);
    this.restrictRelaySetToConnected();

    if (!this.rpcSubscribed) {
      const localUser = await signer.localSigner.user();
      await signer.rpc.subscribe({
        kinds: [24133],
        '#p': [localUser.pubkey],
      });
      this.rpcSubscribed = true;
    }

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const timeout = setTimeout(() => {
        nip46Log.error(`${label} TIMEOUT after ${timeoutMs / 1000}s`);
        reject(new Error(`${label} timeout after ${timeoutMs / 1000}s`));
      }, timeoutMs);

      signer.rpc.on('response', (response: NDKRpcResponse) => {
        if (settled) return;

        if (response?.result === secret || response?.result === 'ack') {
          settled = true;
          clearTimeout(timeout);
          nip46Log.info(`${label} confirmed`);
          resolve();
        } else if (response?.error) {
          settled = true;
          clearTimeout(timeout);
          reject(new Error(response.error));
        }
      });

      signer.rpc
        .sendRequest(bunkerPubkey, 'connect', [bunkerPubkey, secret!], 24133)
        .catch((err: unknown) => {
          nip46Log.error(`${label} sendRequest error:`, err);
        });
    });
  }

  // ── Session restore ────────────────────────────────────────────────

  /**
   * Resolve the identity a bunker connection actually signs for. The
   * pubkey carried in a bunker:// URI is the signer's LOCAL connection
   * key (e.g. Amber generates a fresh keypair per connection), not
   * necessarily the user identity — only get_public_key knows it.
   * Hardware signers (ESP32 & co.) may not implement the method: they
   * answer late, empty or invalid → fall back to the URI pubkey, which
   * IS the account key on single-key devices.
   *
   * The signer's own getPublicKey() cannot be used as-is: NDK short-
   * circuits it when userPubkey is already set, so callers must leave
   * userPubkey unset (or equal to the fallback) before calling this.
   */
  protected async resolveUserPubkey(fallbackPubkey: string): Promise<string> {
    const signer = this.signer!;
    try {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const answered = await Promise.race([
        signer.getPublicKey(),
        new Promise<null>(resolve => {
          timer = setTimeout(() => resolve(null), 8000);
        }),
      ]);
      clearTimeout(timer);
      const hex = typeof answered === 'string' ? answered.toLowerCase() : '';
      if (/^[0-9a-f]{64}$/.test(hex)) {
        signer.userPubkey = hex;
        nip46Log.info('get_public_key resolved user identity');
        return hex;
      }
      nip46Log.warn(
        'get_public_key returned no valid pubkey, keeping URI pubkey'
      );
    } catch (err) {
      nip46Log.warn('get_public_key failed, keeping URI pubkey:', err);
    }
    signer.userPubkey = fallbackPubkey;
    return fallbackPubkey;
  }

  public async restoreSession(): Promise<boolean> {
    const storedPayload = localStorage.getItem(NIP46_STORAGE_KEY);
    if (!storedPayload) return false;

    try {
      const { NostrTransport } = await import('../transport/NostrTransport');
      const ndk = NostrTransport.getInstance().getNDK();

      this.signer = await NDKNip46Signer.fromPayload(storedPayload, ndk);

      const bunkerPubkey = this.signer.bunkerPubkey;
      nip46Log.info(
        'Restoring session, bunkerPubkey:',
        `${bunkerPubkey?.slice(0, 12)}...`
      );

      // Stale-payload note: payloads saved by the pre-fix login path may
      // carry the URI (connection) pubkey as identity. Healing happens
      // AFTER the connect handshake below — only then is get_public_key
      // answerable, and a failed identity check must not delay boot.

      this.lockEncryptionType(this.signer);

      // Focus-scoped machinery (2026-11-30): the SV is ABSOLUTELY silent
      // — no RPC pool sockets, no connect handshake, no get_public_key at
      // boot. The signer object itself is RAM-only; guardRpcReady()
      // connects + subscribes lazily before the first sign/encrypt, and
      // the stale-payload identity healing runs once after that first
      // lazy handshake (healIdentityOnce).
      this.sessionEstablished = false;
      nip46Log.info('Session restored lazily — signer connects on demand');
      sysLog().success('Auth', 'Remote signer session restored');

      return true;
    } catch (err) {
      // Signer creation failed (corrupted payload) — clean up
      nip46Log.error('Session restore failed:', err);
      sysLog().error(
        'Auth',
        'Remote signer session expired — please reconnect'
      );
      localStorage.removeItem(NIP46_STORAGE_KEY);
      this.signer = null;
      return false;
    }
  }

  // ── Lifecycle ──────────────────────────────────────────────────────

  public cleanup(): void {
    this.stop();
    localStorage.removeItem(NIP46_STORAGE_KEY);
  }

  public stop(): void {
    if (this.signer) {
      this.stopSignerAndPool(this.signer);
      this.signer = null;
    }
  }
}
