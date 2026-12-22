import '../shared/util.js';
import '../shared/messages.js';
import '../shared/defaults.js';
import '../shared/settings.js';
import '../shared/post-model.js';
import '../shared/profile-model.js';
import '../shared/thread-review.js';
import '../shared/filename.js';
import '../shared/export-json.js';
import '../shared/export-html.js';
import '../shared/media-zip.js';
import './database.js';
import './run-service.js';
import './export-service.js';
import './thread-service.js';
import './profile-service.js';

const XA = globalThis.XArchive;
const M = XA.messages.MSG;

function configureStorage() {
  try {
    if (chrome.storage && chrome.storage.local && chrome.storage.local.setAccessLevel) {
      chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' }).catch(() => {});
    }
  } catch (_) { /* unsupported */ }
}

chrome.runtime.onInstalled.addListener(configureStorage);
chrome.runtime.onStartup.addListener(configureStorage);
configureStorage();

chrome.tabs.onRemoved.addListener((tabId) => {
  XA.runService.tabRemoved(tabId);
  XA.fulfillmentService.tabRemoved(tabId).catch(() => {});
});
chrome.alarms.onAlarm.addListener((alarm) => XA.fulfillmentService.handleAlarm(alarm).catch(() => {}));
XA.fulfillmentService.recoverQueues().catch(() => {});

async function handleImport(msg) {
  const archive = msg.archive;
  const { posts: authored, envelope, warnings } = XA.postModel.postsFromImport(archive);
  const backupHandle = envelope?.source?.type === 'profile' && envelope.source.tab === 'archive'
    ? XA.profileModel.parseHandle(envelope.source.handle) : null;
  const backup = backupHandle &&
    XA.profileModel.parseHandle(archive.profile?.handle)?.toLowerCase() === backupHandle.toLowerCase() ? archive.profile : null;
  const reposts = backup && Array.isArray(backup.reposts)
    ? backup.reposts.filter((post) => post && typeof post === 'object').map((post) => ({ ...post, profile_reposted: true }))
    : [];
  const posts = [...authored, ...reposts];
  if (!posts.length) {
    return { ok: false, error: 'No posts found in imported JSON', warnings };
  }
  const inferred = envelope && envelope.source ? envelope.source : inferSourceFromPosts(posts);
  const now = XA.util.nowIso();
  const run = {
    id: XA.util.uid('run'),
    source: inferred,
    state: 'completed',
    createdAt: (envelope && envelope.createdAt) || now,
    updatedAt: now,
    completedAt: (envelope && envelope.completedAt) || now,
    stopReason: 'imported',
    settings: (envelope && envelope.settings) || XA.defaults.DEFAULT_SETTINGS,
    stats: { posts: 0, seq: 0, batches: 1 },
    warnings: warnings.concat((envelope && envelope.warnings) || []),
    runtime: {},
    imported: true,
    fulfillment: envelope && envelope.fulfillment
      ? Object.assign({}, envelope.fulfillment, {
        state: envelope.fulfillment.state === 'completed' ? 'completed' : 'paused',
        currentJobId: null, workerTabId: null, workerWindowId: null, nextAt: null,
        pauseReason: envelope.fulfillment.state === 'running' ? 'imported session is not resumed' : envelope.fulfillment.pauseReason
      }) : null,
    threadSummary: envelope && envelope.threadSummary || null
  };
  await XA.db.createRun(run);
  const normalized = posts.map((p) => XA.postModel.normalizePost(p, {
    captureContext: 'import', sourceKey: inferred.key, sourceType: inferred.type
  }));
  const result = await XA.db.upsertPosts(run.id, normalized);
  await XA.db.patchRun(run.id, (r) => { r.stats.posts = result.count; return r; });
  if (backup) {
    try {
      const restored = await XA.profileService.restoreReview(backupHandle, backup, normalized);
      if (restored.skipped) warnings.push(restored.skipped + ' overlapping reviewed groups were kept from this browser.');
    } catch (error) {
      warnings.push('Reviewed groups were not restored: ' + error.message);
    }
  }
  return { ok: true, runId: run.id, imported: result.count, warnings, profileHandle: backupHandle };
}

