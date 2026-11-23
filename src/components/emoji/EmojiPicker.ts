/**
 * Custom Emoji Picker Component
 * Popup-style emoji picker that overlays on top of content
 * Uses emojilib for full emoji support (~1900 emojis)
 */

import emojilibData from 'emojilib';
import {
  PerAccountLocalStorage,
  StorageKeys,
} from '../../services/PerAccountLocalStorage';
import { escapeHtmlAttr } from '../../helpers/escapeHtml';
import { positionPickerNearTrigger } from '../../helpers/pickerPositioning';
import {
  claimPopup,
  nextPopupId,
  releasePopup,
} from '../../helpers/popupExclusion';
import { _ } from '../../i18n';

// Handle both default and named export patterns
const emojilib: Record<string, string[]> =
  (emojilibData as { default?: Record<string, string[]> }).default ||
  (emojilibData as Record<string, string[]>);

/**
 * A plausible emoji entry for the frequently-used list: bounded length
 * (a full sequence with ZWJ/skin-tone modifiers stays far under this)
 * and EVERY code point must belong to an emoji sequence — base glyph,
 * ZWJ, variation selectors, skin-tone modifiers, regional indicators
 * (flags), flag-tag letters, or keycap base + Combining Enclosing
 * Keycap. Storage-corrupted entries fail this: mangled astral emojis
 * degrade to bare surrogates or CJK/Hangul-range filler (observed:
 * U+BD3F), and even partially destroyed sequences (real base glyph +
 * replaced variation selector) carry the filler code point. Rendered
 * as text, such entries blow the picker grid's fr tracks apart
 * (min-content width) and read as stray "Chinese characters".
 */
function isPlausibleEmojiEntry(entry: string): boolean {
  if (!entry || entry.length > 80) return false;
  // NIP-30 custom emoji shortcode form (`:name:`, recorded by custom-emoji
  // picks). Name characters only, bounded length — a stale or corrupted
  // shortcode is skipped at render time (unknown = not in the loaded pack),
  // so it can never widen the grid.
  if (entry.length > 2 && entry.startsWith(':') && entry.endsWith(':')) {
    return /^:[a-z0-9_-]{1,62}:$/.test(entry);
  }
  if (entry.length > 16) return false;
  let hasBase = false;
  for (const ch of entry) {
    const cp = ch.codePointAt(0)!;
    if (cp >= 0xd800 && cp <= 0xdfff) return false;
    const isBase = /\p{Extended_Pictographic}/u.test(ch);
    const legit =
      isBase ||
      (cp >= 0x1f1e6 && cp <= 0x1f1ff) || // regional indicators (flags)
      (cp >= 0x1f3fb && cp <= 0x1f3ff) || // skin-tone modifiers
      (cp >= 0xe0020 && cp <= 0xe007f) || // flag tag sequence
      cp === 0x200d || // ZWJ
      cp === 0xfe0f ||
      cp === 0xfe0e || // variation selectors
      cp === 0x20e3 || // Combining Enclosing Keycap
      (cp >= 0x30 && cp <= 0x39) ||
      cp === 0x23 ||
      cp === 0x2a; // keycap base digits/#/*
    if (!legit) return false;
    if (isBase || (cp >= 0x1f1e6 && cp <= 0x1f1ff) || cp === 0x20e3) {
      hasBase = true;
    }
  }
  return hasBase;
}

export interface CustomEmojiEntry {
  shortcode: string;
  url: string;
}

export interface EmojiPickerOptions {
  /** Callback when emoji is selected */
  onSelect: (emoji: string) => void;
  /** Element to position picker relative to */
  triggerElement?: HTMLElement;
  /** Optional NIP-30 custom emojis (rendered as a section at the top) */
  customEmojis?: CustomEmojiEntry[];
  /** Callback when a custom emoji is selected (instead of onSelect) */
  onCustomSelect?: (entry: CustomEmojiEntry) => void;
}

interface EmojiCategory {
  name: string;
  icon: string;
  keywords: string[]; // Keywords to match emojis to this category
}

