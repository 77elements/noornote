/**
 * PacedRpcQueue - serializes RPC round-trips with a minimum start gap.
 *
 * Why it exists: every NIP-46 request makes the remote signer (Amber)
 * PUBLISH a kind-24133 response to the bunker relays. A client burst
 * (a DM batch unwraps each gift wrap with two parallel decrypts) makes
 * the signer stampede those relays with responses — the relays answer
 * "rate limited", "ephemeral event expired", moderation blocks, even
 * LMDB write errors, and Amber surfaces every failed publish as an
 * "Error sending bunker response" notification (2026-11-30).
 *
 * The queue runs ONE request at a time and keeps a minimum gap between
 * request STARTS, so the signer's response stream trickles instead of
 * stampeding. Priority entries (sign_event) jump ahead of the backlog
 * so publishing never waits behind a decrypt wave. Identical concurrent
 * round-trips (re-delivered gift wraps decrypt the same payload twice)
 * share one in-flight promise.
 */

export interface PacedRpcOptions<T> {
  /** Jump ahead of non-priority entries (user-visible actions). */
  priority?: boolean;
  /** Dedupe key — a second call with the same key while the first is
   * queued or running shares its promise instead of enqueueing. */
  key?: string | null;
  task: () => Promise<T>;
}

interface PacedRpcEntry {
  priority: boolean;
  key: string | null;
  task: () => Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
  /** Set when the entry resolves normally or is flushed while queued —
   * a flush during the pre-start gap must skip the task. */
  settled: boolean;
}

export class PacedRpcQueue {
  /** Minimum gap between request starts — keeps the signer's response
   * publishes under common relay rate limits (60/min and stricter). */
  private readonly gapMs: number;
  private queue: PacedRpcEntry[] = [];
  private draining = false;
  private lastStart = 0;
  /** Dedupe map: key → promise of the queued/running entry. */
  private inFlight = new Map<string, Promise<unknown>>();

  constructor(gapMs: number) {
    this.gapMs = gapMs;
  }

  public get size(): number {
    return this.queue.length;
  }

  public run<T>(options: PacedRpcOptions<T>): Promise<T> {
    const { priority = false, key = null, task } = options;

    if (key) {
      const existing = this.inFlight.get(key);
      if (existing) return existing as Promise<T>;
    }

    const holder: { register?: () => void } = {};
    const promise = new Promise<T>((resolve, reject) => {
      const entry: PacedRpcEntry = {
        priority,
        key,
        task: task as () => Promise<unknown>,
        resolve: value => {
          entry.settled = true;
          // The task promise resolves with T; the entry erases it.
          resolve(value as T);
        },
        reject: error => {
          entry.settled = true;
          reject(error instanceof Error ? error : new Error(String(error)));
        },
        settled: false,
      };
      // Registered after the constructor returns (the executor runs
      // before `promise` exists) — still synchronous, so no task can
      // settle and unregister in between.
      holder.register = () => {
        this.inFlight.set(key as string, promise);
      };
      // Priority entries cut in before the first non-priority one; the
      // rest keep FIFO order.
      if (priority) {
        const firstNormal = this.queue.findIndex(e => !e.priority);
        if (firstNormal === -1) this.queue.push(entry);
        else this.queue.splice(firstNormal, 0, entry);
      } else {
        this.queue.push(entry);
      }
      void this.drain();
    });
    if (key && holder.register) holder.register();
    return promise;
  }

  /** Reject every queued (not yet started) entry — used on teardown. */
  public flush(error: Error): void {
    for (const entry of this.queue.splice(0)) {
      if (entry.key) this.inFlight.delete(entry.key);
      entry.reject(error);
    }
    this.inFlight.clear();
  }

  private drain(): void {
    if (this.draining) return;
    const entry = this.queue.shift();
    if (!entry) return;
    this.draining = true;

    const start = () => {
      if (entry.settled) {
        // Flushed while waiting for the gap — move on.
        this.draining = false;
        this.drain();
        return;
      }
      this.lastStart = Date.now();
      entry
        .task()
        .then(entry.resolve, entry.reject)
        .finally(() => {
          if (entry.key) this.inFlight.delete(entry.key);
          this.draining = false;
          this.drain();
        });
    };

    const gapLeft = Math.max(0, this.lastStart + this.gapMs - Date.now());
    if (gapLeft > 0) setTimeout(start, gapLeft);
    else start();
  }
}
