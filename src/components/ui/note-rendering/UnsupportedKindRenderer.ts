/**
 * UnsupportedKindRenderer - Renders fallback for unknown event kinds
 * Shows "Unsupported event kind X" with "Open in another client" button
 */

import type { NostrEvent } from '@nostr-dev-kit/ndk';
import type { ProcessedNote, NoteUIOptions } from '../types/NoteTypes';
import { encodeNevent, encodeNaddr } from '../../../services/NostrToolsAdapter';
import { escapeHtml } from '../../../helpers/escapeHtml';
import { formatGroupChatContent } from '../../../helpers/formatGroupChatContent';
import { getTag, getTagValues } from '../../../helpers/tagUtils';
import {
  DittoFeatureRenderer,
  DITTO_GEOCACHE_KIND,
} from './DittoFeatureRenderer';
import {
  SatelliteSiteRenderer,
  isSatelliteEarthKind,
} from './SatelliteSiteRenderer';
import { ArmadaInviteRenderer } from './ArmadaInviteRenderer';
import { SnoRenderer } from './SnoRenderer';
import { MusicTrackRenderer } from './MusicTrackRenderer';
import { MusicPlaylistRenderer } from './MusicPlaylistRenderer';
import { NoteMenu } from '../NoteMenu';
import { getViewNavigationController } from '../../../services/ViewNavigationController';

/** Armada / Concord encrypted community invite bundle (CORD-05). */
const ARMADA_INVITE_KIND = 33301;
/** SNO "Simple Nostr Objects" (DECK-0003 draft) — self-contained 3D model. */
const SNO_OBJECT_KIND = 33331;
/** NIP-29 group chat message — rendered as readable text, not "unsupported". */
const GROUP_CHAT_KIND = 9;
/**
 * Kind 30817 — custom/community NIPs and app capability profiles (NostrHub
 * "nostrnips" convention): an addressable event whose content is a Markdown
 * document, `d` tag = NIP identifier. Capability profiles (e.g. NoorNote's own
 * `d=noornote` event) instead carry `k` tags listing the kinds they support.
 * Rendered as a titled notice card instead of the bare "unsupported kind"
 * fallback — NoorNote publishes this kind itself, so it must not look alien.
 */
const CUSTOM_NIP_KIND = 30817;

