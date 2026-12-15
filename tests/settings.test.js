import { describe, it, expect } from 'vitest';
import { XA } from './helpers/load.js';

const { validateSettings, applyPreset } = XA.settings;
const { DEFAULT_SETTINGS, PRESETS } = XA.defaults;

describe('settings validation', () => {
  it('validates defaults and switches preset to custom on pacing edits', () => {
    expect(DEFAULT_SETTINGS.preset).toBe('balanced');
    expect(applyPreset(DEFAULT_SETTINGS, 'balanced')).toEqual(DEFAULT_SETTINGS);
    expect(validateSettings(DEFAULT_SETTINGS).valid).toBe(true);
    const { settings } = validateSettings({ tickDelayMinMs: 4000 }, { preset: 'balanced' });
    expect(settings.preset).toBe('custom');
  });

  it('clamps numeric ranges and swaps inverted min/max pairs', () => {
    const clamped = validateSettings({
      tickDelayMinMs: 5,
      restCountJitterPercent: 99,
      readingPauseChancePercent: 80,
      backtrackChancePercent: 40
    });
    expect(clamped.settings.tickDelayMinMs).toBe(250);
    expect(clamped.settings.restCountJitterPercent).toBe(75);
    expect(clamped.settings.readingPauseChancePercent).toBe(50);
    expect(clamped.settings.backtrackChancePercent).toBe(25);
    expect(clamped.errors.tickDelayMinMs).toMatch(/clamp/i);

    const swapped = validateSettings({ tickDelayMinMs: 8000, tickDelayMaxMs: 1000 });
    expect(swapped.settings.tickDelayMinMs).toBe(1000);
    expect(swapped.settings.tickDelayMaxMs).toBe(8000);
    expect(swapped.errors.tickDelayMaxMs).toBeTruthy();
  });

  it('allows null limits and validates oldest dates (including leap days), durations, and formats', () => {
    const cleared = validateSettings({ maxPosts: null, oldestDate: '', maxActiveDurationMs: '' });
    expect(cleared.settings.maxPosts).toBeNull();
    expect(cleared.settings.oldestDate).toBeNull();
    expect(cleared.settings.maxActiveDurationMs).toBeNull();

    const bad = validateSettings({
      oldestDate: '05/01/2024',
      maxActiveDurationMs: 5000,
      exportFormats: [],
      preset: 'warp9',
      filenameTemplate: '  '
    });
    expect(bad.errors.oldestDate).toBeTruthy();
    expect(bad.errors.maxActiveDurationMs).toBeTruthy();
    expect(bad.errors.exportFormats).toBeTruthy();
    expect(bad.errors.preset).toBeTruthy();
    expect(bad.errors.filenameTemplate).toBeTruthy();
    expect(validateSettings({ oldestDate: '2024-02-31' }).errors.oldestDate).toBeTruthy();

    const ok = validateSettings({
      oldestDate: '2024-02-29',
      maxActiveDurationMs: 60000,
      exportFormats: ['json'],
      smoothScroll: '',
      continueWhenHidden: 1
    });
    expect(ok.errors.oldestDate).toBeUndefined();
    expect(ok.settings.oldestDate).toBe('2024-02-29');
    expect(ok.settings.maxActiveDurationMs).toBe(60000);
    expect(ok.settings.exportFormats).toEqual(['json']);
    expect(ok.settings.smoothScroll).toBe(false);
    expect(ok.settings.continueWhenHidden).toBe(true);
  });

  it('applies presets cleanly and warns on aggressive presets', () => {
    const turbo = applyPreset(DEFAULT_SETTINGS, 'turbo');
    expect(turbo.preset).toBe('turbo');
    expect(turbo.tickDelayMinMs).toBe(PRESETS.turbo.tickDelayMinMs);
    expect(XA.settings.presetWarning(turbo)).toMatch(/rate limits/i);

    const custom = applyPreset(turbo, 'custom');
    expect(custom.preset).toBe('custom');
    expect(custom.tickDelayMinMs).toBe(PRESETS.turbo.tickDelayMinMs);
  });

  it('drops stale schema keys like jsonFormat from saved settings', async () => {
    const prev = globalThis.chrome;
    globalThis.chrome = { storage: { local: {
      get: async () => ({ 'xarchive.settings': {
        preset: 'fast', jsonFormat: 'array', bogus: 1,
        media: { avatars: true }
      } }),
      set: async () => {}
    } } };
    try {
      const s = await XA.settings.loadSettings();
      expect(s.preset).toBe('fast');
      expect('jsonFormat' in s).toBe(false);
      expect('bogus' in s).toBe(false);
      expect(s.tickDelayMinMs).toBe(1400);
      expect(s.media.avatars).toBe(true);
      expect(s.media.postImages).toBe(true);
    } finally {
      globalThis.chrome = prev;
    }
  });
});
