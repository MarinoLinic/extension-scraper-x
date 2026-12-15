import { describe, it, expect, vi, afterEach } from 'vitest';
import { XA } from './helpers/load.js';

const { ScraperController } = XA.content;

function controller(settings = {}) {
  const c = new ScraperController();
  c.settings = Object.assign({}, XA.defaults.DEFAULT_SETTINGS, settings);
  return c;
}

describe('pacing and scroll options', () => {
  afterEach(() => {
    Object.defineProperty(document, 'hidden', { value: false, configurable: true });
    vi.restoreAllMocks();
  });

  it('respects randomized bounds, jitter floor, reading pauses, and non-randomized midpoints', () => {
    const rand = vi.spyOn(Math, 'random');

    const c = controller({
      tickDelayMinMs: 1000, tickDelayMaxMs: 2000, readingPauseChancePercent: 0,
      scrollMinPx: 100, scrollMaxPx: 300,
      restMinMs: 5000, restMaxMs: 9000,
      restEveryPosts: 100, restCountJitterPercent: 30
    });
    rand.mockReturnValue(0);
    expect(c.tickDelay()).toBe(1000);
    expect(c.scrollAmount()).toBe(35); // micro-scroll at low draw
    expect(c.restDuration()).toBe(5000);
    expect(c.restThreshold()).toBe(70);

    rand.mockReturnValue(0.99);
    expect(c.tickDelay()).toBe(1990);
    expect(c.scrollAmount()).toBe(298); // no micro-scroll at top of range
    expect(c.restDuration()).toBe(8960);
    expect(c.restThreshold()).toBe(129);

    const reading = controller({
      tickDelayMinMs: 1000, tickDelayMaxMs: 2000,
      readingPauseChancePercent: 100, readingPauseMinMs: 7000, readingPauseMaxMs: 8000
    });
    rand.mockReturnValue(0);
    expect(reading.tickDelay()).toBe(8000);

    const tiny = controller({ restEveryPosts: 5, restCountJitterPercent: 75 });
    expect(tiny.restThreshold()).toBe(5);

    const fixed = controller({
      randomize: false, tickDelayMinMs: 1000, tickDelayMaxMs: 3000,
      scrollMinPx: 100, scrollMaxPx: 500, restEveryPosts: 100, restCountJitterPercent: 30
    });
    expect(fixed.tickDelay()).toBe(2000);
    expect(fixed.scrollAmount()).toBe(300);
    expect(fixed.restThreshold()).toBe(100);
  });

  it('doScroll respects backtrack chance, humanize=false, and hidden-tab smooth scrolling', () => {
    const spy = vi.fn();
    (document.scrollingElement || document.documentElement).scrollBy = spy;

    const backtracker = controller({ backtrackChancePercent: 100 });
    vi.spyOn(Math, 'random').mockReturnValue(0);
    backtracker.doScroll(1000);
    expect(spy.mock.calls[0][0].top).toBe(-120);
    backtracker.doScroll(1000, false);
    expect(spy.mock.calls[1][0].top).toBe(1000);

    const visible = controller({ backtrackChancePercent: 0, smoothScroll: true });
    Object.defineProperty(document, 'hidden', { value: false, configurable: true });
    visible.doScroll(500, false);
    expect(spy.mock.calls[2][0]).toMatchObject({ top: 500, left: 0, behavior: 'smooth' });
    Object.defineProperty(document, 'hidden', { value: true, configurable: true });
    visible.doScroll(500, false);
    expect(spy.mock.calls[3][0]).toMatchObject({ top: 500, left: 0, behavior: 'auto' });
    Object.defineProperty(document, 'hidden', { value: false, configurable: true });
    visible.settings.smoothScroll = false;
    visible.doScroll(500, false);
    expect(spy.mock.calls[4][0]).toMatchObject({ top: 500, left: 0, behavior: 'auto' });
  });
});

describe('limit checks', () => {
  it('reachedOldestDate trips only on posts before the cutoff and ignores missing timestamps', () => {
    const c = controller({ oldestDate: '2024-06-01' });
    c.collected.set('missing', { timestamp_iso: null });
    c.collected.set('newer', { timestamp_iso: '2024-06-05T00:00:00Z' });
    expect(c.reachedOldestDate()).toBe(false);
    c.collected.set('older', { timestamp_iso: '2024-05-30T00:00:00Z' });
    expect(c.reachedOldestDate()).toBe(true);
  });

  it('elapsed includes running and resting segments and freezes while paused', () => {
    const c = controller();
    c.state = 'running';
    c.activeSegmentStart = Date.now() - 5000;
    const running = c.elapsed();
    expect(running).toBeGreaterThanOrEqual(4900);
    c.state = 'resting';
    expect(c.elapsed()).toBeGreaterThanOrEqual(4900);
    c.state = 'paused';
    c.activeElapsedMs = running;
    c.activeSegmentStart = null;
    expect(c.elapsed()).toBe(running);
  });
});

