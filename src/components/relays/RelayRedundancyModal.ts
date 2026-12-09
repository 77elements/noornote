/**
 * RelayRedundancyModal — dumb UI of the Relay-Redundancy Guard
 * (docs/todos/relay-redundancy-guard.md §5). Receives a
 * 'relays:redundancy-issue' payload, live-checks the suggested relays,
 * and lets the user add & publish them (facade apply path) or decline
 * at their own risk (decline persistence in the facade).
 *
 * Instantiated ONLY in App.ts next to RelayConsentModal (component
 * layer — the facade service must not import components). It only
 * reacts to 'relays:redundancy-issue', which is never emitted while
 * the facade's kill-switch flag is off.
 *
 * Forced decision like RelayConsentModal: no overlay/esc close — a
 * silent close would re-trigger on the next evaluation and nag.
 *
 * Transport-guard exception (raw WebSocket): the live-check is an
 * OPEN-ONLY reachability probe — no REQ/EVENT traffic, socket closed
 * immediately after the open/error signal, ≤3 short-lived sockets,
 * user-consented via the visible dialog. Cannot ride the NDK pool:
 * the probe must answer "does THIS relay's websocket handshake
 * complete right now" precisely because the pool may hold dead
 * relays (same rationale as the documented nip46RelayPool probe).
 */

import type {
  RelayReachabilityPayload,
  RelayRedundancyPayload,
} from '../../core/events';
import { _ } from '../../i18n';
import { escapeHtml } from '../../helpers/escapeHtml';
import { TypedEventBus } from '../../core/TypedEventBus';
import { ModalService } from '../../services/ModalService';
import { ToastService } from '../../services/ToastService';
import {
  applySuggestions,
  checkRelayReachable,
  declineCurrentIssue,
  republishLocalLists,
  declineLiveIssue,
  replaceRelay,
} from '../../services/relayRedundancy';

/** Compact relay-role flags, relay-consent "(r/w)" style. Technical
 * terms, untranslated by design (like the consent columns). */
function flagsOf(types: string[] | undefined): string {
  if (!types || types.length === 0) return '';
  const map: Record<string, string> = { read: 'r', write: 'w', inbox: 'i' };
  return types.map(type => map[type] ?? type[0]).join('/');
}

export class RelayRedundancyModal {
  private static instance: RelayRedundancyModal | null = null;

  private eventBus: TypedEventBus;
  private modalService: ModalService;
  private subId: string | null = null;
  private liveSubId: string | null = null;
  private visible = false;
  private liveVisible = false;
  /** urls the live-check confirmed reachable (offered for apply). */
  private reachable = new Set<string>();
  private currentPayload: RelayRedundancyPayload | null = null;
  /** Payload of the currently open live-check dialog (add/replace). */
  private currentLive: RelayReachabilityPayload | null = null;

  private constructor() {
    this.eventBus = TypedEventBus.getInstance();
    this.modalService = ModalService.getInstance();
    this.subId = this.eventBus.on('relays:redundancy-issue', payload => {
      void this.show(payload);
    });
    this.liveSubId = this.eventBus.on('relays:reachability-issue', payload => {
      void this.showLive(payload);
    });
  }

  public static reset(): void {
    RelayRedundancyModal.instance?.destroy();
    RelayRedundancyModal.instance = null;
  }

  public static getInstance(): RelayRedundancyModal {
    if (!RelayRedundancyModal.instance) {
      RelayRedundancyModal.instance = new RelayRedundancyModal();
    }
    return RelayRedundancyModal.instance;
  }

  public destroy(): void {
    if (this.subId) {
      this.eventBus.off(this.subId);
      this.subId = null;
    }
    if (this.liveSubId) {
      this.eventBus.off(this.liveSubId);
      this.liveSubId = null;
    }
    this.visible = false;
    this.liveVisible = false;
    this.currentPayload = null;
    this.currentLive = null;
    this.reachable.clear();
  }

