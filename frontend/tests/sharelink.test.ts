import { describe, expect, it } from 'vitest';
import { shareAbsoluteUrl, shareEmbedSnippet, shareExpiryText, shareLinkNotice, sharePath } from '../src/share';

describe('share link helpers', () => {
  it('reads the id and kind from /s/<id> and /embed/<id> only', () => {
    expect(sharePath('/s/AbC123_-xyz')).toEqual({ id: 'AbC123_-xyz', embed: false });
    expect(sharePath('/s/AbC123_-xyz/')).toEqual({ id: 'AbC123_-xyz', embed: false });
    expect(sharePath('/embed/AbC123_-xyz')).toEqual({ id: 'AbC123_-xyz', embed: true });
    expect(sharePath('/s/not%20valid')).toEqual({ id: 'not valid', embed: false });
    expect(sharePath('/s/%E0%A4%A')).toEqual({ id: '%E0%A4%A', embed: false });
    expect(sharePath('/')).toBeNull();
    expect(sharePath('/s/')).toBeNull();
    expect(sharePath('/s/a/b')).toBeNull();
    expect(sharePath('/embed/')).toBeNull();
    expect(sharePath('/embed/a/b')).toBeNull();
  });

  it('says what a share link contains and who can read it', () => {
    expect(shareLinkNotice(30)).toContain('for 30 days');
    expect(shareLinkNotice(1)).toContain('for 1 day.');
    expect(shareLinkNotice(null)).not.toContain('for ');
    for (const text of [shareLinkNotice(30), shareLinkNotice(null)]) {
      expect(text).toContain('program source');
      expect(text).toContain('every captured value and the output');
      expect(text).toContain('Anyone with the link can read it.');
    }
  });

  it('makes a full link from the relative API URL and the page origin', () => {
    expect(shareAbsoluteUrl('/s/AbC123', 'https://runsight.tech')).toBe('https://runsight.tech/s/AbC123');
    expect(shareAbsoluteUrl('https://runsight.tech/s/AbC123', 'http://127.0.0.1:5173')).toBe('https://runsight.tech/s/AbC123');
  });

  it('shows the expiry date in UTC', () => {
    expect(shareExpiryText('2027-01-14T23:30:00Z')).toBe('This link works until 2027-01-14 (UTC).');
    expect(shareExpiryText('')).toBe('This link expires after 30 days.');
    expect(shareExpiryText('not a date')).toBe('This link expires after 30 days.');
  });

  it('builds an iframe snippet with a fixed height and a link to the full view', () => {
    const snippet = shareEmbedSnippet('https://runsight.tech/embed/AbC123', 'https://runsight.tech/s/AbC123');
    expect(snippet).toContain('<iframe src="https://runsight.tech/embed/AbC123"');
    expect(snippet).toContain('height="640"');
    expect(snippet).toContain('<a href="https://runsight.tech/s/AbC123"');
    expect(snippet).toContain('Open this recording in RunSight</a>');
  });
});
