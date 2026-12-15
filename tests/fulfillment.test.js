import { beforeEach, describe, expect, it, vi } from 'vitest';
import { indexedDB } from 'fake-indexeddb';
import { XA } from './helpers/load.js';
import '../src/background/thread-service.js';
import '../src/content/thread-controller.js';

const db = XA.db;
const service = XA.fulfillmentService;
let contentMessages;

function makeRun(id, over = {}) {
  return Object.assign({
    id,
    source: { key: 'profile:alice:posts', type: 'profile', handle: 'alice' },
    state: 'completed',
    createdAt: XA.util.nowIso(),
    updatedAt: XA.util.nowIso(),
    stats: { posts: 0, seq: 0, batches: 0 }
  }, over);
}

function post(id, over = {}) {
  return XA.postModel.normalizePost(Object.assign({
    tweet_url: 'https://x.com/alice/status/' + id,
    text: 'parent ' + id
  }, over));
}

async function freshDb() {
  db.resetForTests();
  await new Promise((resolve, reject) => {
    const req = indexedDB.deleteDatabase(db.DB_NAME);
    req.onsuccess = resolve;
    req.onerror = () => reject(req.error);
    req.onblocked = resolve;
  });
}

async function createSessionRun(runId, sessionId, overFulfillment = {}, jobs = []) {
  const now = XA.util.nowIso();
  const selectedJobIds = overFulfillment.selectedJobIds || jobs.map((j) => j.id);
  const run = makeRun(runId, {
    fulfillment: Object.assign({
      state: 'running', sessionId, kinds: ['thread'], pace: 'cautious', maxJobs: 10,
      selectedJobIds, total: selectedJobIds.length, processed: 0, done: 0, incomplete: 0, failed: 0,
      currentJobId: selectedJobIds[0] || null, workerTabId: null, workerWindowId: null, nextAt: null,
      pauseReason: null, startedAt: now, updatedAt: now, completedAt: null
    }, overFulfillment)
  });
  await db.createRun(run);
  for (const job of jobs) {
    await db.putThreadJob(Object.assign({
      runId, kind: 'thread', state: 'running', attempts: 1, sessionId, createdAt: now, updatedAt: now
    }, job));
  }
  return run;
}

async function startDiscoverySession(runId, quoteContext) {
  const run = makeRun(runId);
  await db.createRun(run);
  const parent = post('1', { quote_context: quoteContext });
  await db.upsertPosts(runId, [parent]);
  const [job] = await service.buildJobs(runId);
  const sessionId = 'session_' + runId;
  await db.patchThreadJob(job.id, { state: 'running', sessionId });
  await db.patchRun(runId, (stored) => {
    stored.fulfillment = {
      state: 'running', sessionId, kinds: ['quote'], pace: 'cautious', maxJobs: 1,
      selectedJobIds: [job.id], total: 1, processed: 0, done: 0, incomplete: 0, failed: 0,
      currentJobId: job.id, workerTabId: null, workerWindowId: null, nextAt: null,
      pauseReason: null, startedAt: XA.util.nowIso(), updatedAt: XA.util.nowIso(), completedAt: null
    };
    return stored;
  });
  return { run, parent, job, sessionId };
}

beforeEach(async () => {
  await freshDb();
  contentMessages = [];
  globalThis.chrome = {
    runtime: {
      lastError: null,
      getURL: (path) => 'chrome-extension://test/' + path,
      sendMessage: (message, callback) => { contentMessages.push(message); if (callback) callback(); }
    },
    alarms: {
      create: vi.fn(),
      clear: vi.fn(async () => true),
      get: vi.fn(async () => null)
    }
  };
});

