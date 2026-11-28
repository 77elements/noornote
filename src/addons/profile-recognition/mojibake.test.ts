import { describe, expect, it } from 'vitest';
import { isMojibakeName } from './mojibake';

describe('isMojibakeName', () => {
  it('flags real corrupted names from the encounter corpus', () => {
    expect(isMojibakeName('Erik뿯₽')).toBe(true);
    expect(isMojibakeName('Kevin Ravens뿯₽erg 뿯⚽붿 ☁붿')).toBe(true);
    expect(isMojibakeName('no뿯₽ody™ 붿뿯붿')).toBe(true);
    expect(isMojibakeName('Pete Winn 붿붿')).toBe(true);
    expect(isMojibakeName('붿붿ptf')).toBe(true);
    expect(isMojibakeName('jimbocoin 붿뿯붿')).toBe(true);
    expect(isMojibakeName('The Judge قاضي 뿯ঽ뿯ঽ뿯ঽ')).toBe(true);
    expect(
      isMojibakeName(
        `The Daniel ${String.fromCharCode(0xd83d)}붿` // lone high surrogate
      )
    ).toBe(true);
  });

  it('flags lone surrogates from destroyed astral pairs', () => {
    expect(isMojibakeName('MongBonPaep \ud83e붿 MooDeng')).toBe(true);
    expect(
      isMojibakeName(
        `${String.fromCharCode(0xd835, 0xdc00)}ascot` // paired math char → clean
      )
    ).toBe(false);
    expect(
      isMojibakeName(`broken${String.fromCharCode(0xd835)}`) // lone high
    ).toBe(true);
    expect(
      isMojibakeName(`broken${String.fromCharCode(0xdc00)}`) // lone low
    ).toBe(true);
  });

  it('keeps legitimate non-ASCII names clean', () => {
    expect(isMojibakeName('김철수')).toBe(false); // real Korean
    expect(isMojibakeName('O Tristão')).toBe(false);
    expect(isMojibakeName('কাজি أبو ريان (Judge)')).toBe(false);
    expect(isMojibakeName('ฉันเป็นมุสลิม')).toBe(false); // Thai
    expect(isMojibakeName('Sooly⚡️سولي 🇱🇧🇧🇪')).toBe(false);
    expect(isMojibakeName('miggymofongo ☆彡')).toBe(false);
    expect(isMojibakeName('AllieBlue ☉')).toBe(false);
    expect(isMojibakeName('AlsatiaTheDRK 🦁⚔️🌑')).toBe(false);
    expect(isMojibakeName('𝙰𝚂𝙲𝙾𝚃 ↯')).toBe(false); // paired astral
    expect(isMojibakeName('𝑠𝑜𝑙𝑜.𝑓𝑎𝑏𝑖𝑎𝑛𓅦')).toBe(false);
    expect(isMojibakeName('ابو مريم')).toBe(false);
    expect(isMojibakeName('Erik₿')).toBe(false);
    expect(isMojibakeName('no₿ody™ 🧱')).toBe(false);
  });

  it('handles empty strings', () => {
    expect(isMojibakeName('')).toBe(false);
  });
});
