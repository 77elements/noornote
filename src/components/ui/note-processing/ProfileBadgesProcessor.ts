/**
 * ProfileBadgesProcessor — NIP-58 Profile Badges (kind 10008, legacy
 * kind 30008 with `d=profile_badges`).
 *
 * The replaceable list event a user publishes to ACCEPT awarded badges:
 * ordered `a`/`e` pairs referencing the badge definition (30009) and
 * the award (kind 8). Parsing is pure (src/helpers/profileBadges.ts);
 * the referenced definitions resolve async at render time via
 * BadgeOrchestrator's batch fetch.
 */

import type { NostrEvent } from '@nostr-dev-kit/ndk';
import type { ProcessedNote } from '../types/NoteTypes';
import {
  isProfileBadgesEvent,
  parseProfileBadgeRefs,
  type ProfileBadgeRef,
} from '../../../helpers/profileBadges';

export { isProfileBadgesEvent };

export class ProfileBadgesProcessor {
  static process(event: NostrEvent): ProcessedNote {
    const eventId = event.id;
    if (!eventId) throw new Error('Event ID is required');

    const refs: ProfileBadgeRef[] = parseProfileBadgeRefs(event.tags);

    return {
      id: eventId,
      type: 'profile-badges',
      timestamp: event.created_at,
      author: { pubkey: event.pubkey },
      content: {
        // The badge list lives entirely in tags — no prose content.
        text: '',
        html: '',
        media: [],
        links: [],
        hashtags: [],
        quotedReferences: [],
        bolt11Invoices: [],
      },
      rawEvent: event,
      profileBadgesData: { refs },
    };
  }
}
