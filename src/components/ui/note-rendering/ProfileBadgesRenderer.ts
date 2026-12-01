/**
 * ProfileBadgesRenderer — Renders NIP-58 Profile Badges events
 * (kind 10008, legacy kind 30008 with `d=profile_badges`).
 *
 * Shows the badges the author has ACCEPTED: one badge card per a/e
 * pair (thumb + name + description + issuer), visually identical to
 * the kind-8 BadgeAward card. All referenced definitions resolve in
 * ONE batched relay round-trip via BadgeOrchestrator
 * (fetchBadgeDefinitions) — unresolvable coordinates keep the slug
 * placeholder.
 */

import type { ProcessedNote, NoteUIOptions } from '../types/NoteTypes';
import { NoteStructureBuilder } from './NoteStructureBuilder';
import { BadgeAwardRenderer } from './BadgeAwardRenderer';
import { ModuleLoader } from '../../../core/ModuleLoader';
import { UserProfileService } from '../../../services/UserProfileService';
import { _ } from '../../../i18n';
import type { ProfileModuleApi } from '../../../modules/profile/contracts';
import type { ProfileBadgeRef } from '../../../helpers/profileBadges';

export class ProfileBadgesRenderer {
  static render(note: ProcessedNote, opts: NoteUIOptions): HTMLElement {
    const { element } = NoteStructureBuilder.build(
      note,
      {
        cssClass: 'note-card--profile-badges',
        footerLabel: '',
        renderQuotedNotes: false,
      },
      opts
    );

    const refs = note.profileBadgesData?.refs ?? [];
    const body = element.querySelector('.event-content');
    if (!body) return element;

    if (refs.length === 0) {
      // An accepted list with zero pairs — the author declined every
      // badge (or a third-party client published an empty list).
      body.textContent = _('No accepted badges');
      return element;
    }

    // Plain sentence above the cards states the SEMANTIC of this event
    // ("alp accepted these badges") — normal text, no special styling.
    // It upgrades with the issuer name once the definitions resolve
    // ("Accepted badge from <issuer>").
    const kicker = document.createElement('p');
    kicker.textContent = _('Accepted badges');
    body.appendChild(kicker);

    const cards: HTMLElement[] = refs.map(ref => {
      const card = document.createElement('div');
      card.className = 'badge-award';
      card.innerHTML = BadgeAwardRenderer.buildSkeletonHtml(
        ProfileBadgesRenderer.slugOf(ref.coordinate),
        null
      );
      body.appendChild(card);
      return card;
    });

    ModuleLoader.getInstance()
      .getApi<ProfileModuleApi>('profile')
      ?.fetchBadgeDefinitions(refs.map(ref => ref.coordinate))
      .then(defs => {
        refs.forEach((ref, i) => {
          const def = defs.get(ref.coordinate);
          if (def) BadgeAwardRenderer.applyDefinition(cards[i]!, def);
        });
        ProfileBadgesRenderer.upgradeKicker(kicker, refs, defs);
      })
      .catch(() => {
        /* definitions not found — slug placeholders stay */
      });

    return element;
  }

  /** Upgrade the "Accepted badges" kicker with issuer names once the
   *  definitions are in: 1 badge → "Accepted badge from X"; several
   *  from one issuer → "Accepted N badges from X"; mixed issuers →
   *  "Accepted N badges". */
  private static upgradeKicker(
    kicker: HTMLElement,
    refs: ProfileBadgeRef[],
    defs: Map<
      string,
      import('../../../services/orchestration/BadgeOrchestrator').BadgeDefinition
    >
  ): void {
    const issuers = [
      ...new Set(
        refs
          .map(ref => defs.get(ref.coordinate)?.issuerPubkey)
          .filter((pk): pk is string => !!pk)
      ),
    ];
    if (issuers.length === 0) return;
    const n = refs.length;
    UserProfileService.getInstance()
      .getUserProfile(issuers[0]!)
      .then(profile => {
        const name = UserProfileService.displayNameOf(profile, issuers[0]!);
        if (n === 1) {
          kicker.textContent = _('Accepted badge from %s', name);
        } else if (issuers.length === 1) {
          kicker.textContent = _(
            'Accepted %1$s badges from %2$s',
            String(n),
            name
          );
        } else {
          kicker.textContent = _('Accepted %s badges', String(n));
        }
      })
      .catch(() => {
        /* keep the plain "Accepted badges" kicker */
      });
  }

  private static slugOf(coordinate: string): string {
    const parts = coordinate.split(':');
    return parts.length >= 3 ? parts.slice(2).join(':') : 'badge';
  }
}
