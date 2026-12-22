import '../shared/profile-model.js';

const XA = globalThis.XArchive;
const $ = (id) => document.getElementById(id);
let selected = null;
let section = 'capture';
let request = 0;
let rows = [];
let current = null;
let pendingProposal = null;
let aiPage = 1;
let browse = { query: '', kind: 'all', page: 0 };
const PAGE_SIZE = 24;
const EVIDENCE = { visited: 'Status page visited', 'reply-link': 'Reply links', 'x-link': 'X thread link',
  numbered: 'Numbered posts', timeline: 'Timeline grouping' };

function node(tag, name, text) {
  const element = document.createElement(tag);
  if (name) element.className = name;
  if (text != null) element.textContent = text;
  return element;
}

function status(text, error = false) {
  const line = $('profile-status');
  line.hidden = !text;
  line.textContent = text || '';
  line.classList.toggle('warn', error);
}

async function send(type, props = {}) {
  const response = await chrome.runtime.sendMessage({ type: XA.messages.MSG[type], ...props });
  if (!response?.ok) throw new Error(response?.error || 'X Archive did not respond.');
  return response;
}

function button(text, onClick, name) {
  const element = node('button', name, text);
  element.type = 'button';
  element.addEventListener('click', async () => {
    element.disabled = true;
    try { await onClick(); }
    catch (error) { status(error.message, true); }
    finally { element.disabled = false; }
  });
  return element;
}

function link(text, href, external = false) {
  const anchor = node('a', null, text);
  anchor.href = href;
  if (external) {
    anchor.target = '_blank';
    anchor.rel = 'noopener noreferrer';
  }
  return anchor;
}

function displayDate(iso) {
  if (!iso) return '';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleDateString(undefined, {
    year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC'
  });
}

function latestStatus(latest) {
  if (!latest) return 'No capture';
  if (latest.imported) return 'Imported';
  if (latest.reason === 'access_blocked') return 'X access paused';
  if (latest.reason === 'known_overlap') return 'Recent update saved';
  if (latest.reason === 'completed') return 'Timeline end observed';
  if (latest.state === 'error') return 'Capture error';
  if (latest.state === 'limited' || latest.reason === 'manual') return 'Partial capture';
  return { running: 'Capturing', resting: 'Resting', paused: 'Paused' }[latest.state] || latest.state;
}

function datedSearches(detail) {
  const region = node('details', 'profile-organizer');
  region.append(node('summary', null, 'Search a date range'),
    node('p', 'note', 'Use X’s Latest search to look for older posts outside the profile timeline. Search results may omit posts.'));
  const form = node('form', 'profile-date-form');
  const fields = ['From date', 'Before date'].map((name) => {
    const label = node('label', null, name);
    const input = node('input');
    input.type = 'date';
    input.required = true;
    label.append(input);
    form.append(label);
    return input;
  });
  const submit = node('button', null, 'Capture date search');
  submit.type = 'submit';
  form.append(submit);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    submit.disabled = true;
    try {
      status('Opening X search…');
      await send('START_PROFILE_SEARCH', { handle: detail.info.handle, from: fields[0].value, before: fields[1].value });
      await loadProfile(detail.info.handle);
      status('Date search started.');
    } catch (error) { status(error.message, true); }
    finally { submit.disabled = false; }
  });
  region.append(form);
  for (const search of detail.info.backfills) {
    const row = node('p', 'profile-date-run');
    row.append(link(search.from + ' to ' + search.before, '#run/' + search.id),
      node('span', 'note', latestStatus(search) + ' · ' + search.posts.toLocaleString() + ' records'));
    region.append(row);
  }
  return region;
}

function renderList() {
  const list = $('profile-list');
  list.replaceChildren();
  for (const profile of rows) {
    const active = selected === profile.handle.toLowerCase();
    const item = link('', '#profiles/' + profile.handle);
    item.className = 'profile-account' + (active ? ' selected' : '');
    if (active) item.setAttribute('aria-current', 'true');
    item.append(node('strong', null, '@' + profile.handle),
      node('span', null, profile.runCount ? profile.runCount + (profile.runCount === 1 ? ' run' : ' runs') : 'No captures'));
    list.append(item);
  }
  if (!rows.length) list.append(node('p', 'note profile-empty', 'Track a profile above or import a saved JSON archive.'));
}

