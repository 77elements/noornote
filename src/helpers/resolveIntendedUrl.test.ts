import { describe, expect, it } from 'vitest';
import { resolveIntendedUrl } from './resolveIntendedUrl';

describe('resolveIntendedUrl', () => {
  it('?r= relay-browser override wins over everything', () => {
    expect(
      resolveIntendedUrl({
        relayPath: '/relay/wss%3A%2F%2Fexample.com',
        browserPath: '/note/nevent1abc',
        lastURL: '/profile/p1',
        isMobile: true,
      })
    ).toBe('/relay/wss%3A%2F%2Fexample.com');
  });

  it('explicit address-bar path beats lastURL (web)', () => {
    expect(
      resolveIntendedUrl({
        relayPath: null,
        browserPath: '/note/nevent1abc',
        lastURL: '/login',
        isMobile: false,
      })
    ).toBe('/note/nevent1abc');
  });

  it('web root starts fresh — stale sessionStorage restore is ignored', () => {
    expect(
      resolveIntendedUrl({
        relayPath: null,
        browserPath: '/',
        lastURL: '/note/nevent1abc',
        isMobile: false,
      })
    ).toBeNull();
  });

  it('mobile root restores the last route (remember where I left)', () => {
    expect(
      resolveIntendedUrl({
        relayPath: null,
        browserPath: '/',
        lastURL: '/note/nevent1abc',
        isMobile: true,
      })
    ).toBe('/note/nevent1abc');
  });

  it('mobile without stored route returns null (fresh start)', () => {
    expect(
      resolveIntendedUrl({
        relayPath: null,
        browserPath: '/',
        lastURL: null,
        isMobile: true,
      })
    ).toBeNull();
  });

  it('desktop Electron (no address bar, browserPath always /) starts fresh', () => {
    expect(
      resolveIntendedUrl({
        relayPath: null,
        browserPath: '/',
        lastURL: '/note/nevent1abc',
        isMobile: false,
      })
    ).toBeNull();
  });
});