describe('fulfillment candidate building', () => {
  it('recognizes thread and legacy quote backfill markers as already fulfilled', async () => {
    const run = makeRun('run_imported');
    await db.createRun(run);
    await db.upsertPosts(run.id, [
      post('1', {
        thread_candidates: [{ url: 'https://x.com/alice/status/11', reason: 'show-thread' }],
        quote_context: { quoted_tweet_url: 'https://x.com/bob/status/90', quoted_fetched: true }
      }),
      post('2', {
        thread_scraped: true,
        thread_candidates: [{ url: 'https://x.com/alice/status/11', reason: 'show-thread' }],
        quote_context: {
          quoted_tweet_url: 'https://x.com/bob/status/90', quoted_text_backfilled: true
        }
      })
    ]);

    const jobs = await service.buildJobs(run.id);
    expect(jobs).toHaveLength(2);
    expect(jobs.every((job) => job.state === 'done' && job.completedAt)).toBe(true);
    expect(jobs.every((job) => !Object.hasOwn(job, 'alreadyFulfilled'))).toBe(true);
    const response = await service.startQueue({ runId: run.id });
    expect(response.ok).toBe(false);
    expect(response.error).toBe('all selected candidates already fulfilled');
  });

  it('queues one quote when duplicate parent references have mixed completion markers', async () => {
    const run = makeRun('run_mixed_quotes');
    await db.createRun(run);
    await db.upsertPosts(run.id, [
      post('1', { quote_context: {
        quoted_tweet_url: 'https://x.com/bob/status/91', quoted_fetched: true
      } }),
      post('2', { quote_context: { quoted_tweet_url: 'https://x.com/bob/status/91', quoted_text: 'teaser' } })
    ]);

    const jobs = await service.buildJobs(run.id);
    expect(jobs).toHaveLength(1);
    expect(jobs[0].kind).toBe('quote');
    expect(jobs[0].parentPostIds).toEqual(['1', '2']);
    expect(jobs[0].state).toBe('queued');
    const response = await service.startQueue({ runId: run.id, kinds: ['quote'] });
    expect(response.ok).toBe(true);
    expect(response.session.selectedJobIds).toEqual([jobs[0].id]);
  });

  it('rejects non-X status hosts and canonicalizes valid X/Twitter candidate URLs', async () => {
    expect(service.safeStatusUrl('https://evil.example/alice/status/123')).toBeNull();
    expect(service.safeStatusUrl('https://twitter.com/alice/status/123?ref=1'))
      .toBe('https://x.com/alice/status/123');
    const run = makeRun('run_unsafe_candidates');
    await db.createRun(run);
    await db.upsertPosts(run.id, [
      post('1', {
        thread_candidates: [{ url: 'https://evil.example/alice/status/12', reason: 'imported' }],
        quote_context: { quoted_tweet_url: 'https://evil.example/bob/status/13' }
      }),
      post('2', {
        tweet_url: 'https://evil.example/alice/status/2',
        quote_context: { quoted_tweet_url: null }
      })
    ]);
    const jobs = await service.buildJobs(run.id);
    expect(jobs).toHaveLength(1);
    expect(jobs[0].mode).toBe('quote_discovery');
    expect(jobs[0].url).toBe('https://x.com/alice/status/1');
    expect(service.countMissingQuoteUrls(await db.getPosts(run.id))).toBe(2);
  });

  it('infers one imported thread job from root/reply markers without thread IDs or candidates', async () => {
    const run = makeRun('run_legacy_thread');
    await db.createRun(run);
    await db.upsertPosts(run.id, [
      post('10', {
        is_thread: true, thread_role: 'root', handle: '@alice',
        timestamp_iso: '2024-01-01T10:00:00.000Z'
      }),
      post('11', {
        is_thread: true, thread_role: 'reply', handle: '@alice', stitched: 'last', thread_scraped: true,
        timestamp_iso: '2024-01-01T10:02:00.000Z'
      })
    ]);

    const jobs = await service.buildJobs(run.id);
    expect(jobs).toHaveLength(1);
    expect(jobs[0].url).toBe('https://x.com/alice/status/10');
    expect(jobs[0].reasons).toContain('imported-thread-marker');
    expect(jobs[0].state).toBe('done');
  });

  it('discovers an unavailable quote URL, then creates the actual quote job for a later session', async () => {
    const { run, job, sessionId } = await startDiscoverySession('run_quote_discovery', {
      quoted_tweet_url: 'https://evil.example/bob/status/90',
      quoted_text_backfilled: true, quoted_text: 'legacy quote text'
    });
    expect(job.id).toBe(run.id + ':quote-source:1');
    expect(job.mode).toBe('quote_discovery');

    const response = await service.handleThreadResult({
      jobId: job.id, sessionId,
      diagnostics: { kind: 'quote', mode: 'quote_discovery', statusId: '1', sawRequestedId: true },
      posts: [post('1', { quote_context: {
        quoted_tweet_url: 'https://twitter.com/bob/status/90',
        quoted_author_handle: '@bob', quoted_text: 'newly discovered teaser'
      } })]
    });
    expect(response.state).toBe('done');
    let stored = await db.getPosts(run.id);
    expect(stored.map((item) => item.id)).toEqual(['1']);
    expect(stored[0].quote_context.quoted_tweet_url).toBe('https://x.com/bob/status/90');
    expect(stored[0].quote_context.quoted_tweet_url_verified).toBe(true);
    expect(stored[0].quote_context.quoted_fetched).not.toBe(true);
    expect(stored[0].quote_context.quoted_text_backfilled).toBe(false);

    const jobs = await service.buildJobs(run.id);
    const actualQuote = jobs.find((candidate) => candidate.mode === 'quote');
    expect(actualQuote.id).toBe(run.id + ':quote:90');
    expect(actualQuote.state).toBe('queued');
    stored = await db.listThreadJobs(run.id);
    expect(stored.find((candidate) => candidate.id === job.id).state).toBe('skipped');
  });

  it('marks quote discovery incomplete when the parent still has no safe quoted URL', async () => {
    const { run, job, sessionId } = await startDiscoverySession('run_quote_discovery_missing', {
      quoted_tweet_url: null, quoted_text: 'existing quote text'
    });
    await service.handleThreadResult({
      jobId: job.id, sessionId,
      diagnostics: { kind: 'quote', mode: 'quote_discovery', statusId: '1', sawRequestedId: true },
      posts: [post('1', { quote_context: { quoted_text: 'still no permalink' } })]
    });
    const updated = await db.getThreadJob(job.id);
    expect(updated.state).toBe('incomplete');
    expect(updated.diagnostics.error).toMatch(/URL remained unavailable/);
    expect((await db.getPosts(run.id)).map((item) => item.id)).toEqual(['1']);
  });

  it('refuses an unsafe persisted job URL before creating or navigating the worker tab', async () => {
    const runId = 'run_unsafe_dispatch';
    const sessionId = 'session_unsafe_dispatch';
    const id = runId + ':123';
    await createSessionRun(runId, sessionId, { currentJobId: null }, [{
      id, mode: 'thread', statusId: '123', url: 'https://evil.example/alice/status/123',
      state: 'queued', attempts: 0
    }]);
    globalThis.chrome.windows = { create: vi.fn() };

    await service.dispatchNext(runId, sessionId);
    expect(globalThis.chrome.windows.create).not.toHaveBeenCalled();
    const stored = await db.getRun(runId);
    expect(stored.fulfillment.state).toBe('paused');
    expect(stored.fulfillment.pauseReason).toBe('worker error: unsafe status URL refused');
    expect((await db.getThreadJob(id)).state).toBe('failed');
  });

  it('skips obsolete non-running jobs and excludes them from summary counts', async () => {
    const run = makeRun('run_obsolete_job');
    await db.createRun(run);
    const id = run.id + ':777';
    await db.putThreadJob({
      id, runId: run.id, kind: 'thread', mode: 'thread', statusId: '777',
      url: 'https://x.com/alice/status/777', state: 'done', attempts: 1,
      createdAt: XA.util.nowIso(), updatedAt: XA.util.nowIso()
    });
    await service.buildJobs(run.id);
    const status = await service.statusFor(run.id);
    expect(status.jobs[0].state).toBe('skipped');
    expect(status.threadCandidates).toBe(0);
    expect(status.done).toBe(0);
  });

  it('builds thread and quote jobs, deduplicates quotes across parents and counts missing URLs', async () => {
    const run = makeRun('run_build');
    await db.createRun(run);
    await db.upsertPosts(run.id, [
      post('1', {
        thread_candidates: [{ url: 'https://x.com/alice/status/11', reason: 'show-thread', confidence: 'high' }],
        quote_context: {
          quoted_tweet_url: 'https://x.com/bob/status/90', quoted_author_handle: '@bob',
          quoted_timestamp_iso: '2024-01-01T00:00:00.000Z', quoted_text: 'Quoted text'
        }
      }),
      post('2', { quote_context: { quoted_tweet_url: 'https://twitter.com/bob/status/90', quoted_text: 'Quoted' } }),
      post('3', { quote_context: { quoted_author_handle: '@nobody', quoted_text: 'no URL here' } })
    ]);

    const jobs = await service.buildJobs(run.id);
    expect(jobs.map((job) => job.kind)).toEqual(['thread', 'quote', 'quote']);
    const quote = jobs.find((job) => job.mode === 'quote');
    const discovery = jobs.find((job) => job.mode === 'quote_discovery');
    expect(quote.id).toBe(run.id + ':quote:90');
    expect(quote.parentPostIds).toEqual(['1', '2']);
    expect(quote.authorHandle).toBe('bob');
    expect(discovery.id).toBe(run.id + ':quote-source:3');
    expect(service.countMissingQuoteUrls(await db.getPosts(run.id))).toBe(1);
  });
});

