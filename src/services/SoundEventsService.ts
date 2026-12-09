import { NostrTransport } from './transport/NostrTransport';
import { SystemLogger } from './SystemLogger';
import { diagLog } from './DiagnosticLogger';
import { errMessage } from '../helpers/errorMessage';
import { TypedEventBus } from '../core/TypedEventBus';

/**
 * SoundEventsService — "NoorNote hören" (docs/todos/sound-events.md).
 * Layer 1: the ocean drone — a quiet ambient loop that plays while live
 * relay subscriptions are open and the sidebar sound toggle is ON.
 * Layer 2 (punctual): a short HDD-crackle one-shot per per-account
 * localStorage write (PerAccountLocalStorage set/remove), rate-limited.
 *
 * Global state (like the theme, deliberately not per-account): the sound
 * follows the machine, not the identity.
 *
 * RAM principle: when OFF nothing exists — no AudioContext, no interval,
 * no fetch. Everything is built lazily on the first enable (the sidebar
 * click doubles as the user gesture that unlocks WebAudio).
 *
 * Pure logic for tests: droneTarget(), writeTickDue().
 */

const STORAGE_KEY = 'noornote_sound_events';

/** Seconds between subscription-count polls while enabled. */
const POLL_SECONDS = 8;
/** Ambient target gain (the file is loudness-anchored at ~-24 LUFS). */
const DRONE_GAIN = 0.14;
/** Fade time in seconds (start/stop of the drone must stay gentle). */
const FADE_SECONDS = 2.5;
/** One-shots per per-account localStorage write (250 ms crackle slices,
 * 4 cuts from one take — rotated randomly so write bursts don't sound
 * mechanical). */
const WRITE_FILES = [
  'sounds/storage-write-1.ogg',
  'sounds/storage-write-2.ogg',
  'sounds/storage-write-3.ogg',
  'sounds/storage-write-4.ogg',
];
/** Minimum gap between write one-shots — a login-sync write burst ticks
 * at most once per second instead of machine-gunning the slice. */
const WRITE_MIN_GAP_MS = 1000;
/** One-shot gain — the slice is RMS-normalized to ~-20 dB, this keeps it
 * audible above the drone without masking it. */
const WRITE_GAIN = 0.5;

/**
 * The pure decision core: should the drone play right now?
 * ON only when the feature is enabled AND at least one live relay
 * subscription exists.
 */
export function droneTarget(enabled: boolean, subCount: number): boolean {
  return enabled && subCount > 0;
}

/**
 * Pure rate-limit decision for the write one-shot: a tick is due when the
 * previous one is at least gapMs in the past.
 */
export function writeTickDue(
  lastWriteSound: number,
  now: number,
  gapMs: number
): boolean {
  return now - lastWriteSound >= gapMs;
}

export class SoundEventsService {
  private static instance: SoundEventsService;

  private enabled = localStorage.getItem(STORAGE_KEY) === '1';
  private audioCtx: AudioContext | null = null;
  private droneSource: AudioBufferSourceNode | null = null;
  private droneGain: GainNode | null = null;
  private droneBuffer: AudioBuffer | null = null;
  private droneLoading: Promise<AudioBuffer> | null = null;
  private writeBuffers: AudioBuffer[] | null = null;
  private writeLoading: Promise<AudioBuffer[]> | null = null;
  private oneShotGain: GainNode | null = null;
  private lastWriteSound = 0;
  /** TypedEventBus subscription id for storage:written (while enabled). */
  private storageSubId: string | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private stopTimer: ReturnType<typeof setTimeout> | null = null;
  private resumeListener: (() => void) | null = null;
  private playing = false;

  private constructor() {
    // Stored ON (like the theme): arm the machinery at boot. Deliberately
    // arms ONLY — the first poll tick fires after POLL_SECONDS and the
    // write ticks arrive via the event bus, so no transport/audio access
    // happens here (safe regardless of who constructs the singleton
    // first). OFF: nothing exists (RAM principle).
    if (this.enabled) void this.startMonitoring();
  }

  public static getInstance(): SoundEventsService {
    if (!SoundEventsService.instance) {
      SoundEventsService.instance = new SoundEventsService();
    }
    return SoundEventsService.instance;
  }

  /** Test hook: drop the singleton (audio/graph teardown in tests). */
  public static resetInstance(): void {
    SoundEventsService.instance = undefined as unknown as SoundEventsService;
  }

  public isEnabled(): boolean {
    return this.enabled;
  }

  /**
   * Sidebar toggle. When enabling, the click gesture is active — the
   * AudioContext created here starts unlocked.
   */
  public setEnabled(on: boolean): void {
    if (this.enabled === on) return;
    this.enabled = on;
    localStorage.setItem(STORAGE_KEY, on ? '1' : '0');
    if (on) {
      // User-gesture context: arm, then evaluate immediately so the drone
      // starts without waiting for the first poll tick.
      void this.startMonitoring().then(() => this.evaluateDrone());
    } else {
      this.teardownMonitoring();
    }
  }

