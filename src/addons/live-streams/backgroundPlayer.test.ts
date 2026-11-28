// @vitest-environment jsdom
/**
 * Background player reload regression: restore() brings back the pinned
 * stream's METADATA only (no audio element — autoplay policy). The play
 * click is the gesture — resume() must re-attach and play, not bail on
 * the missing element (the widget's play button was silent forever after
 * any reload).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const pinPayload = JSON.stringify({
  naddr: 'naddr1test',
  title: 'Test Stream',
  streaming: 'https://example.com/stream.mp3',
  image: '',
});

const storageGet = vi.fn();

vi.mock('../../services/PerAccountLocalStorage', () => ({
  PerAccountLocalStorage: {
    getInstance: () => ({
      get: storageGet,
      set: vi.fn(),
      remove: vi.fn(),
    }),
  },
  StorageKeys: { LIVE_STREAMS_PINNED: 'live-streams-pinned' },
}));
vi.mock('./index', () => ({ isLiveStreamsAutoLoaded: () => false }));
vi.mock('../AddonLoader', () => ({
  AddonLoader: {
    getInstance: () => ({
      ensureLoaded: vi.fn(),
      deactivateOnDemand: vi.fn(),
    }),
  },
}));

import { backgroundPlayer } from './backgroundPlayer';

describe('BackgroundPlayer.resume after reload', () => {
  beforeEach(() => {
    storageGet.mockReturnValue(pinPayload);
    // The reload state: pin restored, playback down, NO audio element.
    backgroundPlayer.restore();
  });

  it('re-attaches the player and plays (the play click is the gesture)', async () => {
    const play = vi
      .spyOn(HTMLAudioElement.prototype, 'play')
      .mockResolvedValue(undefined);
    expect(backgroundPlayer.getState().pinned).not.toBeNull();
    expect(backgroundPlayer.getState().playing).toBe(false);

    await backgroundPlayer.resume();

    expect(play).toHaveBeenCalledTimes(1);
    expect(backgroundPlayer.getState().playing).toBe(true);
  });

  it('stays paused when the browser rejects the gesture', async () => {
    vi.spyOn(HTMLAudioElement.prototype, 'play').mockRejectedValue(
      new Error('NotAllowedError')
    );

    await backgroundPlayer.resume();

    expect(backgroundPlayer.getState().playing).toBe(false);
  });
});
