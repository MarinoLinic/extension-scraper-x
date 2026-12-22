(function () {
  'use strict';
  const XA = (globalThis.XArchive = globalThis.XArchive || {});

  const ARCHIVE_SCHEMA_VERSION = 1;

  function buildEnvelope(run, posts) {
    const r = run || {};
    const result = {
      schemaVersion: ARCHIVE_SCHEMA_VERSION,
      archive: {
        id: r.id || null,
        source: r.source || null,
        state: r.state || null,
        createdAt: r.createdAt || null,
        updatedAt: r.updatedAt || null,
        completedAt: r.completedAt || null,
        stopReason: r.stopReason || null,
        settings: r.settings || null,
        stats: r.stats || null,
        fulfillment: r.fulfillment || null,
        threadSummary: r.threadSummary || null,
        warnings: r.warnings || []
      },
      posts: posts || []
    };
    if (r.runtime?.profileHeader) result.archive.profileHeader = r.runtime.profileHeader;
    if (r.profileUpdate) {
      const { baselineRunId, newest, cutoff, minimum } = r.profileUpdate;
      result.archive.profileUpdate = { baselineRunId, newest, cutoff, minimum };
      if (r.profileUpdate.mediaGrid) result.archive.profileUpdate.mediaGrid = true;
    }
    if (r.profile) result.profile = r.profile;
    return result;
  }

  function serializeJson(run, posts) {
    return JSON.stringify(buildEnvelope(run, posts), null, 2);
  }

  XA.exportJson = { ARCHIVE_SCHEMA_VERSION, buildEnvelope, serializeJson };
})();
