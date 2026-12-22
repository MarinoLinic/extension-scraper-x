import '../shared/util.js';
import '../shared/messages.js';
import '../shared/defaults.js';
import '../shared/settings.js';
import '../shared/media-consent.js';

const XA = globalThis.XArchive;
const M = XA.messages.MSG;

const $ = (id) => document.getElementById(id);

const SOURCE_LABELS = {
  profile: 'Profile', bookmarks: 'Bookmarks', list: 'List', search: 'Search',
  timeline: 'Timeline', status: 'Thread page', unsupported: 'Unsupported'
};
const STOP_LABELS = {
  completed: 'Timeline end observed', known_overlap: 'Known posts reached', access_blocked: 'X access paused',
  max_posts: 'Post limit reached', max_duration: 'Time limit reached', oldest_date: 'Date limit reached',
  stalled: 'Feed stalled', source_changed: 'Page changed', manual: 'Stopped', imported: 'Imported'
};

let ctx = null;
let tabId = null;
let quickSettings = null;
let quickInit = false;
let quickDirty = false;
let submitting = false;

function send(msg) {
  return chrome.runtime.sendMessage(msg);
}

async function activeTab() {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  return tabs && tabs[0];
}

function setStatus(text) {
  $('xar-status').textContent = text || '';
}

function fmtTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleTimeString();
}

function render() {
  if (!ctx) return;
  const { source, controller, run } = ctx;
  $('xar-src-icon').textContent = '';
  $('xar-src-icon').className = 'xar-dot ' + (source.supported ? 'ok' : 'bad');
  $('xar-src-kind').textContent = SOURCE_LABELS[source.type] || '';
  $('xar-src-label').textContent = source.label || 'Unsupported page';
  $('xar-src-sub').textContent = source.supported && source.type !== 'profile' ? source.key || '' : '';
  $('xar-src-sub').hidden = !$('xar-src-sub').textContent;
  $('xar-unsupported').hidden = source.supported;
  if (!source.supported) $('xar-unsupported').textContent = source.reason || 'This page cannot be archived.';

  const state = controller?.state && controller.state !== 'idle' ? controller.state : run?.state || 'idle';
  const badge = $('xar-state');
  badge.hidden = state === 'idle';
  badge.textContent = state;
  badge.className = 'xar-badge ' + state;

  const hasRun = !!run;
  $('xar-progress').hidden = !hasRun && state === 'idle';
  const posts = run?.stats?.posts ?? controller?.posts ?? 0;
  $('xar-count').textContent = posts.toLocaleString() +
    (run?.settings?.maxPosts ? ' / ' + run.settings.maxPosts.toLocaleString() : '');
  const elapsed = controller && controller.activeElapsedMs != null
    ? controller.activeElapsedMs
    : (run && run.runtime && run.runtime.activeElapsedMs) || 0;
  $('xar-elapsed').textContent = XA.util.formatDuration(elapsed);
  const restMs = controller && controller.restRemainingMs;
  $('xar-rest-row').hidden = !(state === 'resting' && restMs);
  if (restMs) $('xar-rest').textContent = XA.util.formatDuration(restMs);
  $('xar-saved').textContent = run && run.runtime && run.runtime.lastSavedAt
    ? fmtTime(run.runtime.lastSavedAt) : '—';
  const reason = controller?.stopReason || run?.stopReason;
  $('xar-stopreason').textContent = STOP_LABELS[reason] || reason || '—';
  const msg = controller?.message === STOP_LABELS[reason] ? '' : controller?.message || '';
  $('xar-msg').hidden = !msg;
  if (msg) $('xar-msg').textContent = msg;

  const active = state === 'running' || state === 'resting';
  const canStart = source.supported && !active && !(run && XA.messages.UNFINISHED_STATES.includes(run.state));
  $('xar-start').disabled = !canStart;
  $('xar-start').hidden = !canStart;
  $('xar-start').textContent = ctx.canUpdateProfile && canStart ? 'Full capture' : 'Start';
  $('xar-start').classList.toggle('primary', !ctx.canUpdateProfile || !canStart);
  $('xar-update').hidden = !(ctx.canUpdateProfile && canStart);
  $('xar-pause').disabled = !active;
  $('xar-resume').disabled = !(hasRun && (state === 'paused' || (run && ['paused', 'running', 'resting'].includes(run.state) && !active)));
  $('xar-stop').disabled = !(hasRun && (active || state === 'paused'));
  for (const id of ['xar-pause', 'xar-resume', 'xar-stop']) $(id).hidden = $(id).disabled;
  $('xar-export').disabled = !hasRun || submitting;
  $('xar-mediazip').hidden = !hasRun;
  $('xar-mediazip').disabled = submitting;
  if (!submitting) {
    $('xar-download').textContent = XA.messages.exportText(ctx.download);
    $('xar-download').classList.toggle('warn', ctx.download?.state === 'failed');
  }
}