// Category definitions with keywords for matching
const CATEGORY_DEFINITIONS: EmojiCategory[] = [
  {
    name: 'Smileys & People',
    icon: '😀',
    keywords: [
      'face',
      'smile',
      'happy',
      'sad',
      'angry',
      'person',
      'hand',
      'gesture',
      'body',
      'emotion',
      'people',
      'human',
      'man',
      'woman',
      'boy',
      'girl',
      'baby',
      'family',
    ],
  },
  {
    name: 'Animals & Nature',
    icon: '🐶',
    keywords: [
      'animal',
      'nature',
      'plant',
      'flower',
      'tree',
      'dog',
      'cat',
      'bird',
      'fish',
      'bug',
      'insect',
      'mammal',
      'wildlife',
      'pet',
      'leaf',
      'weather',
      'sun',
      'moon',
      'star',
      'ocean',
      'earth',
      'world',
    ],
  },
  {
    name: 'Food & Drink',
    icon: '🍔',
    keywords: [
      'food',
      'drink',
      'fruit',
      'vegetable',
      'meal',
      'dessert',
      'sweet',
      'meat',
      'bread',
      'rice',
      'wine',
      'beer',
      'coffee',
      'tea',
      'restaurant',
      'eat',
      'hungry',
    ],
  },
  {
    name: 'Activities',
    icon: '⚽️',
    keywords: [
      'sport',
      'game',
      'activity',
      'ball',
      'medal',
      'trophy',
      'music',
      'art',
      'entertainment',
      'hobby',
      'play',
      'win',
      'team',
    ],
  },
  {
    name: 'Travel & Places',
    icon: '✈️',
    keywords: [
      'travel',
      'place',
      'vehicle',
      'car',
      'train',
      'plane',
      'boat',
      'building',
      'house',
      'city',
      'country',
      'map',
      'transport',
      'vacation',
      'trip',
      'hotel',
    ],
  },
  {
    name: 'Objects',
    icon: '💡',
    keywords: [
      'object',
      'tool',
      'device',
      'phone',
      'computer',
      'office',
      'money',
      'mail',
      'book',
      'pen',
      'clothing',
      'bag',
      'glasses',
      'watch',
      'key',
      'lock',
      'light',
      'electric',
    ],
  },
  {
    name: 'Symbols',
    icon: '❤️',
    keywords: [
      'symbol',
      'heart',
      'love',
      'arrow',
      'sign',
      'warning',
      'number',
      'letter',
      'word',
      'math',
      'zodiac',
      'religion',
      'peace',
      'recycle',
      'check',
      'cross',
      'button',
    ],
  },
  {
    name: 'Flags',
    icon: '🏴',
    keywords: ['flag', 'country', 'nation', 'banner'],
  },
];

// Cache for categorized emojis
let categorizedEmojis: Map<string, string[]> | null = null;
let allEmojis: Array<{ emoji: string; keywords: string[] }> | null = null;

/**
 * Initialize emoji data from emojilib
 */
function initializeEmojiData(): void {
  if (categorizedEmojis && allEmojis) return;

  categorizedEmojis = new Map();
  allEmojis = [];

  // Initialize empty arrays for each category
  CATEGORY_DEFINITIONS.forEach(cat => {
    categorizedEmojis!.set(cat.name, []);
  });
  categorizedEmojis.set('Other', []);

  // Process all emojis from emojilib
  const emojiEntries = Object.entries(emojilib);

  for (const [emoji, keywords] of emojiEntries) {
    // Skip empty or invalid entries
    if (!emoji || !keywords || keywords.length === 0) continue;

    // Store for search
    allEmojis.push({ emoji, keywords });

    // Check if this is a flag emoji (Regional Indicator Symbols U+1F1E6 to U+1F1FF)
    const codePoints = [...emoji].map(c => c.codePointAt(0) || 0);
    const isFlag = codePoints.some(cp => cp >= 0x1f1e6 && cp <= 0x1f1ff);

    if (isFlag) {
      categorizedEmojis.get('Flags')!.push(emoji);
      continue;
    }

    // Find matching category by keywords
    let matched = false;
    const keywordsJoined = keywords.join(' ').toLowerCase();

    for (const category of CATEGORY_DEFINITIONS) {
      if (category.name === 'Flags') continue; // Already handled above

      const categoryMatches = category.keywords.some(catKeyword =>
        keywordsJoined.includes(catKeyword)
      );

      if (categoryMatches) {
        categorizedEmojis.get(category.name)!.push(emoji);
        matched = true;
        break;
      }
    }

    // If no category matched, add to "Other"
    if (!matched) {
      categorizedEmojis.get('Other')!.push(emoji);
    }
  }
}

