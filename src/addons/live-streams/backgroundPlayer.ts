/**
 * Background player — singleton audio-only player for pinned live streams.
 *
 * Lets the user keep listening to a live stream (podcast / radio with a
 * static image) while browsing NoorNote. One stream at a time: pinning
 * another replaces the current one. Owned by the addon runtime — the audio
 * element lives outside the DOM and survives route changes; destroy()
 * (logout / account switch / addon off) fully tears it down.
 *
 * Persistence: the pinned stream's metadata survives reloads — the widget
 * then shows PAUSED (browsers block autoplay without a user gesture; the
 * first play click is that gesture).
 */

import type { NostrEvent } from '@nostr-dev-kit/ndk';
import {
  PerAccountLocalStorage,
  StorageKeys,
} from '../../services/PerAccountLocalStorage';
import { TypedEventBus } from '../../core/TypedEventBus';
import { AddonLoader } from '../AddonLoader';
import { isLiveStreamsAutoLoaded } from './index';
import { ModuleLoader } from '../../core/ModuleLoader';
import type { ArticlesModuleApi } from '../../modules/articles/contracts';
import { diagLog } from '../../services/DiagnosticLogger';

export interface PinnedStream {
  naddr: string;
  title: string;
  /** HLS/streaming URL from the `streaming` tag */
  streaming: string;
  /** Cover art / static image (poster), may be empty */
  image: string;
}

export interface BackgroundPlayerState {
  pinned: PinnedStream | null;
  playing: boolean;
}

const HLS_CONTENT_TYPES = [
  'application/vnd.apple.mpegurl',
  'application/x-mpegURL',
];

export class BackgroundPlayer {
  private audio: HTMLAudioElement | null = null;
  private hls: { destroy(): void } | null = null;
  private pinned: PinnedStream | null = null;
  private playing = false;
  /** The pin this session already re-fetched for (one fresh-generation
   * retry per pin — expired signed URLs are the common failure). */
  private errorRetriedFor: string | null = null;

  constructor() {
    /* state is restored by restore() — called from the runtime's init,
     * i.e. after login when PerAccountLocalStorage has the current pubkey. */
  }

  /**
   * Restore the pinned stream's metadata (paused) for the current account.
   * Called on runtime init — after login, so the per-account pin is readable.
   */
  public restore(): void {
    this.stopPlayback();
    this.pinned = null;
    this.playing = false;
    try {
      const raw = PerAccountLocalStorage.getInstance().get<string | null>(
        StorageKeys.LIVE_STREAMS_PINNED,
        null
      );
      if (!raw) return;
      this.pinned = JSON.parse(raw) as PinnedStream;
      this.playing = false;
    } catch {
      this.pinned = null;
    }
    this.emit();
  }

  /**
   * Pin a stream and start playing immediately (must run in a click handler).
   * The pin is the play widget's on-demand reason — the runtime (sidebar
   * mini player) loads with it even when the addon has no other reason to
   * be on.
   */
  public async pin(stream: PinnedStream): Promise<void> {
    void AddonLoader.getInstance().ensureLoaded('live-streams');
    const sameStream = this.pinned?.naddr === stream.naddr;
    this.stopPlayback();
    if (!sameStream) this.errorRetriedFor = null;

    this.pinned = stream;
    this.playing = false;
    this.persist();

    if (!sameStream || !this.audio) {
      await this.attach(stream);
    }
    await this.resume();
  }

  public async resume(): Promise<void> {
    if (!this.pinned) return;
    // After a reload the pin is restored WITHOUT an audio element (the
    // metadata alone survives; autoplay policy keeps it muted anyway).
    // The play click IS the gesture — re-attach here, then play.
    if (!this.audio) await this.attach(this.pinned);
    if (!this.audio) return;
    try {
      await this.audio.play();
      this.playing = true;
    } catch {
      // Autoplay rejected or media error — stay paused; the widget keeps
      // showing the play button so the user can retry.
      this.playing = false;
    }
    this.emit();
  }

  public pause(): void {
    if (!this.audio) return;
    this.audio.pause();
    this.playing = false;
    this.persist();
    this.emit();
  }

  public toggle(): void {
    if (this.playing) this.pause();
    else void this.resume();
  }

  /** Unpin: stop playback and clear the persisted pin. */
  public stop(): void {
    this.stopPlayback();
    this.pinned = null;
    this.playing = false;
    PerAccountLocalStorage.getInstance().remove(
      StorageKeys.LIVE_STREAMS_PINNED
    );
    this.emit();
    // The play widget's x removed the last on-demand reason (the object
    // itself is closed — the widget lives in the classic sidebar). With
    // the addon disabled and no other reason the runtime unloads again.
    if (!isLiveStreamsAutoLoaded()) {
      void AddonLoader.getInstance().deactivateOnDemand('live-streams');
    }
  }

  public getState(): BackgroundPlayerState {
    return { pinned: this.pinned, playing: this.playing };
  }

  public isPinned(naddr: string): boolean {
    return this.pinned?.naddr === naddr;
  }