let refreshing = false;
let refreshTimer = null;

async function refresh() {
  if (refreshing) return;
  refreshing = true;
  try {
    const tab = await activeTab();
    if (!tab) { setStatus('No active tab'); return; }
    tabId = tab.id;
    try {
      ctx = await send({ type: M.GET_TAB_CONTEXT, tabId });
    } catch (e) {
      ctx = null;
      setStatus('Could not reach the extension worker: ' + e.message);
      return;
    }
    if (!ctx || !ctx.ok) {
      setStatus((ctx && ctx.error) || 'No context');
      return;
    }
    if (!quickInit) {
      quickInit = true;
      await initQuickSettings();
    }
    render();
  } finally {
    refreshing = false;
  }
}

function startRefreshLoop() {
  if (refreshTimer) return;
  refreshTimer = setInterval(() => { refresh(); }, 1000);
  window.addEventListener('unload', () => {
    clearInterval(refreshTimer);
    refreshTimer = null;
  }, { once: true });
}

function populatePresetSelect() {
  const sel = $('xar-q-preset');
  sel.textContent = '';
  for (const key of Object.keys(XA.defaults.PRESETS)) {
    const opt = document.createElement('option');
    opt.value = key;
    opt.textContent = XA.defaults.PRESETS[key].label || key;
    sel.appendChild(opt);
  }
}

function fillQuickForm(s) {
  quickSettings = Object.assign({}, s, { media: Object.assign({}, (s && s.media) || {}) });
  quickDirty = false;
  $('xar-q-preset').value = s.preset || 'balanced';
  $('xar-q-max-minutes').value = s.maxActiveDurationMs == null ? '' : Math.round(s.maxActiveDurationMs / 60000);
  $('xar-q-max-posts').value = s.maxPosts == null ? '' : s.maxPosts;
  $('xar-q-oldest-date').value = s.oldestDate || '';
  $('xar-q-fmt-json').checked = (s.exportFormats || []).includes('json');
  $('xar-q-fmt-html').checked = (s.exportFormats || []).includes('html');
  $('xar-q-snapshot').value = s.snapshotEveryPosts == null ? '' : s.snapshotEveryPosts;
  $('xar-q-filename').value = s.filenameTemplate || '';
  $('xar-q-mediazip').checked = !!s.autoMediaZip;
}

async function initQuickSettings() {
  populatePresetSelect();
  let s = ctx && ctx.settings;
  if (!s) {
    try {
      s = (await send({ type: M.GET_SETTINGS })).settings;
    } catch (_) {
      s = null;
    }
  }
  fillQuickForm(s || XA.defaults.DEFAULT_SETTINGS);
}

function setQuickStatus(text) {
  $('xar-q-status').textContent = text || '';
}

async function saveQuickSettings() {
  const limit = $('xar-q-max-posts');
  if (!limit.reportValidity()) return false;
  const formats = [];
  if ($('xar-q-fmt-json').checked) formats.push('json');
  if ($('xar-q-fmt-html').checked) formats.push('html');
  if (!formats.length) {
    setQuickStatus('Pick at least one export format');
    return;
  }
  let next = Object.assign({}, quickSettings || XA.defaults.DEFAULT_SETTINGS);
  next.media = Object.assign({}, next.media || {});
  next.exportFormats = (next.exportFormats || []).slice();
  const preset = $('xar-q-preset').value;
  if (preset !== next.preset) next = XA.settings.applyPreset(next, preset);

  const minutes = $('xar-q-max-minutes').value;
  next.maxActiveDurationMs = minutes === '' ? null : Math.round(Number(minutes) * 60000);
  const maxPosts = $('xar-q-max-posts').value;
  next.maxPosts = maxPosts === '' ? null : Number(maxPosts);
  next.oldestDate = $('xar-q-oldest-date').value || null;
  next.exportFormats = formats;
  const snap = $('xar-q-snapshot').value;
  next.snapshotEveryPosts = snap === '' ? null : Number(snap);
  next.filenameTemplate = $('xar-q-filename').value;
  next.autoMediaZip = $('xar-q-mediazip').checked;

  let mediaError = '';
  if (next.autoMediaZip) {
    const consent = await XA.mediaConsent.request();
    if (!consent.granted) {
      next.autoMediaZip = false;
      mediaError = consent.error;
    }
  }
  const resp = await send({ type: M.SAVE_SETTINGS, settings: next });
  if (resp && resp.ok) {
    fillQuickForm(resp.settings);
    const errs = resp.errors && Object.keys(resp.errors).length
      ? ' — ' + Object.values(resp.errors).join('; ') : '';
    setQuickStatus((mediaError ? 'Saved. ' + mediaError : 'Saved') + errs);
    setTimeout(() => setQuickStatus(''), 5000);
    return !errs;
  } else {
    setQuickStatus('Save failed');
  }
  setTimeout(() => setQuickStatus(''), 5000);
}

