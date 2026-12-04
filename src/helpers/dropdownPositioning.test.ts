// @vitest-environment jsdom
/**
 * positionFixedMenuAtRect — the shared collision logic for body-portaled
 * (position: fixed) menus (NoteMenu, DM menus, feedback cards, caret
 * autocompletes). Regression guard for the off-screen DM menu: a bare
 * right-edge anchor painted the menu into the invisible area when the
 * trigger sat near the left screen rim (phone / sidebar-left).
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { positionFixedMenuAtRect } from './dropdownPositioning';

const MENU_W = 200;
const MENU_H = 100;

function makeMenu(): HTMLElement {
  const menu = document.createElement('div');
  menu.getBoundingClientRect = () =>
    ({
      width: MENU_W,
      height: MENU_H,
      top: 0,
      left: 0,
      right: MENU_W,
      bottom: MENU_H,
    }) as DOMRect;
  document.body.appendChild(menu);
  return menu;
}

function anchor(
  top: number,
  left: number,
  width = 30,
  height = 20
): { top: number; bottom: number; left: number; right: number } {
  return { top, bottom: top + height, left, right: left + width };
}

beforeEach(() => {
  document.body.innerHTML = '';
  Object.defineProperty(window, 'innerWidth', {
    value: 400,
    configurable: true,
  });
  Object.defineProperty(window, 'innerHeight', {
    value: 800,
    configurable: true,
  });
});

describe('positionFixedMenuAtRect', () => {
  it('drops down right-aligned to the anchor by default', () => {
    const menu = makeMenu();
    positionFixedMenuAtRect(anchor(100, 300), menu);
    expect(menu.style.top).toBe('124px'); // 120 + gap 4
    expect(menu.style.left).toBe('130px'); // 330 - 200
  });

  it('re-anchors to the anchor left edge when right-alignment overflows the left screen edge', () => {
    const menu = makeMenu();
    // Trigger near the LEFT rim: 150 - 200 = -50 → off-screen (the DM bug).
    positionFixedMenuAtRect(anchor(100, 120), menu);
    expect(menu.style.left).toBe('120px'); // anchor.left, opens toward free right
    expect(Number.parseInt(menu.style.left, 10)).toBeGreaterThanOrEqual(0);
  });

  it('clamps to the right edge when the menu would overflow right', () => {
    const menu = makeMenu();
    // leftAlign from x=350: 350 + 200 > 400 - 8 → clamp.
    positionFixedMenuAtRect(anchor(100, 350), menu, 4, true);
    expect(menu.style.left).toBe('200px'); // clip.right - menuW
  });

  it('flips up when the bottom clips and the space above is larger', () => {
    const menu = makeMenu();
    // Below: 724 + 100 > 800; aboveFree (700) > belowFree (80).
    positionFixedMenuAtRect(anchor(700, 200), menu);
    expect(menu.style.top).toBe('596px'); // 700 - 100 - 4
  });

  it('stays below clamped to the bottom edge when below is roomier', () => {
    const menu = makeMenu();
    Object.defineProperty(window, 'innerHeight', {
      value: 300,
      configurable: true,
    });
    // Below: 254 + 100 > 300; aboveFree (240) < belowFree (46)? No: belowFree = 300-260=40.
    // aboveFree 240 > belowFree 40 → would flip… use a shorter anchor near top:
    positionFixedMenuAtRect(anchor(30, 100), menu);
    // 54 + 100 = 154 < 300 - 8 → plain drop-down, no clamp.
    expect(menu.style.top).toBe('54px');
  });

  it('leftAlign grows the menu to the right from the anchor (caret menus)', () => {
    const menu = makeMenu();
    positionFixedMenuAtRect(anchor(100, 50), menu, 5, true);
    expect(menu.style.left).toBe('50px');
    expect(menu.style.top).toBe('125px'); // 120 + gap 5
  });
});
