/**
 * Feedback Board watcher — the board's notification machinery.
 *
 * Polls the PUBLIC board events on a 60-minute cadence (first check ~2 min
 * after start) and classifies fresh activity via the pure classifier
 * (feedbackBoardNotify.ts). Relevant activity becomes a real in-app
 * notification (`feedback-notification:new` → NotificationsOrchestrator)
 * and lights the SV object's diode (`feedback-unread-changed`).
 *
 * This replaces the DM-era notification chain (notifyOtherSide →
 * sendMessage): the DM failed silently on the sender and never notified
 * across an offline gap (historical DM fetches never notify). Public events
 * have no delivery chain to fail — field evidence 2026-12-06, two tickets
 * arrived without any notification.
 *
 * Entitlement: BASE_VISIBLE_ADDON_DOMAINS (domainShutdown) — the watcher
 * runs while the feedback-board object is VISIBLE on the SV, independent of
 * focus (user decision 2026-12: notifications must arrive without the board
 * being open).
 */

import type { NostrEvent, NDKFilter, NDKKind } from '@nostr-dev-kit/ndk';
import { AuthService } from '../../services/AuthService';
import { NostrTransport } from '../../services/transport/NostrTransport';
import { RelayConfig } from '../../services/RelayConfig';
import { TypedEventBus } from '../../core/TypedEventBus';
import {
  PerAccountLocalStorage,
  StorageKeys,
} from '../../services/PerAccountLocalStorage';
import { diagLog } from '../../services/DiagnosticLogger';
import { SystemLogger } from '../../services/SystemLogger';
import { errMessage } from '../../helpers/errorMessage';
import {
  FEEDBACK_CARD_KIND,
  FEEDBACK_COMMENT_KIND,
  FEEDBACK_DELETE_KIND,
  FEEDBACK_DEV_PUBKEY,
  boardAddress,
} from './feedbackBoardConstants';
import {
  applyDeletions,
  buildComments,
  cardCoordinates,
  foldCards,
} from './feedbackBoardReducer';
import {
  classifyBoardActivity,
  type BoardNotificationItem,
} from './feedbackBoardNotify';

/** First check after login — relay connections need a moment to settle. */
const INITIAL_DELAY_MS = 2 * 60 * 1000;
/** Poll cadence (user decision 2026-12-06): 60 minutes. */
const POLL_INTERVAL_MS = 60 * 60 * 1000;
/** Persisted-notification cap (matches the orchestrator's list trim). */
const MAX_STORED_NOTIFS = 50;

/** One persisted synthetic notification (survives reload). */
export interface StoredFeedbackNotif {
  id: string;
  kind: 'ticket' | 'comment' | 'status' | 'archive';
  title: string;
  snippet?: string;
  status?: string;
  createdAt: number;
}

export class FeedbackBoardWatcher {
  private static instance: FeedbackBoardWatcher | null = null;

  private authService: AuthService;
  private transport: NostrTransport;
  private relayConfig: RelayConfig;
  private eventBus: TypedEventBus;
  private systemLogger: SystemLogger;

  private initialTimer: number | null = null;
  private interval: number | null = null;
  private destroyed = false;

  private constructor() {
    this.authService = AuthService.getInstance();
    this.transport = NostrTransport.getInstance();
    this.relayConfig = RelayConfig.getInstance();
    this.eventBus = TypedEventBus.getInstance();
    this.systemLogger = SystemLogger.getInstance();
  }

  public static getInstance(): FeedbackBoardWatcher {
    if (!FeedbackBoardWatcher.instance) {
      FeedbackBoardWatcher.instance = new FeedbackBoardWatcher();
    }
    return FeedbackBoardWatcher.instance;
  }

  public static resetInstance(): void {
    FeedbackBoardWatcher.instance = null;
  }

