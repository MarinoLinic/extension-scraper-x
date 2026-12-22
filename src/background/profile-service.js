(function () {
  'use strict';
  const XA = (globalThis.XArchive = globalThis.XArchive || {});
  const OVERLAP_TARGET = 10;
  let startingScope = false;

  function requireHandle(value) {
    const handle = XA.profileModel.parseHandle(value);
    if (!handle) throw new Error('Enter an X handle or profile URL.');
    return handle;
  }

  function describe(handle, profile, runs) {
    return {
      handle: profile?.handle || handle,
      tracked: !!profile?.tracked,
      updatedAt: runs[0]?.updatedAt || null,
      profileHeader: runs.find((run) => run.runtime?.profileHeader)?.runtime.profileHeader || null,
      runCount: runs.length,
      scopes: XA.profileModel.coverageOf(runs),
      backfills: runs.filter((run) => run.source.type === 'search').map((run) => ({
        id: run.id, state: run.state, reason: run.stopReason, posts: run.stats?.posts || 0,
        from: run.source.from, before: run.source.before
      })),
      otherRuns: runs.filter((run) => run.source.type !== 'search' &&
        !XA.profileModel.SCOPES.some(({ key }) => key === run.source.tab)).length
    };
  }

  async function list() {
    const [tracked, runs] = await Promise.all([XA.db.listProfiles(), XA.db.listRuns()]);
    const entries = new Map(tracked.map((profile) => [profile.key, { handle: profile.handle, profile, runs: [] }]));
    for (const run of runs) {
      const handle = XA.profileModel.runHandle(run);
      if (!handle) continue;
      const key = handle.toLowerCase();
      if (!entries.has(key)) entries.set(key, { handle, runs: [] });
      entries.get(key).runs.push(run);
    }
    return [...entries.values()].filter((entry) => entry.profile?.tracked || entry.runs.length)
      .map(({ handle, profile, runs: history }) => describe(handle, profile, history))
      .sort((a, b) => Number(b.tracked) - Number(a.tracked) || a.handle.localeCompare(b.handle));
  }

  async function setTracked(value, tracking = true) {
    const handle = requireHandle(value);
    return XA.db.editProfile(handle.toLowerCase(), (current) => ({
      ...current, key: handle.toLowerCase(), handle: current?.handle || handle, tracked: !!tracking,
      createdAt: current?.createdAt || XA.util.nowIso()
    }));
  }

  async function read(value, { includeThreads = true } = {}) {
    const handle = requireHandle(value);
    const { runs, lists, profile } = await XA.db.readProfileArchive(handle);
    const info = describe(handle, profile, runs);
    const { posts, reposts } = XA.profileModel.collect(runs, lists, info.handle);
    const dates = new Map(runs.map((run) => [run.id, run.createdAt || run.updatedAt || '']));
    const firstSeen = new Map();
    for (const post of posts) {
      const earliest = post.profile_sources.reduce((first, source) =>
        !first || dates.get(source.runId) < dates.get(first.runId) ? source : first, null);
      if (earliest) firstSeen.set(earliest.runId, (firstSeen.get(earliest.runId) || 0) + 1);
    }
    for (const { latest } of info.scopes) {
      if (latest) latest.firstSeen = firstSeen.get(latest.id) || 0;
    }
    if (!includeThreads) return { info, runs, posts, reposts };
    const groups = XA.threadReview.identify(posts);
    const valid = new Set(posts.map(({ id }) => id));
    const reviewed = (profile?.reviewed || []).filter(({ ids }) => ids.every((id) => valid.has(id)));
    return { info, runs, posts, reposts, groups, reviewed };
  }

  async function openScope(value, scope) {
    const handle = requireHandle(value);
    const url = XA.profileModel.profileUrl(handle, scope);
    if (!url) throw new Error('Choose a profile tab.');
    const running = (await XA.db.listRuns({ type: 'profile', states: XA.messages.ACTIVE_STATES }))[0];
    if (running && running.source.key !== 'profile:' + handle.toLowerCase() + ':' + scope &&
        await XA.runService.tabAlive(running.tabId)) {
      throw new Error('Pause or finish ' + running.source.label + ' before opening another capture.');
    }
    return (await openUrl(url)).tabId;
  }

  async function openUrl(url, refresh = false) {
    const key = (address) => {
      const parsed = new URL(address);
      const timeline = parsed.pathname.replace(/\/$/, '').toLowerCase();
      return timeline === '/search' ? timeline + '|' + parsed.searchParams.get('q')?.toLowerCase() +
        '|' + (parsed.searchParams.get('f') || '') : timeline;
    };
    const targetKey = key(url);
    const matching = (await chrome.tabs.query({ url: ['https://x.com/*', 'https://twitter.com/*'] }))
      .find((tab) => tab.url && key(tab.url) === targetKey);
    if (matching) {
      await chrome.tabs.update(matching.id, { active: true });
      await chrome.windows.update(matching.windowId, { focused: true });
      let previousDocument = null;
      if (refresh) {
        const last = await XA.runService.sendToTab(matching.id, { type: XA.messages.MSG.XAR_GET_CONTEXT }).catch(() => null);
        previousDocument = last?.documentToken || null;
        await chrome.tabs.reload(matching.id);
      }
      return { tabId: matching.id, previousDocument };
    }
    return { tabId: (await chrome.tabs.create({ url, active: true })).id, previousDocument: null };
  }

  async function startScope(value, scope, incremental) {
    const handle = requireHandle(value);
    const url = XA.profileModel.profileUrl(handle, scope);
    if (!url) throw new Error('Choose a profile tab.');
    return startCapture({ url, key: 'profile:' + handle.toLowerCase() + ':' + scope, incremental });
  }

  async function startSearch(value, from, before) {
    const handle = requireHandle(value);
    const search = XA.profileModel.dateSearch(handle, from, before);
    if (!search) throw new Error('Choose a valid start date and a later end date.');
    return startCapture({ ...search, profileHandle: handle });
  }

  async function startCapture({ url, key, incremental, profileHandle, from, before }) {
    if (startingScope) throw new Error('A profile capture is already opening.');
    startingScope = true;
    try {
      const existing = await XA.db.findUnfinishedRun(key);
      if (existing) throw new Error('This tab already has a capture. Open its run to continue.');
      const active = await XA.db.listRuns({ states: XA.messages.ACTIVE_STATES });
      for (const run of active) {
        if (await XA.runService.tabAlive(run.tabId)) {
          throw new Error('Pause or finish ' + run.source.label + ' before starting another capture.');
        }
      }
      const fulfilling = (await XA.db.listRuns()).some((run) =>
        run.fulfillment?.state === 'running' || !!run.fulfillment?.currentJobId);
      if (fulfilling) throw new Error('Pause the thread job and let its current page finish first.');
      const { tabId, previousDocument } = await openUrl(url, true);
      for (let attempt = 0; attempt < 30; attempt++) {
        const context = await XA.runService.sendToTab(tabId, { type: XA.messages.MSG.XAR_GET_CONTEXT }).catch(() => null);
        const latestSearch = !profileHandle || (context?.source?.sourceUrl &&
          new URL(context.source.sourceUrl).searchParams.get('f') === 'live');
        if (context?.source?.supported && context.source.key === key && latestSearch &&
            (!previousDocument || context.documentToken !== previousDocument)) {
          const settings = { ...await XA.settings.loadSettings(), autoMediaZip: false };
          if (settings.filenameTemplate === XA.defaults.DEFAULT_SETTINGS.filenameTemplate) {
            settings.filenameTemplate = profileHandle
              ? 'x_search_' + profileHandle + '_' + from + '_' + before + '_%num'
              : 'x_profile_%handle_%tab_%datetime_%num';
          }
          const source = profileHandle ? { ...context.source, profileHandle, from, before } : context.source;
          return await XA.runService.startRun({ tabId, source, settings, incremental, fromTop: true });
        }
        await XA.util.sleep(400);
      }
      throw new Error('X did not open the expected tab. Check the X page, then start from the popup.');
    } finally { startingScope = false; }
  }

  async function updateBaseline(source) {
    if (source?.type !== 'profile' || !['posts', 'with_replies', 'media'].includes(source.tab)) return null;
    const handle = XA.profileModel.parseHandle(source.handle);
    const profile = handle && await XA.db.getProfile(handle.toLowerCase());
    if (!profile?.tracked) return null;
    const history = await XA.db.listRuns({ sourceKey: source.key });
    const eligible = history.filter((run) => !run.imported && run.state === 'completed');
    if (!eligible.some((run) => run.stopReason === 'completed')) return null;
    const latest = eligible.find((run) => ['completed', 'known_overlap'].includes(run.stopReason));
    return latest?.stats?.posts >= OVERLAP_TARGET ? latest : null;
  }

  async function updateCheckpoint(source) {
    const latest = await updateBaseline(source);
    if (!latest) return null;
    const handle = source.handle;
    const owner = (await XA.db.getPosts(latest.id)).filter((post) =>
      XA.profileModel.postIsBy(post, handle) && !/pinned/i.test(post.social_context || ''));
    // Linked thumbnails often omit dates. Keep capture order and require
    // a longer stretch of matching IDs instead of fabricating timestamps.
    if (source.tab === 'media' && owner.some((post) => !post.timestamp_iso)) {
      if (owner.length < OVERLAP_TARGET * 2) return null;
      return {
        baselineRunId: latest.id, newest: null, cutoff: null, minimum: OVERLAP_TARGET * 2,
        mediaGrid: true, ids: owner.slice(0, 160).map(({ id }) => id)
      };
    }
    const recent = owner.filter((post) => post.timestamp_iso)
      .sort((a, b) => b.timestamp_iso.localeCompare(a.timestamp_iso)).slice(0, 160);
    if (recent.length < OVERLAP_TARGET) return null;
    const newest = Date.parse(recent[0].timestamp_iso);
    if (!Number.isFinite(newest)) return null;
    return {
      baselineRunId: latest.id, newest: recent[0].timestamp_iso,
      cutoff: new Date(newest - 2 * 86400000).toISOString(),
      minimum: OVERLAP_TARGET, ids: recent.map(({ id }) => id)
    };
  }

  async function applyProposal(value, proposal) {
    const handle = requireHandle(value);
    const { posts } = await read(handle);
    const groups = XA.threadReview.validateProposal(proposal, posts, handle);
    const ids = new Set(groups.flatMap((group) => group.ids));
    const profile = await XA.db.editProfile(handle.toLowerCase(), (current) => {
      const others = (current?.reviewed || []).filter((group) => !group.ids.some((id) => ids.has(id)));
      return {
        ...current, key: handle.toLowerCase(), handle: current?.handle || handle,
        createdAt: current?.createdAt || XA.util.nowIso(),
        reviewed: [...others, ...groups.map((group) => ({ ...group, appliedAt: XA.util.nowIso() }))]
      };
    });
    return profile.reviewed.length;
  }

  async function removeReviewed(value, rootId) {
    const handle = requireHandle(value);
    await XA.db.editProfile(handle.toLowerCase(), (current) => {
      if (!current) return current;
      return { ...current, reviewed: (current.reviewed || []).filter((group) => group.rootId !== rootId) };
    });
  }

  async function restoreReview(handle, backup, posts) {
    const groups = XA.threadReview.validateProposal(
      { version: 1, handle, groups: backup.reviewed || [] },
      posts.filter((post) => XA.profileModel.postIsBy(post, handle)), handle
    );
    let skipped = 0;
    await XA.db.editProfile(handle.toLowerCase(), (current) => {
      const reviewed = current?.reviewed || [];
      const ids = new Set(reviewed.flatMap((group) => group.ids));
      const compatible = groups.filter((group) => !group.ids.some((id) => ids.has(id)));
      skipped = groups.length - compatible.length;
      return {
        ...current, key: handle.toLowerCase(), handle: current?.handle || handle,
        tracked: current?.tracked ?? !!backup.tracked, createdAt: current?.createdAt || XA.util.nowIso(),
        reviewed: [...reviewed, ...compatible]
      };
    });
    return { skipped };
  }

  async function buildExport(value) {
    const data = await read(value);
    const { info, runs, posts, reposts, groups, reviewed } = data;
    const now = XA.util.nowIso();
    const description = info.scopes.map((scope) => {
      const end = scope.lastTimelineEnd ? 'timeline end observed ' + scope.lastTimelineEnd.slice(0, 10) : null;
      const latest = scope.latest;
      const action = latest?.reason === 'known_overlap' ? 'recent update saved'
        : latest?.reason === 'access_blocked' ? 'access paused'
          : latest?.imported ? 'imported records'
            : latest && latest.reason !== 'completed' ? latest.state + ' capture' : null;
      return scope.label + ' · ' + ([end, action].filter(Boolean).join(' · ') || 'no capture');
    });
    const run = {
      source: { type: 'profile', key: 'profile:' + info.handle.toLowerCase() + ':archive',
        handle: info.handle, label: '@' + info.handle + ' profile', tab: 'archive',
        sourceUrl: XA.profileModel.profileUrl(info.handle, 'posts') },
      state: 'compiled', createdAt: now, updatedAt: now, stats: { posts: posts.length },
      warnings: ['Coverage reflects the timelines and search results available during capture.', ...description],
      profile: { ...info, threads: groups, reviewed,
        runs: runs.map(({ id, source, state, stopReason, createdAt, updatedAt, stats }) =>
          ({ id, scope: source.tab || (source.profileHandle ? 'date-search' : 'archive'),
            url: source.sourceUrl, state, stopReason, createdAt, updatedAt, posts: stats?.posts || 0 })),
        reposts }
    };
    return { run, posts, reposts };
  }

  XA.profileService = {
    list, read, setTracked, openScope, startScope, startSearch, updateBaseline, updateCheckpoint,
    applyProposal, removeReviewed, restoreReview, buildExport
  };
})();