  /** Extract pin data from a kind 30311 event (undefined when no HLS URL). */
  public static fromEvent(
    event: NostrEvent,
    naddr: string
  ): PinnedStream | undefined {
    const getTag = (name: string) =>
      event.tags.find(t => t[0] === name)?.[1] || '';
    const streaming = getTag('streaming');
    if (!streaming) return undefined;
    return {
      naddr,
      title: getTag('title'),
      streaming,
      image: getTag('image'),
    };
  }

  private persist(): void {
    if (!this.pinned) return;
    PerAccountLocalStorage.getInstance().set(
      StorageKeys.LIVE_STREAMS_PINNED,
      JSON.stringify(this.pinned)
    );
  }

  private stopPlayback(): void {
    if (this.hls) {
      try {
        this.hls.destroy();
      } catch {
        /* ignore */
      }
      this.hls = null;
    }
    if (this.audio) {
      try {
        this.audio.pause();
      } catch {
        /* ignore */
      }
      this.audio.removeAttribute('src');
      this.audio.load();
    }
    this.audio = null;
  }

  /** Create the audio element and connect it to the stream URL. */
  private async attach(stream: PinnedStream): Promise<void> {
    const audio = document.createElement('audio');
    audio.preload = 'none';

    // Native path (Safari / non-HLS URLs): surface element errors — the
    // one fresh-generation retry decides whether playback can recover.
    audio.onerror = () => {
      diagLog('system', 'livestream_playback_error', {
        source: 'audio',
        code: audio.error?.code,
        detail: audio.error?.message ?? '',
        url: stream.streaming,
      });
      void this.onPlaybackError(stream);
    };

    const isHls = stream.streaming.includes('.m3u8');
    const nativeHls = HLS_CONTENT_TYPES.some(t => audio.canPlayType(t));

    if (!isHls || nativeHls) {
      audio.src = stream.streaming;
      this.audio = audio;
      return;
    }

    const { default: Hls } = await import('hls.js');
    if (!Hls.isSupported()) {
      // Last resort: try native src anyway
      audio.src = stream.streaming;
      this.audio = audio;
      return;
    }

    const hls = new Hls({ enableWorker: true, lowLatencyMode: true });
    let recovered = false;
    hls.on(Hls.Events.ERROR, (_evt, data) => {
      if (!data.fatal) return;
      // One-shot standard recovery (network resume / codec reset); a
      // second fatal hands to the fresh-generation retry.
      if (!recovered) {
        recovered = true;
        if (data.type === Hls.ErrorTypes.NETWORK_ERROR) hls.startLoad();
        else if (data.type === Hls.ErrorTypes.MEDIA_ERROR)
          hls.recoverMediaError();
        else {
          diagLog('system', 'livestream_playback_error', {
            source: 'hls',
            detail: data.details,
            url: stream.streaming,
          });
          void this.onPlaybackError(stream);
        }
        return;
      }
      diagLog('system', 'livestream_playback_error', {
        source: 'hls',
        detail: data.details,
        url: stream.streaming,
        recovered: true,
      });
      void this.onPlaybackError(stream);
    });
    hls.loadSource(stream.streaming);
    hls.attachMedia(audio);
    this.audio = audio;
    this.hls = hls;
  }

  /**
   * Playback died after the one-shot recovery: zap.stream's signed
   * streaming URLs are short-lived and the 30311 republished constantly —
   * re-fetch the newest generation ONCE and, if its URL differs, swap the
   * pin over and resume. A second failure stays paused (the widget's play
   * button is the manual retry).
   */
  private async onPlaybackError(stream: PinnedStream): Promise<void> {
    if (this.errorRetriedFor === stream.naddr) return;
    this.errorRetriedFor = stream.naddr;
    const fresh = await this.refetchStreaming(stream.naddr);
    if (!fresh || fresh === stream.streaming) return;
    diagLog('system', 'livestream_pin_url_refreshed', { naddr: stream.naddr });
    if (this.pinned?.naddr === stream.naddr) {
      this.pinned = { ...this.pinned, streaming: fresh };
      this.persist();
    }
    this.stopPlayback();
    await this.attach({ ...stream, streaming: fresh });
    await this.resume();
  }

  /** Fresh pull of the newest 30311 generation → its streaming URL. */
  private async refetchStreaming(naddr: string): Promise<string | null> {
    try {
      const api =
        await ModuleLoader.getInstance().ensure<ArticlesModuleApi>('articles');
      const event = await api?.fetchAddressableEvent(`nostr:${naddr}`);
      const url = event?.tags.find(t => t[0] === 'streaming')?.[1] || '';
      return url || null;
    } catch {
      return null;
    }
  }

  private emit(): void {
    TypedEventBus.getInstance().emit('live-streams:background-player', {
      pinned: !!this.pinned,
    });
  }

  /** Addon teardown: kill playback + in-memory state. The persisted pin
   * stays — it belongs to the account and is restored on next init. */
  public destroy(): void {
    this.stopPlayback();
    this.pinned = null;
    this.playing = false;
  }
}

export const backgroundPlayer = new BackgroundPlayer();