  /** Start scheduling. Idempotent. */
  public start(): void {
    if (this.initialTimer !== null || this.interval !== null) return;
    this.destroyed = false;

    this.systemLogger.info(
      'FeedbackBoardWatcher',
      'Started — first check in 2 min, then every 60 min'
    );
    diagLog('system', 'feedback-board: watcher started', {});

    this.initialTimer = window.setTimeout(() => {
      this.initialTimer = null;
      void this.tick();
      this.interval = window.setInterval(
        () => void this.tick(),
        POLL_INTERVAL_MS
      );
    }, INITIAL_DELAY_MS);
  }

  public destroy(): void {
    this.destroyed = true;
    if (this.initialTimer !== null) {
      clearTimeout(this.initialTimer);
      this.initialTimer = null;
    }
    if (this.interval !== null) {
      clearInterval(this.interval);
      this.interval = null;
    }
    FeedbackBoardWatcher.resetInstance();
  }

  /**
   * The board was SEEN (loadBoard succeeded) — everything published so far
   * counts as read: cursor to now, diode off. Called by the service.
   */
  public markBoardSeen(): void {
    const now = Math.floor(Date.now() / 1000);
    const wasUnread = this.isUnread();
    PerAccountLocalStorage.getInstance().set(
      StorageKeys.FEEDBACK_LAST_SEEN_TS,
      now
    );
    PerAccountLocalStorage.getInstance().set(
      StorageKeys.FEEDBACK_UNREAD,
      false
    );
    this.clearStoredNotifications();
    if (wasUnread) {
      this.eventBus.emit('feedback-unread-changed', { unread: false });
    }
  }

  /** Persisted unread flag (diode state, survives reload). */
  public isUnread(): boolean {
    return (
      PerAccountLocalStorage.getInstance().get<boolean>(
        StorageKeys.FEEDBACK_UNREAD,
        false
      ) ?? false
    );
  }

  /**
   * Persisted synthetic notifications — the orchestrator restores them at
   * startup (they would otherwise vanish on every reload). Cleared when
   * the board is seen.
   */
  public storedNotifications(): StoredFeedbackNotif[] {
    return (
      PerAccountLocalStorage.getInstance().get<StoredFeedbackNotif[]>(
        StorageKeys.FEEDBACK_NOTIFS,
        []
      ) ?? []
    );
  }

  public clearStoredNotifications(): void {
    PerAccountLocalStorage.getInstance().set(StorageKeys.FEEDBACK_NOTIFS, []);
  }

  private lastSeenTs(): number | null {
    return PerAccountLocalStorage.getInstance().get<number | null>(
      StorageKeys.FEEDBACK_LAST_SEEN_TS,
      null
    );
  }

