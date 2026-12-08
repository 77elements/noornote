/**
 * Shared Follow Pack member-list renderer.
 *
 * Renders a pack's members as a `ui-list` with per-user Follow/Unfollow
 * buttons. Used by FollowPackDetailView (always-on basic view), the Follow
 * Packs addon's FollowPackManager and the onboarding wizard — single source
 * of truth for member-row markup, follow-toggle behavior and the
 * last-activity sort.
 *
 * Follow/Unfollow writes only to local storage (list state). Syncing to
 * relays is driven by the user's normal list-save flow and is independent
 * of this helper.
 */

import type { FollowPack } from '../../helpers/parseFollowPack';
import { UserProfileService } from '../../services/UserProfileService';
import { Router } from '../../services/Router';
import { hexToNpub } from '../../helpers/nip19';
import { npubToUsername } from '../../helpers/npubToUsername';
import { escapeHtml, escapeHtmlAttr } from '../../helpers/escapeHtml';
import { sortMemberRowsByActivity } from './memberActivitySort';
import { _ } from '../../i18n';

export interface RenderFollowPackMembersOptions {
  /** Row click navigates to the member profile (pack view default).
   * The wizard passes false — routing mid-onboarding would mount the
   * target view underneath the fullscreen wizard container. */
  linkRows?: boolean;
  /** Fired after a row's follow state flipped — the follows list is
   * already updated when this runs (e.g. the wizard keeps its count
   * badge + Follow-All button in sync off this hook). */
  onToggle?: (pubkey: string, isFollowing: boolean) => void;
}

export async function renderFollowPackMembers(
  pack: FollowPack,
  container: HTMLElement,
  options?: RenderFollowPackMembersOptions
): Promise<void> {
  const profileService = UserProfileService.getInstance();
  const [profiles, { getFollowItems, setFollowItems, addMissingFollowItems }] =
    await Promise.all([
      profileService.getUserProfiles(pack.userPubkeys),
      import('../../lists/follows'),
    ]);

  const followedPubkeys = new Set(getFollowItems().map(f => f.pubkey));

  container.innerHTML = '';

  const list = document.createElement('div');
  list.className = 'ui-list';

  pack.userPubkeys.forEach(pubkey => {
    const profile = profiles.get(pubkey);
    const npub = hexToNpub(pubkey) || '';
    const name =
      profile?.display_name ||
      profile?.name ||
      npubToUsername(npub) ||
      npub.slice(0, 12);
    const picture = profile?.picture || '';
    const isFollowing = followedPubkeys.has(pubkey);

    const item = document.createElement('div');
    item.className = 'ui-list__item follow-packs__member-item';
    item.dataset.pubkey = pubkey;
    item.innerHTML = `
      <div class="follow-packs__member-content">
        <div class="follow-packs__member-avatar">
          <img class="profile-pic profile-pic--medium" src="${escapeHtmlAttr(picture)}" alt="${escapeHtmlAttr(name)}" width="40" height="40" loading="lazy" decoding="async" />
        </div>
        <div class="follow-packs__member-info">
          <div class="follow-packs__member-name">${escapeHtml(name)}</div>
          <div class="follow-packs__member-activity" data-activity></div>
        </div>
      </div>
      <button class="follow-packs__member-action-btn ${isFollowing ? 'btn-v2 btn-v2--outline' : 'btn-v2 btn-v2--filled'}"
              data-pubkey="${pubkey}">${isFollowing ? _('Unfollow') : _('Follow')}</button>
    `;

    if (options?.linkRows !== false) {
      item
        .querySelector('.follow-packs__member-content')
        ?.addEventListener('click', () => {
          if (npub) Router.getInstance().navigate(`/profile/${npub}`);
        });
    }

    const actionBtn = item.querySelector(
      '.follow-packs__member-action-btn'
    ) as HTMLButtonElement;
    actionBtn?.addEventListener('click', e => {
      e.stopPropagation();
      const currentFollows = getFollowItems();
      const alreadyFollowing = currentFollows.some(f => f.pubkey === pubkey);

      if (alreadyFollowing) {
        setFollowItems(currentFollows.filter(f => f.pubkey !== pubkey));
        actionBtn.textContent = _('Follow');
        actionBtn.className =
          'follow-packs__member-action-btn btn-v2 btn-v2--filled';
        options?.onToggle?.(pubkey, false);
      } else {
        setFollowItems(addMissingFollowItems(currentFollows, [pubkey]));
        actionBtn.textContent = _('Unfollow');
        actionBtn.className =
          'follow-packs__member-action-btn btn-v2 btn-v2--outline';
        options?.onToggle?.(pubkey, true);
      }
    });

    list.appendChild(item);
  });

  container.appendChild(list);

  // Progressive: list is shown in pack order first, then re-sorted so the most
  // recently active members rise to the top. Non-blocking — a slow/failed
  // activity fetch never holds up the list.
  void sortMemberRowsByActivity(list, pack.userPubkeys).catch(() => {
    /* non-fatal */
  });
}