function renderCapture(container, detail) {
  const heading = node('h3', null, 'Timeline coverage');
  const note = node('p', 'note', 'Capture one tab at a time. A recent update stops after it reaches previously saved posts. A full capture starts at the top.');
  container.append(heading, note);
  const scopes = node('ul', 'profile-scopes');
  for (const scope of detail.info.scopes) {
    const row = node('li', 'profile-scope');
    const copy = node('div', 'profile-scope-copy');
    copy.append(node('strong', null, scope.label));
    const state = latestStatus(scope.latest);
    const count = scope.latest ? ' · ' + scope.latest.posts.toLocaleString() +
      (scope.latest.posts === 1 ? ' captured record' : ' captured records') : '';
    copy.append(node('span', 'scope-status', state + count));
    if (scope.latest && scope.key !== 'reposts') {
      copy.append(node('small', 'note', scope.latest.firstSeen.toLocaleString() +
        (scope.latest.firstSeen === 1 ? ' profile post first seen here' : ' profile posts first seen here')));
    }
    const lastEnd = displayDate(scope.lastTimelineEnd);
    if (lastEnd) copy.append(node('small', 'note', 'Last timeline end ' + lastEnd));
    const actions = node('div', 'profile-actions');
    if (scope.latest) actions.append(link('View run', '#run/' + scope.latest.id));
    const open = button('Open ' + scope.label.toLowerCase(), async () => {
      await send('OPEN_PROFILE_SCOPE', { handle: detail.info.handle, scope: scope.key });
    });
    const unfinished = scope.latest && XA.messages.UNFINISHED_STATES.includes(scope.latest.state);
    if (unfinished) {
      actions.append(open);
      if (XA.messages.ACTIVE_STATES.includes(scope.latest.state)) {
        actions.append(button('Pause', async () => {
          await send('PAUSE_RUN', { runId: scope.latest.id });
          await loadProfile(detail.info.handle);
          status(scope.label + ' capture paused.');
        }));
      }
      actions.append(button('Finish capture', async () => {
        await send('STOP_RUN', { runId: scope.latest.id });
        await loadProfile(detail.info.handle);
        status(scope.label + ' capture saved.');
      }));
    }
    else {
      const start = (incremental) => async () => {
        status('Opening @' + detail.info.handle + ' ' + scope.label.toLowerCase() + '…');
        await send('START_PROFILE_SCOPE', { handle: detail.info.handle, scope: scope.key, incremental });
        await loadProfile(detail.info.handle);
        status(scope.label + ' capture started.');
      };
      if (detail.info.tracked && scope.canUpdate) actions.append(button('Update recent', start(true), 'primary'));
      const capture = button(scope.latest ? 'Full capture' : 'Capture', start(false),
        detail.info.tracked && scope.canUpdate ? '' : 'primary');
      capture.setAttribute('aria-label', 'Capture ' + scope.label.toLowerCase());
      actions.append(capture);
    }
    row.append(copy, actions);
    scopes.append(row);
  }
  container.append(scopes);
  container.append(datedSearches(detail));
  if (detail.info.otherRuns) container.append(node('p', 'note',
    detail.info.otherRuns + ' other profile archive' + (detail.info.otherRuns === 1 ? '' : 's') + ' included in the exported collection.'));
}

