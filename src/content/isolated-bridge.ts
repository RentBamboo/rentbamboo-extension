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
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    -webkit-font-smoothing: antialiased;
    background: #fbfaf6; color: #1c1c1a;
    border-left: 4px solid #6b9e5a;
    border-radius: 12px;
    box-shadow: 0 6px 20px rgba(4,60,44,.14);
    padding: 12px 14px; max-width: 240px;
    display: none;
    animation: rb-pop-in 260ms ease-out;
  }
  @keyframes rb-pop-in {
    from { opacity: 0; transform: translateY(4px); }
    to { opacity: 1; transform: none; }
  }
  #rb-status-popover .rb-title {
    font-style: italic; font-weight: 600; font-size: 12.5px; margin: 0 0 3px;
  }
  #rb-status-popover .rb-body {
    font-size: 12px; color: #6a675c; line-height: 1.4;
  }
  #rb-status-popover .rb-prog {
    height: 3px; border-radius: 2px; background: #e9e5d8;
    margin-top: 8px; overflow: hidden; display: none;
  }
  #rb-status-popover .rb-prog i {
    display: block; height: 100%; width: 0%;
    background: #6b9e5a; border-radius: 2px;
    transition: width 300ms ease-out;
  }
  #rb-status-popover.rb-filling .rb-prog { display: block; }
  #rb-status-popover.rb-filling .rb-prog i { width: 55%; }
  #rb-status-popover.rb-ready { border-left-color: #6b9e5a; }
  #rb-status-popover.rb-ready .rb-prog { display: block; }
  #rb-status-popover.rb-ready .rb-prog i { width: 85%; }
  #rb-status-popover.rb-published .rb-prog { display: block; }
  #rb-status-popover.rb-published .rb-prog i { width: 100%; }
  #rb-status-popover.rb-blocked, #rb-status-popover.rb-error { border-left-color: #b3261e; }
  #rb-status-popover.rb-warn { border-left-color: #b45309; }
  @media (prefers-reduced-motion: reduce) {
    #rb-status-popover { animation: none; }
    #rb-status-popover .rb-prog i { transition: none; }
  }
`;
document.documentElement.appendChild(style);

const popover = document.createElement("div");
popover.id = "rb-status-popover";
popover.innerHTML = `
  <div class="rb-title">RentBamboo</div>
  <div class="rb-body">…</div>
  <div class="rb-prog"><i></i></div>
`;
document.documentElement.appendChild(popover);

let showPopover = location.pathname.startsWith("/marketplace");
popover.querySelector(".rb-body")!.textContent =
  "Ready when you are — click Post in the RentBamboo popup to fill a listing.";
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
      autoPublish: pendingJob.autoPublish,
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
    // Forward to the SW (error reporting + logging) and only trust the
    // status above if the SW actually received it.
    chrome.runtime
      .sendMessage({ type: "fill-report", report })
      .then((res: { ok?: boolean } | undefined) => {
        if (res && res.ok) return;
        setStatus("error", "RentBamboo couldn't record the fill result.");
      })
      .catch(() => {});
    chrome.runtime
      .sendMessage({
        type: "rb-log",
        level: report.errors.length ? "warn" : "info",
        event: "fill-report",
        attrs: {
          steps: report.steps,
          errors: report.errors,
          addressUnresolved: report.addressUnresolved,
        },
      })
      .catch(() => {});
  } else if (msg.type === "rb-publish-outcome") {
    const outcome = msg.outcome as { outcome?: string } | undefined;
    const isPublished = outcome?.outcome === "published";
    // Only claim success once the SW confirms RB recorded the outcome; on
    // failure RB's retry queue still owns the row and the popover must say so.
    chrome.runtime
      .sendMessage({ type: "publish-outcome", outcome: msg.outcome })
      .then((res: { ok?: boolean } | undefined) => {
        if (!res || !res.ok) {
          setStatus(
            "error",
            isPublished
              ? "Published, but RentBamboo couldn't be updated — it will retry."
              : "RentBamboo couldn't be updated — it will retry.",
          );
          return;
        }
        if (isPublished) {
          setStatus("published", "Published ✓ — RentBamboo has been updated.");
        } else {
          setStatus("warn", "RentBamboo has been notified — the listing will be offered again.");
        }
      })
      .catch(() => {
        setStatus(
          "error",
          isPublished
            ? "Published, but RentBamboo couldn't be updated — it will retry."
            : "RentBamboo couldn't be updated — it will retry.",
        );
      });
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
