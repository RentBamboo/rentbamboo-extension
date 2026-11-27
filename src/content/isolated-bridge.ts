/**
 * Isolated-world content script. Pure messaging bridge between the service
 * worker and the MAIN-world driver. It never touches the page's JS. The
 * isolated and MAIN worlds share the DOM, so we exchange jobs via
 * `window.postMessage` (which crosses the world boundary).
 *
 * When the service worker tells us a job is active for this tab (via
 * chrome.runtime), we forward the payload to the MAIN world and relay the
 * resulting report back.
 */
import type { FbJob, FillReport } from "../shared/types";

function post(msg: unknown) {
  window.postMessage(msg, "*");
}

// MAIN world -> us (report + publish outcome). Relays to the SW.
window.addEventListener("message", (ev) => {
  if (ev.source !== window) return;
  const msg = ev.data;
  if (msg && msg.type === "rb-fill-report") {
    const report = msg.report as FillReport;
    chrome.runtime.sendMessage({ type: "fill-report", report }).catch(() => {});
  }
  if (msg && msg.type === "rb-publish-outcome") {
    chrome.runtime.sendMessage({ type: "publish-outcome", outcome: msg.outcome }).catch(() => {});
  }
});

// SW -> us (job for this tab). Forward payload to the MAIN world.
chrome.runtime.onMessage.addListener((msg: unknown, _sender, sendResponse) => {
  const m = msg as { type?: string; job?: FbJob } | null;
  if (m && m.type === "start-job" && m.job) {
    post({ type: "rb-fill-job", payload: m.job.payload, jobId: m.job.listingId });
    sendResponse({ ok: true });
    return false;
  }
  if (m && m.type === "ping") {
    sendResponse({ ok: true });
    return false;
  }
  return undefined;
});
