(function () {
  'use strict';
  const XA = (globalThis.XArchive = globalThis.XArchive || {});
  const M = () => XA.messages.MSG;

  const OFFSCREEN_URL = 'src/offscreen/offscreen.html';
  const pendingDownloads = new Map();
  let creatingOffscreen = null;
  const starts = new Map();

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
    if (creatingOffscreen) return creatingOffscreen;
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

  // A tiny download may already be complete when download() returns its ID.
  // Reconcile against Chrome's history and keep checking if an event is lost.
  function trackDownload(downloadId) {
    return new Promise((resolve) => {
      const finish = (state) => {
        clearInterval(poll);
        clearTimeout(deadline);
        pendingDownloads.delete(downloadId);
        resolve(state);
      };
      const check = async () => {
        try {
          const [item] = await chrome.downloads.search({ id: downloadId });
          if (item) onDownloadChanged({ id: downloadId, state: { current: item.state } });
        } catch (_) { /* onChanged is the primary signal */ }
      };
      const poll = setInterval(check, 3000);
      const deadline = setTimeout(() => finish('unconfirmed'), 240000);
      pendingDownloads.set(downloadId, finish);
      check();
    });
  }

  function onDownloadChanged(delta) {
    if (delta?.id == null) return;
    if (!pendingDownloads.has(delta.id)) return;
    const state = delta.state && delta.state.current;
    if (state === 'complete' || state === 'interrupted') {
      pendingDownloads.get(delta.id)(state);
    }
  }

  if (typeof chrome !== 'undefined' && chrome.downloads && chrome.downloads.onChanged) {
    chrome.downloads.onChanged.addListener(onDownloadChanged);
  }

  function downloadOne(file, saveAs) {
    return new Promise((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error('Download did not start. Check browser downloads.')), 240000);
      try {
        chrome.downloads.download({
          url: file.url,
          filename: file.filename,
          saveAs: !!saveAs,
          conflictAction: 'uniquify'
        }, (id) => {
          clearTimeout(deadline);
          const err = chrome.runtime.lastError;
          if (err) { reject(new Error(err.message)); return; }
          if (id == null) { reject(new Error('download did not start')); return; }
          trackDownload(id).then((state) => {
            if (state === 'unconfirmed') {
              reject(new Error('Check browser downloads for ' + file.filename + ' before retrying.'));
              return;
            }
            if (state === 'interrupted') {
              reject(new Error('download was interrupted: ' + file.filename));
              return;
            }
            resolve({ id, state, filename: file.filename });
          });
        });
      } catch (e) { clearTimeout(deadline); reject(e); }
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

  async function status(runId, jobId) {
    const job = jobId ? await XA.db.getExportJob(jobId) :
      (await XA.db.listExportJobs(runId)).sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
    if (job?.state === 'pending' && Date.now() - Date.parse(job.updatedAt) > 60000) {
      return { ...job, state: 'failed', error: 'Export stopped responding. Check browser downloads and retry.' };
    }
    return job || null;
  }

  async function startJob(request, settings, plan) {
    if (!plan.formats.length) return { ok: false, error: 'Choose a download format.' };
    const now = XA.util.nowIso();
    const job = {
      id: XA.util.uid('export'), runId: request.runId,
      kind: plan.formats.join('+'), state: 'pending', files: [],
      message: 'Preparing download…', createdAt: now, updatedAt: now,
      warning: plan.mediaWarning ? 'Image access is missing. Choose Media ZIP to grant it.' : null
    };
    try {
      await ensureOffscreen();
      // The document owns the job. Acknowledge immediately instead of holding a
      // worker message channel open for the entire media fetch.
      const response = await Promise.race([
        chrome.runtime.sendMessage({
          ...request, type: M().XAR_OFFSCREEN_EXPORT, job, formats: plan.formats,
          saveAs: request.saveAs ?? settings.saveAs, mediaSettings: settings.media,
          template: request.profileHandle ? 'x_profile_%handle_archive_%date_%num' : settings.filenameTemplate
        }),
        XA.util.sleep(15000).then(() => { throw new Error('Export worker did not respond.'); })
      ]);
      if (!response?.ok) throw new Error(response?.error || 'Could not start export.');
      return { ok: true, jobId: response.jobId };
    } catch (error) {
      job.state = 'failed';
      job.error = error.message;
      await XA.db.putExportJob(job);
      return { ok: false, error: job.error };
    }
  }

  async function dispatch(request, settings, formats, media) {
    const wantsMedia = media || normalizeFormats(formats).includes('mediazip');
    const plan = planFormats(formats, wantsMedia, wantsMedia && await hasMediaPermission());
    if (plan.error) return { ok: false, error: 'Grant image access to download a media ZIP.' };
    const key = [request.runId, request.revision, plan.formats.join('+'), !!request.snapshot].join(':');
    if (!starts.has(key)) {
      starts.set(key, startJob(request, settings, plan).finally(() => starts.delete(key)));
    }
    return starts.get(key);
  }

  async function exportRun(runId, formats, opts = {}) {
    const run = await XA.db.getRun(runId);
    if (!run) return { ok: false, error: 'Archive not found.' };
    const settings = run.settings || await XA.settings.loadSettings();
    return dispatch({ runId, revision: run.updatedAt, snapshot: !!opts.snapshot, saveAs: opts.saveAs }, settings, formats, opts.media);
  }

  async function exportProfile(handle, media) {
    const name = XA.profileModel.parseHandle(handle);
    if (!name) return { ok: false, error: 'Invalid profile.' };
    return dispatch({ runId: 'profile:' + name.toLowerCase(), profileHandle: name },
      await XA.settings.loadSettings(), media ? ['mediazip'] : ['json', 'html'], media);
  }

  XA.exportService = {
    ensureOffscreen, hasOffscreen, hasMediaPermission, normalizeFormats, planFormats,
    exportRun, exportProfile, status, downloadOne, onDownloadChanged
  };
})();
