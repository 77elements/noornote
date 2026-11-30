/**
 * ThemeService
 * Manages color theme preference (global, not per-account).
 * Sets data-theme attribute on <html> for CSS custom property overrides.
 */

export type ThemeId =
  | 'default'
  | 'code-bunker'
  | 'soft-lilac'
  | 't-low'
  | 'neon-harley'
  | 'wake-up-neo'
  | 'noor-jadid'
  | 'ember-noir'
  | 'petrol-bloom'
  | 'sea-salt'
  | 'sorbet-sunrise'
  | 'orchid-cream'
  | 'perfume-drift';

export interface ThemeOption {
  id: ThemeId;
  label: string;
}

export const THEMES: ThemeOption[] = [
  { id: 'sorbet-sunrise', label: 'Sorbet Sunrise' }, // i18n-ok — 2.0 default, first in the list
  { id: 'noor-jadid', label: 'Noor jadīd' }, // i18n-ok
  { id: 'default', label: 'Deep Purple' }, // i18n-ok
  { id: 'code-bunker', label: 'Code Bunker' }, // i18n-ok
  { id: 'soft-lilac', label: 'Soft Lilac' }, // i18n-ok
  { id: 't-low', label: 'T-Low' }, // i18n-ok
  { id: 'neon-harley', label: 'Neon Harley' }, // i18n-ok
  { id: 'wake-up-neo', label: 'Wake up Neo' }, // i18n-ok
  { id: 'ember-noir', label: 'Ember Noir' }, // i18n-ok
  { id: 'petrol-bloom', label: 'Petrol Bloom' }, // i18n-ok
  { id: 'sea-salt', label: 'Sea Salt' }, // i18n-ok
  { id: 'orchid-cream', label: 'Orchid Cream' }, // i18n-ok
  { id: 'perfume-drift', label: 'Perfume Drift' }, // i18n-ok
];

// Shipped default for 2.0 (was Noor jadīd through 1.x). Used when the user
// has never picked a theme.
export const DEFAULT_THEME: ThemeId = 'sorbet-sunrise';

const STORAGE_KEY = 'noornote_theme';

export class ThemeService {
  private static instance: ThemeService;
  private currentTheme: ThemeId = DEFAULT_THEME;

  private constructor() {
    const stored = localStorage.getItem(STORAGE_KEY) as ThemeId | null;
    if (stored && THEMES.some(t => t.id === stored)) {
      this.currentTheme = stored;
    }
    this.applyTheme();
  }

  public static getInstance(): ThemeService {
    if (!ThemeService.instance) {
      ThemeService.instance = new ThemeService();
    }
    return ThemeService.instance;
  }

  public getTheme(): ThemeId {
    return this.currentTheme;
  }

  public setTheme(themeId: ThemeId): void {
    this.currentTheme = themeId;
    // Persist every choice. Sorbet Sunrise is the shipped default, so picking
    // any other theme (including 'default'/Deep Purple) must be stored to
    // override it.
    localStorage.setItem(STORAGE_KEY, themeId);
    this.applyTheme();
  }

  private applyTheme(): void {
    const html = document.documentElement;
    if (this.currentTheme === 'default') {
      html.removeAttribute('data-theme');
    } else {
      html.setAttribute('data-theme', this.currentTheme);
    }
  }
}
