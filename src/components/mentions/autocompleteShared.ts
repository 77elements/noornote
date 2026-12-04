/**
 * Shared autocomplete plumbing for MentionAutocomplete (core) and
 * CustomEmojiAutocomplete (addon): caret-position measurement via the
 * mirror-div technique and fixed-position dropdown placement.
 *
 * The keyboard navigation switches stay per-autocomplete — their insert
 * actions and data models differ.
 */

import { positionFixedMenuAtRect } from '../../helpers/dropdownPositioning';

export interface CursorCoordinates {
  left: number;
  top: number;
  height: number;
}

/**
 * Measure the caret position inside a textarea (relative to the textarea's
 * top-left) using a mirror div. `upToIndex` = character index the caret
 * measurement is for (e.g. the trigger '@' or ':' position); `triggerChar`
 * is rendered in a measuring span to get its exact box.
 */
export function measureCursorCoordinates(
  textarea: HTMLTextAreaElement,
  upToIndex: number,
  triggerChar: string
): CursorCoordinates {
  // Create mirror div with same styling as textarea
  const mirror = document.createElement('div');
  const computedStyle = window.getComputedStyle(textarea);

  // Copy all relevant styles
  [
    'fontFamily',
    'fontSize',
    'fontWeight',
    'fontStyle',
    'letterSpacing',
    'lineHeight',
    'textTransform',
    'wordSpacing',
    'wordWrap',
    'whiteSpace',
    'padding',
    'border',
    'boxSizing',
  ].forEach(prop => {
    const value = (
      computedStyle as unknown as Record<string, string | undefined>
    )[prop as string];
    if (value !== undefined) {
      mirror.style.setProperty(prop, value as string);
    }
  });

  mirror.style.position = 'absolute';
  mirror.style.visibility = 'hidden';
  mirror.style.whiteSpace = 'pre-wrap';
  mirror.style.wordWrap = 'break-word';
  mirror.style.width = `${textarea.clientWidth}px`;
  mirror.style.height = 'auto';

  document.body.appendChild(mirror);

  // Insert text up to the trigger position
  mirror.textContent = textarea.value.substring(0, upToIndex);

  // Create span for the trigger character to measure position
  const triggerSpan = document.createElement('span');
  triggerSpan.textContent = triggerChar;
  mirror.appendChild(triggerSpan);

  // Get span position
  const triggerRect = triggerSpan.getBoundingClientRect();
  const mirrorRect = mirror.getBoundingClientRect();

  const left = triggerRect.left - mirrorRect.left;
  const top = triggerRect.top - mirrorRect.top;
  const height = triggerRect.height;

  // Cleanup
  document.body.removeChild(mirror);

  return { left, top, height };
}

/**
 * Place a fixed-position dropdown at the measured caret — collision-aware
 * (shared dropdown logic): left-anchored at the caret, flips above it
 * when the space below clips (the DM composer sits at the viewport
 * bottom — a bare below-caret placement painted the menu off-screen).
 */
export function positionDropdownAtCaret(
  dropdown: HTMLElement,
  textarea: HTMLTextAreaElement,
  cursorCoords: CursorCoordinates
): void {
  const textareaRect = textarea.getBoundingClientRect();
  const caretX = textareaRect.left + cursorCoords.left;
  const caretTop = textareaRect.top + cursorCoords.top;

  positionFixedMenuAtRect(
    {
      top: caretTop,
      bottom: caretTop + cursorCoords.height,
      left: caretX,
      right: caretX,
    },
    dropdown,
    5,
    true
  );
  dropdown.style.zIndex = '10000';
}
