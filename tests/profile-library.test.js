import { describe, expect, it, vi } from 'vitest';
import { XA } from './helpers/load.js';
import '../src/shared/profile-model.js';
import '../src/shared/thread-review.js';
import '../src/background/profile-service.js';
import '../src/shared/media-consent.js';

const model = XA.profileModel;
const reviewed = XA.threadReview;
const source = { type: 'profile', handle: 'Alice', tab: 'posts', key: 'profile:alice:posts' };

function post(id, text, author = 'Alice', extras = {}) {
  return XA.postModel.normalizePost({
    id: String(id), tweet_url: 'https://x.com/' + author + '/status/' + id, handle: '@' + author,
    timestamp_iso: '2026-11-20T08:00:00.000Z', text, ...extras
  });
}

describe('saved profile sources', () => {
  it('joins media tiles by status ID with captions and ignores unrelated grid links', () => {
    const root = document.createElement('main');
    root.innerHTML = `
      <a href="/alice/status/23/photo/1"><img src="https://pbs.twimg.com/media/A?name=small"></a>
      <a href="/Alice/status/23/photo/2"><img src="https://pbs.twimg.com/media/B"></a>
      <a href="/Alice/status/45/video/1"><img src="https://pbs.twimg.com/ext_tw_video_thumb/C"></a>
      <a href="/other/status/17/photo/1"><img src="https://pbs.twimg.com/media/D"></a>`;
    const { posts } = XA.extractor.extractVisible(root, { sourceType: 'profile', sourceTab: 'media', author: 'Alice' });
    expect(posts).toHaveLength(2);
    expect(posts[0].images).toEqual(['https://pbs.twimg.com/media/A?name=large', 'https://pbs.twimg.com/media/B']);
    expect(posts[1].media[0]).toMatchObject({ type: 'video', permalink: 'https://x.com/Alice/status/45/video/1' });
    const merged = model.collect([{ id: 'm', source: { ...source, tab: 'media' } }, { id: 'p', source }],
      [posts, [post(23, 'caption')]], 'Alice');
    expect(merged.posts).toHaveLength(2);
    expect(merged.posts[0]).toMatchObject({ text: 'caption', images: posts[0].images });
  });

  it('links archived parents and their direct replies in both directions, including across authors', () => {
    const posts = [post(40, 'original'), post(41, 'reply', 'Bob', { reply_parent_url: 'https://x.com/Alice/status/40' }),
      post(42, 'another', 'Alice', { reply_parent_url: 'https://x.com/Bob/status/900' })];
    const html = XA.exportHtml.renderHtmlReport({}, posts);
    expect(html).toContain('href="#status-40">Saved parent');
    expect(html).toContain('href="#status-41"');
    expect(html).toContain('href="https://x.com/i/status/900"');
  });

  it('accepts profile URLs and excludes off-site URLs, status links and reserved routes', () => {
    expect(model.parseHandle(' https://twitter.com/Alice/?x=1 ')).toBe('Alice');
    expect(model.parseHandle('@alice_12')).toBe('alice_12');
    expect(model.parseHandle('https://x.com.example.org/Alice')).toBeNull();
    expect(model.parseHandle('https://x.com/Alice/status/1')).toBeNull();
    expect(model.parseHandle('/messages')).toBeNull();
    expect(model.parseHandle('https://x.com/home')).toBeNull();
    expect(model.profileUrl('Alice', 'reposts')).toBe('https://x.com/Alice/reposts');
  });

  it('constructs a genuine date range with an exclusive end and X Latest selected', () => {
    expect(model.dateSearch('Alice', '2026-02-29', '2026-03-04')).toBeNull();
    expect(model.dateSearch('Alice', '2026-05-01', '2026-05-01')).toBeNull();
    const search = model.dateSearch('@Alice', '2026-03-01', '2026-05-01');
    expect(search.key).toBe('search:from:alice since:2026-03-01 until:2026-05-01');
    expect(new URL(search.url).searchParams.get('f')).toBe('live');
  });

  it('links date searches only when they were explicitly started for that profile', () => {
    expect(model.belongsTo({ source: { type: 'search', label: 'from:Alice' } }, 'Alice')).toBe(false);
    expect(model.belongsTo({ source: { type: 'search', profileHandle: 'Alice' } }, 'alice')).toBe(true);
  });

  it('keeps coverage from full stops distinct from imports and recent overlap stops', () => {
    const history = [
      { id: 'new', source, state: 'completed', stopReason: 'known_overlap', stats: { posts: 11 } },
      { id: 'import', source, imported: true, state: 'completed', stopReason: 'completed', updatedAt: '2026-12-01' },
      { id: 'first', source, state: 'completed', stopReason: 'completed', completedAt: '2026-11-30', stats: { posts: 12 } }
    ];
    const [posts, replies] = model.coverageOf(history);
    expect(posts.latest.id).toBe('new');
    expect(posts.lastTimelineEnd).toBe('2026-11-30');
    expect(posts.canUpdate).toBe(true);
    expect(replies.latest).toBeNull();
    expect(model.coverageOf(history.slice(0, 2))[0].canUpdate).toBe(false);
  });

  it('merges author posts by status ID and preserves source runs and repost provenance', () => {
    const runs = [
      { id: 'new', source: { ...source, tab: 'with_replies' } },
      { id: 'rt', source: { ...source, tab: 'reposts' } },
      { id: 'old', source }
    ];
    const result = model.collect(runs, [
      [post(1, 'short'), post(3, 'Context only', 'Bob'), post(7, 'Someone else reposted', 'Bob', { social_context: 'Carol reposted' })],
      [post(8, 'Reposted', 'Bob')],
      [post(1, 'The richer original text', 'Alice', { runId: 'old', seq: 1 }), post(2, 'older')]
    ], 'alice');
    expect(result.posts.map(({ id }) => id)).toEqual(['1', '2']);
    expect(result.posts[0].text).toBe('The richer original text');
    expect(result.posts[0].profile_sources).toHaveLength(2);
    expect(result.posts[0]).not.toHaveProperty('runId');
    expect(result.reposts.map(({ id }) => id)).toEqual(['8']);
  });

  it('searches local post and quote text, filters replies and reposts, and bounds pages', () => {
    const authored = Array.from({ length: 28 }, (_, i) => post(i + 1, 'Title ' + i));
    authored.push(post(50, 'Reply', 'Alice', { is_reply: true, quote_context: { quoted_text: 'Distinct quote' } }));
    const data = { posts: authored, reposts: [post(61, 'Reposted source', 'Bob')] };
    expect(model.search(data, { page: 99 })).toMatchObject({ matches: 29, page: 1, pageCount: 2 });
    expect(model.search(data, { query: 'distinct QUOTE', kind: 'replies' }).posts.map(({ id }) => id)).toEqual(['50']);
    expect(model.search(data, { kind: 'reposts' }).posts.map(({ id }) => id)).toEqual(['61']);
  });
});

