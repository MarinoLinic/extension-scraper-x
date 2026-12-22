(function () {
  'use strict';
  const XA = (globalThis.XArchive = globalThis.XArchive || {});

  const RUN_STATES = [
    'idle', 'running', 'resting', 'paused', 'stopping',
    'completed', 'limited', 'error'
  ];

  const ACTIVE_STATES = ['running', 'resting', 'stopping'];
  const UNFINISHED_STATES = ['running', 'resting', 'paused', 'stopping'];

  const STOP_REASONS = [
    'manual', 'completed', 'max_posts', 'max_duration', 'oldest_date',
    'stalled', 'source_changed', 'replaced', 'error', 'imported', 'known_overlap', 'access_blocked'
  ];

  const MSG = {
    GET_TAB_CONTEXT: 'GET_TAB_CONTEXT',
    START_RUN: 'START_RUN',
    PAUSE_RUN: 'PAUSE_RUN',
    RESUME_RUN: 'RESUME_RUN',
    STOP_RUN: 'STOP_RUN',
    UPSERT_POSTS: 'UPSERT_POSTS',
    EXPORT_RUN: 'EXPORT_RUN',
    GET_EXPORT_STATUS: 'GET_EXPORT_STATUS',
    DOWNLOAD_FILE: 'DOWNLOAD_FILE',
    GET_RUN: 'GET_RUN',
    LIST_RUNS: 'LIST_RUNS',
    DELETE_RUN: 'DELETE_RUN',
    IMPORT_ARCHIVE: 'IMPORT_ARCHIVE',
    LIST_PROFILES: 'LIST_PROFILES',
    GET_PROFILE: 'GET_PROFILE',
    SEARCH_PROFILE_POSTS: 'SEARCH_PROFILE_POSTS',
    TRACK_PROFILE: 'TRACK_PROFILE',
    OPEN_PROFILE_SCOPE: 'OPEN_PROFILE_SCOPE',
    START_PROFILE_SCOPE: 'START_PROFILE_SCOPE',
    START_PROFILE_SEARCH: 'START_PROFILE_SEARCH',
    EXPORT_PROFILE: 'EXPORT_PROFILE',
    GET_AI_BATCH: 'GET_AI_BATCH',
    REVIEW_THREAD_PROPOSAL: 'REVIEW_THREAD_PROPOSAL',
    APPLY_THREAD_PROPOSAL: 'APPLY_THREAD_PROPOSAL',
    REMOVE_REVIEWED_THREAD: 'REMOVE_REVIEWED_THREAD',
    START_FULFILL_QUEUE: 'START_FULFILL_QUEUE',
    PAUSE_FULFILL_QUEUE: 'PAUSE_FULFILL_QUEUE',
    GET_FULFILLMENT_STATUS: 'GET_FULFILLMENT_STATUS',
    START_THREAD_QUEUE: 'START_THREAD_QUEUE',
    PAUSE_THREAD_QUEUE: 'PAUSE_THREAD_QUEUE',

    GET_SETTINGS: 'GET_SETTINGS',
    SAVE_SETTINGS: 'SAVE_SETTINGS',
    GET_STORAGE_USAGE: 'GET_STORAGE_USAGE',
    LIST_THREAD_JOBS: 'LIST_THREAD_JOBS',
    REQUEST_MEDIA_PERMISSION: 'REQUEST_MEDIA_PERMISSION',
    OPEN_ARCHIVE_PAGE: 'OPEN_ARCHIVE_PAGE',

    XAR_GET_CONTEXT: 'XAR_GET_CONTEXT',
    XAR_CONTENT_READY: 'XAR_CONTENT_READY',
    XAR_CONTROL: 'XAR_CONTROL',
    XAR_STATE: 'XAR_STATE',
    XAR_THREAD_JOB: 'XAR_THREAD_JOB',
    XAR_THREAD_RESULT: 'XAR_THREAD_RESULT',
    XAR_OFFSCREEN_EXPORT: 'XAR_OFFSCREEN_EXPORT',
    XAR_EXPORT_PROGRESS: 'XAR_EXPORT_PROGRESS'
  };

  const CAPTURE_CONTEXTS = ['timeline', 'thread', 'import'];

  const THREAD_JOB_STATES = [
    'queued', 'running', 'done', 'incomplete', 'failed', 'skipped', 'paused'
  ];

  const THREAD_CONFIDENCE = { HIGH: 'high', MEDIUM: 'medium', LOW: 'low' };

  function exportText(job) {
    if (!job) return '';
    const summary = job.mediaSummary;
    const lines = [];
    if (job.files.length) lines.push(job.files.length > 1 ? 'Saved ' + job.files.length + ' files' : 'Saved ' + job.files[0]);
    if (job.state === 'pending') lines.push(job.message || 'Preparing download…');
    if (job.state === 'failed') lines.push(job.error || 'Download failed. Retry from Archives.');
    if (job.warning) lines.push(job.warning);
    if (summary && job.state === 'done') {
      lines.push(summary.downloaded + '/' + summary.total + ' images' +
        (summary.failed ? ' · ' + summary.failed + ' failed (see media-manifest.json)' : ''));
      if (summary.parts > 1) lines.push('Extract all ' + summary.parts + ' ZIPs into the same folder.');
    }
    return lines.join(' · ');
  }

  async function watchExport(query, show, current = () => true) {
    while (current()) {
      const response = await chrome.runtime.sendMessage({ type: MSG.GET_EXPORT_STATUS, ...query });
      if (!response?.ok) throw new Error(response?.error || 'Check downloads in Archives.');
      const job = response.job;
      if (!job || !current()) return;
      show(exportText(job), job.state === 'failed');
      if (job.state !== 'pending') return;
      await XA.util.sleep(1000);
    }
  }

  XA.messages = {
    exportText, watchExport,
    RUN_STATES, ACTIVE_STATES, UNFINISHED_STATES, STOP_REASONS, MSG,
    CAPTURE_CONTEXTS, THREAD_JOB_STATES, THREAD_CONFIDENCE
  };
})();
