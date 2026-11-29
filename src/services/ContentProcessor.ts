/**
 * ContentProcessor Service
 * Shared content processing logic for NoteUI and SingleNoteView
 * Handles: media extraction, link extraction, hashtags, quoted refs, HTML formatting
 */

import { extractMediaWithImeta } from '../helpers/extractMedia';
import { BLOSSOM_URI_REGEX } from '../helpers/blossomUri';
import { extractBolt11, type Bolt11Match } from '../helpers/extractBolt11';
import { unwrapStreamLinks } from '../helpers/unwrapStreamLinks';
import { unwrapGitLinks } from '../helpers/unwrapGitLinks';
import { unwrapArmadaInviteLinks } from '../helpers/unwrapArmadaInviteLinks';
import { extractLinks, type LinkPreview } from '../helpers/extractLinks';
import { extractHashtags } from '../helpers/extractHashtags';
import {
  extractQuotedReferences,
  enrichQuoteAuthorHints,
  type QuotedReference as ExtractedQuotedReference,
} from '../helpers/extractQuotedReferences';
import { escapeHtml } from '../helpers/escapeHtml';
import { linkifyUrls } from '../helpers/linkifyUrls';
import { formatHashtags } from '../helpers/formatHashtags';
import { formatQuotedReferences } from '../helpers/formatQuotedReferences';
import { convertLineBreaks } from '../helpers/convertLineBreaks';
import { npubToUsername } from '../helpers/npubToUsername';
import {
  extractCustomEmojis,
  formatCustomEmojis,
} from '../helpers/formatCustomEmojis';
import { UserProfileService, type UserProfile } from './UserProfileService';
import type { MediaContent } from '../helpers/renderMediaContent';
import { LRUCache, getCacheSize } from '../helpers/LRUCache';

/**
 * Single source of truth lives in extractQuotedReferences (with the
 * `authorHints` outbound candidates added there — see its doc comment).
 */
export type QuotedReference = ExtractedQuotedReference & {
  type: 'event' | 'note' | 'addr';
};

export interface ProcessedContent {
  text: string;
  html: string;
  media: MediaContent[];
  links: LinkPreview[];
  hashtags: string[];
  quotedReferences: QuotedReference[];
  bolt11Invoices: Bolt11Match[];
}

export class ContentProcessor {
  private static instance: ContentProcessor;
  private userProfileService: UserProfileService;
  private profileCache: LRUCache<UserProfile> = new LRUCache<UserProfile>(
    getCacheSize(500, 200, 100)
  );

  private constructor() {
    this.userProfileService = UserProfileService.getInstance();
  }

  static getInstance(): ContentProcessor {
    if (!ContentProcessor.instance) {
      ContentProcessor.instance = new ContentProcessor();
    }
    return ContentProcessor.instance;
  }

  /**
   * Process content without tags
   */
  processContent(text: string): ProcessedContent {
    return this.processContentWithTags(text, []);
  }