describe('new-post accounting', () => {
  const pm = XA.postModel;

  function post(id, over = {}) {
    return pm.normalizePost(Object.assign({
      tweet_url: 'https://x.com/a/status/' + id,
      text: 'hello ' + id,
      timestamp_iso: '2024-01-01T00:00:00.000Z'
    }, over));
  }

  function runnable(c) {
    c.run = { id: 'run_t', source: { key: 'profile:a:posts', type: 'profile' }, runtime: {}, stats: { posts: 0 } };
    return c;
  }

  it('re-extracting identical visible posts produces no batch', () => {
    const c = controller();
    expect(c.absorbBatch([post(1), post(2)])).toHaveLength(2);
    expect(c.absorbBatch([post(1), post(2)])).toHaveLength(0);
    expect(c.pendingPosts).toHaveLength(2);
  });

  it('a richer rewrite is persisted but does not count as a new post', async () => {
    const c = runnable(controller());
    let sent = 0;
    c.sendToBackground = async () => {
      sent++;
      return { ok: true, added: 0, changed: 1, count: 1 };
    };
    c.absorbBatch([post(1)]);
    c.lastAdded = 0;
    await c.flushBatch();
    c.absorbBatch([post(1, { text: 'a much longer text than before' })]);
    expect(c.pendingPosts).toHaveLength(1);
    await c.flushBatch();
    expect(sent).toBe(2);
    expect(c.lastAdded).toBe(0);
    expect(c.postsSinceRest).toBe(0);
  });

  it('flush acknowledgement counts genuinely new posts and ignores empty flushes', async () => {
    const c = runnable(controller());
    c.sendToBackground = async () => ({ ok: true, added: 2, changed: 2, count: 2 });
    c.lastAdded = 0;
    await c.flushBatch();
    expect(c.lastAdded).toBe(0);

    c.absorbBatch([post(1), post(2)]);
    await c.flushBatch();
    expect(c.lastAdded).toBe(2);
    expect(c.persistedCount).toBe(2);
  });

  it('snapshot threshold starts from persisted count after reload', async () => {
    const c = runnable(controller({ snapshotEveryPosts: 100 }));
    let exported = 0;
    c.sendToBackground = async () => { exported++; return { ok: true }; };
    c.persistedCount = 80;
    c.snapshotCount = c.persistedCount;
    c.maybeSnapshot();
    expect(exported).toBe(0);
    c.persistedCount = 181;
    c.maybeSnapshot();
    expect(exported).toBe(1);
    c.persistedCount = 200;
    c.maybeSnapshot();
    expect(exported).toBe(1);
  });
});

describe('hidden-tab behavior', () => {
  afterEach(() => {
    Object.defineProperty(document, 'hidden', { value: false, configurable: true });
    vi.restoreAllMocks();
  });

  function hiddenRunnable(c) {
    c.run = { id: 'run_h', source: { key: 'profile:a:posts', type: 'profile' }, runtime: {}, stats: { posts: 0 } };
    c.state = 'running';
    c.sourceMatches = () => true;
    c.reportState = () => {};
    XA.extractor.extractVisible = () => ({ posts: [], tail: null });
    c.scrollHeight = () => 1000;
    c.lastScrollHeight = 1000;
    return c;
  }

  it('waits while hidden by default', async () => {
    const c = hiddenRunnable(controller({ continueWhenHidden: false }));
    const spy = vi.fn();
    (document.scrollingElement || document.documentElement).scrollBy = spy;
    Object.defineProperty(document, 'hidden', { value: true, configurable: true });
    await c.tick();
    expect(c.state).toBe('running');
    expect(c.message).toMatch(/hidden/i);
    expect(spy).not.toHaveBeenCalled();
  });

  it('continues best-effort while hidden but never claims the bottom or recovers', async () => {
    const c = hiddenRunnable(controller({
      continueWhenHidden: true,
      stallTimeoutMs: 1000,
      stallRecoveryAttempts: 0
    }));
    const spy = vi.fn();
    (document.scrollingElement || document.documentElement).scrollBy = spy;
    Object.defineProperty(document, 'hidden', { value: true, configurable: true });
    c.stallMs = 99999999;
    c.stallWindowStart = c.now() - 99999999;
    const finishSpy = vi.spyOn(c, 'finish');
    for (let i = 0; i < 5; i++) await c.tick();
    expect(c.state).toBe('running');
    expect(finishSpy).not.toHaveBeenCalled();
    expect(c.recoveryAttempts).toBe(0);
    expect(c.stallMs).toBe(0);
    expect(c.stallWindowStart).toBeNull();
    expect(c.message).toMatch(/best effort/i);
    expect(c.runtimeSnapshot().hidden).toBe(true);
    expect(spy).toHaveBeenCalled();
    expect(spy.mock.calls[0][0].behavior).toBe('auto');

    Object.defineProperty(document, 'hidden', { value: false, configurable: true });
    await c.tick();
    expect(c.state).toBe('running');
    expect(finishSpy).not.toHaveBeenCalled();
    expect(c.recoveryAttempts).toBe(0);
    expect(c.currentStallMs()).toBeLessThan(1000);
    expect(c.message).not.toMatch(/best effort/i);
  });
});
