import { describe, it, expect } from 'vitest';
import { XA } from './helpers/load.js';

const detect = (pathname, search = '') => XA.sourceDetector.detectSource({ pathname, search });

describe('source detection', () => {
  it('detects bookmarks, bookmark folders, and history bookmarks/likes routes', () => {
    expect(detect('/i/bookmarks')).toMatchObject({
      supported: true, type: 'bookmarks', key: 'bookmarks', label: 'Bookmarks'
    });
    expect(detect('/i/bookmarks/12345')).toMatchObject({ supported: true, key: 'bookmarks:12345' });
    expect(detect('/i/history').key).toBe('bookmarks');
    expect(detect('/i/history/bookmarks').key).toBe('bookmarks');
    expect(detect('/i/history/12345')).toMatchObject({
      supported: true, type: 'bookmarks', key: 'bookmarks:12345'
    });
    expect(detect('/i/history/likes')).toMatchObject({
      supported: true, type: 'timeline', key: 'history:likes', label: 'Likes'
    });
  });

  it('detects profile tabs with case-insensitive keys', () => {
    expect(detect('/Alice')).toMatchObject({
      supported: true, type: 'profile', handle: 'Alice', tab: 'posts', key: 'profile:alice:posts'
    });
    expect(detect('/ALICE').key).toBe(detect('/alice').key);
    for (const tab of ['with_replies', 'media', 'likes', 'highlights']) {
      expect(detect('/Alice/' + tab)).toMatchObject({
        supported: true, tab, key: 'profile:alice:' + tab
      });
    }
  });

  it('detects list routes consistently across /i/lists and /<handle>/lists/<id>', () => {
    const iList = detect('/i/lists/987654');
    const userList = detect('/alice/lists/987654');
    expect(iList).toMatchObject({ supported: true, type: 'list', key: 'list:987654' });
    expect(userList).toMatchObject({ supported: true, type: 'list', key: 'list:987654' });
    expect(detect('/alice/lists').supported).toBe(false);
  });

  it('detects search queries and home/generic timelines', () => {
    const search = detect('/search', '?q=cats%20dogs&src=typed_query');
    expect(search).toMatchObject({ supported: true, type: 'search', key: 'search:cats dogs' });
    expect(search.label).toContain('cats dogs');
    expect(detect('/home').key).toBe('timeline:home');
    expect(detect('/').key).toBe('timeline:home');
    expect(detect('/explore').type).toBe('timeline');
    expect(detect('/notifications').type).toBe('timeline');
  });

  it('marks status pages as thread-worker-only', () => {
    const s = detect('/alice/status/1700000000000000001');
    expect(s.supported).toBe(false);
    expect(s.type).toBe('status');
    expect(s.reason).toMatch(/thread/i);
  });

  it('rejects unsupported routes, non-post profile tabs, and malformed percent-encoding', () => {
    for (const path of ['/messages', '/messages/123', '/settings', '/compose/post', '/login', '/i/flow/login']) {
      const s = detect(path);
      expect(s.supported).toBe(false);
      expect(s.reason).toBeTruthy();
    }
    const followers = detect('/alice/followers');
    expect(followers.supported).toBe(false);
    expect(followers.reason).toMatch(/does not list posts/i);

    let malformed;
    expect(() => { malformed = detect('/%E0%A4%A'); }).not.toThrow();
    expect(malformed.supported).toBe(false);
    expect(malformed.sourceUrl).toBe('https://x.com/%E0%A4%A');
    expect(malformed.reason).toMatch(/invalid path encoding/i);
  });
});