async function resetQuickSettings() {
  const d = XA.defaults.DEFAULT_SETTINGS;
  const next = Object.assign({}, d, {
    media: Object.assign({}, d.media),
    exportFormats: (d.exportFormats || []).slice()
  });
  const resp = await send({ type: M.SAVE_SETTINGS, settings: next });
  if (resp && resp.ok) {
    fillQuickForm(resp.settings);
    setQuickStatus('Reset to defaults');
  } else {
    setQuickStatus('Reset failed');
  }
  setTimeout(() => setQuickStatus(''), 5000);
}

async function download(media) {
  const runId = ctx?.run?.id;
  if (!runId || submitting) return;
  submitting = true;
  render();
  setStatus(media ? 'Checking image access…' : 'Preparing download…');
  try {
    if (media) {
      const consent = await XA.mediaConsent.request();
      if (!consent.granted) throw new Error(consent.error);
    }
    const formats = media ? ['mediazip'] : [
      ...($('xar-q-fmt-json').checked ? ['json'] : []),
      ...($('xar-q-fmt-html').checked ? ['html'] : [])
    ];
    const result = await send({ type: M.EXPORT_RUN, runId, formats, media });
    if (!result?.ok) throw new Error(result?.error || 'Download did not start.');
    setStatus('');
  } catch (error) {
    setStatus(error.message + ' You can save JSON directly in Archives.');
  } finally {
    submitting = false;
    await refresh();
  }
}

function wire() {
  document.querySelector('.xar-quick').addEventListener('input', () => { quickDirty = true; });
  const start = async (incremental) => {
    if (!ctx || !ctx.source.supported) return;
    if (quickDirty && !await saveQuickSettings()) {
      setStatus('Check quick settings before starting.');
      return;
    }
    setStatus('Starting…');
    const settings = (await send({ type: M.GET_SETTINGS })).settings;
    const resp = await send({ type: M.START_RUN, tabId, source: ctx.source, settings, incremental,
      fromTop: ctx.source.type === 'profile' });
    setStatus(resp && resp.ok ? (incremental ? 'Recent update started' : 'Run started') : (resp && resp.error) || 'Failed to start');
    await refresh();
  };
  $('xar-start').addEventListener('click', () => start(false).catch((error) => setStatus(error.message)));
  $('xar-update').addEventListener('click', () => start(true).catch((error) => setStatus(error.message)));
  $('xar-pause').addEventListener('click', async () => {
    if (!ctx.run) return;
    await send({ type: M.PAUSE_RUN, runId: ctx.run.id });
    await refresh();
  });
  $('xar-resume').addEventListener('click', async () => {
    if (!ctx.run) return;
    const resp = await send({ type: M.RESUME_RUN, runId: ctx.run.id, tabId });
    setStatus(resp && resp.ok ? '' : (resp && resp.error) || 'Resume failed');
    await refresh();
  });
  $('xar-stop').addEventListener('click', async () => {
    if (!ctx.run) return;
    try {
      const result = await send({ type: M.STOP_RUN, runId: ctx.run.id });
      if (!result?.ok) setStatus(result?.error || 'Check the saved run in Archives.');
    } catch (error) { setStatus(error.message); }
    await refresh();
  });
  $('xar-export').addEventListener('click', () => download(false));
  $('xar-mediazip').addEventListener('click', () => download(true));
  $('xar-archives').addEventListener('click', async () => {
    await send({ type: M.OPEN_ARCHIVE_PAGE, runId: ctx?.run?.id });
  });
  $('xar-profiles').addEventListener('click', () =>
    send({ type: M.OPEN_ARCHIVE_PAGE, view: 'profiles', handle: ctx?.source?.handle || ctx?.run?.source?.profileHandle }));
  $('xar-settings').addEventListener('click', () => send({ type: M.OPEN_ARCHIVE_PAGE, view: 'settings' }));
  $('xar-q-save').addEventListener('click', () => { saveQuickSettings().catch(() => setQuickStatus('Save failed')); });
  $('xar-q-reset').addEventListener('click', () => { resetQuickSettings().catch(() => setQuickStatus('Reset failed')); });
}

wire();
populatePresetSelect();
refresh();
startRefreshLoop();