  /** Kill switch for logout/destroy paths (tears down everything). */
  public destroy(): void {
    this.teardownMonitoring();
  }

  /**
   * Layer 2 entry: fired by the 'storage:written' event for every
   * successful per-account write (set/remove). Early-out when OFF — a bare
   * field read, no graph, no promise (RAM principle). Rate-limited to one
   * tick per second so login-sync write bursts stay a gentle crackle.
   */
  public storageWrite(): void {
    if (!this.enabled) return;
    const now = Date.now();
    if (!writeTickDue(this.lastWriteSound, now, WRITE_MIN_GAP_MS)) return;
    this.lastWriteSound = now;
    void this.playWriteOneShot();
  }

  private async playWriteOneShot(): Promise<void> {
    try {
      const buffers = await this.getWriteBuffers();
      if (!this.enabled) return; // toggled off while loading
      // Random rotation — repeated writes must not sound mechanical.
      const buffer = buffers[Math.floor(Math.random() * buffers.length)];
      if (!buffer) return;
      this.ensureAudioGraph();
      if (!this.audioCtx || !this.oneShotGain) return;
      if (this.audioCtx.state === 'suspended') this.armAudioUnlock();
      const ctxTime = this.audioCtx.currentTime;
      // Own per-shot chain so overlapping one-shots stay independent.
      const source = this.audioCtx.createBufferSource();
      source.buffer = buffer;
      const gain = this.audioCtx.createGain();
      gain.gain.value = WRITE_GAIN;
      source.connect(gain);
      gain.connect(this.oneShotGain);
      source.onended = () => {
        source.disconnect();
        gain.disconnect();
      };
      source.start(ctxTime);
    } catch (error) {
      // Non-essential flourish — never surface as an error UI.
      diagLog('system', 'SoundEvents write one-shot failed', {
        error: errMessage(error),
      });
    }
  }

  private getWriteBuffers(): Promise<AudioBuffer[]> {
    if (this.writeBuffers) return Promise.resolve(this.writeBuffers);
    if (!this.writeLoading) {
      this.ensureAudioGraph();
      if (!this.audioCtx)
        return Promise.reject(new Error('audio graph missing'));
      this.writeLoading = Promise.all(
        WRITE_FILES.map(url =>
          fetch(url)
            .then(res => {
              if (!res.ok) throw new Error(`write file ${res.status}`);
              return res.arrayBuffer();
            })
            .then(data => this.audioCtx!.decodeAudioData(data))
        )
      ).then(buffers => {
        this.writeBuffers = buffers;
        return buffers;
      });
    }
    return this.writeLoading;
  }

  /**
   * Arm the (enabled-only) machinery: the poll interval rides the drone,
   * the storage:written subscription feeds the write one-shot. Declared
   * in DevLoadExpectations.ts (knownIntervalOrigins) — do not raise that
   * budget without this reason.
   */
  private startMonitoring(): Promise<void> {
    if (this.pollTimer !== null) return Promise.resolve();
    this.pollTimer = setInterval(
      () => this.evaluateDrone(),
      POLL_SECONDS * 1000
    );
    // Layer 2 source: per-account storage writes (decoupled via the event
    // bus — the storage service must not import this file: it would close
    // the NostrTransport → RelayConfig → PerAccountLocalStorage cycle).
    this.storageSubId = TypedEventBus.getInstance().on('storage:written', () =>
      this.storageWrite()
    );
    // Arms only — the first drone evaluation rides the first poll tick
    // (boot path) or the setEnabled caller (user gesture). No transport
    // access here: the constructor arms this before login/boot completes.
    return Promise.resolve();
  }

  private teardownMonitoring(): void {
    if (this.storageSubId !== null) {
      TypedEventBus.getInstance().off(this.storageSubId);
      this.storageSubId = null;
    }
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    this.stopDrone();
    this.dropAudioGraph();
  }

  private evaluateDrone(): Promise<void> {
    if (!this.enabled) return Promise.resolve();
    const subCount =
      NostrTransport.getInstance().getLiveSubscriptionSnapshot().length;
    const target = droneTarget(this.enabled, subCount);
    if (target && !this.playing) return this.startDrone();
    if (!target && this.playing) this.stopDrone();
    return Promise.resolve();
  }

