/**
 * BadgeAwardRenderer — Renders NIP-58 Badge Award events (kind 8).
 *
 * Shows a compact badge card: thumbnail + name + description + awardee count.
 * The badge definition (kind:30009) is fetched async via BadgeOrchestrator —
 * the card starts with the slug as placeholder and upgrades once the
 * definition arrives.
 */

import type { ProcessedNote, NoteUIOptions } from '../types/NoteTypes';
import { NoteStructureBuilder } from './NoteStructureBuilder';
import { UserProfileService } from '../../../services/UserProfileService';
import { hexToNpub } from '../../../helpers/nip19';
import { escapeHtml, escapeHtmlAttr } from '../../../helpers/escapeHtml';
import { ModuleLoader } from '../../../core/ModuleLoader';
import { _, tn } from '../../../i18n';
import type { ProfileModuleApi } from '../../../modules/profile/contracts';

export class BadgeAwardRenderer {
  static render(note: ProcessedNote, opts: NoteUIOptions): HTMLElement {
    const { element } = NoteStructureBuilder.build(
      note,
      {
        cssClass: 'note-card--badge-award',
        footerLabel: '',
        renderQuotedNotes: false,
      },
      opts
    );

    const badgeData = note.badgeData;
    if (badgeData) {
      const awardees = badgeData.awardees ?? [];
      const body = element.querySelector('.event-content');
      if (body) {
        body.innerHTML = BadgeAwardRenderer.buildSkeletonHtml(
          badgeData.slug,
          awardees
        );
        BadgeAwardRenderer.upgradeWithDefinition(
          body as HTMLElement,
          badgeData.coordinate
        );
        BadgeAwardRenderer.upgradeAwardeeNames(body as HTMLElement, awardees);
      }
    }

    return element;
  }

  static renderInlineCard(
    event: import('@nostr-dev-kit/ndk').NostrEvent
  ): HTMLElement {
    const aTag = event.tags.find(t => t[0] === 'a');
    const coordinate = aTag?.[1] ?? '';
    const parts = coordinate.split(':');
    const slug = parts.length >= 3 ? parts.slice(2).join(':') : 'badge';
    const awardees = event.tags
      .filter(t => t[0] === 'p' && t[1])
      .map(t => t[1]!) as string[];

    const card = document.createElement('div');
    card.className = 'badge-award-card';
    card.innerHTML = BadgeAwardRenderer.buildSkeletonHtml(slug, awardees);

    BadgeAwardRenderer.upgradeWithDefinition(card, coordinate);
    BadgeAwardRenderer.upgradeAwardeeNames(card, awardees);

    return card;
  }

  /** Shared with ProfileBadgesRenderer (kind 10008 accepted-badge cards).
   *  `awardees = null` omits the recipient line entirely — the Profile
   *  Badges list event carries no awardee info of its own. */
  public static buildSkeletonHtml(
    slug: string,
    awardees: string[] | null
  ): string {
    const countLabel =
      awardees === null
        ? ''
        : tn('%s recipient', '%s recipients', awardees.length);
    const awardeesRow =
      awardees === null
        ? ''
        : `<div class="badge-award__awardees">${escapeHtml(countLabel)}</div>`;

    // NOTE: whitespace-free markup — .event-content uses white-space:pre-wrap,
    // so newlines between tags would render as extra line boxes and stretch
    // the card.
    return [
      '<div class="badge-award">',
      '<div class="badge-award__thumb"></div>',
      '<div class="badge-award__info">',
      `<div class="badge-award__name">${escapeHtml(slug)}</div>`,
      '<div class="badge-award__desc"></div>',
      awardeesRow,
      '</div>',
      '</div>',
    ].join('');
  }

