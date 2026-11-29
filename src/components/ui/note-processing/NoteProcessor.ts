/**
 * NoteProcessor - Main processor for all note types
 * Routes events to specialized processors based on kind
 * Extracts from: NoteUI.processNote()
 */

import type { NostrEvent } from '@nostr-dev-kit/ndk';
import type { ProcessedNote } from '../types/NoteTypes';
import { LRUCache, getCacheSize } from '../../../helpers/LRUCache';
import { TextNoteProcessor } from './TextNoteProcessor';
import { RepostProcessor } from './RepostProcessor';
import { PollProcessor } from './PollProcessor';
import { ArticleProcessor } from './ArticleProcessor';
import { ZapReceiptProcessor } from './ZapReceiptProcessor';
import { VideoNoteProcessor } from './VideoNoteProcessor';
import { PictureNoteProcessor } from './PictureNoteProcessor';
import { FileMetadataProcessor } from './FileMetadataProcessor';
import { FollowPackProcessor } from './FollowPackProcessor';
import { EmojiPackProcessor } from './EmojiPackProcessor';
import { GitEventProcessor } from './GitEventProcessor';
import { HighlightProcessor } from './HighlightProcessor';
import { BadgeAwardProcessor } from './BadgeAwardProcessor';
import { BadgeDefinitionProcessor } from './BadgeDefinitionProcessor';
import { CommunityDefinitionProcessor } from './CommunityDefinitionProcessor';
import { NsiteProcessor, isNsiteManifest } from './NsiteProcessor';
import { LiveStreamProcessor } from './LiveStreamProcessor';
import { ListingProcessor } from './ListingProcessor';
import { PodcastEpisodeProcessor } from './PodcastEpisodeProcessor';
import { SnoProcessor } from './SnoProcessor';
import { CurationSetProcessor } from './CurationSetProcessor';
import { BookmarkListProcessor } from './BookmarkListProcessor';
import { MusicTrackProcessor } from './MusicTrackProcessor';
import { MusicPlaylistProcessor } from './MusicPlaylistProcessor';
import { ReactionFeedProcessor } from './ReactionFeedProcessor';
import { CalendarEventProcessor } from './CalendarEventProcessor';

export class NoteProcessor {
  /**
   * Memoized ProcessedNotes keyed by event id. Processing is a PURE function
   * of the event (ContentProcessor has no mute/NSFW/wordfilter dependency —
   * those filter upstream; NSFW blur happens at render time; profile updates
   * patch the DOM post-render), so cached results never go stale. Full
   * timeline rebuilds (mute toggle, refresh, NSFW toggle) then skip the
   * re-processing of every note entirely.
   *
   * Consumers treat ProcessedNote as immutable (audited — no writes outside
   * the processors themselves).
   */
  private static memo = new LRUCache<ProcessedNote>(
    getCacheSize(500, 200, 100)
  );

  /**
   * Process any Nostr event into a ProcessedNote
   * SYNCHRONOUS - routes to specialized processor
   */
  static process(event: NostrEvent): ProcessedNote {
    const eventId = event.id ?? 'unknown';

    const cached = eventId !== 'unknown' ? this.memo.get(eventId) : undefined;
    // A cached note whose HTML still carries data-loading mention chips was
    // processed before the mentioned profiles were resolvable. Serving it
    // would re-render the "…" placeholder with nothing to patch it: a memo
    // hit never re-runs processContent, so no profile subscription is armed
    // and the chip stays stuck for the view's lifetime (even though the
    // profile may already sit in the UserProfileService LRU). Re-process
    // such notes instead — the fresh pass resolves from the profile cache
    // instantly or re-arms the subscription that patches the DOM on arrival.
    if (cached && !this.hasPendingMentionPlaceholders(cached)) return cached;

    const result = this.dispatch(event, eventId);

    if (eventId !== 'unknown') {
      this.memo.set(eventId, result);
    }
    return result;
  }

  /**
   * Mention chips are the only part of ProcessedNote that can go stale:
   * both buildMentionHTML and buildSimpleMentionHTML mark unresolved
   * profiles with `data-mention data-loading` (npubToUsername.ts), and
   * ContentProcessor later patches them in the DOM. If that patch never
   * ran before the note was memoized, the placeholder is baked in.
   */
  private static hasPendingMentionPlaceholders(note: ProcessedNote): boolean {
    return (note.content?.html ?? '').includes('data-mention data-loading');
  }