  // ── Live check — centralized in the relay pool (plan §9) ──

  // ── Dialog ───────────────────────────────────────────────

  private async show(payload: RelayRedundancyPayload): Promise<void> {
    // Trigger events (relay:health:updated fires per relay every second)
    // re-run evaluate() constantly. Re-render ONLY for a failed-apply
    // retry payload (facade rolled back + suggests a DIFFERENT relay);
    // identical payloads must never re-render the open dialog — that
    // made it flicker open/close every second.
    if (this.visible && !payload.retryAfterFailure) return;
    if (this.visible) this.modalService.hide();
    this.visible = true;
    this.currentPayload = payload;
    this.reachable.clear();

    const parts: string[] = [];
    if (payload.writeIssue) {
      parts.push(
        _('Only %s write relay(s) active', String(payload.configWriteCount))
      );
    }
    if (payload.inboxIssue) {
      parts.push(
        payload.publishedInboxCount > 0
          ? _(
              'Published DM inbox list has only %s relay(s)',
              String(payload.publishedInboxCount)
            )
          : _(
              'Only %s DM inbox relay(s) configured',
              String(payload.configInboxCount)
            )
      );
    }

    // Promote-only payload → the fix changes roles of EXISTING relays;
    // add-involving payload → new relays come on top. Republish-only →
    // the local set is fine, only the published copy is thin.
    const applyLabel = payload.republishOnly
      ? _('Republish')
      : payload.suggestions.some(suggestion => suggestion.kind === 'promote')
        ? _('Modify & publish')
        : _('Add & publish');
    const suggestLabel = payload.republishOnly
      ? _(
          'Your local relay list already meets the minimum. The published copy is thin, republish it so other clients see your full list.'
        )
      : payload.suggestions.every(suggestion => suggestion.kind === 'promote')
        ? _(
            'Suggested changes to your existing relays (checked for availability):'
          )
        : _('Suggested free relays (checked for availability):');

    this.modalService.show({
      title: _('Thin relay setup detected'),
      content: `
        <div class="relay-redundancy">
          <p class="relay-redundancy__intro">${escapeHtml(
            _(
              'Reliable functionality needs at least 2 write relays and a published DM inbox of at least 2 relays. Otherwise your content can become invisible and DMs may not reach you.'
            )
          )}</p>
          <ul class="relay-redundancy__issues">
            ${parts.map(part => `<li>${escapeHtml(part)}</li>`).join('')}
          </ul>
          ${
            payload.retryAfterFailure
              ? `<p class="relay-redundancy__failure">${escapeHtml(
                  _(
                    "Relay publishing didn't succeed — the change was rolled back."
                  )
                )}</p>`
              : ''
          }
          <p class="relay-redundancy__suggest">${escapeHtml(suggestLabel)}</p>
          <div class="relay-redundancy__list" data-redundancy-list></div>
          <div class="relay-redundancy__actions">
            <button class="btn-v2 btn-v2--outline" data-action="redundancy-decline">${escapeHtml(
              _('Decline (at your own risk)')
            )}</button>
            <button class="btn-v2 btn-v2--filled" data-action="redundancy-apply">
              <span class="btn__text">${escapeHtml(applyLabel)}</span>
              <span class="btn__loading pulsate"><svg aria-hidden="true"><use href="#icon-spinner"/></svg>${escapeHtml(
                _('Publishing...')
              )}</span>
            </button>
          </div>
        </div>
      `,
      width: '560px',
      closeOnOverlay: false,
      closeOnEsc: false,
    });

    document
      .querySelector('[data-action="redundancy-decline"]')
      ?.addEventListener('click', () => {
        this.decline();
      });
    document
      .querySelector('[data-action="redundancy-apply"]')
      ?.addEventListener('click', () => {
        void this.apply();
      });

    await this.renderSuggestions(payload);
  }