function threadItem(group, handle, reviewed = false) {
  const row = node('details', 'profile-thread');
  const summary = node('summary');
  summary.append(node('strong', null, group.title || group.excerpt || 'Thread ' + group.rootId),
    node('span', 'note', group.ids.length + (group.ids.length === 1 ? ' post · ' : ' posts · ') +
      (reviewed ? 'Reviewed' : EVIDENCE[group.evidence])));
  row.append(summary);
  if (group.parts?.missing.length) row.append(node('p', 'note warn', 'Missing numbered parts ' + group.parts.missing.join(', ')));
  if (!group.ids.includes(group.rootId)) row.append(link('Open root on X', 'https://x.com/i/status/' + group.rootId, true));
  const members = node('ol', 'profile-members');
  for (const id of group.ids) {
    const item = node('li');
    item.append(link('Post ' + id, 'https://x.com/' + handle + '/status/' + id, true));
    members.append(item);
  }
  row.append(members);
  if (!reviewed && group.sources?.length) {
    const source = link('Open source run for expansion', '#run/' + group.sources.at(-1));
    row.append(source);
  }
  if (reviewed) row.append(button('Remove reviewed grouping', async () => {
    await send('REMOVE_REVIEWED_THREAD', { handle, rootId: group.rootId });
    await loadProfile(handle);
    status('Reviewed grouping removed.');
  }));
  return row;
}

function downloadBatch(batch) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(batch, null, 2)], { type: 'application/json' }));
  const anchor = link('', url);
  anchor.download = 'x_' + batch.handle + '_ai-input_' + batch.batch + '.json';
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

function organization(detail) {
  const handle = detail.info.handle;
  const region = node('details', 'profile-organizer');
  region.append(node('summary', null, 'Organize threads with an AI tool'),
    node('p', 'note', 'Download a batch of archived text to use in an AI tool of your choice. Paste its JSON response below to review the links before saving. X Archive keeps all processing here local.'));
  const batch = node('div', 'profile-ai-actions');
  const label = node('label', null, 'Batch ');
  const page = node('input');
  page.type = 'number';
  page.min = '1';
  page.max = String(Math.max(1, Math.ceil(detail.postCount / 80)));
  page.value = String(Math.min(aiPage, Number(page.max)));
  label.append(page, node('span', null, ' of ' + page.max));
  batch.append(label, button('Download AI input', async () => {
    aiPage = Math.max(1, Math.min(Number(page.max), Number(page.value) || 1));
    const response = await send('GET_AI_BATCH', { handle, page: aiPage - 1 });
    downloadBatch(response.batch);
    status('AI input downloaded.');
  }));
  const pasteLabel = node('label', 'profile-proposal-label', 'Paste proposal JSON');
  const textarea = node('textarea');
  textarea.value = pendingProposal?.text || '';
  textarea.rows = 5;
  textarea.spellcheck = false;
  textarea.maxLength = 1000000;
  pasteLabel.append(textarea);
  const preview = node('div', 'profile-proposal');
  const review = button('Review suggestions', async () => {
    let proposal;
    pendingProposal = null;
    preview.replaceChildren();
    try { proposal = JSON.parse(textarea.value); }
    catch (_) { throw new Error('Paste a valid JSON proposal first.'); }
    const result = await send('REVIEW_THREAD_PROPOSAL', { handle, proposal });
    pendingProposal = { text: textarea.value, proposal, result, selection: new Set(result.groups.map(({ rootId }) => rootId)) };
    showProposal();
    status('');
  });

  function showProposal() {
    preview.replaceChildren();
    if (!pendingProposal) return;
    const { result, proposal, selection } = pendingProposal;
    if (!result.groups.length) {
      preview.append(node('p', 'note', 'This proposal contains no groups.'));
      return;
    }
    const list = node('ol', 'profile-preview-groups');
    const selectionNote = node('p', 'note');
    const save = button('Save reviewed groups', async () => {
      const groups = proposal.groups.filter(({ rootId }) => selection.has(rootId));
      await send('APPLY_THREAD_PROPOSAL', { handle, proposal: { ...proposal, groups } });
      pendingProposal = null;
      await loadProfile(handle);
      status('Reviewed groups saved.');
    }, 'primary');
    function updateSelection() {
      const kept = result.groups.filter((group) => selection.has(group.rootId));
      const ids = new Set(kept.flatMap((group) => group.ids));
      const replacements = detail.reviewed.filter((group) => group.ids.some((id) => ids.has(id))).length;
      selectionNote.textContent = kept.length + ' selected' +
        (replacements ? '. Saving replaces ' + replacements + ' overlapping reviewed groups.' : '.');
      selectionNote.classList.toggle('warn', !!replacements);
      save.disabled = !kept.length;
    }
    for (const group of result.groups) {
      const item = node('li');
      const checkbox = node('input');
      checkbox.type = 'checkbox';
      checkbox.checked = selection.has(group.rootId);
      const label = node('label');
      label.append(checkbox, node('strong', null, group.title || 'Thread ' + group.rootId));
      checkbox.addEventListener('change', () => {
        if (checkbox.checked) selection.add(group.rootId);
        else selection.delete(group.rootId);
        updateSelection();
      });
      item.append(label);
      const posts = node('ol');
      for (const id of group.ids) {
        const row = node('li');
        row.append(link(id, 'https://x.com/' + handle + '/status/' + id, true),
          node('span', null, result.snippets[id] || ''));
        posts.append(row);
      }
      item.append(posts);
      list.append(item);
    }
    preview.append(node('h4', null, 'Review ' + result.groups.length + (result.groups.length === 1 ? ' group' : ' groups')),
      list, selectionNote, save);
    updateSelection();
  }

  textarea.addEventListener('input', () => { pendingProposal = null; showProposal(); });
  region.append(batch, pasteLabel, review, preview);
  if (pendingProposal) { region.open = true; showProposal(); }
  return region;
}

