(function () {
  'use strict';
  const XA = (globalThis.XArchive = globalThis.XArchive || {});
  const SCOPES = [
    { key: 'posts', label: 'Posts', route: '' },
    { key: 'with_replies', label: 'Replies', route: '/with_replies' },
    { key: 'media', label: 'Media', route: '/media' },
    { key: 'reposts', label: 'Reposts', route: '/reposts' }
  ];
  const reserved = new Set(['account', 'compose', 'explore', 'help', 'home', 'i',
    'login', 'logout', 'messages', 'notifications', 'privacy', 'search', 'settings', 'signup']);

  function parseHandle(value) {
    let handle = String(value || '').trim().replace(/^@/, '');
    if (/^https?:\/\//i.test(handle)) {
      try {
        const url = new URL(handle);
        if (!/^(?:www\.)?(?:x|twitter)\.com$/i.test(url.hostname)) return null;
        if (url.username || url.password || url.port) return null;
        handle = url.pathname.replace(/^\/|\/$/g, '');
      } catch (_) { return null; }
    }
    if (!/^[a-zA-Z0-9_]{1,15}$/.test(handle) || reserved.has(handle.toLowerCase())) return null;
    return handle;
  }

  function profileUrl(handle, scope) {
    const name = parseHandle(handle);
    const tab = SCOPES.find((entry) => entry.key === scope);
    return name && tab ? 'https://x.com/' + name + tab.route : null;
  }

  function postIsBy(post, handle) {
    const url = post.tweet_url || '';
    const match = url.match(/^https:\/\/(?:www\.)?(?:x|twitter)\.com\/([^/]+)\/status(?:es)?\/\d+(?:[/?#]|$)/i);
    const author = parseHandle(match?.[1]) || parseHandle(post.handle);
    return !!author && author.toLowerCase() === handle.toLowerCase();
  }

  function runHandle(run) {
    const source = run.source || {};
    return parseHandle(source.type === 'profile' ? source.handle : source.type === 'search' ? source.profileHandle : null);
  }

  function belongsTo(run, handle) {
    return runHandle(run)?.toLowerCase() === handle.toLowerCase();
  }

  function dateSearch(handle, from, before) {
    const name = parseHandle(handle);
    const date = (value) => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(value || '')) return null;
      const parsed = new Date(value + 'T00:00:00.000Z');
      return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value ? value : null;
    };
    const start = date(from);
    const end = date(before);
    if (!name || !start || !end || start >= end) return null;
    const query = 'from:' + name + ' since:' + start + ' until:' + end;
    const params = new URLSearchParams({ q: query, src: 'typed_query', f: 'live' });
    return { key: 'search:' + query.toLowerCase(), url: 'https://x.com/search?' + params, from: start, before: end };
  }

  function coverageOf(runs) {
    return SCOPES.map((tab) => {
      const history = runs.filter((run) => run.source.tab === tab.key);
      const latest = history[0];
      const baseline = history.find((run) => !run.imported && run.state === 'completed' &&
        run.stopReason === 'completed');
      const recent = history.find((run) => !run.imported && run.state === 'completed' &&
        ['completed', 'known_overlap'].includes(run.stopReason));
      return {
        ...tab,
        runCount: history.length,
        latest: latest ? {
          id: latest.id, state: latest.state, reason: latest.stopReason,
          posts: latest.stats?.posts || 0, updatedAt: latest.updatedAt,
          imported: !!latest.imported
        } : null,
        lastTimelineEnd: baseline?.completedAt || baseline?.updatedAt || null,
        canUpdate: !!(baseline && recent?.stats?.posts >= 10 && tab.key !== 'reposts')
      };
    });
  }

  function collect(runs, lists, handle) {
    const byId = new Map();
    const reposts = new Map();
    // listRuns returns newest first. Process older observations first so current
    // metrics take precedence while the shared merger keeps richer text.
    for (let index = runs.length - 1; index >= 0; index--) {
      const run = runs[index];
      const scope = run.source.tab || (run.source.profileHandle ? 'date-search' : 'archive');
      for (const raw of lists[index]) {
        const statusUrl = String(raw.tweet_url || '');
        const id = (/^https:\/\/(?:www\.)?(?:x|twitter)\.com\//i.test(statusUrl) && XA.util.statusIdFromUrl(statusUrl)) ||
          (typeof raw.id === 'string' && /^\d+$/.test(raw.id) ? raw.id : null);
        if (!id) continue;
        const target = postIsBy(raw, handle) ? byId : reposts;
        const markedRepost = raw.profile_reposted === true || raw.social_context?.toLowerCase() ===
          handle.toLowerCase() + ' reposted' || raw.social_context?.toLowerCase() === '@' + handle.toLowerCase() + ' reposted';
        if (target === reposts && scope !== 'reposts' && !markedRepost) continue;
        const previous = target.get(id);
        const next = XA.postModel.mergePosts(previous?.post, { ...raw, id });
        const sources = previous?.sources || [];
        sources.push({ runId: run.id, scope });
        target.set(id, { post: next, sources });
      }
    }
    const sorted = (entries) => Array.from(entries.values(), ({ post, sources }) => {
      const result = { ...post, profile_sources: sources };
      delete result.runId;
      delete result.seq;
      return result;
    }).sort((a, b) => (b.timestamp_iso || '').localeCompare(a.timestamp_iso || ''));
    return { posts: sorted(byId), reposts: sorted(reposts) };
  }

  function search(data, options = {}) {
    const needle = String(options.query || '').trim().slice(0, 200).toLowerCase();
    const list = options.kind === 'reposts' ? data.reposts : data.posts;
    const media = (post) => (post.images?.length || 0) + (post.media?.length || 0) + (post.videos?.length || 0) > 0;
    const filtered = list.filter((post) => {
      if (options.kind === 'replies' && !post.is_reply) return false;
      if (options.kind === 'replies-timeline' && !post.profile_sources?.some(({ scope }) => scope === 'with_replies')) return false;
      if (options.kind === 'media' && !media(post)) return false;
      return !needle || [post.text, post.tweet_url, post.handle, post.name, post.link_card?.title,
        ...XA.postModel.quoteChain(post.quote_context).map((quote) => quote.quoted_text)]
        .some((value) => String(value || '').toLowerCase().includes(needle));
    });
    const size = 25;
    const pageCount = Math.max(1, Math.ceil(filtered.length / size));
    const page = Math.max(0, Math.min(pageCount - 1, Math.trunc(Number(options.page) || 0)));
    const posts = filtered.slice(page * size, (page + 1) * size).map((post) => ({
      id: post.id, handle: post.handle, url: post.tweet_url,
      date: post.timestamp_iso, text: post.text, reply: !!post.is_reply,
      media: media(post), thread: !!post.is_thread, parentId: XA.util.statusIdFromUrl(post.reply_parent_url),
      quote: post.quote_context ? {
        text: post.quote_context.quoted_text, handle: post.quote_context.quoted_author_handle,
        url: post.quote_context.quoted_tweet_url
      } : null
    }));
    return { posts, matches: filtered.length, page, pageCount };
  }

  XA.profileModel = { SCOPES, parseHandle, profileUrl, postIsBy, runHandle, belongsTo, dateSearch, coverageOf, collect, search };
})();