  private static dispatch(event: NostrEvent, eventId: string): ProcessedNote {
    try {
      switch (event.kind) {
        case 1:
        case 1111:
          return TextNoteProcessor.process(event);
        case 6:
        case 16:
          return RepostProcessor.process(event);
        case 8:
          return BadgeAwardProcessor.process(event);
        case 30009:
          // NIP-58 badge definition (self-contained addressable metadata).
          return BadgeDefinitionProcessor.process(event);
        case 32222:
          // Communikeys community definition (self-contained addressable
          // metadata — see CommunityDefinitionProcessor for the deliberate
          // feed-filter exclusion).
          return CommunityDefinitionProcessor.process(event);
        case 20:
          return PictureNoteProcessor.process(event);
        case 21:
        case 22:
        case 34235:
        case 34236:
          return VideoNoteProcessor.process(event);
        case 1063:
          return FileMetadataProcessor.process(event);
        case 1068:
          return PollProcessor.process(event);
        case 9735:
          return ZapReceiptProcessor.process(event);
        case 9802:
          return HighlightProcessor.process(event);
        case 30023:
          return ArticleProcessor.process(event);
        case 30054:
          return PodcastEpisodeProcessor.process(event);
        case 33331:
          // SNO "Simple Nostr Objects" (DECK-0003 draft): self-contained 3D model.
          return SnoProcessor.process(event);
        case 30004:
          // NIP-51 article curation set (e.g. Zap Cooking Recipe Packs).
          return CurationSetProcessor.process(event);
        case 30003:
          // NIP-51 categorized bookmark list — NoorNote's own bookmark
          // folders share this kind; third parties (ZapTrax) publish
          // playlists on it. Card shows metadata + inline player only.
          return BookmarkListProcessor.process(event);
        case 36787:
          // Music track (podtunes/nostria/Wavlake convention, registry of
          // kinds "36787 | Music Tracks"). Self-contained tag metadata.
          return MusicTrackProcessor.process(event);
        case 34139:
          // Music playlist — references 36787 tracks via `a` tags; the
          // renderer resolves them lazily.
          return MusicPlaylistProcessor.process(event);
        case 7:
          // NIP-25 reaction as a feed entry (show-reactions setting).
          return ReactionFeedProcessor.process(event);
        case 30402:
          return ListingProcessor.process(event);
        case 30311:
          return LiveStreamProcessor.process(event);
        case 31922:
        case 31923:
        case 31924:
          return CalendarEventProcessor.process(event);
        case 39089:
          return FollowPackProcessor.process(event);
        case 15128:
          // NIP-5A nsite root manifest (see NsiteProcessor for the deliberate
          // feed-filter exclusion).
          return NsiteProcessor.process(event);
        case 35128:
          // Kind shared with Satellite Earth settings — only NIP-5A manifests
          // carry the mandatory `path` tags; the rest stays on the unsupported
          // path (→ SatelliteSiteRenderer notice card).
          return isNsiteManifest(event)
            ? NsiteProcessor.process(event)
            : this.createUnsupportedNote(event, eventId);
        case 30030:
          return EmojiPackProcessor.process(event);
        case 1617:
        case 1618:
        case 1619:
        case 1621:
        case 1630:
        case 1631:
        case 1632:
        case 1633:
        case 30617:
          return GitEventProcessor.process(event);
        default:
          return NoteProcessor.createUnsupportedNote(event, eventId);
      }
    } catch (error) {
      console.error(`❌ ERROR processing note ${eventId.slice(0, 8)}:`, error);
      return NoteProcessor.createUnsupportedNote(event, eventId);
    }
  }

  /**
   * Create unsupported note for unknown event kinds
   */
  private static createUnsupportedNote(
    event: NostrEvent,
    eventId: string
  ): ProcessedNote {
    return {
      id: eventId,
      type: 'unsupported',
      timestamp: event.created_at,
      author: { pubkey: event.pubkey },
      content: {
        text: '',
        html: '',
        media: [],
        links: [],
        hashtags: [],
        quotedReferences: [],
        bolt11Invoices: [],
      },
      rawEvent: event,
    };
  }
}
