/**
 * CalendarEventEditor - create/edit modal for NIP-52 calendar events.
 *
 * All-day toggles between kind 31923 (timed) and 31922 (date-based).
 * Recurrence uses the NIP-52R frequency set (RRULE is built from the start
 * time). Publishing goes through CalendarPublishService (AuthService sign +
 * NostrTransport outbox publish). Delete routes through DeletionService.
 */

import { ModalService } from '../../services/ModalService';
import { ErrorService } from '../../services/ErrorService';
import { ToastService } from '../../services/ToastService';
import { Switch } from '../../components/ui/Switch';
import {
  NnDropdown,
  type DropdownOption,
} from '../../components/ui/NnDropdown';
import { decodeNip19 } from '../../services/NostrToolsAdapter';
import { escapeHtmlAttr } from '../../helpers/escapeHtml';
import {
  buildRecurrenceRule,
  parseRecurrenceRule,
  type RecurrenceFrequency,
} from '../../helpers/nip52/recurrence';
import {
  CalendarReminderService,
  humanizeLeadMinutes,
  LEAD_OPTIONS,
} from './CalendarReminderService';
import {
  CALENDAR_EVENT_TIME_KIND,
  type CalendarEventData,
} from '../../helpers/nip52/parser';
import {
  generateDTag,
  type CalendarEventDraft,
} from './CalendarPublishService';
import { _ } from '../../i18n';

const REPEAT_OPTIONS_RAW: DropdownOption[] = [
  { value: 'none', label: 'Does not repeat' }, // i18n-ok (translated at use site: repeatOptions()/Switch._(label))
  { value: 'daily', label: 'Daily' }, // i18n-ok (translated at use site: repeatOptions()/Switch._(label))
  { value: 'weekly', label: 'Weekly' }, // i18n-ok (translated at use site: repeatOptions()/Switch._(label))
  { value: 'weekdays', label: 'Every weekday (Mon–Fri)' }, // i18n-ok (translated at use site: repeatOptions()/Switch._(label))
  { value: 'monthly', label: 'Monthly' }, // i18n-ok (translated at use site: repeatOptions()/Switch._(label))
  { value: 'quarterly', label: 'Every 3 months' }, // i18n-ok (translated at use site: repeatOptions()/Switch._(label))
  { value: 'yearly', label: 'Yearly' }, // i18n-ok (translated at use site: repeatOptions()/Switch._(label))
];
/** Translated at use time (module const may not call _()). */
const repeatOptions = (): DropdownOption[] =>
  REPEAT_OPTIONS_RAW.map(o => ({ ...o, label: _(o.label) }));

