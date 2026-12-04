(function () {
  'use strict';
  const XA = (globalThis.XArchive = globalThis.XArchive || {});
  const M = () => XA.messages.MSG;

  const OFFSCREEN_URL = 'src/offscreen/offscreen.html';
  const pendingDownloads = new Map();
  let creatingOffscreen = null;
  let activeExports = 0;

  async function hasOffscreen() {
    try {
      if (chrome.runtime.getContexts) {
        const ctxs = await chrome.runtime.getContexts({
          contextTypes: ['OFFSCREEN_DOCUMENT'],
          documentUrls: [chrome.runtime.getURL(OFFSCREEN_URL)]
        });
        return ctxs.length > 0;
      }
      if (chrome.offscreen.hasDocument) return await chrome.offscreen.hasDocument();
    } catch (_) { /* fall through */ }
    return false;
  }

  async function ensureOffscreen() {
    if (await hasOffscreen()) return;
    if (!creatingOffscreen) {
      const create = chrome.offscreen.createDocument({
        url: OFFSCREEN_URL,
        reasons: ['BLOBS'],
        justification: 'Generate archive export files (JSON, HTML, media ZIP) as downloadable Blobs'
      });
      creatingOffscreen = Promise.race([
        create,
        new Promise((_, reject) => setTimeout(() => reject(new Error('offscreen timeout')), 15000))
      ]).finally(() => { creatingOffscreen = null; });
    }
    await creatingOffscreen;
  }

  async function closeOffscreenSoon() {
    try {
      if (activeExports || pendingDownloads.size) return;
      if (await hasOffscreen() && !activeExports && !pendingDownloads.size) {
        await chrome.offscreen.closeDocument();
      }
    } catch (_) { /* ignore */ }
  }

  function sendToOffscreen(msg, timeoutMs) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('offscreen export timeout')), timeoutMs || 120000);
      try {
        chrome.runtime.sendMessage(msg, (resp) => {
          clearTimeout(timer);
          const err = chrome.runtime.lastError;
          if (err) reject(new Error(err.message));
          else resolve(resp);
        });
      } catch (e) { clearTimeout(timer); reject(e); }
    });
  }

  function trackDownload(downloadId) {
    return new Promise((resolve) => {
      pendingDownloads.set(downloadId, resolve);
    });
  }

  function onDownloadChanged(delta) {
    if (!delta || !delta.id) return;
    if (!pendingDownloads.has(delta.id)) return;
    const state = delta.state && delta.state.current;
    if (state === 'complete' || state === 'interrupted') {
      pendingDownloads.get(delta.id)(state);
      pendingDownloads.delete(delta.id);
    }
  }

  if (typeof chrome !== 'undefined' && chrome.downloads && chrome.downloads.onChanged) {
    chrome.downloads.onChanged.addListener(onDownloadChanged);
  }

  function downloadOne(file, saveAs) {
    return new Promise((resolve, reject) => {
      try {
        chrome.downloads.download({
          url: file.url,
          filename: file.filename,
          saveAs: !!saveAs,
          conflictAction: 'uniquify'
        }, (id) => {
          const err = chrome.runtime.lastError;
          if (err) { reject(new Error(err.message)); return; }
          if (id == null) { reject(new Error('download did not start')); return; }
          trackDownload(id).then((state) => {
            if (state === 'interrupted') {
              reject(new Error('download was interrupted: ' + file.filename));
              return;
            }
            resolve({ id, state, filename: file.filename });
          });
        });
      } catch (e) { reject(e); }
    });
  }

  async function hasMediaPermission() {
    try {
      return await chrome.permissions.contains({ origins: ['https://pbs.twimg.com/*'] });
    } catch (_) {
      return false;
    }
  }

  function normalizeFormats(formats) {
    const out = [];
    for (const f of (Array.isArray(formats) ? formats : [])) {
      if ((f === 'json' || f === 'html' || f === 'mediazip') && !out.includes(f)) {
        out.push(f);
      }
    }
    return out;
  }

  function planFormats(formats, wantsMedia, hasPermission) {
    const list = normalizeFormats(formats);
    let mediaWarning = null;
    if (wantsMedia) {
      if (hasPermission) {
        if (!list.includes('mediazip')) list.push('mediazip');
      } else {
        const rest = list.filter((f) => f !== 'mediazip');
        if (!rest.length) return { formats: [], error: 'media-permission-required' };
        mediaWarning = 'media-permission-required';
        list.length = 0;
        list.push(...rest);
      }
    }
    return { formats: list, mediaWarning };
  }

  async function exportRun(runId, formats, opts) {
    activeExports += 1;
    try {
      const o = opts || {};
      const wantsMedia = !!o.media || normalizeFormats(formats).includes('mediazip');
      const plan = planFormats(
        formats, wantsMedia, wantsMedia ? await hasMediaPermission() : false);
      if (plan.error) return { ok: false, error: plan.error };
      const jobFormats = plan.formats;
      const mediaWarning = plan.mediaWarning;
      const run = await XA.db.getRun(runId);
      if (!run) return { ok: false, error: 'run not found' };
      const settings = run.settings || await XA.settings.loadSettings();
      const job = {
        id: XA.util.uid('export'),
        runId,
        kind: jobFormats.length ? jobFormats.join('+') : 'export',
        state: 'pending',
        files: [],
        error: null,
        createdAt: XA.util.nowIso(),
        updatedAt: XA.util.nowIso()
      };
      await XA.db.putExportJob(job);
      try {
        await ensureOffscreen();
        const template = (settings.filenameTemplate) || 'x_%type_%handle_%date_%num';
        const resp = await sendToOffscreen({
          type: M().XAR_OFFSCREEN_EXPORT,
          jobId: job.id,
          runId: run.id,
          formats: jobFormats,
          template,
          mediaSettings: settings.media,
          snapshot: !!o.snapshot
        }, jobFormats.includes('mediazip') ? 300000 : 120000);
        if (!resp || resp.ok === false) {
          throw new Error((resp && resp.error) || 'offscreen export failed');
        }
        const results = [];
        for (const file of resp.files || []) {
          results.push(await downloadOne(file, o.saveAs != null ? o.saveAs : settings.saveAs));
        }
        job.state = 'done';
        job.files = results.map((r) => r.filename);
        job.updatedAt = XA.util.nowIso();
        await XA.db.putExportJob(job);
        const done = { ok: true, files: job.files, mediaSummary: resp.mediaSummary || null };
        if (mediaWarning) done.mediaWarning = mediaWarning;
        return done;
      } catch (e) {
        job.state = 'failed';
        job.error = String(e && e.message || e);
        job.updatedAt = XA.util.nowIso();
        await XA.db.putExportJob(job);
        return { ok: false, error: job.error };
      }
    } finally {
      activeExports -= 1;
      if (!activeExports && !pendingDownloads.size) await closeOffscreenSoon();
    }
  }

  function onSuspendCleanup() {
    for (const resolve of pendingDownloads.values()) resolve('interrupted');
    pendingDownloads.clear();
  }

  async function exportProfile(handle) {
    activeExports += 1;
    try {
      await ensureOffscreen();
      const settings = await XA.settings.loadSettings();
      const response = await sendToOffscreen({
        type: M().XAR_OFFSCREEN_EXPORT, profileHandle: handle,
        formats: ['json', 'html'], template: 'x_profile_%handle_archive_%date_%num'
      }, 120000);
      if (!response?.ok) throw new Error(response?.error || 'Profile export failed.');
      const files = [];
      for (const file of response.files) {
        files.push((await downloadOne(file, settings.saveAs)).filename);
      }
      return { ok: true, files };
    } finally {
      activeExports -= 1;
      if (!activeExports && !pendingDownloads.size) await closeOffscreenSoon();
    }
  }

  XA.exportService = {
    ensureOffscreen, hasOffscreen, closeOffscreenSoon, hasMediaPermission,
    normalizeFormats, planFormats,
    exportRun, exportProfile, downloadOne, onDownloadChanged, onSuspendCleanup
  };
})();
