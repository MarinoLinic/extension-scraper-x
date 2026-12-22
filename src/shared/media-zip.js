(function () {
  'use strict';
  const XA = (globalThis.XArchive = globalThis.XArchive || {});

  const KIND_BY_SETTING = {
    post: 'postImages',
    quote: 'quotedImages',
    card: 'cardImages',
    avatar: 'avatars'
  };

  function isFetchableImage(url) {
    return typeof url === 'string' && /^https?:\/\//i.test(url);
  }

  function collectMediaTargets(posts, mediaSettings) {
    const ms = mediaSettings || {};
    const targets = [];
    const seenUrls = new Set();
    const counts = new Map();
    const push = (post, url, kind) => {
      if (!isFetchableImage(url)) return;
      const setting = KIND_BY_SETTING[kind];
      if (setting && ms[setting] === false) return;
      if (seenUrls.has(url)) return;
      seenUrls.add(url);
      const key = post.id + ':' + kind;
      const perPost = counts.get(key) || 0;
      counts.set(key, perPost + 1);
      targets.push({ tweetId: post.id || 'post', kind, index: perPost, url });
    };
    for (const post of posts || []) {
      for (const url of post.images || []) push(post, url, 'post');
      for (const m of post.media || []) {
        if (m.type === 'image') push(post, m.url, 'post');
        if (m.type === 'video' && m.poster) push(post, m.poster, 'post');
      }
      for (const q of XA.postModel.quoteChain(post.quote_context)) {
        for (const url of q.quoted_images || []) push(post, url, 'quote');
        if (q.quoted_avatar_url) push(post, q.quoted_avatar_url, 'avatar');
      }
      if (post.link_card && post.link_card.image) push(post, post.link_card.image, 'card');
      if (post.avatar_url) push(post, post.avatar_url, 'avatar');
    }
    return targets;
  }

  function extFromContentType(ct) {
    const c = String(ct || '').split(';')[0].trim().toLowerCase();
    const map = {
      'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/png': 'png',
      'image/gif': 'gif', 'image/webp': 'webp', 'image/avif': 'avif',
      'image/svg+xml': 'svg', 'image/bmp': 'bmp'
    };
    return map[c] || null;
  }

  function extFromUrl(url) {
    const m = String(url || '').split('?')[0].match(/\.([a-zA-Z0-9]{2,5})$/);
    if (m && /^(jpe?g|png|gif|webp|avif|svg|bmp)$/i.test(m[1])) {
      return m[1].toLowerCase().replace('jpeg', 'jpg');
    }
    return null;
  }

  function extFor(url, contentType) {
    return extFromContentType(contentType) || extFromUrl(url) || 'img';
  }

  function mediaPathFor(target, ext) {
    const e = (ext || 'img').replace(/[^a-z0-9]/gi, '') || 'img';
    const id = String(target.tweetId || 'post').replace(/[^a-zA-Z0-9_-]/g, '_') || 'post';
    return 'media/' + id + '_' + target.kind + '_' + target.index + '.' + e;
  }

  function sanitizeZipDir(name) {
    return XA.filename.sanitizeFilename(name || 'x_archive').replace(/\./g, '_');
  }

  function buildManifest(targets, results, failures) {
    const entries = [];
    const errors = new Map((failures || []).map((f) => [f.url, f.error]));
    for (const t of targets) {
      const r = results && results.get(t.url);
      entries.push({
        url: t.url,
        tweet_id: t.tweetId,
        kind: t.kind,
        index: t.index,
        local_path: r ? r.path : null,
        bytes: r ? r.size ?? r.bytes.length : null,
        error: r ? null : String(errors.get(t.url) || 'not downloaded')
      });
    }
    return { generated_at: XA.util.nowIso(), entries };
  }

  function mediaDocuments(opts) {
    const o = opts || {};
    const posts = o.posts || [];
    const run = o.run || {};
    const results = o.results || new Map();
    const failures = o.failures || [];
    const targets = o.targets || collectMediaTargets(posts, o.mediaSettings);

    const mediaMap = {};
    for (const t of targets) {
      const r = results.get(t.url);
      if (!r) continue;
      const path = mediaPathFor(t, extFor(t.url, r.contentType));
      r.path = path;
      mediaMap[t.url] = path;
    }

    const manifest = buildManifest(targets, results, failures);
    const envelope = XA.exportJson.buildEnvelope(run, posts);
    const offlineHtml = XA.exportHtml.renderHtmlReport(run, posts, {
      offline: true, mediaMap
    });

    const enc = new TextEncoder();
    const files = {};
    files['archive.json'] = enc.encode(JSON.stringify(envelope, null, 2));
    files['index.html'] = enc.encode(offlineHtml);
    files['media-manifest.json'] = enc.encode(JSON.stringify(manifest, null, 2));
    return { files, manifest, mediaMap, targets };
  }

  // Hand completed chunks to the browser's Blob storage. Keep only the
  // central directory and small Blob references in the JS heap.
  function createVolume(maxBytes = 512 * 1024 * 1024) {
    const { Zip, ZipPassThrough } = globalThis.fflate;
    const chunks = [];
    let size = 0;
    let entries = 0;
    const zip = new Zip((error, chunk) => {
      if (error) throw error;
      chunks.push(new Blob([chunk]));
      size += chunk.length;
    });
    return {
      full: (length) => entries > 0 && (size + length > maxBytes || entries >= 60000),
      add(path, bytes) {
        const file = new ZipPassThrough(path);
        zip.add(file);
        file.push(bytes, true);
        entries++;
      },
      finish() {
        zip.end();
        return new Blob(chunks, { type: 'application/zip' });
      }
    };
  }

  XA.mediaZip = {
    isFetchableImage, collectMediaTargets, extFromContentType, extFromUrl, extFor,
    mediaPathFor, sanitizeZipDir, buildManifest, mediaDocuments, createVolume
  };
})();
