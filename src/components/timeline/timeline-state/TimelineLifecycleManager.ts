/**
 * TimelineLifecycleManager - Manages timeline lifecycle
 * Handles pause/resume/destroy operations for background tasks
 * Extracts from: TimelineUI.pause(), resume(), destroy()
 */

import type {
  TimelineModuleApi,
  NewNotesInfo,
} from '../../../modules/timeline/contracts';
import { InfiniteScroll } from '../../ui/InfiniteScroll';
import { RefreshButton } from '../../ui/RefreshButton';
import { NnDropdown } from '../../ui/NnDropdown';
import { NoteHeader } from '../../ui/NoteHeader';

export class TimelineLifecycleManager {
  /**
   * Null until the timeline module has resolved. A TV mounted during the
   * login race holds null here — its pause/destroy must not touch the
   * lazy API proxy (which throws on unresolved access and, as an
   * unhandled rejection, used to kill the whole re-render leaving an
   * empty timeline).
   */
  private timelineApi: TimelineModuleApi | null;
  private infiniteScroll: InfiniteScroll;
  private refreshButton: RefreshButton | null = null;
  private viewDropdown: NnDropdown | null = null;
  private noteHeaders: Map<string, NoteHeader> = new Map();

  constructor(
    timelineApi: TimelineModuleApi | null,
    infiniteScroll: InfiniteScroll
  ) {
    this.timelineApi = timelineApi;
    this.infiniteScroll = infiniteScroll;
  }

  /**
   * Hand the resolved module API over once ensureTimelineApi() kept its
   * promise — polling teardown/control becomes active from then on.
   */
  setTimelineApi(api: TimelineModuleApi): void {
    this.timelineApi = api;
  }

  /**
   * Set refresh button instance
   */
  setRefreshButton(button: RefreshButton): void {
    this.refreshButton = button;
  }

  /**
   * Set view dropdown instance
   */
  setViewDropdown(dropdown: NnDropdown): void {
    this.viewDropdown = dropdown;
  }

  /**
   * Add note header for cleanup tracking
   */
  addNoteHeader(noteId: string, header: NoteHeader): void {
    this.noteHeaders.set(noteId, header);
  }

  /**
   * Pause background tasks (polling, subscriptions) when navigating away
   */
  pause(): void {
    this.timelineApi?.stopPolling();
    this.infiniteScroll.disconnect();
  }

  /**
   * Resume background tasks when returning to timeline
   */
  resume(
    followingPubkeys: string[],
    newestTimestamp: number,
    onNewNotes: (info: NewNotesInfo) => void,
    includeReplies: boolean,
    loadTrigger: HTMLElement | null,
    selectedRelay: string | null = null,
    exemptFromMuteFilter?: string,
    applyWordFilter: boolean = true,
    sourceKind?: 'following' | 'authors'
  ): void {
    // Restart polling if we have events (and the module API resolved —
    // a login-race TV has no api yet and nothing to restart).
    if (newestTimestamp > 0 && this.timelineApi) {
      this.timelineApi.startPolling(
        followingPubkeys,
        newestTimestamp,
        onNewNotes,
        includeReplies,
        60000,
        selectedRelay,
        exemptFromMuteFilter,
        applyWordFilter,
        undefined,
        sourceKind
      );
    }

    // Restart infinite scroll observer. Root = the actual scroll container so the
    // rootMargin prefetch fires a few posts before the end (not only at the last).
    if (loadTrigger) {
      this.infiniteScroll.observe(
        loadTrigger,
        loadTrigger.closest('.timeline-view__timeline')
      );
    }
  }

  /**
   * Cleanup resources
   */
  destroy(): void {
    // Stop polling (no-op while the module API is unresolved — nothing
    // was ever polling in a login-race TV).
    this.timelineApi?.stopPolling();

    // Disconnect infinite scroll
    this.infiniteScroll.disconnect();

    // Cleanup all note headers
    this.noteHeaders.forEach(noteHeader => {
      noteHeader.destroy();
    });
    this.noteHeaders.clear();

    // Cleanup refresh button
    if (this.refreshButton) {
      this.refreshButton.destroy();
      this.refreshButton = null;
    }

    // Cleanup view dropdown
    if (this.viewDropdown) {
      this.viewDropdown.destroy();
      this.viewDropdown = null;
    }
  }
}