describe('session selection and retry', () => {
  it('scopes and caps a session, prioritizes queued > incomplete > failed, skips done/skipped, and blocks concurrent runs', async () => {
    const run = makeRun('run_select');
    await db.createRun(run);
    await db.upsertPosts(run.id, [
      post('1', {
        thread_candidates: [{ url: 'https://x.com/alice/status/11', reason: 'counter' }],
        quote_context: { quoted_tweet_url: 'https://x.com/bob/status/91', quoted_text: 'quote one' }
      }),
      post('2', { quote_context: { quoted_tweet_url: 'https://x.com/cara/status/92', quoted_text: 'quote two' } }),
      post('3', { quote_context: { quoted_tweet_url: 'https://x.com/dana/status/93', quoted_text: 'quote three' } })
    ]);
    const jobs = await service.buildJobs(run.id);
    const thread = jobs.find((job) => job.kind === 'thread');
    const quoteOne = jobs.find((job) => job.statusId === '91');
    const quoteTwo = jobs.find((job) => job.statusId === '92');
    const quoteSkipped = jobs.find((job) => job.statusId === '93');
    await db.patchThreadJob(thread.id, { state: 'done' });
    await db.patchThreadJob(quoteOne.id, { state: 'failed', attempts: 1 });
    await db.patchThreadJob(quoteSkipped.id, { state: 'skipped' });

    const first = await service.startQueue({ runId: run.id, kinds: ['thread', 'quote'], maxJobs: 1, pace: 'balanced' });
    expect(first.ok).toBe(true);
    expect(first.queued).toBe(1);
    expect(first.session.selectedJobIds).toEqual([quoteTwo.id]);
    expect((await db.getThreadJob(thread.id)).state).toBe('done');
    expect((await db.getThreadJob(quoteOne.id)).sessionId).toBeNull();

    await db.patchRun(run.id, (stored) => {
      stored.fulfillment.state = 'paused';
      stored.fulfillment.currentJobId = null;
      return stored;
    });
    await db.patchThreadJob(quoteTwo.id, { state: 'incomplete' });
    const retry = await service.startQueue({ runId: run.id, kinds: ['quote'], maxJobs: 100 });
    expect(retry.ok).toBe(true);
    expect(retry.session.selectedJobIds).toEqual([quoteTwo.id, quoteOne.id]);
    expect((await db.getThreadJob(quoteSkipped.id)).state).toBe('skipped');
    expect(retry.session.maxJobs).toBe(100);
    expect(retry.session.pace).toBe('cautious');

    const otherRun = makeRun('run_other');
    await db.createRun(otherRun);
    const conflict = await service.startQueue({ runId: otherRun.id });
    expect(conflict.ok).toBe(false);
    expect(conflict.error).toMatch(/another archive/);
  });
});