function renderThreads(container, detail) {
  container.append(node('h3', null, 'Threads'));
  if (!detail.postCount) {
    container.append(node('p', 'note', 'Capture or import posts before reviewing threads.'));
    return;
  }
  if (detail.reviewed.length) {
    container.append(node('h4', null, 'Reviewed groups'));
    for (const group of detail.reviewed) container.append(threadItem(group, detail.info.handle, true));
  }
  const priority = Object.keys(EVIDENCE);
  const sorted = detail.groups.slice().sort((a, b) => priority.indexOf(a.evidence) - priority.indexOf(b.evidence));
  container.append(organization(detail), node('h4', null, 'Candidates (' + sorted.length + ')'));
  if (!sorted.length) {
    container.append(node('p', 'note', 'No thread relationships were recorded in the captures so far.'));
    return;
  }
  const list = node('div', 'profile-thread-list');
  let visible = 0;
  const more = button('Show more candidates', async () => appendPage());
  function appendPage() {
    for (const group of sorted.slice(visible, visible + PAGE_SIZE)) list.append(threadItem(group, detail.info.handle));
    visible += PAGE_SIZE;
    more.hidden = visible >= sorted.length;
  }
  appendPage();
  container.append(list, more);
}

function renderPosts(container, detail) {
  const form = node('form', 'profile-post-filters');
  form.setAttribute('role', 'search');
  const query = node('input');
  query.type = 'search';
  query.placeholder = 'Search saved posts';
  query.setAttribute('aria-label', 'Search saved posts');
  query.value = browse.query;
  const kind = node('select');
  kind.setAttribute('aria-label', 'Post type');
  for (const [value, label] of [
    ['all', 'All posts'], ['replies', 'Replies'], ['replies-timeline', 'Seen in Replies tab'], ['media', 'With media'], ['reposts', 'Reposts']
  ]) {
    const option = node('option', null, label);
    option.value = value;
    kind.append(option);
  }
  kind.value = browse.kind;
  form.append(query, kind);
  const results = node('div', 'profile-post-results');
  const count = node('p', 'note');
  count.setAttribute('role', 'status');
  const controls = node('div', 'profile-post-pagination');
  const previous = node('button', null, 'Previous page');
  const next = node('button', null, 'Next page');
  previous.type = 'button';
  next.type = 'button';
  previous.addEventListener('click', () => { browse.page--; refreshPosts(); });
  next.addEventListener('click', () => { browse.page++; refreshPosts(); });
  const pages = node('span', 'note');
  controls.append(previous, pages, next);
  container.append(form, count, results, controls);
  let version = 0;
  let timer = null;

  function renderPost(post) {
    const card = node('article', 'profile-post');
    const head = node('div', 'profile-post-head');
    const statusUrl = 'https://x.com/i/status/' + post.id;
    head.append(node('strong', null, post.handle || '@' + detail.info.handle),
      link(displayDate(post.date) || 'Original post', statusUrl, true));
    if (post.reply || post.media || post.thread) head.append(node('span', 'note',
      [post.reply && 'Reply', post.media && 'Media reference', post.thread && 'Thread candidate'].filter(Boolean).join(' · ')));
    if (post.parentId) head.append(link('Parent post', 'https://x.com/i/status/' + post.parentId, true));
    card.append(head);
    const text = node('div', 'profile-post-text', post.text || (post.media ? 'Media attachment' : ''));
    if (post.text?.length > 700) {
      const fold = node('details');
      fold.append(node('summary', null, post.text.slice(0, 360) + '…'), text);
      card.append(fold);
    } else card.append(text);
    if (post.quote?.text) {
      const quote = node('blockquote', 'profile-post-quote');
      const quoteId = XA.util.statusIdFromUrl(post.quote.url);
      if (quoteId) quote.append(link(post.quote.handle || 'Quoted post', 'https://x.com/i/status/' + quoteId, true));
      else if (post.quote.handle) quote.append(node('strong', null, post.quote.handle));
      quote.append(node('div', null, post.quote.text));
      card.append(quote);
    }
    return card;
  }

  async function refreshPosts() {
    const turn = ++version;
    results.setAttribute('aria-busy', 'true');
    try {
      const result = await send('SEARCH_PROFILE_POSTS', { handle: detail.info.handle, filter: { ...browse } });
      if (turn !== version || !container.isConnected) return;
      browse.page = result.page;
      count.textContent = result.matches.toLocaleString() + (result.matches === 1 ? ' matching post' : ' matching posts');
      results.replaceChildren(...result.posts.map(renderPost));
      if (!result.posts.length) results.append(node('p', 'note profile-empty', 'No saved posts match this view.'));
      previous.disabled = !result.page;
      next.disabled = result.page >= result.pageCount - 1;
      pages.textContent = 'Page ' + (result.page + 1) + ' of ' + result.pageCount;
      controls.hidden = result.pageCount < 2;
    } catch (error) {
      if (turn === version) count.textContent = error.message;
    } finally {
      if (turn === version) results.removeAttribute('aria-busy');
    }
  }

  function updateFilters() {
    browse = { query: query.value, kind: kind.value, page: 0 };
    version++;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { if (container.isConnected) refreshPosts(); }, 180);
  }
  query.addEventListener('input', updateFilters);
  kind.addEventListener('change', updateFilters);
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    updateFilters();
  });
  controls.hidden = true;
  refreshPosts();
}

