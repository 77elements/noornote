// @vitest-environment jsdom
/**
 * Tap-to-load placeholder handler — the capture/stop contract.
 *
 * The placeholder is a bare <div>: without the handler's capture-phase
 * stopPropagation the click bubbles into the note-card navigation
 * (NoteStructureBuilder), which re-opens the SNV — whose re-render erases the
 * just-swapped-in media ("tap → flicker → placeholder again"). Regression for
 * exactly that.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../services/DataSaverService', () => ({
  isDataSaverEnabled: () => false,
}));
vi.mock('../core/TypedEventBus', () => ({
  TypedEventBus: { getInstance: () => ({ on: vi.fn(), emit: vi.fn() }) },
}));
vi.mock('../components/ui/Tooltip', () => ({ Tooltip: class {} }));
vi.mock('../services/UserProfileService', () => ({
  UserProfileService: { getInstance: () => ({}) },
}));
vi.mock('../services/Router', () => ({
  Router: { getInstance: () => ({ navigate: vi.fn() }) },
}));
vi.mock('../services/BlossomResolver', () => ({
  BlossomResolver: { getInstance: () => ({ resolve: vi.fn() }) },
}));
vi.mock('../i18n', () => ({ _: (s: string) => s }));

import { initMediaPlaceholderHandler } from './renderMediaContent';

// One body listener per file — the handler is a global singleton in prod.
initMediaPlaceholderHandler();

/** A placeholder inside a "note card" that navigates on bubbled clicks. */
function mountCard(placeholderHtml: string): {
  card: HTMLElement;
  navigate: ReturnType<typeof vi.fn>;
} {
  const card = document.createElement('div');
  card.innerHTML = placeholderHtml;
  const navigate = vi.fn();
  // Stand-in for the NoteStructureBuilder card navigation (bubble phase).
  card.addEventListener('click', navigate);
  document.body.appendChild(card);
  return { card, navigate };
}

describe('initMediaPlaceholderHandler', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('swaps a video placeholder for the video element without navigating the card', () => {
    const { card, navigate } = mountCard(
      '<div class="media-placeholder" data-src="https://cdn/x.mp4" data-type="video"></div>'
    );
    const placeholder = card.querySelector('.media-placeholder') as HTMLElement;
    placeholder.click();
    const video = card.querySelector('video.note-video') as HTMLVideoElement;
    expect(video).not.toBeNull();
    expect(video.getAttribute('src')).toBe('https://cdn/x.mp4');
    expect(card.querySelector('.media-placeholder')).toBeNull();
    // The click must never double as a note-card navigation — a re-opened
    // SNV re-renders the note and kills the swap.
    expect(navigate).not.toHaveBeenCalled();
  });

  it('swaps an image placeholder for the image element without navigating the card', () => {
    const { card, navigate } = mountCard(
      '<div class="media-placeholder" data-src="https://cdn/x.jpg" data-type="image" data-index="2"></div>'
    );
    (card.querySelector('.media-placeholder') as HTMLElement).click();
    const img = card.querySelector('img.note-image') as HTMLImageElement;
    expect(img).not.toBeNull();
    expect(img.getAttribute('src')).toBe('https://cdn/x.jpg');
    expect(img.dataset.imageIndex).toBe('2');
    expect(navigate).not.toHaveBeenCalled();
  });
});
