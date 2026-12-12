import { NostrTransport } from './transport/NostrTransport';
import { SystemLogger } from './SystemLogger';
import { diagLog } from './DiagnosticLogger';
import { errMessage } from '../helpers/errorMessage';
import { TypedEventBus } from '../core/TypedEventBus';

/**
 * SoundEventsService — "NoorNote hören" (docs/todos/sound-events.md).
 * Ambient: the ocean drone while live relay subscriptions are open.
 * Punctual layers (one-shots, each rate-limited): storage-write crackle,
 * relay-fetch blip, passive publish tick, arrival blip for notifications
 * and unread live DMs (the diode moments).
 *
 * Global state (like the theme, deliberately not per-account): the sound
 * follows the machine, not the identity.
 *
 * RAM principle: when OFF nothing exists — no AudioContext, no interval,
 * no fetch. Everything is built lazily on the first enable (the sidebar
 * click doubles as the user gesture that unlocks WebAudio).
 *
 * Pure logic for tests: droneTarget(), oneShotDue().
 */

const STORAGE_KEY = 'noornote_sound_events';

/**
 * Sound pack theme (global, like the feature toggle itself — follows the
 * machine, not the identity). 'ocean' is the default and the original
 * file set; every other pack lives in its own public/sounds/<id>/
 * folder with the same slot structure, loudness-anchored to the ocean
 * files (docs/todos/sound-events.md).
 */
export type SoundThemeId = 'ocean' | 'tropic' | 'scifi' | 'nature' | 'classic';
const THEME_STORAGE_KEY = 'noornote_sound_themes';

/** Pure parse for the stored theme value — anything unknown = ocean. */
export function parseSoundTheme(raw: string | null): SoundThemeId {
  return raw === 'scifi' ||
    raw === 'tropic' ||
    raw === 'nature' ||
    raw === 'classic'
    ? raw
    : 'ocean';
}

/**
 * Per-theme gain dial for each layer. The files are loudness-anchored to
 * the ocean pack, but packs differ in density/bass — each theme carries
 * its own multipliers so a dial never moves another theme (user ear,
 * 2026-12-12: ocean was calibrated first; tropic write/fetch sit lower).
 */
export interface ThemeGains {
  drone: number;
  write: number;
  fetch: number;
  publish: number;
  arrival: number;
  zap: number;
}

/**
 * One slot layout per theme: the relay-subscription drone plus the
 * punctual one-shot pools. Slot semantics (drone / write / fetch /
 * publish / arrival / zap) are identical across themes — the theme
 * decides only WHICH file answers a moment and HOW LOUD it plays.
 */
export const SOUND_THEMES: Record<
  SoundThemeId,
  {
    drone: string;
    write: string[];
    fetch: string[];
    publish: string[];
    arrival: string[];
    zap: string[];
    gains: ThemeGains;
  }