  private async startDrone(): Promise<void> {
    if (this.stopTimer !== null) {
      // A stop fade is still pending — cancel it, the same node keeps
      // playing (avoids a stopped source carrying a half-open gain).
      clearTimeout(this.stopTimer);
      this.stopTimer = null;
      this.playing = true;
      return;
    }
    try {
      const buffer = await this.getDroneBuffer();
      if (!this.enabled) return; // toggled off while loading
      this.ensureAudioGraph();
      if (!this.audioCtx || !this.droneGain) return;
      if (this.audioCtx.state === 'suspended') this.armAudioUnlock();
      const ctxTime = this.audioCtx.currentTime;
      const source = this.audioCtx.createBufferSource();
      source.buffer = buffer;
      source.loop = true;
      source.connect(this.droneGain);
      // Fade in from silence to the ambient target.
      this.droneGain.gain.setValueAtTime(0.0001, ctxTime);
      this.droneGain.gain.setTargetAtTime(
        DRONE_GAIN,
        ctxTime,
        FADE_SECONDS / 3
      );
      source.start(ctxTime);
      this.droneSource = source;
      this.playing = true;
      SystemLogger.getInstance().info(
        'SoundEvents',
        'Ocean drone started — relays are listening'
      );
      diagLog('system', 'SoundEvents drone started', { gain: DRONE_GAIN });
    } catch (error) {
      // Audio is a non-essential flourish — never surface as an error UI.
      diagLog('system', 'SoundEvents drone failed to start', {
        error: errMessage(error),
      });
    }
  }

  private stopDrone(): void {
    if (!this.playing) return;
    const ctx = this.audioCtx;
    const source = this.droneSource;
    const gain = this.droneGain;
    this.playing = false;
    SystemLogger.getInstance().info(
      'SoundEvents',
      'Ocean drone stopped — no subscriptions'
    );
    if (!ctx || !source || !gain) {
      this.droneSource = null;
      return;
    }
    // Fade out, then stop (self-clearing; the handle is cleaned below).
    const now = ctx.currentTime;
    gain.gain.setTargetAtTime(0.0001, now, FADE_SECONDS / 3);
    this.stopTimer = setTimeout(() => {
      try {
        source.stop();
        source.disconnect();
      } catch {
        /* already stopped */
      }
      this.stopTimer = null;
      this.droneSource = null;
    }, FADE_SECONDS * 1000);
  }

  private ensureAudioGraph(): void {
    if (this.audioCtx) return;
    this.audioCtx = new AudioContext();
    this.droneGain = this.audioCtx.createGain();
    this.droneGain.gain.value = 0.0001;
    this.droneGain.connect(this.audioCtx.destination);
    this.oneShotGain = this.audioCtx.createGain();
    this.oneShotGain.gain.value = 1;
    this.oneShotGain.connect(this.audioCtx.destination);
  }

  /**
   * WebAudio autoplay policy (web/noornote.app): a suspended context needs
   * one user gesture. The one-shot listener resumes it on the next
   * interaction and removes itself.
   */
  private armAudioUnlock(): void {
    if (!this.audioCtx || this.resumeListener) return;
    const resume = () => {
      void this.audioCtx?.resume();
      if (this.resumeListener) {
        window.removeEventListener('pointerdown', this.resumeListener);
        window.removeEventListener('keydown', this.resumeListener);
        this.resumeListener = null;
      }
    };
    this.resumeListener = resume;
    window.addEventListener('pointerdown', resume, { once: true });
    window.addEventListener('keydown', resume, { once: true });
  }

  private async getDroneBuffer(): Promise<AudioBuffer> {
    if (this.droneBuffer) return this.droneBuffer;
    if (!this.droneLoading) {
      this.ensureAudioGraph();
      if (!this.audioCtx) throw new Error('audio graph missing');
      this.droneLoading = fetch('sounds/subs-drone.ogg')
        .then(res => {
          if (!res.ok) throw new Error(`drone file ${res.status}`);
          return res.arrayBuffer();
        })
        .then(data => this.audioCtx!.decodeAudioData(data))
        .then(decoded => {
          this.droneBuffer = decoded;
          return decoded;
        });
    }
    return this.droneLoading;
  }

  private dropAudioGraph(): void {
    if (this.stopTimer !== null) {
      clearTimeout(this.stopTimer);
      this.stopTimer = null;
    }
    if (this.resumeListener) {
      window.removeEventListener('pointerdown', this.resumeListener);
      window.removeEventListener('keydown', this.resumeListener);
      this.resumeListener = null;
    }
    try {
      this.droneSource?.stop();
    } catch {
      /* never started */
    }
    this.droneSource = null;
    this.droneGain?.disconnect();
    this.droneGain = null;
    this.droneBuffer = null;
    this.droneLoading = null;
    this.oneShotGain?.disconnect();
    this.oneShotGain = null;
    this.writeBuffers = null;
    this.writeLoading = null;
    // Close the context itself — nothing may keep the audio thread alive.
    void this.audioCtx?.close();
    this.audioCtx = null;
    this.playing = false;
  }
}