/**
 * Get emojis for a category
 */
function getEmojisForCategory(categoryName: string): string[] {
  initializeEmojiData();
  return categorizedEmojis?.get(categoryName) || [];
}

/**
 * Search emojis by keyword
 */
function searchEmojis(query: string, limit: number = 100): string[] {
  initializeEmojiData();
  if (!allEmojis) return [];

  const lowerQuery = query.toLowerCase();
  const results: string[] = [];

  for (const { emoji, keywords } of allEmojis) {
    if (results.length >= limit) break;

    const matches = keywords.some(kw => kw.toLowerCase().includes(lowerQuery));
    if (matches) {
      results.push(emoji);
    }
  }

  return results;
}

type CategoryId = number | 'custom';

export class EmojiPicker {
  private container: HTMLElement;
  private overlay: HTMLElement;
  private options: EmojiPickerOptions;
  private currentCategory: CategoryId = 0;
  private frequentlyUsed: string[] = [];

  /** A custom emoji pack is loaded (the tab exists). */
  private get hasCustomPack(): boolean {
    return !!(
      this.options.customEmojis && this.options.customEmojis.length > 0
    );
  }

  /**
   * Frequently Used leads the FIRST tab — the custom tab when a pack is
   * loaded, otherwise the first native category — so it is on screen the
   * moment the picker opens. Never duplicated in later tabs. Entries in
   * `:shortcode:` form render as the pack's image (unknown shortcodes —
   * pack changed or gone — are skipped, never rendered as literal text).
   */
  private prependFrequentlyUsedIfFirstTab(
    gridContainer: Element,
    category: CategoryId
  ): void {
    const firstTab: CategoryId = this.hasCustomPack ? 'custom' : 0;
    if (this.frequentlyUsed.length > 0 && category === firstTab) {
      gridContainer.appendChild(
        this.createEmojiSection('Frequently Used', this.frequentlyUsed, emoji =>
          this.createFrequentlyUsedButton(emoji)
        )
      );
    }
  }

  /** Per-entry FU dispatcher: native emoji vs NIP-30 shortcode. */
  private createFrequentlyUsedButton(emoji: string): HTMLButtonElement | null {
    const shortcode = /^:([a-z0-9_-]+):$/.exec(emoji);
    if (!shortcode) return this.createEmojiButton(emoji);
    const entry = this.options.customEmojis?.find(
      e => e.shortcode === shortcode[1]
    );
    return entry ? this.createCustomEmojiButton(entry) : null;
  }
  private clickOutsideHandler: ((e: MouseEvent) => void) | null = null;
  /** App-wide popup slot id (popupExclusion) — one popup open at a time. */
  private readonly popupId = nextPopupId('emoji-picker');

  constructor(options: EmojiPickerOptions) {
    this.options = options;
    this.loadFrequentlyUsed();
    initializeEmojiData(); // Pre-initialize emoji data
    // Default-tab: custom if any custom emojis are provided, otherwise first native category
    this.currentCategory =
      options.customEmojis && options.customEmojis.length > 0 ? 'custom' : 0;
    this.overlay = this.createOverlay();
    this.container = this.createElement();
    this.overlay.appendChild(this.container);
  }

