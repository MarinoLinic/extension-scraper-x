import '../shared/util.js';
import '../shared/messages.js';
import '../shared/defaults.js';
import '../shared/post-model.js';
import '../shared/profile-model.js';
import '../shared/thread-review.js';
import '../shared/filename.js';
import '../shared/export-json.js';
import '../shared/export-html.js';
import '../shared/media-zip.js';
import '../background/database.js';
import '../background/profile-service.js';
import '../vendor/fflate.min.js';

const XA = globalThis.XArchive;
const M = XA.messages.MSG;
const active = new Map();
let idleTimer;

async function download(msg, ext, content, mime, suffix = '') {
  const { job } = msg;
  const filename = XA.filename.filenameFor({
    template: msg.template, source: msg.run.source, run: msg.run, num: msg.postCount,
    ext, suffix, date: new Date(job.createdAt)
  });
  const url = URL.createObjectURL(content instanceof Blob ? content : new Blob([content], { type: mime }));
  try {
    job.message = 'Saving ' + filename + '…';
    await checkpoint(job);
    const result = await chrome.runtime.sendMessage({
      type: M.DOWNLOAD_FILE, file: { filename, url }, saveAs: msg.saveAs
    });
    if (!result?.ok) throw new Error(result?.error || 'Download not confirmed. Check browser downloads.');
    job.files.push(filename);
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function fetchOne(url) {
  // Imported archives can contain arbitrary URLs. Only contact the image host.
  if (new URL(url).origin !== 'https://pbs.twimg.com') throw new Error('Unsupported image host');
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(url, {
        credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(15000)
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const contentType = res.headers.get('content-type');
      if (!contentType?.startsWith('image/')) throw new Error('Expected an image');
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (!bytes.length) throw new Error('Empty image');
      return { bytes, contentType };
    } catch (error) {
      if (attempt || /^HTTP 4/.test(error.message)) throw error;
      await XA.util.sleep(500);
    }
  }
}

async function mediaZip(msg, posts, reposts) {
  const { job, run } = msg;
  const targets = XA.mediaZip.collectMediaTargets([...posts, ...reposts], msg.mediaSettings);
  const results = new Map();
  const failures = [];
  let archive = XA.mediaZip.createVolume();
  let volume = 1;
  const save = async (last) => {
    const suffix = last && volume === 1 ? '' : '_part' + String(volume++).padStart(3, '0');
    await download(msg, 'zip', archive.finish(), 'application/zip', suffix);
  };
  let lastUpdate = 0;
  for (let i = 0; i < targets.length; i += 4) {
    job.message = 'Images ' + i + '/' + targets.length + (failures.length ? ' · ' + failures.length + ' failed' : '');
    if (Date.now() - lastUpdate > 1000) {
      await checkpoint(job);
      lastUpdate = Date.now();
    }
    const group = targets.slice(i, i + 4);
    const batch = await Promise.allSettled(group.map((t) => fetchOne(t.url)));
    for (const [index, item] of batch.entries()) {
      const target = group[index];
      if (item.status === 'rejected') {
        failures.push({ url: target.url, error: item.reason.message });
        continue;
      }
      const { bytes, contentType } = item.value;
      if (archive.full(bytes.length)) {
        await save(false);
        archive = XA.mediaZip.createVolume();
      }
      const path = XA.mediaZip.mediaPathFor(target, XA.mediaZip.extFor(target.url, contentType));
      archive.add(path, bytes);
      results.set(target.url, { size: bytes.length, contentType });
    }
  }
  job.mediaSummary = { total: targets.length, downloaded: results.size, failed: failures.length, parts: volume };
  const { files } = XA.mediaZip.mediaDocuments({ run, posts, results, targets, failures });
  for (const [name, bytes] of Object.entries(files)) archive.add(name, bytes);
  await save(true);
}

async function checkpoint(job) {
  job.updatedAt = XA.util.nowIso();
  await XA.db.putExportJob(job);
}

async function handleExport(msg) {
  const { job } = msg;
  const heartbeat = setInterval(() => checkpoint(job).catch(() => {}), 15000);
  try {
    const profile = msg.profileHandle ? await XA.profileService.buildExport(msg.profileHandle) : null;
    const run = profile?.run || await XA.db.getRun(msg.runId);
    if (!run) throw new Error('Archive not found.');
    const posts = profile ? profile.posts : await XA.db.getPosts(run.id);
    if (!posts.length && !profile?.reposts.length) throw new Error('No posts saved yet.');
    msg.run = { ...run, stats: { ...run.stats, posts: posts.length } };
    msg.postCount = posts.length;
    const errors = [];
    // Each file is independent. A failed report or slow image must never
    // prevent the user from receiving the saved JSON.
    for (const format of ['json', 'html', 'mediazip']) {
      if (!msg.formats.includes(format)) continue;
      try {
        const suffix = msg.snapshot ? '_snapshot' : '';
        if (format === 'json') {
          await download(msg, 'json', XA.exportJson.serializeJson(msg.run, posts), 'application/json', suffix);
        } else if (format === 'html') {
          const html = XA.exportHtml.renderHtmlReport(msg.run, posts, { textOnly: !!profile });
          await download(msg, 'html', html, 'text/html', suffix);
        } else {
          await mediaZip(msg, posts, profile?.reposts || []);
        }
      } catch (error) {
        errors.push(format.toUpperCase() + ' · ' + error.message);
      }
    }
    if (errors.length) throw new Error(errors.join(' · '));
    job.state = 'done';
  } catch (error) {
    job.state = 'failed';
    job.error = error.message;
  } finally {
    clearInterval(heartbeat);
    await checkpoint(job);
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type !== M.XAR_OFFSCREEN_EXPORT || sender.url !== chrome.runtime.getURL('src/background/service-worker.js')) return false;
  clearTimeout(idleTimer);
  const key = [msg.runId, msg.revision, msg.job.kind, !!msg.snapshot].join(':');
  if (!active.has(key)) {
    const started = checkpoint(msg.job).then(() => msg.job.id);
    active.set(key, started);
    started.then(() => handleExport(msg)).catch(console.error).finally(() => {
      active.delete(key);
      if (!active.size) idleTimer = setTimeout(() => window.close(), 30000);
    });
  }
  active.get(key).then((jobId) => sendResponse({ ok: true, jobId }),
    (error) => sendResponse({ ok: false, error: error.message }));
  return true;
});
