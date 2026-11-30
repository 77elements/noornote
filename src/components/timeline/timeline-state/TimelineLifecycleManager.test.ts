import { describe, it, expect, vi } from 'vitest';
import type { TimelineModuleApi } from '../../../modules/timeline/contracts';
import { TimelineLifecycleManager } from './TimelineLifecycleManager';
import { InfiniteScroll } from '../../ui/InfiniteScroll';

/**
 * Regression: a TV mounted during the login race used to hold the lazy
 * API proxy, whose unresolved get threw through LifecycleManager.destroy()
 * and killed the whole re-render as an unhandled rejection (empty timeline
 * after login). The manager now carries a nullable API: teardown must be
 * a polling no-op until setTimelineApi() hands the real API over.
 */

function makeManager(api: TimelineModuleApi | null): TimelineLifecycleManager {
  const isl = new InfiniteScroll(() => {}, {});
  return new TimelineLifecycleManager(api, isl);
}

function makeApi(): {
  api: TimelineModuleApi;
  stopPolling: ReturnType<typeof vi.fn>;
  startPolling: ReturnType<typeof vi.fn>;
} {
  const stopPolling = vi.fn();
  const startPolling = vi.fn();
  const api = { stopPolling, startPolling } as unknown as TimelineModuleApi;
  return { api, stopPolling, startPolling };
}

describe('TimelineLifecycleManager', () => {
  it('destroy/pause without a resolved API does not throw and never polls', () => {
    const mgr = makeManager(null);

    expect(() => mgr.pause()).not.toThrow();
    expect(() => mgr.destroy()).not.toThrow();
  });

  it('destroy with a resolved API stops polling', () => {
    const { api, stopPolling } = makeApi();
    const mgr = makeManager(api);
    mgr.destroy();
    expect(stopPolling).toHaveBeenCalledTimes(1);
    void api;
  });

  it('setTimelineApi activates polling teardown after a null start', () => {
    const { api, stopPolling } = makeApi();
    const mgr = makeManager(null);
    mgr.pause();
    expect(stopPolling).not.toHaveBeenCalled();

    mgr.setTimelineApi(api);
    mgr.pause();
    expect(stopPolling).toHaveBeenCalledTimes(1);
  });

  it('resume without an API does not throw (loadTrigger null → no observe)', () => {
    const mgr = makeManager(null);

    expect(() => mgr.resume(['pk'], 0, () => {}, false, null)).not.toThrow();
  });

  it('resume with events but no API skips startPolling', () => {
    const { api, startPolling } = makeApi();
    const mgr = makeManager(null);
    mgr.setTimelineApi(api);

    mgr.resume(['pk'], 0, () => {}, false, null);
    expect(startPolling).not.toHaveBeenCalled();

    mgr.resume(['pk'], 123, () => {}, false, null);
    expect(startPolling).toHaveBeenCalledTimes(1);
  });
});
