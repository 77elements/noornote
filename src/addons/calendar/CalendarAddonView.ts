/**
 * CalendarAddonView - settings page + inline grid (route `/addons/calendar`).
 *
 * v2: no enable switch (v1 relic) — the addon turns on/off by hide/unhide;
 * visible in the SV = active. The calendar grid renders inline.
 * Create/edit arrives in phase 2, private encrypted events in phase 3.
 */

import { View } from '../../components/views/View';
import { ToastService } from '../../services/ToastService';
import { AuthService } from '../../services/AuthService';
import { NnDropdown } from '../../components/ui/NnDropdown';
import {
  setupTabClickHandlers,
  switchTabWithContent,
} from '../../helpers/TabsHelper';
import { CalendarGridView } from './CalendarGridView';
import { BookingManager } from './BookingManager';
import { CalendarImportExportManager } from './CalendarImportExport';
import { _ } from '../../i18n';
import {
  CalendarReminderService,
  LEAD_OPTIONS,
} from './CalendarReminderService';

/** The tabs of the calendar view, for deep-link whitelisting. */
const CALENDAR_TABS: string[] = ['personal', 'booking'];

export class CalendarAddonView extends View {
  private container: HTMLElement;
  private leadDropdown: NnDropdown | null = null;
  private grid: CalendarGridView | null = null;
  private bookingManager: BookingManager | null = null;
  private importExport: CalendarImportExportManager | null = null;
  // Which tab to open on mount (deep-link support: /addons/calendar/booking).
  private initialTab: string;

  /** Wired by focusTabbedObjectSurface: user tab switches sync the URL. */
  onTabChange?: (tabId: string) => void;

  constructor(initialTab?: string) {
    super();
    this.container = document.createElement('div');
    this.container.className =
      'view-content view-content--addon view-content--addon-calendar';
    this.initialTab = initialTab ?? 'personal';
    this.render();
  }

  private render(): void {
    this.container.innerHTML = `
      <div class="back-padder focus-flow-root">
        <h1>${_('Calendar')}</h1>
        <section class="section">
          <div class="setting">
            <span class="setting__label">${_('Remind me before events start')}</span>
            <div class="setting__control" data-slot="reminder-lead"></div>
            <p class="setting__desc">${_('Default reminder lead for all events. Reminders stay local to this device, nothing is published. Single events can override this in their editor.')}</p>
          </div>
        </section>
        <div class="tabs" data-el="calendar-tabs">
          <button class="tab tab--active" data-tab="personal">${_('Personal calendar')}</button>
          <button class="tab" data-tab="booking">${_('Booking Calendar')}</button>
        </div>
        <div class="tab-content tab-content--active" data-tab-content="personal">
          <div data-addon-content="calendar-grid"></div>
          <div data-addon-content="calendar-io"></div>
        </div>
        <div class="tab-content" data-tab-content="booking">
          <div data-addon-content="calendar-booking"></div>
        </div>
      </div>
    `;
    this.renderLeadDropdown();
    setupTabClickHandlers(this.container, tabId => {
      switchTabWithContent(this.container, tabId);
      this.onTabChange?.(tabId);
    });
    this.renderGrid();
    this.renderBooking();
    this.renderImportExport();

    // Deep-link: open the requested tab (/addons/calendar/booking).
    // Whitelist the id so a malformed URL falls back to the default
    // (personal) instead of a blank pane.
    if (
      this.initialTab !== 'personal' &&
      CALENDAR_TABS.includes(this.initialTab)
    ) {
      switchTabWithContent(this.container, this.initialTab);
    }
  }

  /** Mount the import/export section inline; tear it down without a user. */
  private renderImportExport(): void {
    const slot = this.container.querySelector(
      '[data-addon-content="calendar-io"]'
    ) as HTMLElement | null;
    if (!slot) return;

    const npub = AuthService.getInstance().getCurrentUser()?.npub ?? '';
    const shouldShow = !!npub;

    if (!shouldShow) {
      this.importExport?.destroy();
      this.importExport = null;
      slot.innerHTML = '';
      return;
    }

    if (this.importExport) return; // already mounted
    this.importExport = new CalendarImportExportManager(slot);
  }

  /** Reminder default lead: applies to every event without its own override. */
  private renderLeadDropdown(): void {
    const slot = this.container.querySelector(
      '[data-slot="reminder-lead"]'
    ) as HTMLElement | null;
    if (!slot) return;
    this.leadDropdown?.destroy();
    const service = CalendarReminderService.getInstance();
    this.leadDropdown = new NnDropdown({
      options: LEAD_OPTIONS.map(o => ({ ...o, label: _(o.label) })),
      selectedValue: String(service.getDefaultLeadMin()),
      width: '100%',
      onChange: value => {
        service.setDefaultLeadMin(Number(value));
        ToastService.show(_('Reminder default updated'), 'success');
      },
    });
    slot.appendChild(this.leadDropdown.getElement());
  }

  /** Mount the grid inline; tear it down without a user. */
  private renderGrid(): void {
    const slot = this.container.querySelector(
      '[data-addon-content="calendar-grid"]'
    ) as HTMLElement | null;
    if (!slot) return;

    const npub = AuthService.getInstance().getCurrentUser()?.npub ?? '';
    const shouldShow = !!npub;

    if (!shouldShow) {
      this.grid?.destroy();
      this.grid = null;
      slot.innerHTML = '';
      return;
    }

    if (this.grid) return; // already mounted
    this.grid = new CalendarGridView();
    slot.appendChild(this.grid.getElement());
  }

  /** Mount the booking manager inline; tear it down without a user. */
  private renderBooking(): void {
    const slot = this.container.querySelector(
      '[data-addon-content="calendar-booking"]'
    ) as HTMLElement | null;
    if (!slot) return;

    const npub = AuthService.getInstance().getCurrentUser()?.npub ?? '';
    const shouldShow = !!npub;

    if (!shouldShow) {
      this.bookingManager?.destroy();
      this.bookingManager = null;
      slot.innerHTML = '';
      return;
    }

    if (this.bookingManager) return; // already mounted
    this.bookingManager = new BookingManager(slot);
  }

  public getElement(): HTMLElement {
    return this.container;
  }

  public destroy(): void {
    this.grid?.destroy();
    this.grid = null;
    this.importExport?.destroy();
    this.importExport = null;
    this.bookingManager?.destroy();
    this.bookingManager = null;
    this.leadDropdown?.destroy();
    this.leadDropdown = null;
    this.container.innerHTML = '';
  }
}