describe('quote result persistence and pause behavior', () => {
  it('keeps an in-flight page attached during pause and rejects another start until it settles', async () => {
    const runId = 'run_graceful_pause';
    const sessionId = 'session_graceful_pause';
    const id = runId + ':123';
    await createSessionRun(runId, sessionId, { maxJobs: 1, workerTabId: 77, workerWindowId: 17 }, [
      { id, statusId: '123', url: 'https://x.com/alice/status/123' }
    ]);
    globalThis.chrome.tabs = { sendMessage: vi.fn() };

    const paused = await service.pauseQueue({ runId });
    const stored = await db.getRun(runId);
    const nextName = service.alarmName('xar-fulfill-next:', runId, sessionId);
    const timeoutName = service.alarmName('xar-fulfill-timeout:', runId, sessionId);
    expect(paused.paused).toBe(true);
    expect(stored.fulfillment.state).toBe('paused');
    expect(stored.fulfillment.currentJobId).toBe(id);
    expect((await db.getThreadJob(id)).state).toBe('running');
    expect(globalThis.chrome.tabs.sendMessage).not.toHaveBeenCalled();
    expect(globalThis.chrome.alarms.clear).toHaveBeenCalledWith(nextName);
    expect(globalThis.chrome.alarms.clear).not.toHaveBeenCalledWith(timeoutName);
    expect(globalThis.chrome.alarms.create).toHaveBeenCalledWith(timeoutName, expect.objectContaining({ when: expect.any(Number) }));

    const rejected = await service.startQueue({ runId });
    expect(rejected).toEqual({ ok: false, error: 'current page is still finishing' });
    await db.createRun(makeRun('run_settling_conflict'));
    expect(await service.startQueue({ runId: 'run_settling_conflict' }))
      .toEqual({ ok: false, error: 'another archive is still finishing its current page' });

    await service.handleThreadResult({
      jobId: id, sessionId,
      diagnostics: { kind: 'thread', statusId: '123', sawRequestedId: true },
      posts: [post('123', { text: 'finished page result' })]
    });
    const settled = await db.getRun(runId);
    const [storedPost] = await db.getPosts(runId);
    expect(settled.fulfillment.state).toBe('paused');
    expect(settled.fulfillment.currentJobId).toBeNull();
    expect((await db.getThreadJob(id)).state).toBe('done');
    expect(storedPost.text).toBe('finished page result');
    expect(storedPost.capture_context).toBe('thread');
    expect(storedPost.source_key).toBe(settled.source.key);
    expect(storedPost.source_type).toBe(settled.source.type);
  });

  it('enriches each parent quote_context without adding the fetched post at top level', async () => {
    const runId = 'run_quote';
    const sessionId = 'session_quote';
    const quoteJobId = runId + ':quote:900';
    const parents = [
      post('1', { capture_context: 'import', source_key: 'import:one', source_type: 'import' }),
      post('2', { capture_context: 'import', source_key: 'import:two', source_type: 'import' })
    ].map((parent) => Object.assign(parent, {
      quote_context: { quoted_tweet_url: 'https://x.com/bob/status/900', quoted_text: 'short' }
    }));
    await createSessionRun(runId, sessionId, { kinds: ['quote'], workerTabId: 7, workerWindowId: 3 }, [{
      id: quoteJobId, kind: 'quote', statusId: '900',
      url: 'https://x.com/bob/status/900', parentPostIds: ['1', '2']
    }]);
    await db.upsertPosts(runId, parents);

    const result = await service.handleThreadResult({
      jobId: quoteJobId, sessionId,
      diagnostics: { kind: 'quote', statusId: '900', sawRequestedId: true },
      posts: [post('900', {
        tweet_url: 'https://x.com/bob/status/900', name: 'Bob', handle: '@bob',
        timestamp_iso: '2024-01-01T00:00:00.000Z', text: 'the exact fetched quote',
        images: ['https://img.example/q.jpg'], videos: ['https://x.com/bob/status/900/video/1']
      })]
    });

    expect(result.state).toBe('done');
    const stored = await db.getPosts(runId);
    expect(stored.map((item) => item.id)).toEqual(['1', '2']);
    for (const parent of stored) {
      expect(parent.capture_context).toBe('import');
      expect(parent.source_key).toBe('import:' + (parent.id === '1' ? 'one' : 'two'));
      expect(parent.source_type).toBe('import');
      expect(parent.quote_context.quoted_fetched).toBe(true);
      expect(parent.quote_context.quoted_fetched_at).toBeTruthy();
      expect(parent.quote_context.quoted_author_handle).toBe('@bob');
      expect(parent.quote_context.quoted_text).toBe('the exact fetched quote');
      expect(parent.quote_context.quoted_images).toEqual(['https://img.example/q.jpg']);
      expect(parent.quote_context.quoted_videos).toHaveLength(1);
    }
  });

  it('pauses the batch after a worker infrastructure failure instead of advancing', async () => {
    const runId = 'run_worker_failure';
    const sessionId = 'session_worker_failure';
    const id = runId + ':123';
    const nextId = runId + ':124';
    await createSessionRun(runId, sessionId, { maxJobs: 2, workerTabId: 50, workerWindowId: 5 }, [
      { id, statusId: '123', url: 'https://x.com/alice/status/123', state: 'running', attempts: 1 },
      { id: nextId, statusId: '124', url: 'https://x.com/alice/status/124', state: 'queued', attempts: 0 }
    ]);

    await service.resolveFailure(runId, sessionId, { id, statusId: '123' }, new Error('tab load timeout'));
    const stored = await db.getRun(runId);
    expect(stored.fulfillment.state).toBe('paused');
    expect(stored.fulfillment.currentJobId).toBeNull();
    expect(stored.fulfillment.pauseReason).toBe('worker error: tab load timeout');
    expect((await db.getThreadJob(id)).state).toBe('failed');
    expect((await db.getThreadJob(nextId)).state).toBe('queued');
    expect(globalThis.chrome.alarms.create).not.toHaveBeenCalled();
  });

  it('pauses on a job watchdog timeout without advancing the next selected job', async () => {
    const runId = 'run_watchdog_timeout';
    const sessionId = 'session_watchdog_timeout';
    const id = runId + ':123';
    const nextId = runId + ':124';
    await createSessionRun(runId, sessionId, { workerTabId: 52, workerWindowId: 7 }, [
      { id, statusId: '123', url: 'https://x.com/alice/status/123', state: 'running' },
      { id: nextId, statusId: '124', url: 'https://x.com/alice/status/124', state: 'queued', attempts: 0 }
    ]);

    await service.handleAlarm({ name: service.alarmName('xar-fulfill-timeout:', runId, sessionId) });
    const stored = await db.getRun(runId);
    expect(stored.fulfillment.state).toBe('paused');
    expect(stored.fulfillment.currentJobId).toBeNull();
    expect(stored.fulfillment.pauseReason).toBe('worker error: job timed out after 120 seconds');
    expect((await db.getThreadJob(id)).state).toBe('failed');
    expect((await db.getThreadJob(nextId)).state).toBe('queued');
    expect(globalThis.chrome.alarms.create).not.toHaveBeenCalled();
  });

  it('cancels fulfillment alarms and worker navigation before archive deletion', async () => {
    const runId = 'run_delete_cleanup';
    const sessionId = 'session_delete_cleanup';
    const id = runId + ':123';
    await createSessionRun(runId, sessionId, { currentJobId: null, workerTabId: 91, workerWindowId: 9 }, [
      { id, statusId: '123', url: 'https://x.com/alice/status/123' }
    ]);
    globalThis.chrome.tabs = {
      sendMessage: vi.fn((_tabId, _message, callback) => callback({ ok: true })),
      update: vi.fn(async () => ({ id: 91 }))
    };
    await service.scheduleNext(runId, sessionId, 15000);
    await db.patchRun(runId, (stored) => {
      stored.fulfillment.currentJobId = id;
      return stored;
    });
    await service.cancelForDelete(runId);
    const stored = await db.getRun(runId);
    expect(service.hasLocalNextTimer(runId, sessionId)).toBe(false);
    expect(stored.fulfillment.currentJobId).toBeNull();
    expect((await db.getThreadJob(id)).state).toBe('paused');
    expect(globalThis.chrome.tabs.sendMessage).toHaveBeenCalledWith(91,
      expect.objectContaining({ action: 'cancel' }), expect.any(Function));
    expect(globalThis.chrome.tabs.update).toHaveBeenCalledWith(91, expect.objectContaining({
      url: 'chrome-extension://test/src/options/options.html#archives', active: true
    }), expect.any(Function));
  });

  it('does not let a stale dispatch failure overwrite the tab-closed pause', async () => {
    const runId = 'run_tab_closed';
    const sessionId = 'session_tab_closed';
    const id = runId + ':123';
    await createSessionRun(runId, sessionId, { maxJobs: 1, workerTabId: 88, workerWindowId: 18 }, [
      { id, statusId: '123', url: 'https://x.com/alice/status/123' }
    ]);
    await service.tabRemoved(88);
    await service.resolveFailure(runId, sessionId, { id, statusId: '123' }, new Error('late send failure'));

    const stored = await db.getRun(runId);
    const job = await db.getThreadJob(id);
    expect(stored.fulfillment.state).toBe('paused');
    expect(stored.fulfillment.pauseReason).toBe('worker tab closed');
    expect(stored.fulfillment.currentJobId).toBeNull();
    expect(job.state).toBe('paused');
    expect(job.diagnostics.error).toBe('worker tab closed');
  });

  it('pauses automatically when a result reports a blocked surface', async () => {
    const runId = 'run_blocked';
    const sessionId = 'session_blocked';
    const id = runId + ':123';
    await createSessionRun(runId, sessionId, { maxJobs: 1, workerTabId: 8, workerWindowId: 4 }, [
      { id, statusId: '123', url: 'https://x.com/alice/status/123' }
    ]);
    await service.handleThreadResult({
      jobId: id, sessionId, posts: [],
      diagnostics: { kind: 'thread', statusId: '123', blockedReason: 'rate_limited', error: 'X rate limit' }
    });
    const stored = await db.getRun(runId);
    expect(stored.fulfillment.state).toBe('paused');
    expect(stored.fulfillment.pauseReason).toBe('rate_limited');
    expect((await db.getThreadJob(id)).diagnostics.blockedReason).toBe('rate_limited');
  });
});