function inferSourceFromPosts(posts) {
  const handles = new Map();
  for (const p of posts.slice(0, 200)) {
    const h = p.handle || '';
    if (h) handles.set(h.toLowerCase(), (handles.get(h.toLowerCase()) || 0) + 1);
  }
  let best = null;
  let bestCount = 0;
  for (const [h, n] of handles.entries()) {
    if (n > bestCount) { best = h; bestCount = n; }
  }
  if (best && bestCount >= Math.max(3, posts.length * 0.6)) {
    const handle = best.replace(/^@/, '');
    return {
      key: 'profile:' + handle + ':posts',
      type: 'profile', label: '@' + handle + ' posts (imported)',
      handle, tab: 'posts',
      sourceUrl: 'https://x.com/' + handle,
      supported: true, reason: null
    };
  }
  return {
    key: 'import:' + Date.now().toString(36),
    type: 'bookmarks', label: 'Imported archive',
    handle: null, tab: null,
    sourceUrl: null, supported: true, reason: null
  };
}

function respond(sendResponse, promise) {
  Promise.resolve(promise)
    .then((r) => sendResponse(r == null ? { ok: true } : r))
    .catch((e) => sendResponse({ ok: false, error: String(e && e.message || e) }));
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.type) return false;
  switch (msg.type) {
    case M.GET_TAB_CONTEXT:
      respond(sendResponse, XA.runService.contextForTab(msg.tabId).then(async (context) => ({
        ...context, download: context.run && await XA.exportService.status(context.run.id)
      })));
      return true;
    case M.START_RUN:
      respond(sendResponse, XA.runService.startRun(msg));
      return true;
    case M.PAUSE_RUN:
      respond(sendResponse, XA.runService.pauseRun(msg));
      return true;
    case M.RESUME_RUN:
      respond(sendResponse, XA.runService.resumeRun(msg));
      return true;
    case M.STOP_RUN:
      respond(sendResponse, XA.runService.stopRun(msg));
      return true;
    case M.UPSERT_POSTS:
      respond(sendResponse, XA.runService.handleUpsert(msg, sender));
      return true;
    case M.EXPORT_RUN:
      respond(sendResponse, XA.exportService.exportRun(msg.runId, msg.formats, {
        media: msg.media, snapshot: msg.snapshot, saveAs: msg.saveAs
      }));
      return true;
    case M.GET_EXPORT_STATUS:
      respond(sendResponse, XA.exportService.status(msg.runId, msg.jobId).then((job) => ({ ok: true, job })));
      return true;
    case M.DOWNLOAD_FILE:
      if (sender.url !== chrome.runtime.getURL('src/offscreen/offscreen.html') ||
          !msg.file?.url?.startsWith('blob:' + chrome.runtime.getURL(''))) return false;
      respond(sendResponse, XA.exportService.downloadOne(msg.file, msg.saveAs).then(() => ({ ok: true })));
      return true;
    case M.GET_RUN:
      respond(sendResponse, (async () => {
        const run = await XA.db.getRun(msg.runId);
        const includePosts = msg.includePosts !== false;
        const includeThreadJobs = msg.includeThreadJobs !== false;
        const posts = run && includePosts ? await XA.db.getPosts(msg.runId) : [];
        const postCount = run
          ? (includePosts ? posts.length : await XA.db.countPosts(msg.runId)) : 0;
        const threadJobs = run && includeThreadJobs ? await XA.db.listThreadJobs(msg.runId) : [];
        return { ok: !!run, run, postCount, posts, threadJobs };
      })());
      return true;
    case M.LIST_RUNS:
      respond(sendResponse, (async () => ({ ok: true, runs: await XA.db.listRuns(msg.filters || {}) }))());
      return true;
    case M.DELETE_RUN:
      respond(sendResponse, (async () => {
        await XA.fulfillmentService.cancelForDelete(msg.runId);
        return XA.runService.deleteRun(msg);
      })());
      return true;
    case M.IMPORT_ARCHIVE:
      respond(sendResponse, handleImport(msg));
      return true;
    case M.LIST_PROFILES:
      respond(sendResponse, XA.profileService.list().then((profiles) => ({ ok: true, profiles })));
      return true;
    case M.GET_PROFILE:
      respond(sendResponse, XA.profileService.read(msg.handle).then(({ info, posts, reposts, groups, reviewed }) => ({
        ok: true, info, postCount: posts.length, repostCount: reposts.length,
        newest: posts[0]?.timestamp_iso || null, oldest: posts.filter((post) => post.timestamp_iso).at(-1)?.timestamp_iso || null,
        groups, reviewed
      })));
      return true;
    case M.SEARCH_PROFILE_POSTS:
      respond(sendResponse, XA.profileService.read(msg.handle, { includeThreads: false })
        .then((data) => ({ ok: true, ...XA.profileModel.search(data, msg.filter) })));
      return true;
    case M.TRACK_PROFILE:
      respond(sendResponse, XA.profileService.setTracked(msg.handle, msg.tracked).then(({ handle }) => ({ ok: true, handle })));
      return true;
    case M.OPEN_PROFILE_SCOPE:
      respond(sendResponse, XA.profileService.openScope(msg.handle, msg.scope).then((tabId) => ({ ok: true, tabId })));
      return true;
    case M.START_PROFILE_SCOPE:
      respond(sendResponse, XA.profileService.startScope(msg.handle, msg.scope, !!msg.incremental));
      return true;
    case M.START_PROFILE_SEARCH:
      respond(sendResponse, XA.profileService.startSearch(msg.handle, msg.from, msg.before));
      return true;
    case M.EXPORT_PROFILE:
      respond(sendResponse, XA.exportService.exportProfile(msg.handle, msg.media));
      return true;
    case M.GET_AI_BATCH:
      respond(sendResponse, XA.profileService.read(msg.handle).then(({ info, posts, groups }) => {
        const page = Math.max(0, Math.min(Math.floor((posts.length - 1) / 80), Number(msg.page) || 0));
        return { ok: true, batch: XA.threadReview.aiInput(info.handle, posts, groups, Math.trunc(page)) };
      }));
      return true;
    case M.REVIEW_THREAD_PROPOSAL:
      respond(sendResponse, XA.profileService.read(msg.handle).then(({ info, posts }) => {
        const groups = XA.threadReview.validateProposal(msg.proposal, posts, info.handle);
        const ids = new Set(groups.flatMap((group) => group.ids));
        const snippets = Object.fromEntries(posts.filter((post) => ids.has(post.id))
          .map(({ id, text }) => [id, String(text || '').slice(0, 220)]));
        return { ok: true, groups, snippets };
      }));
      return true;
    case M.APPLY_THREAD_PROPOSAL:
      respond(sendResponse, XA.profileService.applyProposal(msg.handle, msg.proposal).then((reviewed) => ({ ok: true, reviewed })));
      return true;
    case M.REMOVE_REVIEWED_THREAD:
      respond(sendResponse, XA.profileService.removeReviewed(msg.handle, msg.rootId));
      return true;
    case M.START_FULFILL_QUEUE:
    case M.START_THREAD_QUEUE:
      respond(sendResponse, XA.fulfillmentService.startQueue(msg));
      return true;
    case M.PAUSE_FULFILL_QUEUE:
    case M.PAUSE_THREAD_QUEUE:
      respond(sendResponse, XA.fulfillmentService.pauseQueue(msg));
      return true;
    case M.XAR_STATE:
      respond(sendResponse, XA.runService.handleState(msg, sender));
      return true;
    case M.XAR_CONTENT_READY:
      if (msg.threadWorker) { sendResponse({ ok: true }); return false; }
      respond(sendResponse, XA.runService.contentReady(msg, sender));
      return true;
    case M.XAR_THREAD_RESULT:
      respond(sendResponse, XA.fulfillmentService.handleThreadResult(msg, sender));
      return true;
    case M.GET_SETTINGS:
      respond(sendResponse, XA.settings.loadSettings().then((s) => ({ ok: true, settings: s })));
      return true;
    case M.SAVE_SETTINGS:
      respond(sendResponse, (async () => {
        const { settings, errors } = XA.settings.validateSettings(msg.settings || {});
        await XA.settings.saveSettings(settings);
        return { ok: true, settings, errors };
      })());
      return true;
    case M.GET_STORAGE_USAGE:
      respond(sendResponse, XA.db.storageEstimate().then((e) => ({ ok: true, estimate: e })));
      return true;
    case M.GET_FULFILLMENT_STATUS:
    case M.LIST_THREAD_JOBS:
      respond(sendResponse, XA.fulfillmentService.statusFor(msg.runId, msg.refreshCandidates).then((s) => ({ ok: true, ...s })));
      return true;
    case M.REQUEST_MEDIA_PERMISSION:
      respond(sendResponse, XA.exportService.hasMediaPermission().then((has) => ({ ok: true, granted: has })));
      return true;
    case M.OPEN_ARCHIVE_PAGE:
      respond(sendResponse, (async () => {
        const handle = XA.profileModel.parseHandle(msg.handle);
        const url = chrome.runtime.getURL('src/options/options.html') +
          (handle ? '#profiles/' + handle : msg.runId ? '#run/' + msg.runId :
            msg.view === 'settings' ? '#settings' : msg.view === 'profiles' ? '#profiles' : '#archives');
        await chrome.tabs.create({ url });
        return { ok: true };
      })());
      return true;
    default:
      return false;
  }
});