> = {
  ocean: {
    drone: 'sounds/subs-drone.ogg',
    write: [
      'sounds/storage-write-1.ogg',
      'sounds/storage-write-2.ogg',
      'sounds/storage-write-3.ogg',
      'sounds/storage-write-4.ogg',
    ],
    fetch: ['sounds/relay-fetch.ogg'],
    publish: ['sounds/relay-publish.ogg'],
    arrival: ['sounds/arrival.ogg'],
    zap: ['sounds/zap.ogg'],
    // Ocean dial (user ear, 2026-12-12) — the reference all packs anchor
    // to: drone stepped +10% +20% +20% over 0.14; write stepped down
    // 0.4 → … → 0.204; fetch stepped down 0.15 → … → 0.0864; arrival
    // stepped down 0.35 → 0.21 → 0.15.
    gains: {
      drone: 0.222,
      write: 0.204,
      fetch: 0.0864,
      publish: 0.3,
      arrival: 0.15,
      zap: 0.5,
    },
  },
  tropic: {
    drone: 'sounds/tropic/subs-drone.ogg',
    write: [
      'sounds/tropic/storage-write-1.ogg',
      'sounds/tropic/storage-write-2.ogg',
      'sounds/tropic/storage-write-3.ogg',
      'sounds/tropic/storage-write-4.ogg',
    ],
    fetch: ['sounds/tropic/relay-fetch.ogg'],
    publish: ['sounds/tropic/relay-publish.ogg'],
    arrival: ['sounds/tropic/arrival.ogg'],
    zap: ['sounds/tropic/zap.ogg'],
    // Tropic dial: the monkey/impact material is bass-dense — write sits
    // 30%+20% under the ocean reference, fetch 30% (user ear, 2026-12-12).
    gains: {
      drone: 0.222,
      write: 0.114,
      fetch: 0.0605,
      publish: 0.3,
      arrival: 0.15,
      zap: 0.5,
    },
  },
  nature: {
    drone: 'sounds/nature/subs-drone.ogg',
    write: [
      'sounds/nature/storage-write-1.ogg',
      'sounds/nature/storage-write-2.ogg',
      'sounds/nature/storage-write-3.ogg',
      'sounds/nature/storage-write-4.ogg',
    ],
    fetch: ['sounds/nature/relay-fetch.ogg'],
    publish: ['sounds/nature/relay-publish.ogg'],
    arrival: ['sounds/nature/arrival.ogg'],
    zap: ['sounds/nature/zap.ogg'],
    // Nature dial: files anchored to the ocean pack — ocean multipliers.
    gains: {
      drone: 0.222,
      write: 0.204,
      fetch: 0.0864,
      publish: 0.3,
      arrival: 0.15,
      zap: 0.5,
    },
  },
  classic: {
    drone: 'sounds/classic/subs-drone.ogg',
    // Listen-only build (2026-12-12): slots fill in as they get picked —
    // currently only storage-write (503064 pizzicato slice).
    write: [
      'sounds/classic/storage-write-1.ogg',
      'sounds/classic/relay-write.ogg',
    ],
    fetch: ['sounds/classic/relay-fetch.ogg'],
    publish: [],
    arrival: ['sounds/classic/relay-arrival.ogg'],
    zap: ['sounds/classic/relay-zap.ogg'],
    gains: {
      drone: 0.222,
      write: 0.204,
      fetch: 0.0864,
      publish: 0.3,
      arrival: 0.15,
      zap: 0.5,
    },
  },
  scifi: {
    drone: 'sounds/scifi/subs-drone.ogg',
    write: [
      'sounds/scifi/storage-write-1.ogg',
      'sounds/scifi/storage-write-2.ogg',
      'sounds/scifi/storage-write-3.ogg',
      'sounds/scifi/storage-write-4.ogg',
    ],
    fetch: ['sounds/scifi/relay-fetch.ogg'],
    publish: ['sounds/scifi/relay-publish.ogg'],
    arrival: ['sounds/scifi/arrival.ogg'],
    zap: ['sounds/scifi/zap.ogg'],
    // Sci-Fi dial: files anchored to the ocean pack — same multipliers.
    gains: {
      drone: 0.222,
      write: 0.204,
      fetch: 0.0864,
      publish: 0.3,
      arrival: 0.15,
      zap: 0.5,
    },
  },
};

/**
 * Public-asset URLs must be absolute — a relative 'sounds/…' resolves
 * against the CURRENT route (/note/<id>/…), where Vite's SPA fallback
 * serves index.html with status 200 and decodeAudioData chokes on it.
 */
/**
 * App-root URL for file:// pages (packaged Electron). The Router
 * history-rewrites the page URL (verified live: location.href ends up as
 * a bare `file:///`), so BASE_URL-relative paths resolve against the
 * rewritten URL and die. import.meta.url is fixed at bundle load and
 * immune to rewriting — the app root is two levels up from assets/js/.
 */