  /**
   * Process content with tags (for mention profile loading)
   * SYNCHRONOUS - no blocking calls
   */
  processContentWithTags(text: string, tags: string[][]): ProcessedContent {
    // Unwrap known-host URLs to raw nostr:... so they're picked up by
    // extractQuotedReferences below. Streams (zap.stream/...) are
    // provider-agnostic; git (gitworkshop.dev) is host-whitelisted to avoid
    // false positives on arbitrary URLs that happen to end in NIP-19.
    //
    // Armada invites run FIRST: unwrapStreamLinks would otherwise eat the
    // `#fragment` (the unlock secret needed to NIP-44-decrypt the bundle's
    // public preview). Preserving it lets the renderer produce a real
    // invite card instead of the bare "unsupported kind" fallback.
    text = unwrapArmadaInviteLinks(text);
    text = unwrapStreamLinks(text);
    text = unwrapGitLinks(text);

    const media = extractMediaWithImeta(text, tags);
    // BUD-10: a blossom URI's `xs=https://…` server hints must not surface as
    // separate link previews.
    const links = extractLinks(text.replace(BLOSSOM_URI_REGEX, ''));
    const hashtags = extractHashtags(text);
    const quotedRefs = extractQuotedReferences(text);
    const bolt11Invoices = extractBolt11(text);

    const quotedReferences: QuotedReference[] = quotedRefs.map(ref => ({
      type: ref.type as 'event' | 'note' | 'addr',
      id: ref.id,
      fullMatch: ref.fullMatch,
      ...(ref.fragment ? { fragment: ref.fragment } : {}),
    }));
    enrichQuoteAuthorHints(quotedReferences, tags);

    // NON-BLOCKING: Trigger profile fetch for ALL p-tags in background.
    // Warms the UPS cache so the resolver below can bake real names into the
    // chips at build time; chips that still end up as placeholders are
    // hydrated by the MentionChipRegistry when the profiles arrive.
    const mentionTags = tags.filter(tag => tag[0] === 'p');
    if (mentionTags.length > 0) {
      const mentionPubkeys = mentionTags
        .map(tag => tag[1])
        .filter((p): p is string => !!p);
      this.userProfileService
        .getUserProfiles(mentionPubkeys)
        .then(profiles => {
          profiles.forEach((profile, pubkey) => {
            this.profileCache.set(pubkey, profile);
          });
        })
        .catch(err => console.debug('Failed to load mention profiles:', err));
    }

    // Profile resolver for mentions
    const profileResolver = (hexPubkey: string) => {
      const profile = this.getNonBlockingProfile(hexPubkey);
      return profile
        ? {
            ...(profile.name !== undefined && { name: profile.name }),
            ...(profile.display_name !== undefined && {
              display_name: profile.display_name,
            }),
            ...(profile.picture !== undefined && {
              picture: profile.picture,
            }),
          }
        : null;
    };

    // Replace media URLs with placeholders (keep them at original position)
    let cleanedText = text;
    media.forEach((item, index) => {
      // Replace original URL (with tracking params) from text with placeholder
      const urlToReplace = item.originalUrl || item.url;
      cleanedText = cleanedText.replace(urlToReplace, `__MEDIA_${index}__`);
    });
    // Replace bolt11 invoices with placeholders
    bolt11Invoices.forEach((item, index) => {
      cleanedText = cleanedText.replace(item.fullMatch, `__BOLT11_${index}__`);
    });
    // Don't remove quoted references - they stay at their original position
    cleanedText = cleanedText.replace(/\n{3,}/g, '\n\n').trim();

    // Extract custom emojis from tags (NIP-30)
    const customEmojis = extractCustomEmojis(tags);

    // Process HTML with individual helpers
    let html = escapeHtml(cleanedText);
    html = linkifyUrls(html);
    html = npubToUsername(html, 'html-multi', profileResolver);
    html = formatHashtags(html, hashtags);
    html = formatQuotedReferences(html, quotedReferences);
    // Quote markers are replaced by block-level cards (quote box / article
    // preview / git event card). They don't need <br>s wrapped around them —
    // strip adjacent newlines so convertLineBreaks below doesn't add extra
    // vertical space (matches Jumble/Amethyst spacing around inline quotes).
    html = html.replace(
      /\n*(<span class="quote-marker"[^>]*><\/span>)\n*/g,
      '$1'
    );
    html = formatCustomEmojis(html, customEmojis);
    html = convertLineBreaks(html);

    return {
      text,
      html,
      media,
      links,
      hashtags,
      quotedReferences,
      bolt11Invoices,
    };
  }

  /**
   * Get profile non-blocking with cache
   *
   * Single source of truth: UserProfileService.profileCache. The private
   * profileCache here is only a secondary read-through cache — never a
   * substitute for UPS. Previously this method checked ONLY its own cache
   * and cached a {name:null} fallback permanently, which shadowed the real
   * profile already in UPS and left mention chips stuck on npub/"…" even
   * though the data was available.
   *
   * PURE resolution: returns the cached profile or null — no DOM patching,
   * no fetch arming. Chip placeholders produced from a null result are
   * hydrated (and their fetch armed) by the MentionChipRegistry, which is
   * the single owner of chip DOM updates. Never cache a null fallback here
   * (it would shadow future UPS resolves).
   */
  getNonBlockingProfile(pubkey: string): UserProfile | null {
    // 1. Authoritative source first — UPS may already have the profile
    //    (loaded by NoteHeader, UserHoverCard, RepostRenderer, etc.).
    const upsProfile = this.userProfileService.getCachedProfile(pubkey);
    if (upsProfile) {
      this.profileCache.set(pubkey, upsProfile);
      return upsProfile;
    }

    // 2. Secondary cache (may hold a profile populated by a prior batch fetch)
    if (this.profileCache.has(pubkey)) {
      const cached = this.profileCache.get(pubkey);
      // Only return if it has real data — skip stale null fallbacks
      if (cached && (cached.name || cached.display_name)) {
        return cached;
      }
    }

    return null;
  }
}