  /** Render candidate rows as they resolve; unreachable ones vanish. */
  private async renderSuggestions(
    payload: RelayRedundancyPayload
  ): Promise<void> {
    const list = document.querySelector('[data-redundancy-list]');
    if (!list || this.currentPayload !== payload) return;

    // Republish-only: the explanation replaces the suggestions list; the
    // apply button stays enabled (there is nothing to probe).
    if (payload.republishOnly) {
      this.updateApplyButton();
      return;
    }

    if (payload.suggestions.length === 0) {
      list.innerHTML = `<p class="relay-redundancy__empty">${escapeHtml(
        _('No suggestion available — please add relays manually in Settings.')
      )}</p>`;
      this.updateApplyButton();
      return;
    }

    list.innerHTML = payload.suggestions
      .map(
        (suggestion, index) => `
        <div class="relay-redundancy__item">
          <span class="relay-redundancy__url">${escapeHtml(
            suggestion.url.replace(/^wss?:\/\//, '')
          )}</span>
          ${
            suggestion.kind === 'promote'
              ? `<span class="relay-redundancy__roles">${escapeHtml(
                  `${flagsOf(suggestion.currentTypes)} → ${flagsOf(
                    Array.from(
                      new Set([
                        ...(suggestion.currentTypes ?? []),
                        ...suggestion.roles,
                      ])
                    )
                  )}`
                )}</span>`
              : ''
          }
          <span class="relay-redundancy__status" data-redundancy-status="${index}">${escapeHtml(
            _('checking…')
          )}</span>
        </div>
      `
      )
      .join('');

    const results = await Promise.all(
      payload.suggestions.map(suggestion => checkRelayReachable(suggestion.url))
    );

    if (this.currentPayload !== payload) return; // dialog superseded

    payload.suggestions.forEach((suggestion, index) => {
      if (results[index]) this.reachable.add(suggestion.url);
      const status = document.querySelector(
        `[data-redundancy-status="${index}"]`
      );
      if (!status) return;
      if (results[index]) {
        status.textContent = _('reachable ✓');
      } else {
        // Unreachable candidates are not offered (plan §5).
        const row = status.closest('.relay-redundancy__item');
        if (row) row.remove();
      }
    });

    if (this.reachable.size === 0) {
      list.innerHTML = `<p class="relay-redundancy__empty">${escapeHtml(
        _(
          'None of the suggested relays is reachable right now — please add relays manually in Settings.'
        )
      )}</p>`;
    }
    this.updateApplyButton();
  }

  private updateApplyButton(): void {
    const applyBtn = document.querySelector(
      '[data-action="redundancy-apply"]'
    ) as HTMLButtonElement | null;
    if (applyBtn) {
      // Republish-only needs no reachable candidate — always enabled.
      applyBtn.disabled =
        !this.currentPayload?.republishOnly && this.reachable.size === 0;
    }
  }

  private async apply(): Promise<void> {
    if (!this.currentPayload) return;
    if (this.currentPayload.republishOnly) {
      const applyBtn = document.querySelector(
        '[data-action="redundancy-apply"]'
      ) as HTMLButtonElement | null;
      if (applyBtn) {
        applyBtn.classList.add('btn-v2--processing');
        applyBtn.disabled = true;
      }
      try {
        await republishLocalLists();
        this.close();
      } catch (error) {
        ToastService.show(_('Publishing the relay lists failed'), 'error');
        console.error('[RelayRedundancy] republish failed:', error);
        if (applyBtn) {
          applyBtn.classList.remove('btn-v2--processing');
          applyBtn.disabled = false;
        }
      }
      return;
    }
    const chosen = this.currentPayload.suggestions.filter(suggestion =>
      this.reachable.has(suggestion.url)
    );
    if (chosen.length === 0) return;
    const applyBtn = document.querySelector(
      '[data-action="redundancy-apply"]'
    ) as HTMLButtonElement | null;
    if (applyBtn) {
      // Zap-modal pattern: .btn-v2--processing owns the text↔loading swap.
      applyBtn.classList.add('btn-v2--processing');
      applyBtn.disabled = true;
    }
    try {
      await applySuggestions(chosen);
      this.close();
    } catch (error) {
      // Unexpected failure (not the ACK-retry flow): error toast, modal
      // stays open, no silent fail.
      ToastService.show(_('Publishing the relay lists failed'), 'error');
      console.error('[RelayRedundancy] apply failed:', error);
      if (applyBtn) {
        applyBtn.classList.remove('btn-v2--processing');
        applyBtn.disabled = false;
      }
    }
  }

