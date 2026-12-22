import { describe, it, expect } from 'vitest';
import { XA } from './helpers/load.js';

const { expandTemplate, sanitizeFilename, filenameFor } = XA.filename;

const ctx = {
  source: { type: 'profile', label: '@Alice posts', handle: 'Alice', tab: 'posts', key: 'profile:alice:posts' },
  run: { id: 'run_abc123', stats: { posts: 42 } },
  date: new Date('2024-05-06T07:08:09'),
  ext: 'json'
};

describe('filename tokens', () => {
  it('expands all documented tokens and falls back deterministically for missing values', () => {
    expect(expandTemplate('%type;%source;%handle;%title;%tab;%date;%time;%datetime;%num;%run;%ext', ctx))
      .toBe('profile;profile alice posts;Alice;@Alice posts;posts;2024-05-06;070809;2024-05-06_070809;42;run_abc123;json');
    expect(expandTemplate('%type_%handle_%title_%tab_%num', { ext: 'json' }))
      .toBe('archive_x_archive_posts_0');
    expect(filenameFor(ctx, true)).toBe('x_profile_Alice_2024-05-06_42.json');
  });
});

describe('extension and suffix handling', () => {
  it('handles extension and snapshot suffix placement without duplicating %ext or .ext', () => {
    expect(filenameFor({ ...ctx, template: 'archive_%num', ext: 'json' })).toBe('archive_42.json');
    expect(filenameFor({ ...ctx, template: 'archive_%num.json', ext: 'json' })).toBe('archive_42.json');
    expect(filenameFor({ ...ctx, template: 'archive_%num_%ext', ext: 'json' })).toBe('archive_42_json');
    expect(filenameFor({ ...ctx, template: 'archive_%num', ext: 'json', suffix: '_snapshot' }))
      .toBe('archive_42_snapshot.json');
    expect(filenameFor({ ...ctx, template: 'archive_%num.json', ext: 'json', suffix: '_snapshot' }))
      .toBe('archive_42_snapshot.json');
    expect(filenameFor({ ...ctx, template: 'archive_%num_%ext', ext: 'json', suffix: '_snapshot' }))
      .toBe('archive_42_json_snapshot');
    expect(filenameFor({ ...ctx, template: 'archive.%ext', ext: 'zip', suffix: '_part001' }))
      .toBe('archive_part001.zip');
  });
});

describe('filename sanitization', () => {
  it('strips Windows-illegal chars, path traversal, and reserved device names', () => {
    expect(sanitizeFilename('a<b>c:d"e/f\\g|h?i*j')).toBe('a b c d e f g h i j');
    const traversal = sanitizeFilename('../../etc/passwd');
    expect(traversal).not.toMatch(/\.\./);
    expect(traversal).not.toMatch(/[\\/]/);
    for (const name of ['CON', 'con', 'PRN', 'AUX', 'NUL', 'COM1', 'LPT9']) {
      expect(sanitizeFilename(name)).toMatch(/^_/);
    }
    expect(sanitizeFilename('console')).toBe('console');
    const token = expandTemplate('%title', { source: { label: 'Search "a/b\\c:*?"' }, ext: 'json' });
    expect(token).not.toMatch(/[\\/:*?"]/);
    expect(token.length).toBeGreaterThan(0);
  });

  it('trims dots/spaces, provides a non-empty fallback, and caps length', () => {
    expect(sanitizeFilename('  my   file  . ')).toBe('my file');
    expect(sanitizeFilename('')).toBe('x-archive');
    expect(sanitizeFilename('???')).toBe('x-archive');
    expect(sanitizeFilename('x'.repeat(400)).length).toBeLessThanOrEqual(150);
  });
});