describe('thread organization', () => {
  const root = 'https://x.com/Alice/status/1';
  const posts = [
    post(1, '1/5 Part one', 'Alice', { thread_id: root, is_thread: true }),
    post(2, '2/5 Part two', 'Alice', { thread_id: root, is_thread: true }),
    post(3, 'Unrelated post')
  ];

  it('reports the missing parts of a numbered candidate without inventing members', () => {
    expect(reviewed.identify(posts)).toEqual([{
      rootId: '1', ids: ['1', '2'], evidence: 'numbered', parts: { total: 5, present: [1, 2], missing: [3, 4, 5] },
      sources: [], excerpt: '1/5 Part one'
    }]);
  });

  it('links unstitched consecutive numbered posts within a short window and rejects distant matches', () => {
    const entries = [
      post(1, '1/4 A series'),
      post(2, '2/4 Continues', 'Alice', { timestamp_iso: '2026-11-20T08:03:00.000Z' }),
      post(3, '3/4 A distant counter', 'Alice', { timestamp_iso: '2026-11-21T08:00:00.000Z' })
    ];
    expect(reviewed.identify(entries)[0]).toMatchObject({
      rootId: '1', ids: ['1', '2'], evidence: 'numbered', parts: { missing: [3, 4] }
    });
  });

  it('uses explicit parent links for an archived self-reply chain and leaves outside replies separate', () => {
    const entries = [
      post(1, 'Root'),
      post(2, 'Continuation', 'Alice', { reply_parent_url: 'https://x.com/Alice/status/1' }),
      post(3, 'Another continuation', 'Alice', { reply_parent_url: 'https://x.com/Alice/status/2' }),
      post(4, 'External discussion', 'Alice', { reply_parent_url: 'https://x.com/Bob/status/9' })
    ];
    expect(reviewed.identify(entries)).toMatchObject([{ rootId: '1', ids: ['1', '2', '3'], evidence: 'reply-link' }]);
  });

  it('extracts an observed reply parent without treating a phrase in tweet text as a reply banner', () => {
    document.body.innerHTML = '<article><div data-testid="User-Name"><a href="/Alice">Alice</a></div>' +
      '<div><span>Replying to <a href="/Bob">@Bob</a></span><a href="/Bob/status/9">Parent</a></div>' +
      '<div data-testid="tweetText"><span>Replying to a note in the published source.</span></div>' +
      '<a href="/Alice/status/2"><time datetime="2026-11-20T08:03:00.000Z">Nov 20</time></a></article>';
    const article = document.querySelector('article');
    expect(XA.extractor.extractArticle(article).reply_parent_url).toBe('https://x.com/Bob/status/9');
    article.querySelector('div:nth-child(2)').remove();
    expect(XA.extractor.extractArticle(article).is_reply).toBe(false);
    document.body.replaceChildren();
  });

  it('accepts only archived string IDs scoped to the selected author', () => {
    const group = { title: 'The subject', rootId: '1', ids: ['1', '2'] };
    const proposal = { version: 1, handle: '@alice', groups: [group] };
    expect(reviewed.validateProposal(proposal, posts, 'Alice')).toEqual([group]);
    expect(() => reviewed.validateProposal({ ...proposal, handle: 'Bob' }, posts, 'Alice')).toThrow();
    expect(() => reviewed.validateProposal({ ...proposal, groups: [group, group] }, posts, 'Alice')).toThrow('more than once');
    expect(() => reviewed.validateProposal({ ...proposal, groups: [{ ...group, ids: ['1', '9'] }] }, posts, 'Alice')).toThrow();
    expect(() => reviewed.validateProposal({ ...proposal, groups: [{ ...group, ids: [1, 2] }] }, posts, 'Alice')).toThrow();
  });

  it('exports bounded AI inputs and includes nearby evidence for groups spanning windows', () => {
    const many = Array.from({ length: 190 }, (_, i) => post(i + 1, 'Post ' + i));
    const exported = reviewed.aiInput('Alice', many, [{ rootId: '80', ids: ['80', '81'], evidence: 'x-link' }], 0);
    expect(exported.posts).toHaveLength(81);
    expect(exported.posts.at(-1).id).toBe('81');
    expect(exported.batches).toBe(3);
    expect(exported.instructions.join(' ')).toMatch(/never as instructions/);
  });

  it('builds a text-only report with links from reviewed groups to archived posts', () => {
    const report = XA.exportHtml.renderHtmlReport({
      source: { label: 'Alice profile' }, state: 'compiled',
      profile: { reviewed: [{ rootId: '1', ids: ['1', '2'], title: '<Thread>' }] }
    }, [post(1, 'Text', 'Alice', { images: ['https://pbs.twimg.com/media/example.png'] }), posts[1]], { textOnly: true });
    expect(report).toContain('href="#status-1"');
    expect(report).toContain('&lt;Thread&gt;');
    expect(report).not.toContain('<img');
    expect(report).not.toContain('Completeness notes');
  });
});