  private decline(): void {
    if (this.currentPayload) {
      declineCurrentIssue(this.currentPayload);
      ToastService.show(_('Relay suggestion declined'), 'info');
    }
    this.close();
  }

  private close(): void {
    this.visible = false;
    this.currentPayload = null;
    this.reachable.clear();
    this.modalService.hide();
  }

  // ── Live-check dialogs (add / replace — Ok / Nein) ──

  private async showLive(payload: RelayReachabilityPayload): Promise<void> {
    if (this.visible || this.liveVisible) this.modalService.hide();
    this.visible = false;
    this.currentPayload = null;
    this.liveVisible = true;
    this.currentLive = payload;
    this.reachable.clear();

    const candidates =
      payload.kind === 'add' ? payload.suggestions : [payload.suggestion];
    const intro =
      payload.kind === 'add'
        ? _(
            'One of your relays is currently unreachable. I suggest adding the following relay to your configuration:'
          )
        : _(
            '%s has been unreachable for %s days. I suggest removing it permanently and using the following relay instead:',
            payload.url.replace(/^wss?:\/\//, ''),
            String(payload.days)
          );
    // Name the dead relays (2026-12-09 user report: "one of your relays"
    // is too vague). Same row style as the candidates, role flags in
    // the consent "(r/w)" convention. Empty when no configured write/
    // inbox relay went dark (deficit came from a never-configured role).
    const unreachableBlock =
      payload.kind === 'add' && payload.unreachable.length > 0
        ? `<p class="relay-redundancy__suggest">${escapeHtml(
            _('Currently unreachable:')
          )}</p>
          <div class="relay-redundancy__list">${payload.unreachable
            .map(
              dead => `
            <div class="relay-redundancy__item">
              <span class="relay-redundancy__url">${escapeHtml(
                dead.url.replace(/^wss?:\/\//, '')
              )}</span>
              <span class="relay-redundancy__roles">${escapeHtml(
                flagsOf(dead.roles)
              )}</span>
            </div>`
            )
            .join('')}</div>`
        : '';

    this.modalService.show({
      title:
        payload.kind === 'add'
          ? _('Relay not reachable')
          : _('Replace unreachable relay'),
      content: `
        <div class="relay-redundancy">
          <p class="relay-redundancy__intro">${escapeHtml(intro)}</p>
          ${unreachableBlock}
          <div class="relay-redundancy__list" data-reachability-list></div>
          <div class="relay-redundancy__actions">
            <button class="btn-v2 btn-v2--outline" data-action="reachability-decline">${escapeHtml(
              _('No')
            )}</button>
            <button class="btn-v2 btn-v2--filled" data-action="reachability-apply">
              <span class="btn__text">${escapeHtml(_('Ok'))}</span>
              <span class="btn__loading pulsate"><svg aria-hidden="true"><use href="#icon-spinner"/></svg>${escapeHtml(
                _('Publishing...')
              )}</span>
            </button>
          </div>
        </div>
      `,
      width: '560px',
      closeOnOverlay: false,
      closeOnEsc: false,
    });

    document
      .querySelector('[data-action="reachability-decline"]')
      ?.addEventListener('click', () => {
        if (this.currentLive) declineLiveIssue(this.currentLive);
        ToastService.show(_('Relay suggestion declined'), 'info');
        this.closeLive();
      });
    document
      .querySelector('[data-action="reachability-apply"]')
      ?.addEventListener('click', () => {
        void this.applyLive();
      });

    await this.renderLiveCandidates(candidates);
  }

  /** Render the candidate rows as they resolve; unreachable vanish. */
  private async renderLiveCandidates(
    candidates: Array<{ url: string; name?: string }>
  ): Promise<void> {
    const list = document.querySelector('[data-reachability-list]');
    if (!list || candidates.length === 0) {
      if (list) {
        list.innerHTML = `<p class="relay-redundancy__empty">${escapeHtml(
          _(
            'None of the suggested relays is reachable right now — please add relays manually in Settings.'
          )
        )}</p>`;
      }
      this.updateLiveApplyButton();
      return;
    }

    list.innerHTML = candidates
      .map(
        (candidate, index) => `
        <div class="relay-redundancy__item">
          <span class="relay-redundancy__url">${escapeHtml(
            candidate.url.replace(/^wss?:\/\//, '')
          )}</span>
          <span class="relay-redundancy__status" data-reachability-status="${index}">${escapeHtml(
            _('checking…')
          )}</span>
        </div>
      `
      )
      .join('');

    const results = await Promise.all(
      candidates.map(candidate => checkRelayReachable(candidate.url))
    );
    if (!this.liveVisible) return; // dialog superseded/closed

    candidates.forEach((candidate, index) => {
      if (results[index]) this.reachable.add(candidate.url);
      const status = document.querySelector(
        `[data-reachability-status="${index}"]`
      );
      if (!status) return;
      if (results[index]) {
        status.textContent = _('reachable ✓');
      } else {
        const row = status.closest('.relay-redundancy__item');
        if (row) row.remove();
      }
    });

    if (this.reachable.size === 0) {
      list.innerHTML = `<p class="relay-redundancy__empty">${escapeHtml(
        _(
          'None of the suggested relays is reachable right now — please add relays manually in Settings.'
        )
      )}</p>`;
    }
    this.updateLiveApplyButton();
  }

  private updateLiveApplyButton(): void {
    const applyBtn = document.querySelector(
      '[data-action="reachability-apply"]'
    ) as HTMLButtonElement | null;
    if (applyBtn) applyBtn.disabled = this.reachable.size === 0;
  }

  private async applyLive(): Promise<void> {
    const payload = this.currentLive;
    if (!payload) return;
    if (payload.kind === 'add') {
      const chosen = payload.suggestions.filter(suggestion =>
        this.reachable.has(suggestion.url)
      );
      if (chosen.length === 0) return;
      await this.runLiveApply(() => applySuggestions(chosen));
    } else {
      if (!this.reachable.has(payload.suggestion.url)) return;
      await this.runLiveApply(() =>
        replaceRelay(payload.url, payload.suggestion)
      );
    }
  }

  /** Shared Ok path: processing state, apply, close (or error toast). */
  private async runLiveApply(apply: () => Promise<void>): Promise<void> {
    const applyBtn = document.querySelector(
      '[data-action="reachability-apply"]'
    ) as HTMLButtonElement | null;
    if (applyBtn) {
      applyBtn.classList.add('btn-v2--processing');
      applyBtn.disabled = true;
    }
    try {
      await apply();
      this.closeLive();
    } catch (error) {
      ToastService.show(_('Publishing the relay lists failed'), 'error');
      console.error('[RelayRedundancy] live apply failed:', error);
      if (applyBtn) {
        applyBtn.classList.remove('btn-v2--processing');
        applyBtn.disabled = false;
      }
    }
  }

  private closeLive(): void {
    this.liveVisible = false;
    this.currentLive = null;
    this.reachable.clear();
    this.modalService.hide();
  }
}
