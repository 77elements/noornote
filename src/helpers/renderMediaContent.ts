/**
 * Render media content (images, videos) to HTML
 * Single purpose: MediaContent[] → HTML string
 *
 * @param media - Array of MediaContent objects
 * @returns HTML string with rendered media elements
 *
 * @example
 * renderMediaContent([{ type: 'image', url: 'https://example.com/img.jpg' }])
 * // => '<div class="note-media"><img src="..." class="note-image" loading="lazy"></div>'
 */

import { escapeHtmlAttr, escapeHtml, safeHttpUrl } from './escapeHtml';
import { delegateToFocusUi } from './focusUiNavigation';
import {
  lightboxImageHtml,
  lightboxContainerDataUrlsAttr,
} from './lightboxImages';
import { isDataSaverEnabled } from '../services/DataSaverService';
import { TypedEventBus } from '../core/TypedEventBus';
import { Tooltip } from '../components/ui/Tooltip';
import { UserProfileService } from '../services/UserProfileService';
import { Router } from '../services/Router';
import { extractEpubFileName, isEpubReaderSupported } from './epubDetection';
import { parseBlossomUri, type BlossomUriInfo } from './blossomUri';
import { BlossomResolver } from '../services/BlossomResolver';

/**
 * Render a tap-to-load placeholder (Data Saver mode).
 * On tap, replaced by actual media element via initMediaPlaceholderHandler().
 */
function renderPlaceholder(
  type: string,
  url: string,
  index: number,
  alt?: string,
  poster?: string
): string {
  const icon = type === 'video' ? '▶' : type === 'audio' ? '♪' : '🖼';
  const label =
    type === 'video'
      ? _('Tap to load video')
      : type === 'audio'
        ? _('Tap to load audio')
        : _('Tap to load image');
  return `<div class="media-placeholder media-placeholder--${type}" data-src="${escapeHtmlAttr(url)}" data-type="${type}" data-index="${index}"${poster ? ` data-poster="${escapeHtmlAttr(poster)}"` : ''}${alt ? ` data-alt="${escapeHtmlAttr(alt)}"` : ''}><span class="media-placeholder__icon">${icon}</span><span class="media-placeholder__label">${label}</span></div>`;
}

/**
 * Render a video as a lightweight wrapper instead of a live <video> element.
 *
 * A real <video> element (even preload="none") instantiates a WebMediaPlayer in
 * the renderer (~2MB native each). In an unbounded feed every video note kept one
 * mounted, so dozens of off-screen videos piled up media/gpu memory. Instead we emit
 * a placeholder wrapper that reserves the video's height and shows the imeta poster
 * (when present); the global observer (getWrapObserver) mounts a real <video> only
 * while the wrapper is near the viewport and unmounts it again once it scrolls far
 * away, so media memory is bound to what's actually on screen. Height is reserved via
 * aspect-ratio so swapping the inner element never shifts the scroll anchor.
 */
function renderVideo(item: MediaContent, index: number): string {
  const src = escapeHtmlAttr(item.url);
  const poster = item.thumbnail ? escapeHtmlAttr(item.thumbnail) : '';
  const dim = item.dimensions;
  const hasDim = !!(dim && dim.width && dim.height);
  const styleAttr = hasDim
    ? ` style="aspect-ratio:${dim!.width}/${dim!.height}"`
    : '';
  const dimAttr = hasDim ? ` data-dim="${dim!.width}x${dim!.height}"` : '';
  const posterData = poster ? ` data-poster="${poster}"` : '';
  const posterImg = poster
    ? `<img class="note-video-wrap__poster" src="${poster}" alt="" loading="lazy">`
    : '';
  return `<div class="note-video-wrap" data-ds-media="1" data-video-src="${src}" data-index="${index}"${posterData}${dimAttr}${styleAttr}>${posterImg}<span class="note-video-wrap__play" aria-hidden="true">▶</span></div>`;
}

// Re-export canonical MediaContent definition (single source of truth in NoteTypes.ts)
export type { MediaContent } from '../components/ui/types/NoteTypes';
import type { MediaContent } from '../components/ui/types/NoteTypes';
import { hexToNpub } from './nip19';
import { npubToUsername } from './npubToUsername';
import { _ } from '../i18n';

/**
 * Extract YouTube video ID from URL
 */