/** Best title for a kind-30817 card: title tag → first markdown heading → d tag. */
function customNipTitleFromEvent(event: NostrEvent): string {
  const title = getTag(event.tags, 'title');
  if (title) return title;
  const heading = event.content.match(/^#\s+(.+)$/m)?.[1];
  if (heading?.trim()) return heading.trim();
  return getTag(event.tags, 'd') || '';
}

/** Capability profiles declare supported kinds via k tags; NIP documents don't. */
function customNipLabel(tags: string[][] | undefined): string {
  return getTagValues(tags, 'k').length > 0
    ? 'Capability profile'
    : 'Community NIP';
}

export class UnsupportedKindRenderer {
  /**
   * Render unsupported kind fallback element
   */
  static render(note: ProcessedNote, _opts: NoteUIOptions): HTMLElement {
    // Ditto geocache (kind 37516): show a dedicated "open in Ditto" notice
    // instead of a generic "unsupported kind" + njump link.
    if (note.rawEvent.kind === DITTO_GEOCACHE_KIND) {
      return DittoFeatureRenderer.render(note.rawEvent);
    }
    // Satellite Earth NAP kinds (35128 settings / 35129 pages): dedicated
    // "open on Satellite Earth" notice with the page title from the title tag.
    if (
      note.rawEvent.kind !== undefined &&
      isSatelliteEarthKind(note.rawEvent.kind)
    ) {
      return SatelliteSiteRenderer.render(note.rawEvent);
    }
    // Armada invite bundle reached as a raw event (rare — normally the
    // addressable-quote path intercepts it via QuotedNoteRenderer's
    // kind-33301 branch before we land here). No URL fragment is available
    // on the raw event, so this is the static "Encrypted community" card.
    if (note.rawEvent.kind === ARMADA_INVITE_KIND) {
      return ArmadaInviteRenderer.renderFromEvent(note.rawEvent);
    }
    // SNO 3D object (kind 33331): QuotedNoteRenderer routes every fetched
    // addressable kind that has no dedicated quote branch here — the note is
    // fully processed, so hand it to the real renderer instead of the
    // "unsupported" fallback.
    if (note.rawEvent.kind === SNO_OBJECT_KIND) {
      return SnoRenderer.render(note, _opts);
    }
    // Music track (kind 36787) / playlist (kind 34139): same pattern as SNO —
    // NoteProcessor already classified the event, so render the real card
    // instead of the "unsupported" fallback (podtunes/nostria convention).
    if (note.rawEvent.kind === 36787) {
      return MusicTrackRenderer.render(note, _opts);
    }
    if (note.rawEvent.kind === 34139) {
      return MusicPlaylistRenderer.render(note, _opts);
    }
    // NIP-29 group chat message (lives on group relays, not renderable here):
    // show the message text with a "Group chat" prefix instead of a bare
    // "unsupported kind" card. No "open in another client" button — jump
    // clients don't render kind 9 either.
    if (note.rawEvent.kind === GROUP_CHAT_KIND) {
      const content = formatGroupChatContent(note.rawEvent.content || '');
      const maxLength = 280;
      const snippet =
        content.length > maxLength
          ? `${content.slice(0, maxLength)}…`
          : content;
      const element = document.createElement('div');
      element.className = 'note-card note-card--unsupported';
      if (note.id) element.dataset.eventId = note.id;
      element.innerHTML = `
        <div class="unsupported-kind">
          <div class="unsupported-kind__message">
            ${snippet ? `Group chat: ${escapeHtml(snippet)}` : 'Group chat'}
          </div>
        </div>
      `;
      return element;
    }

    // Kind 30817 (custom/community NIPs + capability profiles): titled notice
    // card with an njump link — njump renders the markdown document. See the
    // CUSTOM_NIP_KIND doc comment for the event shape.
    if (note.rawEvent.kind === CUSTOM_NIP_KIND) {
      const title = customNipTitleFromEvent(note.rawEvent) || 'Community NIP';
      const nevent = note.id ? encodeNevent(note.id) : '';
      const njumpUrl = nevent ? `https://njump.me/${nevent}` : '';
      const element = document.createElement('div');
      element.className = 'note-card note-card--unsupported';
      if (note.id) element.dataset.eventId = note.id;
      element.innerHTML = `
        <div class="unsupported-kind">
          <div class="unsupported-kind__message">
            ${customNipLabel(note.rawEvent.tags)}: ${escapeHtml(title)}
          </div>
          ${
            njumpUrl
              ? `
          <a href="${njumpUrl}" target="_blank" rel="noopener noreferrer" class="btn-v2 btn-v2--filled">
            ↗ Open in another client
          </a>
        `
              : ''
          }
        </div>
      `;
      return UnsupportedKindRenderer.withCardChrome(element, note);
    }

    const element = document.createElement('div');
    element.className = 'note-card note-card--unsupported';
    if (note.id) element.dataset.eventId = note.id;

    const kind = note.rawEvent.kind;
    const nevent = note.id ? encodeNevent(note.id) : '';
    const njumpUrl = nevent ? `https://njump.me/${nevent}` : '';

    element.innerHTML = `
      <div class="unsupported-kind">
        <div class="unsupported-kind__message">
          Unsupported event kind ${kind}
        </div>
        ${
          njumpUrl
            ? `
          <a href="${njumpUrl}" target="_blank" rel="noopener noreferrer" class="btn-v2 btn-v2--filled">
            ↗ Open in another client
          </a>
        `
            : ''
        }
      </div>
    `;

    return UnsupportedKindRenderer.withCardChrome(element, note);
  }

  /**
   * Shared chrome for fallback cards that carry the full raw event: a minimal
   * 3-dot menu (copy ids / view raw JSON — no kind-specific actions) and
   * click-through to SNV, where this same card renders with replies below it.
   * Same interaction contract as supported cards in NoteStructureBuilder;
   * links and buttons (menu trigger, external actions) never navigate.
   */
  private static withCardChrome(
    element: HTMLElement,
    note: ProcessedNote
  ): HTMLElement {
    const eventId = note.id || note.rawEvent.id;
    const authorPubkey = note.rawEvent.pubkey;
    if (!eventId || !authorPubkey) return element;

    element.appendChild(
      new NoteMenu({
        eventId,
        authorPubkey,
        rawEvent: note.rawEvent,
        mode: 'minimal',
      }).getTrigger()
    );

    element.addEventListener('mousedown', e => {
      const target = e.target as HTMLElement;
      if (
        target.tagName === 'A' ||
        target.tagName === 'BUTTON' ||
        target.closest('a') ||
        target.closest('button')
      ) {
        return;
      }
      getViewNavigationController().openView(
        'single-note',
        encodeNevent(eventId),
        e
      );
    });

    return element;
  }

  /**
   * Render the same fallback straight from a decoded naddr coordinate — used by
   * the addressable-quote routing, which only has the coordinate (no fetched
   * event). Keeps addressable events that aren't a supported kind (e.g. a
   * proprietary community kind) out of the article renderer: same card, "open in
   * another client" points at the naddr on njump. Ditto geocache and Satellite
   * Earth site pages keep their own dedicated notice.
   */
  static renderFromCoordinate(
    kind: number,
    pubkey: string,
    identifier: string
  ): HTMLElement {
    if (kind === DITTO_GEOCACHE_KIND) {
      return DittoFeatureRenderer.renderFromCoordinate(
        kind,
        pubkey,
        identifier
      );
    }
    if (isSatelliteEarthKind(kind)) {
      return SatelliteSiteRenderer.renderFromCoordinate(
        kind,
        pubkey,
        identifier
      );
    }
    // Armada invite bundle as a coordinate fallback (no fragment available —
    // static card). QuotedNoteRenderer normally intercepts kind 33301 before
    // we reach this branch.
    if (kind === ARMADA_INVITE_KIND) {
      // Reconstruct the naddr; ArmadaInviteRenderer.renderFromCoordinate handles it.
      const naddr = encodeNaddr({ kind, pubkey, identifier, relays: [] });
      return ArmadaInviteRenderer.renderFromCoordinate(naddr, undefined);
    }

    // Kind 30817 coordinate fallback: no event fetched, so no k tags to
    // detect a capability profile — default to the "Community NIP" label and
    // use the d identifier as the title.
    if (kind === CUSTOM_NIP_KIND) {
      const naddr = encodeNaddr({ kind, pubkey, identifier, relays: [] });
      const element = document.createElement('div');
      element.className = 'note-card note-card--unsupported';
      element.innerHTML = `
        <div class="unsupported-kind">
          <div class="unsupported-kind__message">
            Community NIP: ${escapeHtml(identifier || 'Community NIP')}
          </div>
          <a href="https://njump.me/${naddr}" target="_blank" rel="noopener noreferrer" class="btn-v2 btn-v2--filled">
            ↗ Open in another client
          </a>
        </div>
      `;
      return element;
    }

    const element = document.createElement('div');
    element.className = 'note-card note-card--unsupported';

    const naddr = encodeNaddr({ kind, pubkey, identifier, relays: [] });
    const njumpUrl = `https://njump.me/${naddr}`;

    element.innerHTML = `
      <div class="unsupported-kind">
        <div class="unsupported-kind__message">
          Unsupported event kind ${kind}
        </div>
        <a href="${njumpUrl}" target="_blank" rel="noopener noreferrer" class="btn-v2 btn-v2--filled">
          ↗ Open in another client
        </a>
      </div>
    `;

    return element;
  }
}
