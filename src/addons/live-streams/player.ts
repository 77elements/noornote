/**
 * Live Streams Player — mounts an HLS <video> into a container.
 *
 * Only loaded when the addon is enabled and a live stream card
 * wants to upgrade itself to an inline player.
 *
 * Uses the browser's native HLS support when available (Safari),
 * otherwise dynamically imports hls.js.
 */

import { diagLog } from '../../services/DiagnosticLogger';

export interface MountOptions {
  /** The streaming URL from the kind 30311 event's `streaming` tag */
  streamUrl: string;
  /** Optional poster image (cover art from the `image` tag) */
  poster?: string;
  /**
   * Playback failed for good: native video error or a SECOND fatal hls.js
   * error (the first fatal gets the standard one-shot recovery — network
   * errors resume loading, media errors recover). The caller decides the
   * fallback (e.g. re-fetch a fresh 30311 generation — zap.stream signs
   * short-lived streaming URLs and republishes constantly).
   */
  onError?: (detail: string) => void;
}

export interface PlayerHandle {
  destroy(): void;
}

const HLS_CONTENT_TYPES = [
  'application/vnd.apple.mpegurl',
  'application/x-mpegURL',
];

export async function mountPlayer(
  container: HTMLElement,
  opts: MountOptions
): Promise<PlayerHandle> {
  container.innerHTML = '';

  const video = document.createElement('video');
  video.className = 'live-stream-player__video';
  video.controls = true;
  video.autoplay = false;
  video.playsInline = true;
  if (opts.poster) video.poster = opts.poster;
  container.appendChild(video);

  const isHls = opts.streamUrl.includes('.m3u8');
  const nativeHls = HLS_CONTENT_TYPES.some(t => video.canPlayType(t));

  // Native path (Safari / non-HLS URLs): surface element errors once.
  video.onerror = () => {
    diagLog('system', 'livestream_playback_error', {
      source: 'video',
      code: video.error?.code,
      detail: video.error?.message ?? '',
      url: opts.streamUrl,
    });
    opts.onError?.(video.error?.message ?? 'video error');
  };

  // Safari / iOS: native HLS
  if (!isHls || nativeHls) {
    video.src = opts.streamUrl;
    return {
      destroy() {
        try {
          video.pause();
        } catch {
          /* ignore */
        }
        video.removeAttribute('src');
        video.load();
        container.innerHTML = '';
      },
    };
  }

  // Chromium / Firefox: hls.js
  const { default: Hls } = await import('hls.js');

  // hls.js reports its own errors — the native element handler would
  // double-log MSE internals.
  video.onerror = null;

  if (!Hls.isSupported()) {
    // Last resort: try native src anyway
    video.src = opts.streamUrl;
    return {
      destroy() {
        try {
          video.pause();
        } catch {
          /* ignore */
        }
        video.removeAttribute('src');
        video.load();
        container.innerHTML = '';
      },
    };
  }

  const hls = new Hls({
    enableWorker: true,
    lowLatencyMode: true,
  });
  let recovered = false;
  hls.on(Hls.Events.ERROR, (_evt, data) => {
    if (!data.fatal) return;
    // One-shot standard recovery: network glitches resume loading,
    // media errors get a codec reset. A second fatal = the URL itself
    // is dead (expired signed URL most likely) → hand to the caller.
    if (!recovered) {
      recovered = true;
      if (data.type === Hls.ErrorTypes.NETWORK_ERROR) hls.startLoad();
      else if (data.type === Hls.ErrorTypes.MEDIA_ERROR)
        hls.recoverMediaError();
      else {
        diagLog('system', 'livestream_playback_error', {
          source: 'hls',
          detail: data.details,
          url: opts.streamUrl,
        });
        opts.onError?.(data.details);
      }
      return;
    }
    diagLog('system', 'livestream_playback_error', {
      source: 'hls',
      detail: data.details,
      url: opts.streamUrl,
      recovered: true,
    });
    opts.onError?.(data.details);
  });
  hls.loadSource(opts.streamUrl);
  hls.attachMedia(video);

  return {
    destroy() {
      try {
        hls.destroy();
      } catch {
        /* ignore */
      }
      try {
        video.pause();
      } catch {
        /* ignore */
      }
      video.removeAttribute('src');
      video.load();
      container.innerHTML = '';
    },
  };
}
