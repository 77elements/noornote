import { describe, it, expect } from 'vitest';
import {
  isSusRoutableType,
  rebucketSusSpam,
  type RebucketableNotification,
} from './susSpamRebucket';

interface TestNotification extends RebucketableNotification {
  event: { id: string; pubkey: string };
  type: string;
}

const note = (
  id: string,
  pubkey: string,
  type = 'reply'
): TestNotification => ({
  event: { id, pubkey },
  type,
});

describe('isSusRoutableType', () => {
  it('routes replies only', () => {
    expect(isSusRoutableType('reply')).toBe(true);
    for (const type of ['mention', 'reaction', 'zap', 'quote', 'hashtag']) {
      expect(isSusRoutableType(type)).toBe(false);
    }
  });
});

describe('rebucketSusSpam', () => {
  const susAuthors = new Set(['bot']);
  const isSusAuthor = (pk: string): boolean => susAuthors.has(pk);

  it('moves a freshly classified reply from main into the sus bucket (regression)', () => {
    const { main, sus, restored } = rebucketSusSpam(
      [note('n1', 'bot'), note('n2', 'real')],
      [],
      isSusAuthor
    );
    expect(main.map(n => n.event.id)).toEqual(['n2']);
    expect(sus.map(n => n.event.id)).toEqual(['n1']);
    expect(restored).toEqual([]);
  });

  it('keeps non-routable notification types in main even for sus authors', () => {
    const { main, sus } = rebucketSusSpam(
      [note('like', 'bot', 'reaction'), note('zap', 'bot', 'zap')],
      [],
      isSusAuthor
    );
    expect(main.map(n => n.event.id)).toEqual(['like', 'zap']);
    expect(sus).toEqual([]);
  });

  it('restores sus-bucket entries whose author is no longer sus', () => {
    const { main, sus, restored } = rebucketSusSpam(
      [],
      [note('n1', 'bot'), note('n2', 'cleared')],
      isSusAuthor
    );
    expect(main).toEqual([]);
    expect(sus.map(n => n.event.id)).toEqual(['n1']);
    expect(restored.map(n => n.event.id)).toEqual(['n2']);
  });

  it('dedupes by event id across both lists', () => {
    const { sus } = rebucketSusSpam(
      [note('n1', 'bot')],
      [note('n1', 'bot')],
      isSusAuthor
    );
    expect(sus.map(n => n.event.id)).toEqual(['n1']);
  });

  it('never touches unrelated notifications', () => {
    const main = [note('a', 'x'), note('b', 'y', 'mention')];
    const { main: out, sus, restored } = rebucketSusSpam(main, [], isSusAuthor);
    expect(out).toEqual(main);
    expect(sus).toEqual([]);
    expect(restored).toEqual([]);
  });
});