  private async tick(): Promise<void> {
    if (this.destroyed) return;
    const current = this.authService.getCurrentUser();
    if (!current) return;

    const cursor = this.lastSeenTs();
    if (cursor === null) {
      // First run ever (or account switch): seed the cursor at now — the
      // historic board backlog must never flood the notification list.
      PerAccountLocalStorage.getInstance().set(
        StorageKeys.FEEDBACK_LAST_SEEN_TS,
        Math.floor(Date.now() / 1000)
      );
      return;
    }

    try {
      const relays = this.relayConfig.getReadRelays();
      // Batch 1: card versions newer than the cursor.
      const cardEvents = await this.transport.fetchDirect(
        relays,
        [
          {
            kinds: [FEEDBACK_CARD_KIND] as unknown as NDKKind[],
            '#a': [boardAddress()],
            since: cursor + 1,
            limit: 100,
          },
        ],
        10000,
        'feedback-board-watcher',
        true
      );
      const { tickets, cardEvents: versionsByD } = foldCards(cardEvents);

      // Batch 2: comments on the seen cards' coordinates / event ids.
      const coords = cardCoordinates(versionsByD);
      const cardIds = [...versionsByD.values()]
        .flat()
        .map(e => e.id)
        .filter((id): id is string => !!id);
      const commentFilters: NDKFilter[] = [];
      if (coords.length) {
        commentFilters.push({
          kinds: [FEEDBACK_COMMENT_KIND] as unknown as NDKKind[],
          '#A': coords,
          since: cursor + 1,
          limit: 100,
        });
      }
      if (cardIds.length) {
        commentFilters.push({
          kinds: [FEEDBACK_COMMENT_KIND] as unknown as NDKKind[],
          '#e': cardIds,
          since: cursor + 1,
          limit: 100,
        });
      }
      const commentEvents = commentFilters.length
        ? await this.transport.fetchDirect(
            relays,
            commentFilters,
            10000,
            'feedback-board-watcher',
            true
          )
        : [];
      const comments = buildComments(commentEvents, versionsByD);

      // Deletions referencing the seen cards/comments (no since — kind 5
      // carries no meaningful created_at for the target's timeline).
      const ticketIds = [...tickets.values()]
        .flatMap(t => [t.eventId, t.devEventId])
        .filter((id): id is string => !!id);
      const commentIds = [...comments.values()]
        .flat()
        .map(c => c.eventId)
        .filter(Boolean);
      const deletions =
        ticketIds.length || commentIds.length
          ? await this.transport.fetchDirect(
              relays,
              [
                {
                  kinds: [FEEDBACK_DELETE_KIND as unknown as NDKKind],
                  '#e': [...ticketIds, ...commentIds],
                  limit: 100,
                },
              ],
              8000,
              'feedback-board-watcher',
              true
            )
          : [];
      applyDeletions(deletions, tickets, versionsByD, comments);

      const items = classifyBoardActivity({
        viewerPubkey: current.pubkey,
        isDev: current.pubkey === FEEDBACK_DEV_PUBKEY,
        tickets,
        cardEvents: versionsByD,
        comments,
        cursorTs: cursor,
      });

      if (items.length) this.notify(items);
    } catch (error) {
      diagLog('system', 'feedback-board: watcher poll failed', {
        error: errMessage(error),
      });
    }
  }

  private notify(items: BoardNotificationItem[]): void {
    // Cursor advances past the newest relevant item — strictly newer events
    // are the next poll's scope; the since-filter bounds every later fetch.
    const newest = Math.max(...items.map(i => i.createdAt));
    PerAccountLocalStorage.getInstance().set(
      StorageKeys.FEEDBACK_LAST_SEEN_TS,
      newest
    );
    PerAccountLocalStorage.getInstance().set(StorageKeys.FEEDBACK_UNREAD, true);

    // Persist the synthetic notifications — the orchestrator restores them
    // at startup (memory-only would lose them on every reload). Cleared on
    // markBoardSeen.
    const stored = this.storedNotifications();
    for (const item of items) {
      const id = `feedback-${item.kind}-${item.dTag}-${item.createdAt}`;
      if (stored.some(s => s.id === id)) continue;
      stored.push({
        id,
        kind: item.kind,
        title: item.title,
        ...(item.snippet !== undefined ? { snippet: item.snippet } : {}),
        ...(item.status !== undefined ? { status: item.status } : {}),
        createdAt: item.createdAt,
      });
    }
    stored.sort((a, b) => a.createdAt - b.createdAt);
    if (stored.length > MAX_STORED_NOTIFS) {
      stored.splice(0, stored.length - MAX_STORED_NOTIFS);
    }
    PerAccountLocalStorage.getInstance().set(
      StorageKeys.FEEDBACK_NOTIFS,
      stored
    );

    for (const item of items) {
      const event: NostrEvent = {
        id: `feedback-${item.kind}-${item.dTag}-${item.createdAt}`,
        pubkey: '',
        kind: 1,
        created_at: item.createdAt,
        tags: [['t', 'feedback-board']],
        content: item.title,
        sig: '',
      };
      this.eventBus.emit('feedback-notification:new', {
        event,
        kind: item.kind,
        title: item.title,
        ...(item.snippet !== undefined ? { snippet: item.snippet } : {}),
        ...(item.status !== undefined ? { status: item.status } : {}),
      });
    }

    this.eventBus.emit('feedback-unread-changed', { unread: true });
    diagLog('system', 'feedback-board: watcher notified', {
      count: items.length,
    });
  }
}