  /**
   * Shared with ProfileBadgesRenderer: fill a `.badge-award` card from a
   * resolved badge definition (name, description, thumb, issuer link).
   */
  public static applyDefinition(
    card: HTMLElement,
    def: import('../../../services/orchestration/BadgeOrchestrator').BadgeDefinition
  ): void {
    const nameEl = card.querySelector('.badge-award__name');
    if (nameEl) nameEl.textContent = def.name;

    const descEl = card.querySelector('.badge-award__desc');
    if (descEl && def.description) {
      const truncated =
        def.description.length > 120
          ? `${def.description.slice(0, 120)}…`
          : def.description;
      descEl.textContent = truncated;
    }

    const thumbEl = card.querySelector('.badge-award__thumb') as HTMLElement;
    if (thumbEl) {
      const imgUrl = def.thumb || def.image;
      if (imgUrl) {
        thumbEl.innerHTML = `<img src="${escapeHtmlAttr(imgUrl)}" alt="${escapeHtmlAttr(def.name)}" loading="lazy" />`;
      } else {
        thumbEl.textContent = '🏅';
        thumbEl.classList.add('badge-award__thumb--emoji');
      }
    }

    const issuerNpub = hexToNpub(def.issuerPubkey);
    if (issuerNpub) {
      const nameDisplay = card.querySelector('.badge-award__name');
      if (nameDisplay && !card.querySelector('.badge-award__issuer')) {
        const issuerEl = document.createElement('div');
        issuerEl.className = 'badge-award__issuer';
        // Cached name first (falls back to @npub… when cold), then the
        // async profile fetch upgrades the anchor — same pattern as
        // upgradeAwardeeNames below.
        const profile = UserProfileService.getInstance().getCachedProfile(
          def.issuerPubkey
        );
        const issuerName = UserProfileService.displayNameOf(
          profile,
          def.issuerPubkey
        );
        issuerEl.innerHTML = _(
          'by %s',
          `<a href="/profile/${issuerNpub}" class="mention-link" data-profile-pubkey="${def.issuerPubkey}">${escapeHtml(issuerName)}</a>`
        );
        nameDisplay.insertAdjacentElement('afterend', issuerEl);
        UserProfileService.getInstance()
          .getUserProfile(def.issuerPubkey)
          .then(fresh => {
            const resolved = UserProfileService.displayNameOf(
              fresh,
              def.issuerPubkey
            );
            const anchor = issuerEl.querySelector('a');
            if (anchor && resolved) anchor.textContent = resolved;
          })
          .catch(() => {
            /* keep the @npub fallback */
          });
      }
    }
  }

  private static upgradeWithDefinition(
    container: HTMLElement,
    coordinate: string
  ): void {
    if (!coordinate) return;
    ModuleLoader.getInstance()
      .getApi<ProfileModuleApi>('profile')
      ?.fetchBadgeDefinition(coordinate)
      .then(def => {
        if (!def) return;
        BadgeAwardRenderer.applyDefinition(container, def);
      })
      .catch(() => {
        /* definition not found — slug stays as fallback */
      });
  }

  private static upgradeAwardeeNames(
    container: HTMLElement,
    awardees: string[]
  ): void {
    if (awardees.length === 0) return;
    const awardeesEl = container.querySelector('.badge-award__awardees');
    if (!awardeesEl) return;

    const profileService = UserProfileService.getInstance();
    const MAX_SHOWN = 3;
    const shown = awardees.slice(0, MAX_SHOWN);

    Promise.all(shown.map(pk => profileService.getUserProfile(pk)))
      .then(profiles => {
        const parts: string[] = [];
        for (let i = 0; i < shown.length; i++) {
          const pk = shown[i]!;
          const npub = hexToNpub(pk);
          const name = UserProfileService.displayNameOf(
            profiles[i] ?? null,
            pk
          );
          if (npub) {
            parts.push(
              `<a href="/profile/${npub}" class="mention-link" data-profile-pubkey="${pk}">${escapeHtml(name)}</a>`
            );
          }
        }
        const remaining = awardees.length - MAX_SHOWN;
        if (remaining > 0) parts.push(_('+%s more', String(remaining)));
        awardeesEl.innerHTML = _('Awarded to %s', parts.join(', '));
      })
      .catch(() => {
        /* keep count-only fallback */
      });
  }
}
