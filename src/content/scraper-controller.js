(function () {
  'use strict';
  const XA = (globalThis.XArchive = globalThis.XArchive || {});
  XA.content = XA.content || {};
  const M = () => XA.messages.MSG;

  const TERMINAL_STATES = ['completed', 'limited', 'error'];

  class ScraperController {
    constructor() {
      this.run = null;
      this.settings = null;
      this.state = 'idle';
      this.stopReason = null;
      this.message = '';
      this.timer = null;
      this.restTimer = null;
      this.collected = new Map();
      this.pendingPosts = [];
      this.prevTail = null;
      this.activeSegmentStart = null;
      this.activeElapsedMs = 0;
      this.stallMs = 0;
      this.stallWindowStart = null;
      this.recoveryAttempts = 0;
      this.lastScrollHeight = 0;
      this.postsSinceRest = 0;
      this.nextRestAt = null;
      this.restUntil = null;
      this.snapshotCount = 0;
      this.persistedCount = 0;
      this.lastAdded = 0;
      this.pendingRun = null;
      this.overlay = null;
      this.countTick = 0;
      this.updateSeen = new Set();
      this.updateOverlap = new Set();
      this.profileHeader = null;
    }

    currentSource() {
      return XA.sourceDetector.detectSource({
        pathname: location.pathname,
        search: location.search
      });
    }

    sourceMatches() {
      if (!this.run) return false;
      const src = this.currentSource();
      return src.key === this.run.source.key;
    }

    now() { return Date.now(); }

    humanUnit() {
      return (Math.random() + Math.random() + Math.random()) / 3;
    }

    sampleRange(min, max) {
      const lo = Math.min(Number(min), Number(max));
      const hi = Math.max(Number(min), Number(max));
      if (!this.settings || !this.settings.randomize) return Math.round((lo + hi) / 2);
      return Math.round(lo + this.humanUnit() * (hi - lo));
    }

    randomPercent(percent) {
      return Math.random() * 100 < (percent || 0);
    }

    tickDelay() {
      const s = this.settings;
      const base = this.sampleRange(s.tickDelayMinMs, s.tickDelayMaxMs);
      if (s.randomize && this.randomPercent(s.readingPauseChancePercent)) {
        return base + this.sampleRange(s.readingPauseMinMs, s.readingPauseMaxMs);
      }
      return base;
    }

    scrollAmount(humanize = true) {
      const s = this.settings;
      let px = this.sampleRange(s.scrollMinPx, s.scrollMaxPx);
      if (humanize && s.randomize && Math.random() < 0.12) {
        px = Math.max(1, Math.round(px * (0.35 + Math.random() * 0.35)));
      }
      return px;
    }

    restDuration() {
      return this.sampleRange(this.settings.restMinMs, this.settings.restMaxMs);
    }

    restThreshold() {
      const s = this.settings;
      if (!s.randomize) return s.restEveryPosts;
      const spread = s.restEveryPosts * (s.restCountJitterPercent || 0) / 100;
      return Math.max(5, this.sampleRange(s.restEveryPosts - spread, s.restEveryPosts + spread));
    }

    sendToBackground(msg) {
      return new Promise((resolve, reject) => {
        try {
          chrome.runtime.sendMessage(msg, (resp) => {
            const err = chrome.runtime.lastError;
            if (err) reject(new Error(err.message));
            else resolve(resp);
          });
        } catch (e) { reject(e); }
      });
    }

    reportState() {
      const runtime = this.runtimeSnapshot();
      const runId = this.run?.id;
      this.sendToBackground({
        type: M().XAR_STATE,
        runId,
        state: this.state,
        stopReason: this.stopReason,
        runtime
      }).then((response) => {
        if (response?.jobId && this.overlay) {
          return XA.messages.watchExport({ jobId: response.jobId },
            (text) => this.showDownload(runId, text),
            () => this.run?.id === runId && !this.exporting);
        }
        if (response?.error) this.showDownload(runId, response.error);
      }).catch((error) => this.showDownload(runId, error.message));
      this.updateOverlay(runtime);
    }

    runtimeSnapshot() {
      return {
        state: this.state,
        stopReason: this.stopReason,
        posts: this.persistedCount,
        activeElapsedMs: this.elapsed(),
        restRemainingMs: this.state === 'resting' && this.restUntil
          ? Math.max(0, this.restUntil - this.now()) : null,
        stallMs: this.currentStallMs(),
        hidden: typeof document !== 'undefined' ? !!document.hidden : false,
        message: this.message,
        source: this.run ? this.run.source : this.currentSource(),
        ...(this.profileHeader ? { profileHeader: this.profileHeader } : {})
      };
    }

    elapsed() {
      let ms = this.activeElapsedMs;
      if (this.activeSegmentStart != null && this.state !== 'paused' && this.state !== 'idle') {
        ms += this.now() - this.activeSegmentStart;
      }
      return ms;
    }

    updateOverlay(runtime) {
      if (!this.settings || !this.settings.showOverlay) {
        if (this.overlay) this.overlay.remove();
        return;
      }
      if (!this.overlay) {
        this.overlay = new XA.content.Overlay({
          onPause: () => this.pause('manual'),
          onResume: () => this.resumeFromOverlay(),
          onStop: () => this.stop('manual'),
          onExport: () => this.exportNow()
        });
      }
      if (!this.overlay.visible) this.overlay.show();
      this.overlay.update(runtime || this.runtimeSnapshot());
    }

    resumeFromOverlay() {
      if (!this.run) return;
      this.sendToBackground({ type: M().RESUME_RUN, runId: this.run.id, tabId: null }).catch(() => {});
    }

    showDownload(id, text) {
      if (this.run?.id === id && this.overlay?.els.download) this.overlay.els.download.textContent = text;
    }

    async exportNow() {
      if (!this.run || this.exporting) return;
      const id = this.run.id;
      const show = (text) => this.showDownload(id, text);
      const formats = (this.settings && this.settings.exportFormats) || ['json', 'html'];
      this.exporting = true;
      show('Preparing download…');
      try {
        if (this.saving) await this.saving;
        const result = await this.sendToBackground({ type: M().EXPORT_RUN, runId: id, formats });
        if (!result?.ok) throw new Error(result?.error || 'Export did not start.');
        await XA.messages.watchExport({ jobId: result.jobId }, show, () => this.run?.id === id);
      } catch (error) {
        show(error.message + ' Open Archives to retry.');
      } finally {
        this.exporting = false;
      }
    }

    async start(run, settings) {
      this.clearTimers();
      if (this.run?.id !== run.id) {
        if (this.overlay?.els.download) this.overlay.els.download.textContent = '';
        this.collected.clear();
        this.pendingPosts = [];
        this.prevTail = null;
        this.postsSinceRest = 0;
        this.updateSeen.clear();
        this.updateOverlap.clear();
        this.profileHeader = run.runtime?.profileHeader || null;
      }
      this.run = run;
      this.settings = settings;
      if ((run.fromTop || run.profileUpdate) && !run.stats?.posts) {
        const page = document.scrollingElement || document.documentElement;
        if (page) page.scrollTop = 0;
        await XA.util.sleep(250);
      }
      this.state = 'running';
      this.stopReason = null;
      this.message = '';
      this.activeSegmentStart = this.now();
      this.activeElapsedMs = run.runtime && run.runtime.activeElapsedMs ? run.runtime.activeElapsedMs : 0;
      this.persistedCount = run.stats && run.stats.posts ? run.stats.posts : 0;
      this.snapshotCount = this.persistedCount;
      this.lastAdded = 0;
      this.nextRestAt = this.restThreshold();
      this.lastScrollHeight = this.scrollHeight();
      this.stallMs = 0;
      this.recoveryAttempts = 0;
      this.reportState();
      await this.tick();
      this.schedule();
    }

    schedule() {
      if (this.state !== 'running') return;
      if (this.timer) clearTimeout(this.timer);
      this.timer = setTimeout(() => {
        this.timer = null;
        if (this.state === 'running') {
          this.tick().finally(() => this.schedule());
        }
      }, this.tickDelay());
    }

    scrollHeight() {
      const el = document.scrollingElement || document.documentElement;
      return el ? el.scrollHeight : 0;
    }

    atTimelineEnd() {
      const page = document.scrollingElement || document.documentElement;
      const height = page?.clientHeight || window.innerHeight;
      const timeline = document.querySelector('[data-testid="primaryColumn"]') || document;
      const loading = Array.from(timeline.querySelectorAll('[role="progressbar"]'))
        .some((indicator) => !indicator.closest('article'));
      const empty = timeline.querySelector('[data-testid="emptyState"]');
      const emptyLabel = XA.util.textOf(empty) || '';
      const explicitlyEmpty = /no (?:posts|replies|reposts|results|media)|hasn.t (?:posted|reposted)|has not (?:posted|reposted)/i.test(emptyLabel);
      return !!page && height > 0 && page.scrollHeight - page.scrollTop - height < 64 &&
        !loading && (this.persistedCount > 0 || explicitlyEmpty);
    }

    reachedUpdateCheckpoint(posts) {
      const checkpoint = this.run.profileUpdate;
      if (!checkpoint) return false;
      const known = new Set(checkpoint.ids);
      for (const post of posts) {
        if (!post.id || this.updateSeen.has(post.id) || (!checkpoint.mediaGrid && !post.timestamp_iso) ||
            /pinned/i.test(post.social_context || '') ||
            !XA.profileModel.postIsBy(post, this.run.source.handle)) continue;
        this.updateSeen.add(post.id);
        if (known.has(post.id)) this.updateOverlap.add(post.id);
        else this.updateOverlap.clear();
      }
      const tail = [...posts].reverse().find((post) =>
        (checkpoint.mediaGrid || post.timestamp_iso) && !/pinned/i.test(post.social_context || '') &&
        XA.profileModel.postIsBy(post, this.run.source.handle));
      return this.updateOverlap.size >= checkpoint.minimum && known.has(tail?.id) &&
        (checkpoint.mediaGrid || tail.timestamp_iso <= checkpoint.cutoff);
    }

    doScroll(px, humanize = true) {
      const s = this.settings || {};
      const hidden = typeof document !== 'undefined' && document.hidden;
      let top = px;
      if (humanize && px > 0 && s.randomize && this.randomPercent(s.backtrackChancePercent)) {
        top = -Math.max(1, Math.round(px * (0.12 + Math.random() * 0.20)));
      }
      const behavior = (!hidden && s.smoothScroll !== false) ? 'smooth' : 'auto';
      const el = document.scrollingElement || document.documentElement;
      if (el && el.scrollBy) {
        try {
          el.scrollBy({ top, left: 0, behavior });
          return;
        } catch (_) { /* fall back to numeric scrollBy */ }
        el.scrollBy(0, top);
      } else if (typeof window !== 'undefined' && window.scrollBy) {
        window.scrollBy(0, top);
      }
    }

    async tick() {
      if (!this.run) return;
      if (this.state === 'resting') return;

      if (!this.sourceMatches()) {
        await this.pauseWithReason('source_changed', 'Page route changed — run paused');
        return;
      }

      const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
      const hidden = typeof document !== 'undefined' && !!document.hidden;
      if (offline || (hidden && !this.settings.continueWhenHidden)) {
        this.stallWindowStart = this.now();
        this.message = offline ? 'Offline — waiting' : 'Tab hidden — waiting (stall timer frozen)';
        this.reportState();
        return;
      }
      if (hidden) {
        this.stallMs = 0;
        this.stallWindowStart = null;
        this.recoveryAttempts = 0;
      }
      this.message = hidden ? 'Hidden-tab best effort — Chrome/X may throttle loading' : '';
      if (!hidden && this.errorSurfaceVisible()) {
        await this.pauseWithReason('access_blocked', 'X is showing an error or access limit. Capture paused.');
        return;
      }
      if (!hidden && this.run.source.type === 'profile' && !this.profileHeader) {
        this.profileHeader = XA.sourceDetector.readProfileHeader(document, this.run.source.handle);
      }

      const duration = this.settings.maxActiveDurationMs;
      if (duration && this.elapsed() >= duration) {
        await this.finish('limited', 'max_duration', 'Active time limit reached');
        return;
      }

      const extraction = await this.extractVisibleNow();
      if (this.state !== 'running') return;
      this.prevTail = extraction.tail || this.prevTail;

      const batch = this.absorbBatch(extraction.posts);
      this.lastAdded = 0;
      if (batch.length) {
        const ok = await this.flushBatch();
        if (!ok || this.state !== 'running') return;
      }

      if (this.reachedUpdateCheckpoint(extraction.posts)) {
        await this.finish('completed', 'known_overlap', 'Recent update reached previously captured posts');
        return;
      }

      if (this.reachedOldestDate()) {
        await this.finish('limited', 'oldest_date', 'Oldest date reached');
        return;
      }
      const maxPosts = this.settings.maxPosts;
      if (maxPosts && this.persistedCount >= maxPosts) {
        await this.finish('limited', 'max_posts', 'Post limit reached');
        return;
      }

      this.maybeSnapshot();

      const newCount = this.lastAdded;
      this.postsSinceRest += newCount;
      const height = this.scrollHeight();
      const progressed = newCount > 0 || height !== this.lastScrollHeight;
      this.lastScrollHeight = height;
      if (progressed) {
        this.stallMs = 0;
        this.stallWindowStart = null;
        this.recoveryAttempts = 0;
      }

      if (this.postsSinceRest >= (this.nextRestAt || this.settings.restEveryPosts)) {
        this.postsSinceRest = 0;
        this.nextRestAt = this.restThreshold();
        await this.enterRest();
        return;
      }

      if (!progressed && !hidden) {
        if (this.stallWindowStart == null) this.stallWindowStart = this.now();
        const stalled = this.currentStallMs();
        if (stalled >= this.settings.stallTimeoutMs) {
          if (this.recoveryAttempts < this.settings.stallRecoveryAttempts) {
            this.recoveryAttempts += 1;
            this.stallWindowStart = this.now();
            this.message = 'No new posts — recovery nudge ' + this.recoveryAttempts;
            this.reportState();
            this.doScroll(-Math.round(this.scrollAmount(false) / 2), false);
            this.doScroll(this.scrollAmount(false), false);
            return;
          }
          if (this.atTimelineEnd()) await this.finish('completed', 'completed', 'Bottom of visible timeline reached');
          else await this.finish('limited', 'stalled', 'The timeline stopped loading before an end could be verified');
          return;
        }
      }

      if (this.settings.autoScroll) this.doScroll(this.scrollAmount());
      this.reportState();
    }

    currentStallMs() {
      let ms = this.stallMs;
      if (this.stallWindowStart != null && this.state === 'running') {
        ms += this.now() - this.stallWindowStart;
      }
      return ms;
    }

    freezeStall() {
      if (this.stallWindowStart != null) {
        this.stallMs += this.now() - this.stallWindowStart;
        this.stallWindowStart = null;
      }
    }

    errorSurfaceVisible() {
      const timeline = document.querySelector('[data-testid="primaryColumn"]') || document;
      const notices = timeline.querySelectorAll('[data-testid="error-detail"], [data-testid="emptyState"], [role="alert"]');
      return Array.from(notices).some((notice) => {
        if (notice.closest('article')) return false;
        const text = XA.util.textOf(notice) || '';
        return /something went wrong|try again|rate limit|too many requests|sign in to (?:view|continue)|temporarily unavailable|posts are protected|account suspended|account doesn.t exist|you (?:are|.re) blocked|not authorized/i.test(text);
      });
    }

    absorbBatch(posts) {
      const batch = [];
      for (const p of posts) {
        if (!p || !p.id) continue;
        const old = this.collected.get(p.id);
        const merged = old ? XA.postModel.mergePosts(old, p) : p;
        if (!old || JSON.stringify(merged) !== JSON.stringify(old)) {
          this.collected.set(p.id, merged);
          batch.push(merged);
        }
      }
      this.pendingPosts.push(...batch);
      return batch;
    }

    async flushBatch() {
      if (this.saving && !await this.saving) return false;
      if (!this.pendingPosts.length) return true;
      this.saving = this.persistBatch();
      try { return await this.saving; }
      finally { this.saving = null; }
    }

    async persistBatch() {
      const posts = this.pendingPosts;
      this.pendingPosts = [];
      try {
        const resp = await this.sendToBackground({
          type: M().UPSERT_POSTS,
          runId: this.run.id,
          posts,
          runtime: this.runtimeSnapshot()
        });
        if (!resp || resp.ok === false) throw new Error((resp && resp.error) || 'upsert rejected');
        if (resp.count != null) this.persistedCount = resp.count;
        this.lastAdded = resp.added != null ? resp.added : 0;
        return true;
      } catch (e) {
        this.pendingPosts.unshift(...posts);
        this.state = 'error';
        this.stopReason = 'error';
        this.message = 'Could not persist posts: ' + e.message;
        this.clearTimers();
        this.reportState();
        return false;
      }
    }

    reachedOldestDate() {
      const oldest = this.settings.oldestDate;
      if (!oldest) return false;
      const cutoff = Date.parse(oldest + 'T00:00:00Z');
      for (const p of this.collected.values()) {
        if (p.timestamp_iso && Date.parse(p.timestamp_iso) < cutoff) return true;
      }
      return false;
    }

    maybeSnapshot() {
      const every = this.settings.snapshotEveryPosts;
      if (!every) return;
      const count = this.persistedCount;
      if (count - this.snapshotCount >= every) {
        this.snapshotCount = count;
        const formats = this.settings.exportFormats || ['json'];
        this.sendToBackground({
          type: M().EXPORT_RUN, runId: this.run.id, formats, media: false, snapshot: true
        }).catch(() => {});
      }
    }

    async enterRest() {
      this.state = 'resting';
      const dur = this.restDuration();
      this.restUntil = this.now() + dur;
      this.message = 'Resting — keeps X happy';
      this.reportState();
      if (this.restTimer) clearTimeout(this.restTimer);
      this.restTimer = setTimeout(() => {
        this.restTimer = null;
        if (this.state === 'resting') {
          this.restUntil = null;
          this.state = 'running';
          this.message = '';
          this.reportState();
          this.tick().finally(() => this.schedule());
        }
      }, dur);
    }

    clearTimers() {
      if (this.timer) { clearTimeout(this.timer); this.timer = null; }
      if (this.restTimer) { clearTimeout(this.restTimer); this.restTimer = null; }
    }

    async pause(reason) {
      if (!this.run || this.state === 'paused' || TERMINAL_STATES.includes(this.state)) return;
      this.freezeStall();
      await this.pauseWithReason(reason || 'manual');
    }

    async pauseWithReason(reason, message) {
      this.clearTimers();
      if (this.activeSegmentStart != null && this.state !== 'paused') {
        this.activeElapsedMs += this.now() - this.activeSegmentStart;
        this.activeSegmentStart = null;
      }
      this.state = 'paused';
      this.stopReason = reason === 'manual' ? null : reason;
      this.message = message || (reason === 'source_changed' ? 'Route changed — paused' : '');
      await this.flushBatch();
      this.reportState();
    }

    async resume() {
      if (!this.run || this.state !== 'paused') return;
      if (!this.sourceMatches()) {
        this.message = 'Cannot resume here — the page shows a different source';
        this.reportState();
        throw new Error(this.message);
      }
      this.state = 'running';
      this.stopReason = null;
      this.activeSegmentStart = this.now();
      this.stallWindowStart = null;
      this.message = '';
      this.reportState();
      await this.tick();
      this.schedule();
    }

    async extractVisibleNow() {
      if (this.settings && this.settings.autoExpandText) {
        const clicked = XA.extractor.expandTruncatedText(document);
        if (clicked > 0) await XA.util.sleep(300);
      }
      return XA.extractor.extractVisible(document, {
        author: this.run.source.handle,
        captureContext: 'timeline',
        sourceKey: this.run.source.key,
        sourceType: this.run.source.type,
        sourceTab: this.run.source.tab,
        autoExpandText: false,
        prevTail: this.prevTail
      });
    }

    async stop(reason) {
      if (!this.run || TERMINAL_STATES.includes(this.state)) return;
      this.state = 'stopping';
      this.stopReason = reason || 'manual';
      this.clearTimers();
      this.reportState();
      try {
        if (this.sourceMatches()) {
          const extraction = await this.extractVisibleNow();
          this.absorbBatch(extraction.posts);
        }
      } catch (_) { /* final extract is best effort */ }
      if (this.activeSegmentStart != null) {
        this.activeElapsedMs += this.now() - this.activeSegmentStart;
        this.activeSegmentStart = null;
      }
      await this.finishFlush('completed', this.stopReason, 'Stopped');
    }

    async finish(state, reason, message) {
      this.clearTimers();
      this.state = state;
      this.stopReason = reason;
      this.message = message || '';
      try {
        if (this.sourceMatches()) {
          const extraction = await this.extractVisibleNow();
          this.absorbBatch(extraction.posts);
        }
      } catch (_) { /* ignore */ }
      if (this.activeSegmentStart != null) {
        this.activeElapsedMs += this.now() - this.activeSegmentStart;
        this.activeSegmentStart = null;
      }
      await this.finishFlush(state, reason, message);
    }

    async finishFlush(state, reason, message) {
      this.state = state;
      this.stopReason = reason;
      this.message = message || '';
      this.freezeStall();
      await this.flushBatch();
      this.reportState();
      this.clearTimers();
    }
  }

  function boot() {
    if (typeof chrome === 'undefined' || !chrome.runtime || !chrome.runtime.onMessage) return null;
    const controller = new ScraperController();
    const documentToken = XA.util.uid('document');
    XA.content.controller = controller;

    chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
      if (!msg || !msg.type) return false;
      const m = M();
      if (msg.type === m.XAR_GET_CONTEXT) {
        sendResponse({
          ok: true,
          source: controller.currentSource(),
          controller: controller.runtimeSnapshot(),
          documentToken,
          runId: controller.run ? controller.run.id : null
        });
        return false;
      }
      if (msg.type === m.XAR_CONTROL) {
        const respond = (p) => Promise.resolve(p)
          .then(() => sendResponse({ ok: true }))
          .catch((e) => sendResponse({ ok: false, error: String(e && e.message || e) }));
        if (msg.action === 'start') { respond(controller.start(msg.run, msg.settings)); return true; }
        if (msg.action === 'pause') { respond(controller.pause('manual')); return true; }
        if (msg.action === 'resume') {
          respond(controller.run?.id === msg.run.id ? controller.resume() : controller.start(msg.run, msg.settings));
          return true;
        }
        if (msg.action === 'stop') { respond(controller.stop(msg.reason || 'manual')); return true; }
        return false;
      }
      return false;
    });

    controller.sendToBackground({
      type: M().XAR_CONTENT_READY,
      source: controller.currentSource(),
      url: location.href
    }).then((resp) => {
      if (resp && resp.resumeRun && resp.resumeSettings) {
        const s = resp.resumeSettings;
        if (s.autoResume !== false) {
          controller.start(resp.resumeRun, s).catch(() => {});
        }
      }
    }).catch(() => {});

    return controller;
  }

  if (typeof document !== 'undefined' && /(^|\.)(x|twitter)\.com$/.test(location.hostname || '')) {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', boot, { once: true });
    } else {
      boot();
    }
  }

  XA.content.ScraperController = ScraperController;
})();