  /**
   * Load frequently used emojis from localStorage
   */
  private loadFrequentlyUsed(): void {
    try {
      const stored = PerAccountLocalStorage.getInstance().get<string[]>(
        StorageKeys.EMOJI_FREQUENTLY_USED,
        []
      );
      // Corruption guard: a profile's stored list can carry mangled
      // entries (lone surrogates — astral emojis destroyed in storage).
      // Rendered as text they blow every grid track up to their
      // min-content width (huge gaps across the section). Keep only
      // plausible emoji entries; the next save writes the cleaned list
      // back, so the section self-heals.
      this.frequentlyUsed = stored.filter(isPlausibleEmojiEntry);
    } catch (error) {
      console.debug('Failed to load frequently used emojis:', error);
    }
  }

  /**
   * Save emoji to frequently used
   */
  private saveToFrequentlyUsed(emoji: string): void {
    if (!isPlausibleEmojiEntry(emoji)) return;
    // Remove if already exists
    this.frequentlyUsed = this.frequentlyUsed.filter(e => e !== emoji);
    // Add to beginning
    this.frequentlyUsed.unshift(emoji);
    // Keep only last 24
    this.frequentlyUsed = this.frequentlyUsed.slice(0, 24);

    PerAccountLocalStorage.getInstance().set(
      StorageKeys.EMOJI_FREQUENTLY_USED,
      this.frequentlyUsed
    );
  }

  /**
   * Create emoji picker DOM element
   */
  private createElement(): HTMLElement {
    const container = document.createElement('div');
    container.className = 'emoji-picker-custom';

    // Search input
    const searchInput = document.createElement('input');
    searchInput.type = 'text';
    searchInput.className = 'emoji-picker-search input';
    searchInput.placeholder = 'Search emoji...';
    searchInput.addEventListener('input', e =>
      this.handleSearch((e.target as HTMLInputElement).value)
    );

    // Category tabs
    const tabs = document.createElement('div');
    tabs.className = 'tabs';

    // Custom emojis tab — only when the picker is given a non-empty custom pack
    const hasCustom = this.hasCustomPack;
    if (hasCustom) {
      const firstCustom = this.options.customEmojis![0]!;
      const customTab = document.createElement('button');
      customTab.className = `tab ${this.currentCategory === 'custom' ? 'tab--active' : ''}`;
      customTab.title = 'Custom';
      customTab.dataset.category = 'custom';
      customTab.innerHTML = `<img class="custom-emoji" src="${escapeHtmlAttr(firstCustom.url)}" alt="Custom" loading="lazy" />`;
      customTab.addEventListener('click', () => this.switchCategory('custom'));
      tabs.appendChild(customTab);
    }

    CATEGORY_DEFINITIONS.forEach((category, index) => {
      const tab = document.createElement('button');
      tab.className = `tab ${this.currentCategory === index ? 'tab--active' : ''}`;
      tab.textContent = category.icon;
      tab.title = category.name;
      tab.dataset.category = String(index);
      tab.addEventListener('click', () => this.switchCategory(index));
      tabs.appendChild(tab);
    });

    // Emoji grid container
    const gridContainer = document.createElement('div');
    gridContainer.className = 'emoji-picker-grid-container';

    // Initial grid render based on current category
    if (this.currentCategory === 'custom' && hasCustom) {
      this.prependFrequentlyUsedIfFirstTab(gridContainer, 'custom');
      gridContainer.appendChild(
        this.createCustomEmojiSection(this.options.customEmojis!)
      );
    } else if (typeof this.currentCategory === 'number') {
      this.prependFrequentlyUsedIfFirstTab(gridContainer, this.currentCategory);
      const cat = CATEGORY_DEFINITIONS[this.currentCategory];
      if (cat) {
        const emojis = getEmojisForCategory(cat.name);
        gridContainer.appendChild(this.createEmojiSection(cat.name, emojis));
      }
    }

    container.appendChild(searchInput);
    container.appendChild(tabs);
    container.appendChild(gridContainer);

    return container;
  }