const FILE_BASE: string | null = (() => {
  if (typeof location === 'undefined' || location.protocol !== 'file:') {
    return null;
  }
  // String surgery, NOT new URL('<literal>', import.meta.url): Vite
  // rewrites that pattern at build time (verified: '../../' got mangled
  // into an entry-chunk reference pointing into assets/js/).
  const m = import.meta.url.match(/^(.*\/)assets\/js\//);
  return m?.[1] ?? null;
})();

const asset = (path: string): string =>
  FILE_BASE
    ? new URL(path, FILE_BASE).href
    : `${import.meta.env.BASE_URL}${path}`;

/** Seconds between subscription-count polls while enabled. */
const POLL_SECONDS = 8;
/** Fade time in seconds (start/stop of the drone must stay gentle). */
const FADE_SECONDS = 2.5;
/** Minimum gap between write one-shots — a login-sync write burst ticks
 * at most once per second instead of machine-gunning the slice. */
const WRITE_MIN_GAP_MS = 1000;

/** Minimum gap between fetch blips — a view open fans out into several
 * relay fetches; one blip per burst is enough. */
const FETCH_MIN_GAP_MS = 900;

/** Minimum gap between publish ticks (a list sync fans out into several
 * publishes). */
const PUBLISH_MIN_GAP_MS = 1000;

/** Minimum gap per arrival layer — a reply burst must not machine-gun
 * the blip (same burst-safety idea as the rolling DM toast). */
const ARRIVAL_MIN_GAP_MS = 2500;

/**
 * Raw bytes for a sound URL. On the packaged Electron app the page lives
 * inside app.asar (file://) — fetch() CANNOT read paths inside the archive
 * (verified live: fetch on a real file:// resource works, fetch on the
 * asar path fails), while XHR rides Electron's asar-aware file protocol.
 * Everywhere else (web, Capacitor https://localhost, dev server) fetch is
 * correct. file:// responses have no HTTP status, so status 0 = success.
 */
async function loadSoundData(url: string): Promise<ArrayBuffer> {
  const isFile =
    typeof location !== 'undefined' && location.protocol === 'file:';
  if (!isFile) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`sound file ${res.status}`);
    return res.arrayBuffer();
  }
  return new Promise<ArrayBuffer>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('GET', url);
    xhr.responseType = 'arraybuffer';
    xhr.onload = () => {
      if (xhr.status === 0 || (xhr.status >= 200 && xhr.status < 300)) {
        resolve(xhr.response as ArrayBuffer);
      } else {
        reject(new Error(`sound file ${xhr.status}`));
      }
    };
    xhr.onerror = () => reject(new Error('sound file load failed'));
    xhr.send();
  });
}

/**
 * One-shot when a zap payment settles: a real lightning strike crack
 * (foad, Freesound CC0 — 4 s slice from the strike peak, 1 s natural
 * fade-out). Deliberately LOUD and deliberately outside the Kenney
 * family: a zap is the active, celebratory moment — and the natural
 * lightning makes the Lightning joke land (Lightning strikes → thunder
 * follows). The sound rides the success toast, not the payment state.
 */
/** Minimum gap between zap one-shots — mirrors ZapService's own zap
 * debounce (3 s), so rapid double-zaps can't machine-gun the sound. */
const ZAP_MIN_GAP_MS = 3000;

/**
 * The pure decision core: should the drone play right now?
 * ON only when the feature is enabled AND at least one live relay
 * subscription exists.
 */
export function droneTarget(enabled: boolean, subCount: number): boolean {
  return enabled && subCount > 0;
}

/**
 * Pure rate-limit decision for the punctual one-shots (write crackle,
 * fetch blip): a tick is due when the previous one is at least gapMs in
 * the past.
 */
export function oneShotDue(
  lastWriteSound: number,
  now: number,
  gapMs: number
): boolean {
  return now - lastWriteSound >= gapMs;
}

