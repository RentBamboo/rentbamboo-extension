/**
 * RB-origin bridge content script. Injected on RentBamboo pages (localhost
 * dev + production). The service worker routes ALL RB API calls through
 * this script: a same-origin fetch from the page context always carries the
 * member's Clerk `__session` cookie (SameSite rules never apply), which an
 * extension-origin fetch cannot guarantee.
 */
chrome.runtime.onMessage.addListener((msg: unknown, _sender, sendResponse) => {
  const m = msg as { type?: string; url?: string; init?: RequestInit } | null;
  if (m?.type === "ping") {
    sendResponse({ ok: true, type: "rb-bridge" });
    return false;
  }
  if (m?.type === "rb-fetch" && m.url) {
    fetch(m.url, {
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      ...(m.init ?? {}),
    })
      .then(async (res) => {
        const body = res.status === 204 ? null : await res.json().catch(() => null);
        sendResponse({ ok: res.ok, status: res.status, body });
      })
      .catch((e) => sendResponse({ ok: false, status: 0, body: null, error: String(e) }));
    return true; // async response
  }
  return undefined;
});