  /**
   * Create emoji section with title and grid. The optional button factory
   * lets mixed-content sections (Frequently Used: native emojis + custom
   * shortcodes) build per-entry buttons; returning null SKIPS the entry.
   */
  private createEmojiSection(
    title: string,
    emojis: string[],
    createButton: (emoji: string) => HTMLButtonElement | null = emoji =>
      this.createEmojiButton(emoji)
  ): HTMLElement {
    const section = document.createElement('div');
    section.className = 'emoji-picker-category';

    const titleEl = document.createElement('div');
    titleEl.className = 'emoji-picker-category-title';
    titleEl.textContent = title;
    section.appendChild(titleEl);

    const grid = document.createElement('div');
    grid.className = 'emoji-picker-grid';

    emojis.forEach(emoji => {
      const btn = createButton(emoji);
      if (btn) grid.appendChild(btn);
    });

    section.appendChild(grid);
    return section;
  }

  /**
   * Create a section for NIP-30 custom emojis
   */
  private createCustomEmojiSection(
    customEmojis: CustomEmojiEntry[]
  ): HTMLElement {
    const section = document.createElement('div');
    section.className = 'emoji-picker-category';

    const titleEl = document.createElement('div');
    titleEl.className = 'emoji-picker-category-title';
    titleEl.textContent = _('Custom');
    section.appendChild(titleEl);

    const grid = document.createElement('div');
    grid.className = 'emoji-picker-grid';

    customEmojis.forEach(entry => {
      grid.appendChild(this.createCustomEmojiButton(entry));
    });

    section.appendChild(grid);
    return section;
  }

  /**
   * Create a button for one NIP-30 custom emoji (image cell + select
   * dispatch). Shared by the Custom section and the Frequently Used row.
   */
  private createCustomEmojiButton(entry: CustomEmojiEntry): HTMLButtonElement {
    const btn = document.createElement('button');
    btn.className = 'emoji-picker-emoji emoji-picker-emoji--custom';
    btn.title = `:${entry.shortcode}:`;
    btn.innerHTML = `<img class="custom-emoji" src="${escapeHtmlAttr(entry.url)}" alt=":${escapeHtmlAttr(entry.shortcode)}:" loading="lazy" />`;
    btn.addEventListener('click', () => {
      // Custom picks join the frequently-used ranking (stored as their
      // NIP-30 shortcode, rendered back as an image in the FU row).
      this.saveToFrequentlyUsed(`:${entry.shortcode}:`);
      if (this.options.onCustomSelect) {
        this.options.onCustomSelect(entry);
      } else {
        this.options.onSelect(`:${entry.shortcode}:`);
      }
    });
    return btn;
  }

  /**
   * Create emoji button
   */
  private createEmojiButton(emoji: string): HTMLButtonElement {
    const btn = document.createElement('button');
    btn.className = 'emoji-picker-emoji';
    btn.textContent = emoji;
    btn.addEventListener('click', () => this.handleEmojiClick(emoji));
    return btn;
  }

  /**
   * Handle emoji click
   */
  private handleEmojiClick(emoji: string): void {
    this.saveToFrequentlyUsed(emoji);
    this.options.onSelect(emoji);
  }

  /**
   * Switch category
   */
  private switchCategory(category: CategoryId): void {
    this.currentCategory = category;

    // Update active tab — match by data-category attribute
    const tabs = this.container.querySelectorAll<HTMLElement>('.tab');
    tabs.forEach(tab => {
      tab.classList.toggle(
        'tab--active',
        tab.dataset.category === String(category)
      );
    });

    // Auto-scroll active tab into view
    const activeTab = this.container.querySelector<HTMLElement>(
      `.tab[data-category="${category}"]`
    );
    if (activeTab) {
      activeTab.scrollIntoView({
        behavior: 'smooth',
        block: 'nearest',
        inline: 'center',
      });
    }

    // Re-render grid
    const gridContainer = this.container.querySelector(
      '.emoji-picker-grid-container'
    );
    if (!gridContainer) return;

    gridContainer.innerHTML = '';

    if (category === 'custom') {
      if (this.hasCustomPack) {
        this.prependFrequentlyUsedIfFirstTab(gridContainer, 'custom');
        gridContainer.appendChild(
          this.createCustomEmojiSection(this.options.customEmojis!)
        );
      }
      return;
    }

    this.prependFrequentlyUsedIfFirstTab(gridContainer, category);

    const def = CATEGORY_DEFINITIONS[category];
    if (def) {
      const emojis = getEmojisForCategory(def.name);
      gridContainer.appendChild(this.createEmojiSection(def.name, emojis));
    }
  }