export class SoundEventsService {
  private static instance: SoundEventsService;

  private enabled = localStorage.getItem(STORAGE_KEY) === '1';
  /** Active sound pack (global machine preference, default ocean). */
  private theme: SoundThemeId = parseSoundTheme(
    localStorage.getItem(THEME_STORAGE_KEY)
  );
  private audioCtx: AudioContext | null = null;
  private droneSource: AudioBufferSourceNode | null = null;
  private droneGain: GainNode | null = null;
  private droneBuffer: AudioBuffer | null = null;
  private droneLoading: Promise<AudioBuffer> | null = null;
  /** Lazy one-shot buffer pools per sound layer ('write' / 'fetch'). */
  private bufferSets: Map<string, AudioBuffer[]> = new Map();
  private bufferSetLoading: Map<string, Promise<AudioBuffer[]>> = new Map();
  private oneShotGain: GainNode | null = null;
  private lastWriteSound = 0;
  private lastFetchSound = 0;
  private lastPublishSound = 0;
  private lastNotifyArrival = 0;
  private lastDmArrival = 0;
  private lastZapSound = 0;
  /** TypedEventBus subscription id for storage:written (while enabled). */
  private storageSubId: string | null = null;
  /** TypedEventBus subscription id for relay:fetch (while enabled). */
  private fetchSubId: string | null = null;
  /** TypedEventBus subscription id for relay:publish (while enabled). */
  private publishSubId: string | null = null;
  /** TypedEventBus subscription id for notifications:new (while enabled). */
  private notifySubId: string | null = null;
  /** TypedEventBus subscription id for dm:new-message (while enabled). */
  private dmSubId: string | null = null;
  /** TypedEventBus subscription id for zap:paid (while enabled). */
  private zapSubId: string | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private stopTimer: ReturnType<typeof setTimeout> | null = null;
  /** Pending drone restart after a theme handover (fade-out done). */
  private themeSwapTimer: ReturnType<typeof setTimeout> | null = null;
  /** A theme handover is in flight — polls must not start a second
   * source while the old one is still fading (double-drone race). */
  private swapping = false;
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

  /** Active sound pack (global). */
  public getTheme(): SoundThemeId {
    return this.theme;
  }

  /**
   * Sidebar theme pick. Hot-swaps the pack: all decoded buffers are
   * dropped so the next one-shot and the next drone load answer with the
   * new theme's files. A playing drone fades out gently and restarts
   * with the new pack once the fade is done — no hard cut mid-breath.
   */
  public setTheme(id: SoundThemeId): void {
    if (this.theme === id) return;
    this.theme = id;
    localStorage.setItem(THEME_STORAGE_KEY, id);
    this.bufferSets.clear();
    this.bufferSetLoading.clear();
    this.droneBuffer = null;
    this.droneLoading = null;
    // Handover already in flight? The pending swap reads this.theme at
    // restart time — the fade simply leads into the latest pick.
    if (this.swapping) return;
    if (this.playing) {
      // Own handover, deliberately NOT stopDrone(): the stop fade must
      // not be cancellable by startDrone's resume-guard — a poll firing
      // inside the fade window would otherwise cancel the stop, leave
      // the old source playing into silence and swallow the swap.
      this.swapping = true;
      const ctx = this.audioCtx;
      const source = this.droneSource;
      const gain = this.droneGain;
      if (ctx && source && gain) {
        gain.gain.setTargetAtTime(0.0001, ctx.currentTime, FADE_SECONDS / 3);
      }
      if (this.themeSwapTimer !== null) clearTimeout(this.themeSwapTimer);
      this.themeSwapTimer = setTimeout(() => {
        this.themeSwapTimer = null;
        this.swapping = false;
        try {
          source?.stop();
          source?.disconnect();
        } catch {
          /* already stopped */
        }
        if (this.droneSource === source) this.droneSource = null;
        this.playing = false;
        if (this.enabled) void this.evaluateDrone();
      }, FADE_SECONDS * 1000);
    }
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
    if (!oneShotDue(this.lastWriteSound, now, WRITE_MIN_GAP_MS)) return;
    this.lastWriteSound = now;
    void this.playLayerOneShot(
      'write',
      this.files('write'),
      this.gains().write
    );
  }

