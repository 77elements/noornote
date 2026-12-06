/**
 * Feedback Board addon runtime.
 *
 * The service and the watcher are statically imported only here so rollup
 * splits them into this addon's chunk — loaded only when the addon is
 * enabled. The service acts on board-view mounts and published actions; the
 * watcher is the visibility-entitled notification machinery
 * (BASE_VISIBLE_ADDON_DOMAINS — polls the public board every 60 min).
 */

import type { AddonContext, AddonRuntime } from '../AddonLoader';
import { FeedbackBoardService } from './FeedbackBoardService';
import { FeedbackBoardWatcher } from './FeedbackBoardWatcher';

export class FeedbackBoardRuntime implements AddonRuntime {
  async init(_ctx: AddonContext): Promise<void> {
    // Warm up the singleton (cheap — no network on init).
    FeedbackBoardService.getInstance();
    // Notification machinery — starts the 2 min / 60 min poll schedule.
    FeedbackBoardWatcher.getInstance().start();
  }

  async destroy(): Promise<void> {
    // Watcher teardown: timer + singleton reset (destroy contract).
    FeedbackBoardWatcher.getInstance().destroy();
    // Service reset so account switches never leak state.
    FeedbackBoardService.resetInstance();
  }
}

export default new FeedbackBoardRuntime();