function getYouTubeVideoId(url: string): string | null {
  const patterns = [
    /(?:youtube\.com\/watch\?v=|youtu\.be\/|youtube\.com\/embed\/)([^&\n?#]+)/,
    /youtube\.com\/watch\?.*v=([^&\n?#]+)/,
    /youtube\.com\/shorts\/([^&\n?#]+)/,
    /youtube\.com\/live\/([^&\n?#]+)/,
  ];
  for (const pattern of patterns) {
    const match = url.match(pattern);
    if (match && match[1]) return match[1].trim();
  }
  return null;
}

/**
 * Render an EPUB book card: file name + read affordance, with a download
 * button below. The card navigates to the reader route when clicked (only
 * when the runtime supports the reader engine — see isEpubReaderSupported).
 * The EPUB URL stays a normal link in the note text.
 */
function renderEpubCard(item: MediaContent): string {
  const fileName = extractEpubFileName(item.url);
  const canRead = isEpubReaderSupported();
  const safeUrl = safeHttpUrl(item.url);
  const downloadHref = safeUrl ? escapeHtmlAttr(safeUrl) : '';
  const download = safeUrl
    ? `<a href="${downloadHref}" target="_blank" rel="noopener noreferrer" class="btn-v2 btn-v2--outline epub-book-card__download">${_('Download Epub File')}</a>`
    : `<span class="btn-v2 btn-v2--outline btn-v2--locked epub-book-card__download">${_('Download Epub File')}</span>`;
  return `<div class="epub-book-card${canRead ? ' epub-book-card--readable' : ''}" data-epub-url="${escapeHtmlAttr(item.url)}"${item.hash ? ` data-epub-hash="${escapeHtmlAttr(item.hash)}"` : ''}${canRead ? ` role="button" tabindex="0" aria-label="${_('Read this book')}"` : ''}><span class="epub-book-card__icon" aria-hidden="true"><svg width="18" height="18"><use href="#icon-book-open"/></svg></span><span class="epub-book-card__info"><span class="epub-book-card__title">${escapeHtml(fileName)}</span><span class="epub-book-card__meta">${canRead ? _('Click to read · EPUB') : 'EPUB'}</span></span></div>${download}`;
}

/**
 * Render single media item inline (without grid wrapper)
 * Used for inline media placement where placeholders are
 */
export function renderSingleMedia(
  item: MediaContent,
  index: number,
  isNSFW = false
): string {
  if (item.blossom) return renderBlossomPlaceholder(item, index, isNSFW);

  if (item.type === 'epub') return renderEpubCard(item);

  if (isDataSaverEnabled())
    return renderPlaceholder(
      item.type,
      item.url,
      index,
      item.alt,
      item.thumbnail
    );

  switch (item.type) {
    case 'image':
      return lightboxImageHtml(item.url, index, {
        ...(item.alt ? { alt: item.alt } : {}),
        extraAttrs: ' data-ds-media="1"',
        ...(isNSFW ? { extraClasses: ['note-image--nsfw-blur'] } : {}),
      });
    case 'video': {
      // Check if YouTube
      const videoId = getYouTubeVideoId(item.url);
      if (videoId) {
        const safeId = escapeHtmlAttr(videoId);
        return `<div class="youtube-embed-wrapper" data-ds-media="1"><div class="youtube-embed"><iframe src="https://www.youtube.com/embed/${safeId}" title="${_('YouTube video player')}" frameborder="0" allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share" allowfullscreen></iframe></div><a href="https://www.youtube.com/watch?v=${safeId}" class="youtube-external-link">${_('Watch on YouTube')}</a></div>`;
      }
      return renderVideo(item, index);
    }
    case 'audio':
      return `<audio src="${escapeHtmlAttr(item.url)}" controls preload="metadata" class="note-audio" data-ds-media="1"></audio>`;
    default:
      return '';
  }
}

export interface RenderMediaOptions {
  media: MediaContent[];
  isNSFW?: boolean;
  eventId?: string;
  authorPubkey?: string;
}

/**
 * NIP-68 image tagging: render a single-line tagline under an image with the
 * comma-separated usernames of all tagged pubkeys. Returns empty string when
 * the media has no tagged pubkeys.
 *
 * Uses `npubToUsername` (simple mode) for synchronous rendering from cache;
 * misses trigger a fire-and-forget profile fetch so the next render is fresh.
 *
 * Hex pubkeys are mirrored into `data-tagged-pubkeys` so
 * `initImageTaglineTooltips()` can re-resolve usernames asynchronously
 * when profiles arrive (same pattern as ContentProcessor's mention patcher).
 *
 * `data-full-list` + `tabindex` + `role=button` drive the shared Tooltip
 * popup that shows the complete, non-truncated user list.
 */
function renderImageTagline(item: MediaContent): string {
  if (!item.taggedPubkeys || item.taggedPubkeys.length === 0) return '';

  const names: string[] = [];
  for (const hex of item.taggedPubkeys) {
    const npub = hexToNpub(hex);
    if (!npub) continue;
    names.push(npubToUsername(npub));
  }
  if (names.length === 0) return '';

  const visible = names.join(', ');
  const escapedFull = escapeHtmlAttr(visible);
  const pubkeysAttr = escapeHtmlAttr(item.taggedPubkeys.join(','));
  return `<div class="note-media__tagline" data-full-list="${escapedFull}" data-tagged-pubkeys="${pubkeysAttr}" tabindex="0" role="button" aria-label="${_('Tagged users:')} ${escapedFull}">${escapeHtml(visible)}</div>`;
}

/**
 * Wrap a single image element in a `.note-media__cell` together with its
 * tagline (if any). Returns either the wrapped cell or, when no tagline is
 * needed, the raw image HTML unchanged (zero-regression path for untagged
 * notes — the existing grid CSS keeps working because raw `<img>`/`<picture>`
 * elements remain direct grid children).
 */
function wrapImageCell(imageHtml: string, item: MediaContent): string {
  const tagline = renderImageTagline(item);
  if (!tagline) return imageHtml;
  return `<div class="note-media__cell">${imageHtml}${tagline}</div>`;
}

export function renderMediaContent(
  media: MediaContent[] | RenderMediaOptions
): string {
  // Support both old signature (array) and new signature (options object)
  const mediaArray = Array.isArray(media) ? media : media.media;
  const isNSFW = Array.isArray(media) ? false : media.isNSFW || false;
  const eventId = Array.isArray(media) ? undefined : media.eventId;
  const authorPubkey = Array.isArray(media) ? undefined : media.authorPubkey;

  if (mediaArray.length === 0) return '';

  const dataSaver = isDataSaverEnabled();

  const mediaHtml = mediaArray
    .map((item, index) => {
      // BUD-10 blossom URIs always render as resolution placeholders — the
      // URI itself is not fetchable by <img>/<video>.
      if (item.blossom) return renderBlossomPlaceholder(item, index, isNSFW);

      // EPUB cards are lightweight (no fetch) — render them in Data Saver too
      if (dataSaver && item.type !== 'epub')
        return renderPlaceholder(
          item.type,
          item.url,
          index,
          item.alt,
          item.thumbnail
        );

      switch (item.type) {
        case 'image': {
          const img = lightboxImageHtml(item.url, index, {
            ...(item.alt ? { alt: item.alt } : {}),
            extraAttrs: ' data-ds-media="1"',
          });
          return wrapImageCell(img, item);
        }
        case 'video': {
          const ytId = getYouTubeVideoId(item.url);
          if (ytId) {
            const safeId = escapeHtmlAttr(ytId);
            return `<div class="youtube-embed-wrapper" data-ds-media="1"><div class="youtube-embed"><iframe src="https://www.youtube.com/embed/${safeId}" title="${_('YouTube video player')}" frameborder="0" allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share" allowfullscreen></iframe></div><a href="https://www.youtube.com/watch?v=${safeId}" class="youtube-external-link">${_('Watch on YouTube')}</a></div>`;
          }
          return renderVideo(item, index);
        }
        case 'audio':
          return `<audio src="${escapeHtmlAttr(item.url)}" controls preload="metadata" class="note-audio" data-ds-media="1"></audio>`;
        case 'epub':
          return renderEpubCard(item);
        default:
          return '';
      }
    })
    .join('');

  // Determine grid modifier based on number of images
  const imageCount = mediaArray.filter(m => m.type === 'image').length;
  let gridModifier = '';
  if (imageCount === 2) {
    gridModifier = ' note-media--grid-2';
  } else if (imageCount === 3) {
    gridModifier = ' note-media--grid-3';
  } else if (imageCount === 4) {
    gridModifier = ' note-media--grid-2x2';
  } else if (imageCount >= 5) {
    gridModifier = ' note-media--grid-3-cols';
  }

  const wrapper = isNSFW
    ? `note-media nsfw-media${gridModifier}`
    : `note-media${gridModifier}`;
  const imageUrls = mediaArray.filter(m => m.type === 'image').map(m => m.url);

  // Build data attributes for ImageViewer context
  let dataAttr =
    imageUrls.length > 0 ? ` ${lightboxContainerDataUrlsAttr(imageUrls)}` : '';
  if (eventId) dataAttr += ` data-event-id="${escapeHtmlAttr(eventId)}"`;
  if (authorPubkey)
    dataAttr += ` data-author-pubkey="${escapeHtmlAttr(authorPubkey)}"`;
  if (isNSFW) dataAttr += ` data-is-nsfw="true"`;

  return `<div class="${wrapper}"${dataAttr}>${mediaHtml}</div>`;
}

/**
 * Lazily generate a raw <video>'s thumbnail by loading metadata + seeking to 0.5s.
 * Used ONLY for legacy raw <video> elements that are not wrapped in .note-video-wrap
 * (e.g. ProfileVideosCarousel). Called when the video nears the viewport.
 */
function initVideoThumb(el: HTMLVideoElement): void {
  if (el.dataset.thumbInit) return;
  el.dataset.thumbInit = '1';
  el.addEventListener(
    'loadedmetadata',
    () => {
      el.currentTime = 0.5;
    },
    { once: true }
  );
  // With preload="none", we must trigger load manually
  if (el.preload === 'none' || el.readyState === 0) {
    el.preload = 'metadata';
    el.load();
  } else if (el.readyState >= 1) {
    el.currentTime = 0.5;
  }
}

// Legacy raw-<video> thumbnail loader: load a video's metadata/thumbnail only once it
// nears the viewport, so off-screen carousel videos stay undecoded.
let thumbVisibilityObserver: IntersectionObserver | null = null;

function getThumbVisibilityObserver(): IntersectionObserver {
  if (!thumbVisibilityObserver) {
    thumbVisibilityObserver = new IntersectionObserver(
      entries => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const video = entry.target as HTMLVideoElement;
          thumbVisibilityObserver!.unobserve(video); // generate the thumbnail once
          initVideoThumb(video);
        }
      },
      { rootMargin: '300px' }
    );
  }
  return thumbVisibilityObserver;
}

// Mount a real <video> inside a .note-video-wrap, only while it is near the viewport.
function mountVideo(wrap: HTMLElement): void {
  if (wrap.querySelector('video')) return;
  const src = wrap.dataset.videoSrc;
  if (!src) return;
  const poster = wrap.dataset.poster;
  const video = document.createElement('video');
  video.src = src;
  video.controls = true;
  video.setAttribute('controlsList', 'nodownload');
  video.playsInline = true;
  video.preload = 'metadata';
  video.className = 'note-video';
  if (poster) video.poster = poster;
  video.addEventListener(
    'loadedmetadata',
    () => {
      // Lock the wrapper's aspect-ratio from the real dimensions if we did not know
      // them upfront, so a later unmount/remount never changes the height.
      if (!wrap.dataset.dim && video.videoWidth > 0 && video.videoHeight > 0) {
        wrap.style.aspectRatio = `${video.videoWidth}/${video.videoHeight}`;
        wrap.dataset.dim = `${video.videoWidth}x${video.videoHeight}`;
      }
      // No imeta poster → seek slightly in to surface a non-black thumbnail frame.
      if (!poster) {
        try {
          video.currentTime = 0.5;
        } catch {
          /* seeking unsupported */
        }
      }
    },
    { once: true }
  );
  wrap.appendChild(video);
  wrap.classList.add('note-video-wrap--active');
}

// Remove the <video> again once the wrapper scrolls far off-screen, freeing its
// WebMediaPlayer. A currently-playing video is left mounted so playback is not cut.
function unmountVideo(wrap: HTMLElement): void {
  const video = wrap.querySelector('video') as HTMLVideoElement | null;
  if (!video) return;
  if (!video.paused) return;
  try {
    video.pause();
  } catch {
    /* ignore */
  }
  video.removeAttribute('src');
  try {
    video.load();
  } catch {
    /* ignore */
  }
  video.remove();
  wrap.classList.remove('note-video-wrap--active');
}

let wrapObserver: IntersectionObserver | null = null;

function getWrapObserver(): IntersectionObserver {
  if (!wrapObserver) {
    wrapObserver = new IntersectionObserver(
      entries => {
        for (const entry of entries) {
          const wrap = entry.target as HTMLElement;
          if (entry.isIntersecting) mountVideo(wrap);
          else unmountVideo(wrap);
        }
      },
      { rootMargin: '300px' }
    );
  }
  return wrapObserver;
}

/**
 * Watch the DOM for inserted media and wire up viewport-driven video handling:
 * - `.note-video-wrap` (timeline/notes) → mount a real <video> only while on screen,
 *   unmount it again when it scrolls far away (bounds media memory to what's visible).
 * - raw `<video>` not inside a wrapper (e.g. ProfileVideosCarousel) → legacy seek-to-
 *   thumbnail when near the viewport.
 * Call once at app startup.
 */
export function startVideoThumbnailObserver(): void {
  const register = (root: HTMLElement) => {
    const wraps = (
      root.classList?.contains('note-video-wrap')
        ? [root]
        : Array.from(root.querySelectorAll('.note-video-wrap'))
    ) as HTMLElement[];
    for (const wrap of wraps) {
      if (wrap.dataset.videoObserved) continue;
      wrap.dataset.videoObserved = '1';
      getWrapObserver().observe(wrap);
    }

    const videos = (
      root.tagName === 'VIDEO'
        ? [root]
        : Array.from(root.querySelectorAll('video'))
    ) as HTMLVideoElement[];
    for (const video of videos) {
      if (video.closest('.note-video-wrap')) continue; // managed by the wrap observer
      if (video.dataset.thumbObserved) continue;
      video.dataset.thumbObserved = '1';
      getThumbVisibilityObserver().observe(video);
    }
  };

  const observer = new MutationObserver(mutations => {
    for (const mutation of mutations) {
      for (const node of mutation.addedNodes) {
        if (node instanceof HTMLElement) register(node);
      }
    }
  });
  observer.observe(document.body, { childList: true, subtree: true });
}

/**
 * Build the real media element behind a Data Saver placeholder (shared by
 * the tap-to-load handler and the effective-OFF swap). The element is
 * marked `data-ds-media` — the reverse swap (effective ON) selects exactly
 * these elements to rebuild placeholders from, so a flip ends in the same
 * DOM a reload at the new state would render.
 */
function buildMediaElement(
  src: string,
  type: string,
  opts: {
    alt?: string | undefined;
    index?: string | undefined;
    poster?: string | undefined;
  } = {}
): HTMLElement | null {
  if (type === 'image') {
    const img = document.createElement('img');
    img.src = src;
    img.alt = opts.alt || '';
    img.className = 'note-image note-image--clickable';
    img.loading = 'lazy';
    img.dataset.imageIndex = opts.index || '0';
    img.dataset.dsMedia = '1';
    return img;
  }
  if (type === 'video') {
    const video = document.createElement('video');
    video.src = src;
    video.controls = true;
    video.className = 'note-video';
    video.preload = 'metadata';
    if (opts.poster) video.poster = opts.poster;
    video.dataset.dsMedia = '1';
    return video;
  }
  if (type === 'audio') {
    const audio = document.createElement('audio');
    audio.src = src;
    audio.controls = true;
    audio.preload = 'metadata';
    audio.className = 'note-audio';
    audio.dataset.dsMedia = '1';
    return audio;
  }
  return null;
}

/**
 * Global tap-to-load handler for Data Saver placeholders.
 * Runs in the CAPTURE phase and stops the event: the placeholder is a bare
 * div, so the click would otherwise bubble into the note-card navigation
 * (NoteStructureBuilder) and re-open the SNV — which re-renders the note and
 * erases the swap ("tap → flicker → placeholder again"). Same contract as the
 * blossom handler below.
 * Call once at app startup.
 */
export function initMediaPlaceholderHandler(): void {
  document.body.addEventListener(
    'click',
    e => {
      const placeholder = (e.target as HTMLElement).closest(
        '.media-placeholder'
      ) as HTMLElement;
      if (!placeholder) return;
      e.preventDefault();
      e.stopPropagation();

      const src = placeholder.dataset.src;
      const type = placeholder.dataset.type;
      if (!src || !type) return;

      const el = buildMediaElement(src, type, {
        alt: placeholder.dataset.alt,
        index: placeholder.dataset.index,
        poster: placeholder.dataset.poster,
      });
      if (!el) return;
      placeholder.replaceWith(el);
    },
    true
  );
}

/**
 * Rebuild a tap-to-load placeholder from a mounted media element — the
 * reload-with-Data-Saver-ON shape of the same media item.
 */
function buildPlaceholderFrom(
  type: string,
  url: string,
  index: string,
  alt?: string,
  poster?: string
): HTMLElement | null {
  if (!url) return null;
  const parse = document.createElement('div');
  parse.innerHTML = renderPlaceholder(
    type,
    url,
    Number(index) || 0,
    alt,
    poster
  );
  return (parse.firstElementChild as HTMLElement) ?? null;
}

/**
 * Effective ON: every data-saver-gated media element goes back to its
 * tap-to-load placeholder — the DOM a reload in this state would render.
 * Keyed to the `data-ds-media` marker (render templates + swapped-in
 * elements), never to broad media classes: non-gated images (listing cards,
 * article bodies, avatars) must survive the flip untouched.
 */
function swapLoadedMediaToPlaceholders(): void {
  document.querySelectorAll('[data-ds-media]').forEach(node => {
    const el = node as HTMLElement;
    let placeholder: HTMLElement | null = null;
    if (el instanceof HTMLImageElement) {
      placeholder = buildPlaceholderFrom(
        'image',
        el.getAttribute('src') || '',
        el.dataset.imageIndex || '0',
        el.getAttribute('alt') || undefined
      );
    } else if (el.classList.contains('note-video-wrap')) {
      placeholder = buildPlaceholderFrom(
        'video',
        el.dataset.videoSrc || '',
        el.dataset.index || '0',
        undefined,
        el.dataset.poster
      );
    } else if (el.classList.contains('youtube-embed-wrapper')) {
      const watch = el.querySelector(
        '.youtube-external-link'
      ) as HTMLAnchorElement | null;
      placeholder = watch
        ? buildPlaceholderFrom('video', watch.getAttribute('href') || '', '0')
        : null;
    } else if (el instanceof HTMLVideoElement) {
      placeholder = buildPlaceholderFrom(
        'video',
        el.getAttribute('src') || '',
        '0',
        undefined,
        el.getAttribute('poster') || undefined
      );
    } else if (el instanceof HTMLAudioElement) {
      placeholder = buildPlaceholderFrom(
        'audio',
        el.getAttribute('src') || '',
        '0'
      );
    }
    if (!placeholder) return;
    // Tagged images sit in a .note-media__cell together with their tagline —
    // the reload-at-ON shape renders the bare placeholder without the cell.
    const cell = el.parentElement?.classList.contains('note-media__cell')
      ? el.parentElement
      : null;
    (cell ?? el).replaceWith(placeholder);
  });
}

/**
 * Effective OFF: every remaining tap-to-load placeholder mounts its media
 * (the v1 switch's inline swap, centralized — blossom placeholders carry no
 * data-src and keep their own resolution flow).
 */
function swapPlaceholdersToLoadedMedia(): void {
  document.querySelectorAll('.media-placeholder[data-src]').forEach(node => {
    const ph = node as HTMLElement;
    const src = ph.dataset.src;
    const type = ph.dataset.type;
    if (!src || !type) return;
    const el = buildMediaElement(src, type, {
      alt: ph.dataset.alt,
      index: ph.dataset.index,
      poster: ph.dataset.poster,
    });
    if (!el) return;
    ph.replaceWith(el);
  });
}

/**
 * Apply the effective Data Saver state to all mounted media — the DOM half
 * of a state flip (switch toggle or tier crossing): ON tears loaded media
 * back down to placeholders, OFF mounts everything waiting behind them.
 */
export function applyDataSaverMediaState(): void {
  if (isDataSaverEnabled()) swapLoadedMediaToPlaceholders();
  else swapPlaceholdersToLoadedMedia();
}

/**
 * Listen for Data Saver flips and re-apply the media state. Call once at
 * app startup — the tier watcher in DataSaverService re-emits the same
 * event on breakpoint crossings, so toggle and tier share this path.
 */
export function initDataSaverMediaSync(): void {
  TypedEventBus.getInstance().on('data-saver:changed', () =>
    applyDataSaverMediaState()
  );
}

/**
 * Render a BUD-10 blossom URI as a resolution placeholder. The URI itself is
 * not fetchable by <img>/<video> — BlossomResolver turns it into a concrete
 * server URL (xs hints → author kind:10063 lists → own server), then
 * `mountBlossomMedia()` swaps this placeholder for the real element.
 *
 * The placeholder reuses the `.media-placeholder` look; `data-blossom-uri`
 * routes handling to initBlossomMediaHandler (initMediaPlaceholderHandler
 * bails on the missing data-src).
 */
function renderBlossomPlaceholder(
  item: MediaContent,
  index: number,
  isNSFW = false
): string {
  const typeHint = item.type === 'epub' ? 'image' : item.type;
  const label = isDataSaverEnabled()
    ? _('Tap to load media')
    : _('Loading media...');
  return `<div class="media-placeholder media-placeholder--blossom blossom-media" data-blossom-uri="${escapeHtmlAttr(item.url)}" data-type="${typeHint}" data-index="${index}"${isNSFW ? ' data-nsfw="true"' : ''}><span class="media-placeholder__icon" aria-hidden="true">🖼</span><span class="media-placeholder__label">${escapeHtml(label)}</span></div>`;
}

/**
 * Global handler for BUD-10 blossom media placeholders.
 * - Data Saver OFF: resolve when the placeholder nears the viewport.
 * - Data Saver ON: resolve on tap (delegated click, capture phase — same
 *   contract as initMediaPlaceholderHandler).
 * Resolution failures leave a calm "unavailable" label instead of a broken
 * image. Call once at app startup.
 */
export function initBlossomMediaHandler(): void {
  let observer: IntersectionObserver | null = null;

  const resolveAndMount = (placeholder: HTMLElement): void => {
    if (placeholder.dataset.blossomState) return;
    placeholder.dataset.blossomState = 'resolving';
    void mountBlossomMedia(placeholder);
  };

  observer = new IntersectionObserver(
    entries => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const el = entry.target as HTMLElement;
        observer!.unobserve(el);
        if (isDataSaverEnabled()) continue; // tap-to-load covers this
        resolveAndMount(el);
      }
    },
    { rootMargin: '300px' }
  );

  const register = (root: HTMLElement): void => {
    const placeholders = (
      root.classList?.contains('blossom-media')
        ? [root]
        : Array.from(root.querySelectorAll('.blossom-media'))
    ) as HTMLElement[];
    for (const el of placeholders) {
      if (el.dataset.blossomObserved) continue;
      el.dataset.blossomObserved = '1';
      if (isDataSaverEnabled()) continue;
      observer!.observe(el);
    }
  };
  register(document.body);

  // Feed re-renders insert new placeholders constantly.
  new MutationObserver(mutations => {
    for (const mutation of mutations) {
      for (const node of mutation.addedNodes) {
        if (node instanceof HTMLElement) register(node);
      }
    }
  }).observe(document.body, { childList: true, subtree: true });

  // Data Saver tap-to-load (capture phase, before note-card navigation).
  document.body.addEventListener(
    'click',
    e => {
      const placeholder = (e.target as HTMLElement).closest(
        '.blossom-media'
      ) as HTMLElement | null;
      if (!placeholder) return;
      e.preventDefault();
      e.stopPropagation();
      resolveAndMount(placeholder);
    },
    true
  );

  // A flip to effective OFF must adopt placeholders that registered while
  // ON: they are marked blossomObserved but were never handed to the
  // observer (tap-to-load covered them there) — without this they would sit
  // unresolved forever after a tier crossing / switch flip.
  TypedEventBus.getInstance().on('data-saver:changed', ({ enabled }) => {
    if (enabled) return;
    document.querySelectorAll('.blossom-media').forEach(node => {
      const el = node as HTMLElement;
      if (el.dataset.blossomState) return;
      el.dataset.blossomObserved = '1';
      observer!.observe(el);
    });
  });
}

/**
 * Resolve one `.blossom-media` placeholder's URI and replace it with the real
 * media element. Never throws — leaves a calm error state on failure.
 */
async function mountBlossomMedia(placeholder: HTMLElement): Promise<void> {
  const uri = placeholder.dataset.blossomUri;
  if (!uri) return;
  const info: BlossomUriInfo | null = parseBlossomUri(uri);
  if (!info) {
    placeholder.dataset.blossomState = 'error';
    return;
  }

  // The surrounding .note-media container may carry the note author — used as
  // an `as` hint when the URI itself has none.
  const authorHint =
    placeholder.closest('.note-media')?.getAttribute('data-author-pubkey') ??
    undefined;

  let resolution = null;
  try {
    resolution = await BlossomResolver.getInstance().resolve(
      info,
      authorHint ? { authorHint } : undefined
    );
  } catch {
    resolution = null;
  }

  // The placeholder may have been torn down (feed re-render) while resolving.
  if (!placeholder.isConnected) return;

  if (!resolution) {
    placeholder.dataset.blossomState = 'error';
    placeholder.querySelector('.media-placeholder__icon')?.remove();
    const label = placeholder.querySelector('.media-placeholder__label');
    if (label) label.textContent = _('Media unavailable');
    return;
  }

  placeholder.dataset.blossomState = 'resolved';
  const index = Number(placeholder.dataset.index ?? '0');

  const type = resolution.type;

  if (type === 'video') {
    const wrap = document.createElement('div');
    wrap.className = 'note-video-wrap';
    wrap.dataset.videoSrc = resolution.contentUrl;
    wrap.dataset.index = String(index);
    wrap.dataset.dsMedia = '1';
    wrap.innerHTML =
      '<span class="note-video-wrap__play" aria-hidden="true">▶</span>';
    placeholder.replaceWith(wrap);
    return;
  }

  if (type === 'audio') {
    const audio = document.createElement('audio');
    audio.src = resolution.contentUrl;
    audio.controls = true;
    audio.preload = 'metadata';
    audio.className = 'note-audio';
    audio.dataset.dsMedia = '1';
    placeholder.replaceWith(audio);
    return;
  }

  if (type === 'epub') {
    // Reuse the standard EPUB card, pointed at the resolved https URL so the
    // reader (and the download button) fetch a fetchable address. The blob
    // hash doubles as a stable reading-progress key.
    placeholder.replaceWith(
      renderEpubCard({
        type: 'epub',
        url: resolution.contentUrl,
        hash: info.hash,
      })
    );
    return;
  }

  // Image: hash-verified object URL — wire it into the lightbox gallery data.
  const img = document.createElement('img');
  img.src = resolution.contentUrl;
  img.alt = '';
  img.loading = 'lazy';
  img.className = 'note-image note-image--clickable';
  img.dataset.dsMedia = '1';
  if (placeholder.dataset.nsfw === 'true') {
    img.classList.add('note-image--nsfw-blur');
  }
  img.dataset.imageIndex = String(index);
  const container = placeholder.closest('.note-media');
  if (container) {
    const attr = container.getAttribute('data-image-urls');
    if (attr) {
      try {
        const urls = JSON.parse(decodeURIComponent(attr)) as string[];
        urls[index] = resolution.contentUrl;
        container.setAttribute(
          'data-image-urls',
          encodeURIComponent(JSON.stringify(urls))
        );
      } catch {
        /* gallery attr stays stale — image still displays */
      }
    }
  }
  placeholder.replaceWith(img);
}

/**
 * Global click handler for EPUB book cards.
 * Uses capture phase to fire BEFORE note-card click handlers (prevents SNV
 * navigation — same pattern as initMediaPlaceholderHandler). Navigates to the
 * reader route. Only cards on reader-capable runtimes carry
 * `.epub-book-card--readable`.
 * Call once at app startup.
 */
export function initEpubCardHandler(): void {
  document.body.addEventListener(
    'click',
    e => {
      const card = (e.target as HTMLElement).closest(
        '.epub-book-card--readable'
      ) as HTMLElement | null;
      if (!card) return;
      if ((e.target as HTMLElement).closest('a')) return;
      const url = card.dataset.epubUrl;
      if (!url) return;
      e.preventDefault();
      e.stopPropagation();
      // v2: the reader renders detached in the focused column
      // (epub-reader.md); classic Router navigation stays as the
      // fallback (seam not mounted).
      if (delegateToFocusUi('epub-reader', url)) return;
      Router.getInstance().navigate(`/reader/${encodeURIComponent(url)}`);
    },
    true
  );
}

/**
 * Replace media placeholders in HTML with actual media elements
 * Placeholders format: __MEDIA_0__, __MEDIA_1__, etc.
 *
 * Smart grouping: Consecutive image placeholders are rendered as grid
 */
export function replaceMediaPlaceholders(
  html: string,
  media: MediaContent[],
  isNSFW = false,
  eventId?: string,
  authorPubkey?: string
): string {
  let result = html;

  // Collect all image URLs for data attribute (for ImageViewer gallery)
  const imageUrls = media.filter(m => m.type === 'image').map(m => m.url);
  let dataAttr =
    imageUrls.length > 0 ? ` ${lightboxContainerDataUrlsAttr(imageUrls)}` : '';
  if (eventId) dataAttr += ` data-event-id="${escapeHtmlAttr(eventId)}"`;
  if (authorPubkey)
    dataAttr += ` data-author-pubkey="${escapeHtmlAttr(authorPubkey)}"`;
  if (isNSFW) dataAttr += ` data-is-nsfw="true"`;

  // Find groups of consecutive media placeholders
  const placeholderPattern = /__MEDIA_(\d+)__/g;
  const matches = [...html.matchAll(placeholderPattern)];

  if (matches.length === 0) return result;

  // Group consecutive placeholders
  const groups: number[][] = [];
  let currentGroup: number[] = [];
  let lastMatchEnd = 0;

  matches.forEach((match, _idx) => {
    const index = parseInt(match[1] ?? '0');
    const matchStart = match.index ?? 0;
    const matchEnd = matchStart + match[0].length;

    // Check if this placeholder is consecutive (only whitespace/newlines/br tags between)
    const textBetween = html.slice(lastMatchEnd, matchStart);
    // Remove <br> tags and check if anything meaningful remains
    const textWithoutBr = textBetween.replace(/<br\s*\/?>/gi, '');
    const hasTextBetween = textWithoutBr.trim().length > 0;

    if (currentGroup.length === 0 || !hasTextBetween) {
      // First placeholder or consecutive (no text between)
      currentGroup.push(index);
    } else {
      // Non-consecutive - save current group and start new one
      if (currentGroup.length > 0) {
        groups.push([...currentGroup]);
      }
      currentGroup = [index];
    }

    lastMatchEnd = matchEnd;
  });

  if (currentGroup.length > 0) {
    groups.push(currentGroup);
  }

  // Replace groups
  groups.forEach(group => {
    if (group.length === 1) {
      // Single media - render inline
      const index = group[0]!;
      const mediaItem = media[index];
      if (!mediaItem) return;
      const placeholder = `__MEDIA_${index}__`;
      const rawMedia = renderSingleMedia(mediaItem, index, isNSFW);
      const mediaHtml =
        mediaItem.type === 'image'
          ? wrapImageCell(rawMedia, mediaItem)
          : rawMedia;
      const wrappedMedia = `<div class="note-media"${dataAttr}>${mediaHtml}</div>`;
      result = result.replace(placeholder, wrappedMedia);
    } else {
      // Multiple consecutive media - render as grid
      const groupMedia = group
        .map(i => media[i])
        .filter((m): m is MediaContent => m !== undefined);
      const imageCount = groupMedia.filter(m => m.type === 'image').length;

      // Determine grid modifier
      let gridModifier = '';
      if (imageCount === 2) {
        gridModifier = ' note-media--grid-2';
      } else if (imageCount === 3) {
        gridModifier = ' note-media--grid-3';
      } else if (imageCount === 4) {
        gridModifier = ' note-media--grid-2x2';
      } else if (imageCount >= 5) {
        gridModifier = ' note-media--grid-3-cols';
      }

      const mediaHtml = groupMedia
        .map((item, idx) => {
          const raw = renderSingleMedia(item, group[idx] ?? idx, isNSFW);
          return item.type === 'image' ? wrapImageCell(raw, item) : raw;
        })
        .join('');

      const wrapper = isNSFW
        ? `note-media nsfw-media${gridModifier}`
        : `note-media${gridModifier}`;
      const gridHtml = `<div class="${wrapper}"${dataAttr}>${mediaHtml}</div>`;

      // Build regex to match all placeholders in this group with <br> tags between them
      // e.g. __MEDIA_0__<br>__MEDIA_1__<br>__MEDIA_2__
      const placeholderRegexParts = group.map(index => `__MEDIA_${index}__`);
      const groupPattern = placeholderRegexParts.join('(?:<br\\s*/?>|\\s)*');
      const groupRegex = new RegExp(groupPattern, 'g');

      result = result.replace(groupRegex, gridHtml);
    }
  });

  // Collapse consecutive <br> tags immediately before a media block to a single <br>
  result = result.replace(
    /(?:<br\s*\/?>\s*){2,}(<div class="note-media)/gi,
    '<br>$1'
  );

  return result;
}

/**
 * Lazily attach the shared Tooltip popup to NIP-68 image-taglines on first
 * hover. Notes are rendered + torn down constantly in the feed, so per-
 * element wiring at render time would leak. This delegated handler attaches
 * at most once per tagline element (tracked via `data-tagline-tooltip`),
 * reads the full user list from `data-full-list`, and lets Tooltip own the
 * show/hide on hover/focus.
 *
 * Click also toggles focus so touch devices (no real hover) can surface the
 * full list.
 *
 * Also subscribes to UserProfileService profile updates so the tagline's
 * visible text (and `data-full-list`) get re-resolved when profiles arrive
 * asynchronously — `npubToUsername` is sync-from-cache and falls back to the
 * raw npub when the profile is cold. Without this, taglines would forever
 * show npubs for users not yet cached at first render.
 *
 * Call once at app startup.
 */
export function initImageTaglineTooltips(): void {
  const profileService = UserProfileService.getInstance();

  /** Re-resolve a single tagline's visible text + full-list from cache. */
  const reRenderTagline = (tagline: HTMLElement): void => {
    const pubkeysCsv = tagline.dataset.taggedPubkeys;
    if (!pubkeysCsv) return;
    const pubkeys = pubkeysCsv.split(',').filter(Boolean);
    const npubs = pubkeys.map(hexToNpub).filter(Boolean) as string[];
    if (npubs.length === 0) return;
    const names = npubs.map(npubToUsername);
    const visible = names.join(', ');
    const escapedFull = escapeHtmlAttr(visible);
    // Only mutate if anything actually changed — avoids resetting the DOM
    // (and the Tooltip's position) on every unrelated profile update.
    if (tagline.textContent !== visible) {
      tagline.textContent = visible;
      tagline.setAttribute('data-full-list', escapedFull);
      tagline.setAttribute('aria-label', `Tagged users: ${visible}`);
    }
  };

  /** Re-resolve every tagline that references the given pubkey. */
  const refreshTaglinesForPubkey = (pubkey: string): void => {
    const taglines = document.querySelectorAll<HTMLElement>(
      '.note-media__tagline'
    );
    taglines.forEach(tagline => {
      const pubkeysCsv = tagline.dataset.taggedPubkeys;
      if (!pubkeysCsv) return;
      if (!pubkeysCsv.split(',').includes(pubkey)) return;
      reRenderTagline(tagline);
    });
  };

  const attachIfNeeded = (tagline: HTMLElement): void => {
    if (tagline.dataset.taglineTooltip === '1') return;
    const fullList = tagline.dataset.fullList;
    if (!fullList) return;
    tagline.dataset.taglineTooltip = '1';
    void Tooltip.attach(tagline, fullList, {
      placement: 'bottom',
      align: 'start',
    });
  };

  // Hover (desktop) — fire on first pointer entry.
  document.body.addEventListener('mouseover', e => {
    const tagline = (e.target as HTMLElement).closest(
      '.note-media__tagline'
    ) as HTMLElement | null;
    if (tagline) attachIfNeeded(tagline);
  });

  // Click / tap (mobile + desktop) — focus the tagline so Tooltip's focus
  // handler fires. Without this, touch devices never see the popup since
  // they don't emit a real mouseover.
  document.body.addEventListener('click', e => {
    const tagline = (e.target as HTMLElement).closest(
      '.note-media__tagline'
    ) as HTMLElement | null;
    if (!tagline) return;
    attachIfNeeded(tagline);
    tagline.focus();
  });

  // Subscribe to profile updates — re-resolve taglines when profiles arrive.
  profileService.subscribeToAnyProfileUpdate(pubkey => {
    refreshTaglinesForPubkey(pubkey);
  });

  // Kick off background fetches for pubkeys seen in any tagline currently in
  // the DOM. The subscription above updates them when profiles arrive; this
  // primes the cache so the arrival actually happens.
  const primeFetchesForVisibleTaglines = (): void => {
    const taglines = document.querySelectorAll<HTMLElement>(
      '.note-media__tagline'
    );
    taglines.forEach(tagline => {
      const pubkeysCsv = tagline.dataset.taggedPubkeys;
      if (!pubkeysCsv) return;
      for (const hex of pubkeysCsv.split(',')) {
        if (!hex) continue;
        // Fire-and-forget — actual DOM update happens via subscription.
        profileService.getUserProfile(hex).catch(() => {});
      }
    });
  };
  primeFetchesForVisibleTaglines();

  // Also prime for dynamically-added taglines (feed scroll, new notes).
  // A MutationObserver is cheap insurance for the gap between initial render
  // and the next profile-cache event.
  const observer = new MutationObserver(() => primeFetchesForVisibleTaglines());
  observer.observe(document.body, { childList: true, subtree: true });
}