  /**
   * Layer 3 entry: fired by the 'relay:fetch' event for every one-shot
   * relay fetch. Same shape as the write tick — own rate limit and gain.
   */
  public relayFetch(): void {
    if (!this.enabled) return;
    const now = Date.now();
    if (!oneShotDue(this.lastFetchSound, now, FETCH_MIN_GAP_MS)) return;
    this.lastFetchSound = now;
    void this.playLayerOneShot(
      'fetch',
      this.files('fetch'),
      this.gains().fetch
    );
  }

  /**
   * Layer 4 entry: fired by the 'relay:publish' event for every publish.
   * Passive tick — active social-action sounds (zap/like/repost) come
   * later and will suppress this via the kind payload.
   */
  public relayPublish(): void {
    if (!this.enabled) return;
    const now = Date.now();
    if (!oneShotDue(this.lastPublishSound, now, PUBLISH_MIN_GAP_MS)) return;
    this.lastPublishSound = now;
    void this.playLayerOneShot(
      'publish',
      this.files('publish'),
      this.gains().publish
    );
  }

  /**
   * Layer 5 entry: a new notification arrived live ('notifications:new' —
   * already mute/gate-filtered by the orchestrator). The sidebar
   * notifications diode springs up / increments at exactly this moment.
   */
  public notificationArrival(): void {
    if (!this.enabled) return;
    const now = Date.now();
    if (!oneShotDue(this.lastNotifyArrival, now, ARRIVAL_MIN_GAP_MS)) return;
    this.lastNotifyArrival = now;
    void this.playLayerOneShot(
      'arrival',
      this.files('arrival'),
      this.gains().arrival
    );
  }

  /**
   * Layer 5 entry: an unread live DM arrived ('dm:new-message').
   * `wasUnread === false` is the store's read-anchor verdict for relay
   * replay / post-eviction backlog — that history must stay silent
   * (undefined = old emit site, assume unread per the payload contract).
   */
  public dmArrival(payload: { wasUnread?: boolean }): void {
    if (payload.wasUnread === false) return;
    if (!this.enabled) return;
    const now = Date.now();
    if (!oneShotDue(this.lastDmArrival, now, ARRIVAL_MIN_GAP_MS)) return;
    this.lastDmArrival = now;
    void this.playLayerOneShot(
      'arrival',
      this.files('arrival'),
      this.gains().arrival
    );
  }

  /**
   * Layer 6 entry: a zap payment settled and the success toast is up
   * ('zap:paid'). The one active-family thunder — fires exactly when the
   * user sees "%s sats zapped".
   */
  public zapPaid(): void {
    if (!this.enabled) return;
    const now = Date.now();
    if (!oneShotDue(this.lastZapSound, now, ZAP_MIN_GAP_MS)) return;
    this.lastZapSound = now;
    void this.playLayerOneShot('zap', this.files('zap'), this.gains().zap);
  }

  /** Active theme's file pool for one layer ('write' | 'fetch' | …). */
  private files(
    layer: 'write' | 'fetch' | 'publish' | 'arrival' | 'zap'
  ): string[] {
    return SOUND_THEMES[this.theme][layer].map(asset);
  }

  /** Active theme's per-layer gain dial (ThemeGains). */
  private gains(): ThemeGains {
    return SOUND_THEMES[this.theme].gains;
  }

