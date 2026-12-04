(function () {
  'use strict';
  const XA = (globalThis.XArchive = globalThis.XArchive || {});
  const permission = { origins: ['https://pbs.twimg.com/*'] };

  async function request() {
    try {
      if (await chrome.permissions.contains(permission)) return { granted: true };
      const state = await chrome.runtime.sendMessage({
        type: XA.messages.MSG.LIST_RUNS,
        filters: { states: XA.messages.ACTIVE_STATES }
      });
      const activeTabs = await Promise.all((state?.runs || []).map((run) =>
        run.tabId == null ? null : chrome.tabs.get(run.tabId).catch(() => null)));
      if (!state?.ok || activeTabs.some(Boolean)) {
        return { granted: false, error: 'Pause or finish active captures before requesting image access.' };
      }
      const granted = await chrome.permissions.request(permission);
      return granted ? { granted } : { granted, error: 'X image access was declined.' };
    } catch (error) {
      return { granted: false, error: error.message || 'Image permission is unavailable.' };
    }
  }

  XA.mediaConsent = { request };
})();
