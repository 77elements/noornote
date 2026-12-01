/**
 * Shared native audio player for music-ish cards (kind 30003 ZapTrax
 * playlists, kind 36787 tracks, kind 34139 playlists — and future services).
 * One markup + one wiring for all of them: an <audio> element plus track rows
 * (`bookmark-list__*` classes, styled once for the bookmark-list card) where
 * clicking a playable row assigns its URL to the shared player and plays.
 *
 * Rows are pure HTML strings so lazy renderers (playlist → fetch tracks
 * later) can swap placeholder rows after the fact via <template>.
 */

import {
  formatTrackDuration,
  isPlayableUrl,
} from '../../../helpers/parseBookmarkList';
import { escapeHtml, escapeHtmlAttr } from '../../../helpers/escapeHtml';

export interface MusicPlayerRow {
  /** Audio file URL (validated with isPlayableUrl; non-http refs render inert). */
  ref: string;
  title: string;
  /** Optional second label part, joined as "title — artist". */
  artist?: string | undefined;
  /** Length in seconds; formatted via formatTrackDuration. */
  durationSec?: number | undefined;
  /** Index-slot content: "1", "2", … in lists, "▶" on a single-track card. */
  indexLabel: string;
  /**
   * Alternate audio URLs tried in order when the primary ref fails
   * (provider fallback tags, paywall preview mirrors). Empty = primary only.
   */
  fallbackUrls?: string[];
}

/** One track row. Non-playable refs render without the playable affordance. */
export function buildMusicTrackRowHtml(row: MusicPlayerRow): string {
  const playable = isPlayableUrl(row.ref);
  const label = [row.title, row.artist].filter(Boolean).join(' — ');
  const duration =
    row.durationSec && row.durationSec > 0
      ? formatTrackDuration(row.durationSec)
      : '';
  const fallbacks = (row.fallbackUrls ?? []).filter(isPlayableUrl);
  return `
        <li class="bookmark-list__track${playable ? ' bookmark-list__track--playable' : ''}"
            data-ref="${escapeHtmlAttr(row.ref)}"${
              fallbacks.length > 0
                ? ` data-fallbacks="${escapeHtmlAttr(JSON.stringify(fallbacks))}"`
                : ''
            }>
          <span class="bookmark-list__track-index">${escapeHtml(row.indexLabel)}</span>
          <span class="bookmark-list__track-title">${escapeHtml(label || row.ref)}</span>
          ${duration ? `<span class="bookmark-list__track-duration">${escapeHtml(duration)}</span>` : ''}
        </li>`;
}

/** Shared <audio> player + track rows (same shape as the ZapTrax card). */
export function buildMusicPlayerHtml(rows: MusicPlayerRow[]): string {
  const rowHtml = rows.map(row => buildMusicTrackRowHtml(row)).join('');
  return `
      <audio class="bookmark-list__player" controls preload="none"></audio>
      <ol class="bookmark-list__tracks">${rowHtml}</ol>
    `;
}

/**
 * Click a track row → load its URL into the shared player and play. Bound on
 * the row container (event delegation), so lazily added rows work unchanged.
 *
 * When the loaded source fails (paywalled mirror, dead provider host), the
 * player walks the row's `data-fallbacks` list in order; a source change
 * resets the chain.
 *
 * Playback clicks never bubble: the player is embedded in clickable hosts
 * (quote boxes, open-on-click cards) whose handlers navigate to the SNV —
 * that re-render tears the running audio element out of the document
 * ("play() interrupted: media removed") and kills playback.
 */
export function wireMusicPlayer(card: HTMLElement): void {
  const player = card.querySelector<HTMLAudioElement>('.bookmark-list__player');
  if (!player) return;
  player.addEventListener('click', e => e.stopPropagation());

  // Fallback chain state: only advance on an error of the CURRENT candidate
  // (a stale error from a previous attempt must not skip a fresh source).
  let candidates: string[] = [];
  let index = 0;
  player.addEventListener('error', () => {
    const current = candidates[index];
    if (current && player.getAttribute('src') !== current) return;
    if (index >= candidates.length - 1) return;
    index += 1;
    const next = candidates[index];
    if (!next) return;
    player.setAttribute('src', next);
    void player.play().catch(() => {});
  });

  card.querySelector('.bookmark-list__tracks')?.addEventListener('click', e => {
    const row = (e.target as HTMLElement).closest<HTMLElement>(
      '.bookmark-list__track--playable'
    );
    if (!row) return;
    e.stopPropagation();
    const url = row.dataset.ref ?? '';
    if (!isPlayableUrl(url)) return;
    candidates = [url];
    try {
      const stored = row.dataset.fallbacks
        ? (JSON.parse(row.dataset.fallbacks) as string[])
        : [];
      candidates.push(...stored.filter(isPlayableUrl));
    } catch {
      // Corrupt attribute — primary ref alone still plays.
    }
    index = 0;
    if (player.getAttribute('src') !== url) {
      player.setAttribute('src', url);
    }
    void player.play();
  });
}
