import { describe, it, expect, vi } from 'vitest';
import { XA } from './helpers/load.js';
import '../src/background/export-service.js';

const { normalizeFormats, planFormats } = XA.exportService;

describe('export format normalization', () => {
  it('keeps only valid unique formats in order', () => {
    expect(normalizeFormats(['json', 'html', 'json', 'bogus', 'mediazip', 'html']))
      .toEqual(['json', 'html', 'mediazip']);
    expect(normalizeFormats('json')).toEqual([]);
    expect(normalizeFormats(null)).toEqual([]);
  });

  it('plans mediazip when permitted and leaves non-media requests untouched', () => {
    expect(planFormats(['json', 'html'], true, true)).toEqual({
      formats: ['json', 'html', 'mediazip'],
      mediaWarning: null
    });
    expect(planFormats(['mediazip'], true, true).formats).toEqual(['mediazip']);
    expect(planFormats(['json'], false, false)).toEqual({
      formats: ['json'],
      mediaWarning: null
    });
  });

  it('warns or fails when media permission is missing', () => {
    expect(planFormats(['json', 'html'], true, false)).toEqual({
      formats: ['json', 'html'],
      mediaWarning: 'media-permission-required'
    });
    expect(planFormats(['mediazip', 'json'], true, false)).toEqual({
      formats: ['json'],
      mediaWarning: 'media-permission-required'
    });
    expect(planFormats(['mediazip'], true, false).error).toBe('media-permission-required');
    expect(planFormats([], true, false).error).toBe('media-permission-required');
  });
});

describe('offscreen and download lifecycle', () => {
  it('confirms a download that finished before its ID was registered', async () => {
    const prev = globalThis.chrome;
    globalThis.chrome = {
      runtime: {},
      downloads: {
        download: (_, cb) => cb(123),
        search: async ({ id }) => [{ id, state: 'complete' }]
      }
    };
    try {
      await expect(XA.exportService.downloadOne({ url: 'blob:test/abc', filename: 'x.json' }))
        .resolves.toMatchObject({ state: 'complete' });
    } finally { globalThis.chrome = prev; }
  });

  it('creates the offscreen document once for concurrent ensureOffscreen calls', async () => {
    const prev = globalThis.chrome;
    let resolveCreate;
    const createDocument = vi.fn(
      () => new Promise((resolve) => { resolveCreate = resolve; }));
    globalThis.chrome = {
      runtime: {
        lastError: null,
        getURL: (p) => 'chrome-extension://test/' + p,
        getContexts: async () => []
      },
      offscreen: { createDocument }
    };
    try {
      const first = XA.exportService.ensureOffscreen();
      const second = XA.exportService.ensureOffscreen();
      await new Promise((resolve) => setTimeout(resolve, 0));
      resolveCreate();
      await Promise.all([first, second]);
      expect(createDocument).toHaveBeenCalledTimes(1);
    } finally {
      globalThis.chrome = prev;
    }
  });

  it('rejects downloadOne when the download is interrupted', async () => {
    const prev = globalThis.chrome;
    globalThis.chrome = {
      runtime: {
        lastError: null,
        getURL: (p) => 'chrome-extension://test/' + p
      },
      downloads: {
        download: (opts, cb) => cb(123)
      }
    };
    try {
      const pending = XA.exportService.downloadOne(
        { url: 'blob:test/abc', filename: 'x.json' }, false);
      const assertion = expect(pending).rejects.toThrow(/interrupted/);
      XA.exportService.onDownloadChanged({ id: 123, state: { current: 'interrupted' } });
      await assertion;
    } finally {
      globalThis.chrome = prev;
    }
  });
});