function renderDetail() {
  const root = $('profile-detail');
  root.replaceChildren();
  if (!current) {
    root.append(node('p', 'note profile-empty', rows.length ? 'Select an account to see its archive.' : 'Your profile archive will appear here.'));
    return;
  }
  const { info, postCount, repostCount } = current;
  const heading = node('div', 'profile-detail-head');
  const identity = node('div');
  const title = node('h3', 'profile-identity');
  title.append(link('@' + info.handle, 'https://x.com/' + info.handle, true));
  identity.append(title, node('div', 'profile-count', postCount.toLocaleString() +
    (postCount === 1 ? ' unique post' : ' unique posts') +
    (repostCount ? ' · ' + repostCount.toLocaleString() + (repostCount === 1 ? ' repost' : ' reposts') : '')));
  const header = info.profileHeader;
  if (header?.postCountLabel) identity.append(node('p', 'note profile-context',
    'X showed ' + header.postCountLabel + ' on ' + displayDate(header.observedAt)));
  if (current.oldest && current.newest) identity.append(node('div', 'note', displayDate(current.oldest) + ' to ' + displayDate(current.newest)));
  const actions = node('div', 'profile-actions');
  const progress = node('div', 'note profile-download');
  progress.setAttribute('role', 'status');
  let generation = 0;
  const follow = (query, token) => XA.messages.watchExport(query, (text, failed) => {
    progress.textContent = text;
    progress.classList.toggle('warn', failed);
  }, () => progress.isConnected && generation === token);
  const download = async (media) => {
    const token = ++generation;
    if (media) {
      const consent = await XA.mediaConsent.request();
      if (!consent.granted) throw new Error(consent.error);
    }
    progress.textContent = 'Preparing the profile export…';
    try {
      const { jobId } = await send('EXPORT_PROFILE', { handle: info.handle, media });
      await follow({ jobId }, token);
    } catch (error) {
      progress.textContent = error.message;
      progress.classList.add('warn');
    }
  };
  if (postCount || repostCount) actions.append(
    button('Export JSON + text HTML', () => download(false), 'primary'),
    button('Media ZIP', () => download(true)));
  actions.append(button(info.tracked ? 'Untrack' : 'Track profile', async () => {
    await send('TRACK_PROFILE', { handle: info.handle, tracked: !info.tracked });
    await open(info.handle);
    status(info.tracked ? 'Tracking removed. Saved runs remain in Archives.' : 'Profile tracked.');
  }));
  heading.append(identity, actions);
  const views = node('div', 'profile-view-tabs');
  for (const [id, label] of [['capture', 'Capture'], ['posts', 'Browse posts'], ['threads', 'Organize threads']]) {
    const tab = button(label, async () => {
      section = id;
      renderDetail();
      $('profiles-tab-' + id)?.focus();
    });
    tab.id = 'profiles-tab-' + id;
    tab.setAttribute('aria-pressed', String(section === id));
    views.append(tab);
  }
  const body = node('div', 'profile-pane');
  if (section === 'posts') renderPosts(body, current);
  else if (section === 'threads') renderThreads(body, current);
  else renderCapture(body, current);
  root.append(heading, progress, views, body);
  follow({ runId: 'profile:' + info.handle.toLowerCase() }, generation).catch((error) => status(error.message, true));
}