describe('pacing and content quote checks', () => {
  it('uses a local wake for sub-30s schedules, durable alarm only for >=30s, and clears timers on pause', async () => {
    const runId = 'run_local_wake';
    const sessionId = 'session_local_wake';
    await createSessionRun(runId, sessionId, { selectedJobIds: [], currentJobId: null });
    let timerId = 0;
    const pendingTimers = new Map();
    const fakeTimers = {
      setTimeout(callback, delay) {
        const id = ++timerId;
        pendingTimers.set(id, { callback, delay });
        return id;
      },
      clearTimeout(id) { pendingTimers.delete(id); }
    };
    const startedAt = Date.now();
    await service.scheduleNext(runId, sessionId, 0, fakeTimers);
    const name = service.alarmName('xar-fulfill-next:', runId, sessionId);
    expect(service.hasLocalNextTimer(runId, sessionId)).toBe(true);
    expect(Array.from(pendingTimers.values()).map((timer) => timer.delay)).toEqual([0]);
    expect(globalThis.chrome.alarms.create.mock.calls.at(-1)[1].when).toBeGreaterThanOrEqual(
      startedAt + service.MIN_ALARM_DELAY_MS);

    await service.scheduleNext(runId, sessionId, 12000, fakeTimers);
    expect(service.hasLocalNextTimer(runId, sessionId)).toBe(true);
    expect(pendingTimers.size).toBe(1);

    await service.pauseQueue({ runId });
    expect(service.hasLocalNextTimer(runId, sessionId)).toBe(false);
    expect(pendingTimers.size).toBe(0);
    expect(globalThis.chrome.alarms.clear).toHaveBeenCalledWith(name);

    await db.patchRun(runId, (stored) => { stored.fulfillment.state = 'running'; return stored; });
    const longStart = Date.now();
    await service.scheduleNext(runId, sessionId, 60000, fakeTimers);
    expect(service.hasLocalNextTimer(runId, sessionId)).toBe(false);
    expect(pendingTimers.size).toBe(0);
    expect(globalThis.chrome.alarms.create.mock.calls.at(-1)[1].when).toBe(longStart + 60000);
  });

  it('reports all missing numbered-thread parts, including gaps before a seen tail', () => {
    const worker = new XA.content.ThreadWorker();
    expect(worker.counterIncompleteness([{ text: '1/5' }, { text: '5/5' }])).toEqual({
      total: 5, seen: 2, missing: [2, 3, 4]
    });
    expect(worker.counterIncompleteness([{ text: '1/3' }, { text: '2/3' }, { text: '3/3' }])).toBeNull();
  });

  it('classifies blocked surfaces and validates quote identity, timestamp, and meaningful text', () => {
    document.body.innerHTML = '<div>Rate limit exceeded. Try again later.</div>';
    expect(XA.content.threadHelpers.classifyBlockedSurface(document)).toBe('rate_limited');
    document.body.textContent = 'Log in to X to see more';
    expect(XA.content.threadHelpers.classifyBlockedSurface(document)).toBe('login_required');
    document.body.textContent = 'Something went wrong. Try reloading.';
    expect(XA.content.threadHelpers.classifyBlockedSurface(document)).toBe('error_surface');
    const quote = {
      id: '901', handle: '@bob', timestamp_iso: '2024-01-01T00:00:00.000Z',
      text: 'A sufficiently long quoted post prefix that is exact.'
    };
    expect(XA.content.threadHelpers.quoteMismatch(quote, {
      statusId: '901', authorHandle: 'bob', expectedTimestamp: quote.timestamp_iso,
      expectedText: 'A sufficiently long quoted post prefix that is exact... https://x.com/bob/status/901'
    })).toBeNull();
    expect(XA.content.threadHelpers.quoteMismatch(quote, {
      authorHandle: 'cara', expectedTimestamp: quote.timestamp_iso, expectedText: quote.text
    })).toMatch(/handle/);
    expect(XA.content.threadHelpers.quoteMismatch(quote, {
      authorHandle: 'bob', expectedTimestamp: '2024-02-01T00:00:00.000Z', expectedText: quote.text
    })).toMatch(/timestamp/);
    expect(XA.content.threadHelpers.quoteMismatch(Object.assign({}, quote, { text: 'Different long text that does not match.' }), {
      authorHandle: 'bob', expectedTimestamp: quote.timestamp_iso, expectedText: quote.text
    })).toMatch(/text/);
  });

  it('returns only the exact requested quote post', async () => {
    document.body.innerHTML = '';
    const worker = new XA.content.ThreadWorker();
    worker.waitForArticles = async () => true;
    worker.sleep = async () => {};
    worker.conversationUrl = () => 'https://x.com/bob/status/902';
    const originalExpand = XA.extractor.expandTruncatedText;
    const originalExtract = XA.extractor.extractVisible;
    XA.extractor.expandTruncatedText = () => 0;
    XA.extractor.extractVisible = () => ({ posts: [
      post('901', { handle: '@bob', text: 'unrelated quote' }),
      post('902', { handle: '@bob', text: 'the exact requested quote' })
    ] });
    try {
      await worker.processJob({
        id: 'run:quote:902', sessionId: 's', kind: 'quote', statusId: '902',
        authorHandle: 'bob', expectedText: 'the exact requested quote'
      });
      const result = contentMessages.find((message) => message.type === XA.messages.MSG.XAR_THREAD_RESULT);
      expect(result.posts.map((item) => item.id)).toEqual(['902']);
      expect(result.posts[0].thread_id).toBeNull();
      expect(result.posts[0].thread_scraped).toBe(false);
    } finally {
      XA.extractor.expandTruncatedText = originalExpand;
      XA.extractor.extractVisible = originalExtract;
    }
  });
});