function toDatetimeLocal(ms: number): string {
  // Local-time rendering for <input type="datetime-local">.
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function toLocalDateInput(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export class CalendarEventEditor {
  private allDaySwitch: Switch | null = null;
  private privateSwitch: Switch | null = null;
  private repeatDropdown: NnDropdown | null = null;
  private remindDropdown: NnDropdown | null = null;
  /** 'default' or minutes-as-string; persisted per event coordinate on save. */
  private remindValue = 'default';
  private repeatValue: RecurrenceFrequency | null;
  private isPrivate: boolean;
  /** Existing event being edited, or null when creating. */
  private readonly existing: CalendarEventData | null;
  private existingRepeat: RecurrenceFrequency | null = null;

  constructor(
    private readonly onSaved: () => void,
    existing?: CalendarEventData
  ) {
    this.existing = existing ?? null;
    this.isPrivate = existing?.isPrivate ?? false;
    if (existing?.rrule) {
      this.existingRepeat = parseRecurrenceRule(existing.rrule).frequency;
    }
    this.repeatValue = this.existingRepeat;
  }

  public open(): void {
    const content = document.createElement('div');
    content.className = 'calendar-addon-editor';

    const draft = this.initialDraft();
    content.innerHTML = `
      <div class="form__row">
        <label for="cal-editor-title">${_('Title')}</label>
        <input id="cal-editor-title" class="input input--title" type="text" maxlength="200" placeholder="${_('Event title')}" value="${escapeHtmlAttr(draft.title)}" />
      </div>
      <div class="form__row">
        <div id="cal-editor-allday"></div>
      </div>
      <div class="form__row">
        <div id="cal-editor-private"></div>
      </div>
      <div class="form__row" data-public-only${this.isPrivate ? ' hidden' : ''}>
        <label class="nn-checkbox nn-checkbox--label-left calendar-editor__share">
          <span class="setting__label">${_('Share in TL')}</span>
          <input type="checkbox" id="cal-editor-share" />
        </label>
        <p class="form__note" data-editor-note-share>${_('Publishes a timeline note linking to this event right after saving.')}</p>
      </div>
      <div class="form__row" data-when="timed">
        <label for="cal-editor-start">${_('Starts')}</label>
        <input id="cal-editor-start" class="input" type="datetime-local" />
      </div>
      <div class="form__row" data-when="timed">
        <label for="cal-editor-end">${_('Ends (optional)')}</label>
        <input id="cal-editor-end" class="input" type="datetime-local" />
      </div>
      <div class="form__row" data-when="allday" hidden>
        <label for="cal-editor-start-date">${_('Start date')}</label>
        <input id="cal-editor-start-date" class="datepicker" type="date" />
      </div>
      <div class="form__row" data-when="allday" hidden>
        <label for="cal-editor-end-date">${_('End date (optional, exclusive)')}</label>
        <input id="cal-editor-end-date" class="datepicker" type="date" />
      </div>
      <div class="form__row">
        <label for="cal-editor-location">${_('Location')}</label>
        <input id="cal-editor-location" class="input" type="text" maxlength="300" placeholder="${_('Address, link, room…')}" value="${escapeHtmlAttr(draft.location)}" />
      </div>
      <div class="form__row" data-private-only hidden>
        <label for="cal-editor-participants">${_('Participants (private invites)')}</label>
        <input id="cal-editor-participants" class="input" type="text" placeholder="${_('npub or hex pubkey, comma-separated')}" value="${escapeHtmlAttr((this.existing?.participants ?? []).join(', '))}" />
        <p class="form__note" data-editor-note>${_("They receive an encrypted invitation containing the event's view key.")}</p>
      </div>
      <div class="form__row">
        <label>${_('Repeat')}</label>
        <div id="cal-editor-repeat"></div>
      </div>
      <div class="form__row">
        <label>${_('Remind me')}</label>
        <div id="cal-editor-remind"></div>
        <p class="form__note" data-editor-note-remind></p>
      </div>
      <div class="form__row">
        <label for="cal-editor-desc">${_('Description')}</label>
        <textarea id="cal-editor-desc" class="textarea textarea--small" maxlength="5000" placeholder="${_('Details (visible to everyone, this is a public event)')}">${escapeHtmlAttr(draft.description)}</textarea>
      </div>
      <p class="form__note" data-editor-note>${
        this.isPrivate
          ? _(
              'Private event: NIP-44-encrypted, only readable by you. Syncs across your devices via your relays.'
            )
          : _('Public event: everyone on Nostr can read it.')
      }</p>
      <div class="calendar-addon-editor__actions l-row--split">
        <div>
          <button class="btn-v2 btn-v2--outline" type="button" data-action="cancel">${_('Cancel')}</button>
        </div>
        <div class="l-row">
          ${
            this.existing
              ? `<button class="btn-v2 btn-v2--filled btn-v2--danger" type="button" data-action="delete">${_('Delete')}</button>`
              : ''
          }
          <button class="btn-v2 btn-v2--filled" type="button" data-action="save">${this.existing ? _('Save changes') : _('Create event')}</button>
        </div>
      </div>
    `;

    // Fill time inputs AFTER innerHTML (values were not expressible inline
    // for datetime-local across browsers).
    const startInput =
      content.querySelector<HTMLInputElement>('#cal-editor-start')!;
    const endInput =
      content.querySelector<HTMLInputElement>('#cal-editor-end')!;
    const startDateInput = content.querySelector<HTMLInputElement>(
      '#cal-editor-start-date'
    )!;
    const endDateInput = content.querySelector<HTMLInputElement>(
      '#cal-editor-end-date'
    )!;
    if (draft.allDay) {
      startDateInput.value = toLocalDateInput(draft.startMs);
      if (draft.endMs !== null)
        endDateInput.value = toLocalDateInput(draft.endMs);
    } else {
      startInput.value = toDatetimeLocal(draft.startMs);
      if (draft.endMs !== null) endInput.value = toDatetimeLocal(draft.endMs);
    }

    // All-day switch.
    this.allDaySwitch = new Switch({
      label: 'All-day event', // i18n-ok (translated at use site: repeatOptions()/Switch._(label))
      checked: draft.allDay,
      onChange: checked => this.toggleAllDay(content, checked),
    });
    content.querySelector('#cal-editor-allday')!.innerHTML =
      this.allDaySwitch.render();
    this.allDaySwitch.setupEventListeners(content);
    this.applyWhenVisibility(content, draft.allDay);

    // Privacy: Switch on create; locked badge while editing (public/private
    // events cannot be converted — different kinds on the wire).
    if (!this.existing) {
      this.privateSwitch = new Switch({
        label: 'Private (encrypted)', // i18n-ok (translated at use site: repeatOptions()/Switch._(label))
        checked: false,
        onChange: checked => {
          this.isPrivate = checked;
          this.applyPrivateVisibility(content, checked);
          const note =
            content.querySelector<HTMLParagraphElement>('[data-editor-note]');
          if (note) {
            note.textContent = checked
              ? _(
                  'Private event: NIP-44-encrypted, only readable by you. Syncs across your devices via your relays.'
                )
              : _('Public event: everyone on Nostr can read it.');
          }
        },
      });
      const privateSlot = content.querySelector('#cal-editor-private');
      if (privateSlot) {
        privateSlot.innerHTML = this.privateSwitch.render();
        this.privateSwitch.setupEventListeners(content);
      }
      this.applyPrivateVisibility(content, this.isPrivate);
    } else if (this.isPrivate) {
      const privateSlot = content.querySelector('#cal-editor-private');
      if (privateSlot) {
        privateSlot.innerHTML = `<span class="badge">${_('Private (encrypted)')}</span>`;
      }
    }

    // Repeat dropdown.
    this.repeatDropdown = new NnDropdown({
      options: repeatOptions(),
      selectedValue: this.repeatValue ?? 'none',
      width: '100%',
      onChange: value => {
        this.repeatValue =
          value === 'none' ? null : (value as RecurrenceFrequency);
      },
    });
    content
      .querySelector('#cal-editor-repeat')!
      .appendChild(this.repeatDropdown.getElement());

    // Reminder lead: per-event override of the calendar default (local only).
    const reminderService = CalendarReminderService.getInstance();
    const defaultLead = reminderService.getDefaultLeadMin();
    const existingOverride = this.existing
      ? reminderService.getEventLeadOverride(this.existing.coordinate)
      : null;
    this.remindValue =
      existingOverride === null ? 'default' : String(existingOverride);
    this.remindDropdown = new NnDropdown({
      options: [
        {
          value: 'default',
          label:
            defaultLead === 0
              ? _('Calendar default (never)')
              : _(
                  'Calendar default (%s)',
                  humanizeLeadMinutes(defaultLead).replace(/^in /, '')
                ),
        },
        ...LEAD_OPTIONS.map(o => ({ ...o, label: _(o.label) })),
      ],
      selectedValue: this.remindValue,
      width: '100%',
      onChange: value => {
        this.remindValue = value;
      },
    });
    content
      .querySelector('#cal-editor-remind')!
      .appendChild(this.remindDropdown.getElement());

    // Actions.
    content
      .querySelector('[data-action="cancel"]')
      ?.addEventListener('click', () => ModalService.getInstance().hide());
    content
      .querySelector('[data-action="save"]')
      ?.addEventListener('click', () => {
        void this.save(content);
      });
    content
      .querySelector('[data-action="delete"]')
      ?.addEventListener('click', () => {
        void this.remove();
      });

    ModalService.getInstance().show({
      title: this.existing ? _('Edit event') : _('New calendar event'),
      content,
      width: '520px',
      onClose: () => this.destroy(),
    });
  }

  private initialDraft(): CalendarEventDraft {
    if (this.existing) {
      const location = this.existing.locations[0] ?? '';
      return {
        dTag: this.existing.dTag,
        allDay: this.existing.allDay,
        title: this.existing.title,
        description: this.existing.description,
        startMs: this.existing.startMs,
        endMs: this.existing.endMs,
        location,
        image: this.existing.image ?? '',
        repeat: this.existingRepeat,
      };
    }
    // Default: next full hour, 1 hour long.
    const now = new Date();
    const start = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate(),
      now.getHours() + 1
    );
    return {
      dTag: generateDTag(),
      allDay: false,
      title: '',
      description: '',
      startMs: start.getTime(),
      endMs: start.getTime() + 3600_000,
      location: '',
      image: '',
      repeat: null,
    };
  }

  private toggleAllDay(content: HTMLElement, allDay: boolean): void {
    // Carry the date across modes so the user does not lose their input.
    const timedStart =
      content.querySelector<HTMLInputElement>('#cal-editor-start')!;
    const startDate = content.querySelector<HTMLInputElement>(
      '#cal-editor-start-date'
    )!;
    if (allDay) {
      if (timedStart.value) {
        startDate.value = timedStart.value.slice(0, 10);
      } else {
        startDate.value = toLocalDateInput(Date.now());
      }
    } else if (startDate.value) {
      const previous = timedStart.value;
      timedStart.value = `${startDate.value}T${previous.slice(11, 16) || '09:00'}`;
    }
    this.applyWhenVisibility(content, allDay);
  }

  private applyWhenVisibility(content: HTMLElement, allDay: boolean): void {
    content.querySelectorAll<HTMLElement>('[data-when="timed"]').forEach(el => {
      el.hidden = allDay;
    });
    content
      .querySelectorAll<HTMLElement>('[data-when="allday"]')
      .forEach(el => {
        el.hidden = !allDay;
      });
  }

  /** Show/hide the participants row (private events only). */
  private applyPrivateVisibility(
    content: HTMLElement,
    isPrivate: boolean
  ): void {
    content.querySelectorAll<HTMLElement>('[data-private-only]').forEach(el => {
      el.hidden = !isPrivate;
    });
  }

  private readDraft(content: HTMLElement): CalendarEventDraft {
    const title =
      content.querySelector<HTMLInputElement>('#cal-editor-title')!.value;
    const description =
      content.querySelector<HTMLTextAreaElement>('#cal-editor-desc')!.value;
    const location = content.querySelector<HTMLInputElement>(
      '#cal-editor-location'
    )!.value;
    const allDay = this.allDaySwitch?.isChecked() ?? false;

    let startMs: number;
    let endMs: number | null;
    if (allDay) {
      const startDate = content.querySelector<HTMLInputElement>(
        '#cal-editor-start-date'
      )!.value;
      const endDate = content.querySelector<HTMLInputElement>(
        '#cal-editor-end-date'
      )!.value;
      startMs = Date.parse(`${startDate}T00:00:00Z`);
      endMs = endDate ? Date.parse(`${endDate}T00:00:00Z`) : null;
    } else {
      const startRaw =
        content.querySelector<HTMLInputElement>('#cal-editor-start')!.value;
      const endRaw =
        content.querySelector<HTMLInputElement>('#cal-editor-end')!.value;
      startMs = startRaw ? new Date(startRaw).getTime() : NaN;
      endMs = endRaw ? new Date(endRaw).getTime() : null;
    }

    const shareInput =
      content.querySelector<HTMLInputElement>('#cal-editor-share');
    return {
      dTag: this.existing?.dTag ?? generateDTag(),
      allDay,
      title,
      description,
      startMs,
      endMs,
      location,
      image: this.existing?.image ?? '',
      repeat: this.repeatValue,
      shareInTl: shareInput?.checked ?? false,
    };
  }

  private async save(content: HTMLElement): Promise<void> {
    const draft = this.readDraft(content);
    if (!draft.title.trim()) {
      ToastService.show(_('Please enter a title'), 'warning');
      return;
    }
    if (!Number.isFinite(draft.startMs)) {
      ToastService.show(_('Please pick a valid start'), 'warning');
      return;
    }

    const saveBtn = content.querySelector<HTMLButtonElement>(
      '[data-action="save"]'
    )!;
    saveBtn.disabled = true;
    try {
      if (this.isPrivate) {
        const { PrivateCalendarService } = await import(
          './PrivateCalendarService'
        );
        const participants = this.readParticipants(content);
        const previous = new Set(this.existing?.participants ?? []);
        const model =
          await PrivateCalendarService.getInstance().publishPrivateEvent({
            dTag: draft.dTag,
            title: draft.title.trim(),
            description: draft.description.trim(),
            startMs: draft.startMs,
            endMs: draft.endMs,
            location: draft.location.trim(),
            image: draft.image.trim(),
            rrule: draft.repeat
              ? buildRecurrenceRule({
                  frequency: draft.repeat,
                  startMs: draft.startMs,
                })
              : null,
            participants,
          });
        this.persistReminderLead(model.coordinate);
        // Phase 3b: gift-wrap invitations for new participants.
        const newParticipants = participants.filter(p => p && !previous.has(p));
        if (newParticipants.length > 0) {
          const { CalendarInviteService } = await import(
            './CalendarInviteService'
          );
          await CalendarInviteService.getInstance().sendInvites(
            model,
            newParticipants,
            ''
          );
        }
      } else {
        const { CalendarPublishService } = await import(
          './CalendarPublishService'
        );
        const signed =
          await CalendarPublishService.getInstance().publishEvent(draft);
        this.persistReminderLead(
          `${signed.kind}:${signed.pubkey}:${draft.dTag}`
        );
        if (draft.shareInTl) {
          await CalendarPublishService.getInstance().publishShareNote({
            kind: signed.kind ?? CALENDAR_EVENT_TIME_KIND,
            pubkey: signed.pubkey,
            dTag: draft.dTag,
          });
          ToastService.show(_('Shared in timeline'), 'success');
        }
      }
      ToastService.show(
        this.existing ? _('Event updated') : _('Event published'),
        'success'
      );
      ModalService.getInstance().hide();
      this.onSaved();
    } catch (error) {
      ErrorService.handle(
        error,
        'CalendarEventEditor.save',
        true,
        _('Could not save the event')
      );
      saveBtn.disabled = false;
    }
  }

  private async remove(): Promise<void> {
    if (!this.existing) return;
    const confirmed = await ModalService.getInstance().confirm({
      title: _('Delete event'),
      message: _(
        'Delete "%s"%s? A deletion request is published to relays.',
        this.existing.title || _('this event'),
        this.isPrivate ? '' : ` ${_('for everyone')}`
      ),
      confirmText: _('Delete'),
      confirmDestructive: true,
    });
    if (!confirmed) return;

    try {
      const ok = this.isPrivate
        ? await (
            await import('./PrivateCalendarService')
          ).PrivateCalendarService.getInstance().deletePrivateEvent(
            this.existing
          )
        : await (
            await import('./CalendarPublishService')
          ).CalendarPublishService.getInstance().deleteEvent(this.existing);
      if (!ok) {
        ToastService.show(_('Deletion was not acknowledged'), 'warning');
        return;
      }
      ToastService.show(_('Event deleted'), 'success');
      ModalService.getInstance().hide();
      this.onSaved();
    } catch (error) {
      ErrorService.handle(
        error,
        'CalendarEventEditor.remove',
        true,
        _('Could not delete the event')
      );
    }
  }

  /** Parse the participants input: comma/whitespace-separated npub or hex. */
  /**
   * Persist the per-event reminder lead (local-only preference — the lead is
   * about THIS user's reminders, so it never gets published). Passing null
   * clears the override back to the calendar default.
   */
  private persistReminderLead(coordinate: string): void {
    CalendarReminderService.getInstance().setEventLead(
      coordinate,
      this.remindValue === 'default' ? null : Number(this.remindValue)
    );
  }

  private readParticipants(content: HTMLElement): string[] {
    const raw =
      content.querySelector<HTMLInputElement>('#cal-editor-participants')
        ?.value ?? '';
    const out: string[] = [];
    for (const token of raw.split(/[,\s]+/)) {
      const value = token.trim();
      if (!value) continue;
      if (/^[0-9a-f]{64}$/i.test(value)) {
        out.push(value.toLowerCase());
        continue;
      }
      try {
        const decoded = decodeNip19(
          value.startsWith('nostr:') ? value.slice(6) : value
        );
        if (decoded.type === 'npub') {
          // nostr-tools decodes npub data as a hex string.
          out.push(String(decoded.data).toLowerCase());
        }
      } catch {
        // Ignore malformed tokens — the field is optional.
      }
    }
    return [...new Set(out)];
  }

  public destroy(): void {
    this.repeatDropdown?.destroy();
    this.repeatDropdown = null;
    this.remindDropdown?.destroy();
    this.remindDropdown = null;
    this.allDaySwitch = null;
    this.privateSwitch = null;
  }
}