  /**
   * Shared one-shot play path for the punctual layers: pick a random file
   * of the layer's pool (rotation) and run it through its own source +
   * gain chain so overlapping shots stay independent.
   */
  private async playLayerOneShot(
    layer: string,
    files: string[],
    gain: number
  ): Promise<void> {
    try {
      const buffers = await this.getBufferSet(layer, files);
      if (!this.enabled) return; // toggled off while loading
      const buffer = buffers[Math.floor(Math.random() * buffers.length)];
      if (!buffer) return;
      this.ensureAudioGraph();
      if (!this.audioCtx || !this.oneShotGain) return;
      if (this.audioCtx.state === 'suspended') this.armAudioUnlock();
      const ctxTime = this.audioCtx.currentTime;
      const source = this.audioCtx.createBufferSource();
      source.buffer = buffer;
      const gainNode = this.audioCtx.createGain();
      gainNode.gain.value = gain;
      source.connect(gainNode);
      gainNode.connect(this.oneShotGain);
      source.onended = () => {
        source.disconnect();
        gainNode.disconnect();
      };
      source.start(ctxTime);
    } catch (error) {
      // Non-essential flourish — never surface as an error UI.
      diagLog('system', 'SoundEvents one-shot failed', {
        layer,
        error: errMessage(error),
      });
    }
  }

