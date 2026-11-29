/**
 * Isolated-world content script for FB Marketplace pages. Two jobs:
 *
 *  1. A corner status popover the member watches while the driver works
 *     (also our debugging surface — it proves the chain is alive).
 *  2. The messaging bridge between the service worker and the MAIN-world
 *     driver. The MAIN world announces itself when ready ("rb-driver-ready");
 *     a job arriving before that is held and delivered on readiness — no
 *     lost-message races.
 */
import type { FbJob, FillReport } from "../shared/types";

function post(msg: unknown) {
  window.postMessage(msg, "*");
}

/* ── corner popover ─────────────────────────────────────────────── */

const style = document.createElement("style");
style.textContent = `
  #rb-status-popover {
    position: fixed; top: 64px; right: 16px; z-index: 2147483647;
    font-family: -apple-system, "Segoe UI", sans-serif;
    background: #fff; border: 1px solid #ddd; border-radius: 10px;
    box-shadow: 0 4px 16px rgba(0,0,0,.18);
    padding: 10px 14px; max-width: 280px; display: none;
  }
  #rb-status-popover .rb-title { font-weight: 600; font-size: 13px; margin-bottom: 4px; }
  #rb-status-popover .rb-body { font-size: 12px; color: #333; line-height: 1.35; }
  #rb-status-popover.rb-ready { border-color: #1877f2; box-shadow: 0 0 0 3px rgba(24,119,242,.25); }
  #rb-status-popover.rb-published { border-color: #1d9a4e; }
  #rb-status-popover.rb-blocked, #rb-status-popover.rb-error { border-color: #c33; }
`;
document.documentElement.appendChild(style);

const popover = document.createElement("div");
popover.id = "rb-status-popover";
popover.innerHTML = `
  <div class="rb-title">RentBamboo</div>
  <div class="rb-body">…</div>
`;
document.documentElement.appendChild(popover);

let showPopover = location.pathname.startsWith("/marketplace");
popover.querySelector(".rb-body")!.textContent =
  "Watching — click Post in the RentBamboo popup to fill a listing.";
popover.style.display = showPopover ? "block" : "none";

function setStatus(state: string, text: string) {
  popover.className = `rb-${state}`;
  popover.querySelector(".rb-body")!.textContent = text;
  popover.style.display = showPopover ? "block" : "none";
}

/* ── bridge ─────────────────────────────────────────────────────── */

let pendingJob: FbJob | null = null;
let driverReady = false;

function deliverJob() {
  if (pendingJob && driverReady) {
    post({
      type: "rb-fill-job",
      payload: pendingJob.payload,
      jobId: pendingJob.listingId,
    });
    pendingJob = null;
  }
}

window.addEventListener("message", (ev) => {
  if (ev.source !== window) return;
  const msg = ev.data;
  if (!msg) return;
  if (msg.type === "rb-driver-ready") {
    driverReady = true;
    deliverJob();
  } else if (msg.type === "rb-status") {
    setStatus(msg.state, msg.text);
  } else if (msg.type === "rb-fill-report") {
    const report = msg.report as FillReport;
    if (report.addressUnresolved) {
      setStatus("blocked", "Address wasn't resolved — enter it manually, then click Publish.");
    } else if (report.step2?.publishFound) {
      setStatus("ready", "Ready — review everything, then click Publish.");
    } else if (report.errors.length) {
      setStatus("error", report.errors.join(" · "));
    } else {
      setStatus("ready", "Fill complete. Review, then click Publish.");
    }
    chrome.runtime.sendMessage({ type: "fill-report", report }).catch(() => {});
  } else if (msg.type === "rb-publish-outcome") {
    setStatus("published", "Published ✓ — RentBamboo has been updated.");
    chrome.runtime.sendMessage({ type: "publish-outcome", outcome: msg.outcome }).catch(() => {});
  }
});

chrome.runtime.onMessage.addListener((msg: unknown, _sender, sendResponse) => {
  const m = msg as { type?: string; job?: FbJob } | null;
  if (m?.type === "start-job" && m.job) {
    showPopover = true;
    pendingJob = m.job;
    setStatus("filling", "Starting the fill…");
    deliverJob();
    // The driver may not have announced yet (startup race): ask it.
    if (!driverReady) post({ type: "rb-driver-ping" });
    sendResponse({ ok: true, delivered: driverReady });
    return false;
  }
  if (m?.type === "ping") {
    sendResponse({ ok: true });
    return false;
  }
  return undefined;
});