async function loadProfile(handle) {
  if (selected !== handle.toLowerCase()) return;
  const turn = ++request;
  const detail = await send('GET_PROFILE', { handle });
  if (turn !== request) return;
  current = detail;
  renderDetail();
}

async function open(handle) {
  const turn = ++request;
  try {
    const result = await send('LIST_PROFILES');
    if (turn !== request) return;
    rows = result.profiles;
    const parsed = XA.profileModel.parseHandle(handle);
    const key = parsed?.toLowerCase();
    if (parsed && !rows.some((row) => row.handle.toLowerCase() === key)) {
      rows.unshift({ handle: parsed, runCount: 0, tracked: false });
    }
    const profile = rows.find((row) => row.handle.toLowerCase() === key) ||
      rows.find((row) => row.handle.toLowerCase() === selected) || rows[0];
    const next = profile?.handle.toLowerCase() || null;
    if (next !== selected) {
      section = 'capture';
      pendingProposal = null;
      aiPage = 1;
      browse = { query: '', kind: 'all', page: 0 };
      current = null;
      status('');
    }
    selected = next;
    renderList();
    renderDetail();
    if (profile) await loadProfile(profile.handle);
  } catch (error) { status(error.message, true); }
}

$('profile-track').addEventListener('submit', async (event) => {
  event.preventDefault();
  const input = $('profile-handle');
  const submit = event.currentTarget.querySelector('button[type="submit"]');
  submit.disabled = true;
  try {
    const response = await send('TRACK_PROFILE', { handle: input.value.trim(), tracked: true });
    input.value = '';
    const hash = '#profiles/' + response.handle;
    if (location.hash === hash) await open(response.handle);
    else location.hash = hash;
    status('@' + response.handle + ' added to tracked profiles.');
  } catch (error) { status(error.message, true); }
  finally { submit.disabled = false; }
});
$('profile-refresh').addEventListener('click', async () => {
  status('');
  await open(selected);
});
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && selected && section === 'capture' && !$('view-profiles').hidden) {
    loadProfile(selected).catch((error) => status(error.message, true));
  }
});

XA.profilesView = { open };