  /**
   * Chrome quirk: decodeAudioData on a freshly created suspended context
   * rejects ("Unable to decode audio data") — the first sound event of a
   * session would lose its buffer every time. Wait (bounded) for the
   * context to run: resume proactively (allowed thanks to sticky
   * activation once the user interacted anywhere) with the gesture
   * listeners as backstop, and a timeout falling back to best-effort
   * decoding.
   */
  private contextReady(ctx: AudioContext): Promise<void> {
    if (ctx.state !== 'suspended') return Promise.resolve();
    return new Promise(resolve => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        ctx.removeEventListener('statechange', onChange);
        clearTimeout(timer);
        resolve();
      };
      const onChange = () => {
        if (ctx.state !== 'suspended') finish();
      };
      ctx.addEventListener('statechange', onChange);
      const timer = setTimeout(finish, 8000);
      void ctx.resume().catch(() => undefined);
      this.armAudioUnlock();
    });
  }

  /** Lazy-load a layer's buffer pool (decoded once, cached per layer). */
  private getBufferSet(layer: string, files: string[]): Promise<AudioBuffer[]> {
    const cached = this.bufferSets.get(layer);
    if (cached) return Promise.resolve(cached);
    let loading = this.bufferSetLoading.get(layer);
    if (!loading) {
      this.ensureAudioGraph();
      const ctx = this.audioCtx;
      if (!ctx) return Promise.reject(new Error('audio graph missing'));
      loading = this.contextReady(ctx)
        .then(() =>
          Promise.all(
            files.map(url =>
              loadSoundData(url).then(data => ctx.decodeAudioData(data))
            )
          )
        )
        .then(
          buffers => {
            this.bufferSets.set(layer, buffers);
            return buffers;
          },
          error => {
            // A failed load (e.g. a partial file served while it was still
            // being written) must NOT stick: drop the rejected promise so
            // the next event retries from scratch.
            if (this.bufferSetLoading.get(layer) === loading)
              this.bufferSetLoading.delete(layer);
            throw error;
          }
        );
      this.bufferSetLoading.set(layer, loading);
    }
    return loading;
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
    // Layer 3 source: relay fetch starts (same decoupling — the transport
    // must not import this file either).
    this.storageSubId = TypedEventBus.getInstance().on('storage:written', () =>
      this.storageWrite()
    );
    this.fetchSubId = TypedEventBus.getInstance().on('relay:fetch', () =>
      this.relayFetch()
    );
    this.publishSubId = TypedEventBus.getInstance().on('relay:publish', () =>
      this.relayPublish()
    );
    // Layer 5 sources: live arrivals for the user (both already
    // backlog/mute-gated at their emit sites — the diodes' own drivers).
    this.notifySubId = TypedEventBus.getInstance().on('notifications:new', () =>
      this.notificationArrival()
    );
    this.dmSubId = TypedEventBus.getInstance().on('dm:new-message', payload =>
      this.dmArrival(payload)
    );
    this.zapSubId = TypedEventBus.getInstance().on('zap:paid', () =>
      this.zapPaid()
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
    if (this.fetchSubId !== null) {
      TypedEventBus.getInstance().off(this.fetchSubId);
      this.fetchSubId = null;
    }
    if (this.publishSubId !== null) {
      TypedEventBus.getInstance().off(this.publishSubId);
      this.publishSubId = null;
    }
    if (this.notifySubId !== null) {
      TypedEventBus.getInstance().off(this.notifySubId);
      this.notifySubId = null;
    }
    if (this.dmSubId !== null) {
      TypedEventBus.getInstance().off(this.dmSubId);
      this.dmSubId = null;
    }
    if (this.zapSubId !== null) {
      TypedEventBus.getInstance().off(this.zapSubId);
      this.zapSubId = null;
    }
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.themeSwapTimer !== null) {
      clearTimeout(this.themeSwapTimer);
      this.themeSwapTimer = null;
      this.swapping = false;
    }
    this.stopDrone();
    this.dropAudioGraph();
  }

  private evaluateDrone(): Promise<void> {
    if (!this.enabled || this.swapping) return Promise.resolve();
    const subCount =
      NostrTransport.getInstance().getLiveSubscriptionSnapshot().length;
    const target = droneTarget(this.enabled, subCount);
    if (target && !this.playing) return this.startDrone();
    if (!target && this.playing) this.stopDrone();
    return Promise.resolve();
  }

  private async startDrone(): Promise<void> {
    if (this.stopTimer !== null) {
      // A stop fade is still pending — cancel it: the SAME (still
      // playing) source survives. But the stop's gain ramp is already
      // decaying toward silence — restore the ambient target on it,
      // otherwise the "playing" drone stays muted forever.
      clearTimeout(this.stopTimer);
      this.stopTimer = null;
      if (this.audioCtx && this.droneGain) {
        const now = this.audioCtx.currentTime;
        const current = this.droneGain.gain.value;
        this.droneGain.gain.setValueAtTime(
          current > 0.0001 ? current : 0.0001,
          now
        );
        this.droneGain.gain.setTargetAtTime(
          this.gains().drone,
          now,
          FADE_SECONDS / 3
        );
      }
      this.playing = true;
      return;
    }
    try {
      const requestedTheme = this.theme;
      const buffer = await this.getDroneBuffer();
      if (!this.enabled) return; // toggled off while loading
      if (this.theme !== requestedTheme) return; // theme swapped while loading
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
        this.gains().drone,
        ctxTime,
        FADE_SECONDS / 3
      );
      source.start(ctxTime);
      this.droneSource = source;
      this.playing = true;
      SystemLogger.getInstance().info(
        'SoundEvents',
        'Drone started — relays are listening',
        { theme: this.theme }
      );
      diagLog('system', 'SoundEvents drone started', {
        gain: this.gains().drone,
        theme: this.theme,
      });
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
      'Drone stopped — no subscriptions',
      { theme: this.theme }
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
      const ctx = this.audioCtx;
      if (!ctx) throw new Error('audio graph missing');
      this.droneLoading = this.contextReady(ctx)
        .then(() => loadSoundData(asset(SOUND_THEMES[this.theme].drone)))
        .then(data => ctx.decodeAudioData(data))
        .then(
          decoded => {
            this.droneBuffer = decoded;
            return decoded;
          },
          error => {
            // Don't stick: the next poll tick retries the drone load.
            this.droneLoading = null;
            throw error;
          }
        );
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
    this.bufferSets.clear();
    this.bufferSetLoading.clear();
    // Close the context itself — nothing may keep the audio thread alive.
    void this.audioCtx?.close();
    this.audioCtx = null;
    this.playing = false;
  }
}
