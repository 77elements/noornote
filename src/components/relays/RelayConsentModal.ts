/**
 * RelayConsentModal — the user decides when a PUBLISHED relay list
 * (NIP-65 kind 10002 / NIP-17 kind 10050) is newer than the local one
 * AND differs in content. No silent overwrite (the Amethyst lesson:
 * every client publishes kind 10002, so the curated local list must
 * never lose without a decision).
 *
 * Two clickable columns, plain lists: this device's relays vs. what
 * currently comes from the relays. Clicking a column adopts that list
 * — keeping the local one closes silently (timestamp advance, no
 * publish), adopting the remote one applies it locally with a short
 * toast. No third option by design (user decision 2026-11-28).
 *
 * Listens to 'relays:consent-required' (emitted by RelayConfig's
 * consent-gated syncFromRelays — login, ~15s after login, and every
 * 30 min).
 */

import { TypedEventBus } from '../../core/TypedEventBus';
import { ModalService } from '../../services/ModalService';
import { ToastService } from '../../services/ToastService';
import { RelayConfig, type RelayInfo } from '../../services/RelayConfig';
import type { RelayConsentPayload } from '../../core/events';
import { _ } from '../../i18n';

export class RelayConsentModal {
  private static instance: RelayConsentModal | null = null;

  private eventBus: TypedEventBus;
  private modalService: ModalService;
  private consentSubId: string | null = null;

  private constructor() {
    this.eventBus = TypedEventBus.getInstance();
    this.modalService = ModalService.getInstance();
    this.consentSubId = this.eventBus.on('relays:consent-required', payload => {
      this.show(payload);
    });
  }

  public static reset(): void {
    RelayConsentModal.instance?.destroy();
    RelayConsentModal.instance = null;
  }

  public static getInstance(): RelayConsentModal {
    if (!RelayConsentModal.instance) {
      RelayConsentModal.instance = new RelayConsentModal();
    }
    return RelayConsentModal.instance;
  }

  public destroy(): void {
    if (this.consentSubId) {
      this.eventBus.off(this.consentSubId);
      this.consentSubId = null;
    }
  }

  // ── Dialog ───────────────────────────────────────────────

  private show(consent: RelayConsentPayload): void {
    // Columns compare the read/write list (the NIP-65 relay list); when
    // ONLY the inbox list diverged, compare that one instead.
    const showInbox = !consent.relayList && !!consent.inboxList;
    const localAll = RelayConfig.getInstance().getAllRelays();
    const localRelays = showInbox
      ? localAll.filter(r => r.types.includes('inbox'))
      : localAll.filter(r => r.types.some(t => t !== 'inbox'));
    // NIP-65 (kind 10002) has NO inbox concept — inbox roles live in the
    // separate kind-10050 list, and the adopt path applies BOTH lists
    // together (applyRemoteRelayLists). So the remote column must show
    // the inbox flags merged in (display copy only) — otherwise the two
    // columns look contradictory while the underlying data is not (the
    // stale-red-dot lesson: display must reflect what will be applied).
    const adoptInboxUrls = new Set(
      (consent.inboxList?.relays ?? []).map(r => r.url)
    );
    const remoteRelays = showInbox
      ? (consent.inboxList?.relays ?? [])
      : (consent.relayList?.relays ?? []).map(r =>
          adoptInboxUrls.has(r.url) && !r.types.includes('inbox')
            ? { ...r, types: [...r.types, 'inbox' as const] }
            : r
        );

    this.modalService.show({
      title: _('Relay list changed'),
      content: `
        <div class="relay-consent">
          <p>${_('Two different relay lists. Click the one you want to keep.')}</p>
          <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 0.75rem;">
            ${this.renderColumn(
              _('This device'),
              localRelays,
              'relay-consent-keep'
            )}
            ${this.renderColumn(
              _('From relays'),
              remoteRelays,
              'relay-consent-adopt'
            )}
          </div>
        </div>
      `,
      width: '560px',
      closeOnOverlay: false,
      closeOnEsc: false,
    });

    setTimeout(() => {
      document
        .querySelector('[data-action="relay-consent-keep"]')
        ?.addEventListener('click', () => {
          this.decideKeep();
        });
      document
        .querySelector('[data-action="relay-consent-adopt"]')
        ?.addEventListener('click', () => {
          this.decideAdopt();
        });
    }, 0);
  }

  /** One clickable column: header + plain relay-url list. Each row shows
   * the host (wss:// prefix stripped) plus its permission flags, e.g.
   * "relay.primal.net (r/w)" — the properties are part of the diff the
   * user decides on, so both columns must show them. */
  private renderColumn(
    header: string,
    relays: RelayInfo[],
    action: string
  ): string {
    const items = relays
      .map(r => {
        const host = r.url.replace(/^wss?:\/\//, '').replace(/\/+$/, '');
        const flags = [
          r.types.includes('read') ? 'r' : '',
          r.types.includes('write') ? 'w' : '',
          r.types.includes('inbox') ? 'i' : '',
        ]
          .filter(Boolean)
          .join('/');
        return `<li style="padding: 0.2rem 0.35rem; overflow-wrap: break-word;">${host} (${flags})</li>`;
      })
      .join('');
    return `
      <div data-action="${action}" style="cursor: pointer; border: 2px solid var(--color-4); border-radius: 8px; padding: 0.6rem;" data-relay-consent-column onmouseenter="this.style.background='rgba(128,128,128,0.08)'" onmouseout="this.style.background='transparent'">
        <strong style="display: block; margin-bottom: 0.4rem;">${header}</strong>
        <ul style="list-style: none; margin: 0; padding: 0; font-size: 0.85em; max-height: 40vh; overflow-y: auto;">${items}</ul>
      </div>
    `;
  }

  // ── Decisions ────────────────────────────────────────────

  /**
   * Keep this device's list: nothing is published (user decision —
   * "muss gar nichts mehr gemacht werden"). Advancing the cache
   * timestamps makes the stale remote events lose every future sync
   * comparison; a REAL newer change from the other side re-asks.
   */
  private decideKeep(): void {
    RelayConfig.getInstance().markLocalRelayListPublished();
    this.modalService.hide();
  }

  /**
   * Adopt the remote list: it replaces the locally stored one (no
   * publish — it is already the published state). Short confirmation
   * toast after the modal closed.
   */
  private decideAdopt(): void {
    RelayConfig.getInstance().applyRemoteRelayLists();
    this.modalService.hide();
    ToastService.show(_('New relays applied'), 'success');
  }
}