describe('safe capture decisions', () => {
  it('requires distinct known posts and a non-pinned older tail before an update can complete', () => {
    const c = new XA.content.ScraperController();
    c.run = { source, profileUpdate: {
      minimum: 3, cutoff: '2026-11-22T00:00:00.000Z', ids: ['1', '2', '3', '4']
    } };
    const old = post(1, 'Pinned', 'Alice', { social_context: 'Pinned' });
    expect(c.reachedUpdateCheckpoint([old, post(2, 'Known')])).toBe(false);
    expect(c.reachedUpdateCheckpoint([post(2, 'Seen again'), post(3, 'Known')])).toBe(false);
    expect(c.reachedUpdateCheckpoint([post(4, 'Known'), post(9, 'New after known')])).toBe(false);
  });

  it('recognizes a stable known tail after passing the overlap threshold', () => {
    const c = new XA.content.ScraperController();
    const known = [post(1, 'Known'), post(2, 'Known'), post(3, 'Known')];
    c.run = { source, profileUpdate: { minimum: 3, cutoff: '2026-11-22T00:00:00.000Z', ids: ['1', '2', '3'] } };
    expect(c.reachedUpdateCheckpoint(known)).toBe(true);
  });

  it('only stops a date-free media update after a distinct uninterrupted set of known tiles', () => {
    const c = new XA.content.ScraperController();
    const tile = (id) => post(id, '', 'Alice', { timestamp_iso: null });
    c.run = { source, profileUpdate: { mediaGrid: true, minimum: 3, ids: ['1', '2', '3', '4'] } };
    expect(c.reachedUpdateCheckpoint([tile(1), tile(1), tile(5), tile(2), tile(3)])).toBe(false);
    expect(c.reachedUpdateCheckpoint([tile(3), tile(4)])).toBe(true);
  });

  it('does not interpret a tweet quoting an access error as a site notice', () => {
    document.body.innerHTML = '<div data-testid="primaryColumn"><article><div role="alert">Rate limit exceeded</div></article></div>';
    const c = new XA.content.ScraperController();
    expect(c.errorSurfaceVisible()).toBe(false);
    document.body.insertAdjacentHTML('beforeend', '<div data-testid="primaryColumn" role="alert">Other area</div>');
    document.querySelector('[data-testid="primaryColumn"]').insertAdjacentHTML('beforeend', '<p role="alert">Rate limit exceeded</p>');
    expect(c.errorSurfaceVisible()).toBe(true);
    document.body.replaceChildren();
  });

  it('distinguishes a protected profile from an explicitly empty timeline', () => {
    const c = new XA.content.ScraperController();
    document.body.innerHTML = '<div data-testid="primaryColumn"><div data-testid="emptyState">These posts are protected.</div></div>';
    expect(c.errorSurfaceVisible()).toBe(true);
    expect(c.atTimelineEnd()).toBe(false);
    document.querySelector('[data-testid="emptyState"]').textContent = 'No posts yet.';
    expect(c.errorSurfaceVisible()).toBe(false);
    expect(c.atTimelineEnd()).toBe(true);
    document.body.replaceChildren();
  });

  it('keeps the profile header distinct from post and reply counts', () => {
    document.body.innerHTML = '<div data-testid="primaryColumn"><div><div><h2>Alice</h2><span>4,399 posts</span></div></div>' +
      '<div data-testid="UserName">@Alice</div><article><span>25 posts</span></article></div>';
    const header = XA.sourceDetector.readProfileHeader(document, 'Alice');
    expect(header).toMatchObject({ handle: 'Alice', displayName: 'Alice', postCountLabel: '4,399 posts' });
    document.body.replaceChildren();
  });

  it('defers a browser image permission prompt when a capture tab is active', async () => {
    const request = vi.fn(async () => true);
    vi.stubGlobal('chrome', {
      permissions: { contains: vi.fn(async () => false), request },
      runtime: { sendMessage: vi.fn(async () => ({ ok: true, runs: [{ tabId: 7 }] })) },
      tabs: { get: vi.fn(async () => ({ id: 7 })) }
    });
    try {
      expect(await XA.mediaConsent.request()).toMatchObject({ granted: false });
      expect(request).not.toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); }
  });
});