  /**
   * Handle search using emojilib keywords
   */
  private handleSearch(query: string): void {
    const gridContainer = this.container.querySelector(
      '.emoji-picker-grid-container'
    );
    if (!gridContainer) return;

    const trimmed = query.trim();
    if (!trimmed) {
      // Reset to current category
      this.switchCategory(this.currentCategory);
      return;
    }

    // Custom NIP-30 emojis: substring match against the shortcode
    const customMatches: CustomEmojiEntry[] = (
      this.options.customEmojis ?? []
    ).filter(e => e.shortcode.toLowerCase().includes(trimmed.toLowerCase()));

    // Native emojilib search
    const nativeResults = searchEmojis(trimmed, 100);

    gridContainer.innerHTML = '';

    if (customMatches.length > 0) {
      gridContainer.appendChild(this.createCustomEmojiSection(customMatches));
    }

    const title =
      nativeResults.length > 0
        ? `Search results for "${trimmed}"`
        : customMatches.length > 0
          ? ''
          : `No results for "${trimmed}"`;

    if (nativeResults.length > 0 || customMatches.length === 0) {
      gridContainer.appendChild(this.createEmojiSection(title, nativeResults));
    }
  }

  /**
   * Create overlay (backdrop)
   */
  private createOverlay(): HTMLElement {
    const overlay = document.createElement('div');
    overlay.className = 'emoji-picker-overlay';
    overlay.style.display = 'none';
    return overlay;
  }

  /**
   * Show emoji picker
   */
  public show(): void {
    // Claim the app-wide popup slot — closes any other open popup.
    claimPopup(this.popupId, () => this.hide(), this.overlay);
    // Add to DOM if not already there
    if (!this.overlay.parentElement) {
      document.body.appendChild(this.overlay);
    }

    this.overlay.style.display = 'flex';

    // Position picker relative to trigger element
    if (this.options.triggerElement) {
      this.positionPicker(this.options.triggerElement);
    }

    // Setup click-outside handler
    setTimeout(() => {
      this.clickOutsideHandler = (e: MouseEvent) => {
        if (!this.container.contains(e.target as Node)) {
          this.hide();
        }
      };
      document.addEventListener('click', this.clickOutsideHandler);
    }, 0);
  }

  /**
   * Position picker relative to trigger element
   */
  private positionPicker(trigger: HTMLElement): void {
    positionPickerNearTrigger(this.container, trigger, {
      pickerHeight: 450, // From CSS
      pickerWidth: 300, // From CSS
    });
  }

  /**
   * Hide emoji picker
   */
  public hide(): void {
    releasePopup(this.popupId);
    this.overlay.style.display = 'none';

    // Remove click-outside handler
    if (this.clickOutsideHandler) {
      document.removeEventListener('click', this.clickOutsideHandler);
      this.clickOutsideHandler = null;
    }
  }

  /** Whether the picker is currently visible (overlay mounted and shown). */
  public isOpen(): boolean {
    return (
      this.overlay.parentElement !== null &&
      this.overlay.style.display !== 'none'
    );
  }

  /**
   * Get DOM element
   */
  public getElement(): HTMLElement {
    return this.container;
  }

  /**
   * Cleanup
   */
  public destroy(): void {
    this.hide();
    this.overlay.remove();
  }
}
