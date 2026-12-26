/**
 * Isolated-world content script for FB Marketplace pages. Two jobs:
 *
 *  1. A corner status notification the member watches while the driver works
 *     (also our debugging surface — it proves the chain is alive). It stays
 *     out of the way: idle and routine progress collapse to a small
 *     state-colored dot a few seconds after the last update (hover or click
 *     expands it again), while states the member should read — ready,
 *     error, blocked, published — expand on their own. The member can
 *     dismiss it with the ×; the dismissal lasts until the next fill job
 *     starts, and after that only error / blocked / published interrupt it.
 *     A "Show notifications" preference (popup toggle, default on) turns off
 *     the routine / ready toasts entirely while still surfacing those same
 *     critical alerts.
 *  2. The messaging bridge between the service worker and the MAIN-world
 *     driver. The MAIN world announces itself when ready ("rb-driver-ready");
 *     a job arriving before that is held and delivered on readiness — no
 *     lost-message races.
 */
import type { FbJob, FillReport } from "../shared/types";

function post(msg: unknown) {
  window.postMessage(msg, "*");
}

/* ── corner status notification ─────────────────────────────────── */

/** States that auto-expand the notification (the member should read these). */
const EXPAND = new Set(["ready", "error", "blocked", "published"]);
/**
 * States that re-show even after the member dismissed the notification —
 * they carry information the member must act on, unlike routine progress.
 */
const INTERRUPT = new Set(["error", "blocked", "published"]);
/** Quiet period before collapsing; routine states get out of the way fast. */
const COLLAPSE_MS = 4000;
const COLLAPSE_IMPORTANT_MS = 8000;
const IDLE_TEXT =
  "Ready when you are — click Post in the RentBamboo popup to fill a listing.";
/** Storage key for the member's "show Facebook status notifications" preference. */
const SETTING_KEY = "showStatusNotifications";

const style = document.createElement("style");
style.textContent = `
  #rb-status-popover {
    position: fixed; top: 64px; right: 16px; z-index: 2147483647;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    -webkit-font-smoothing: antialiased;
    background: #fbfaf6; color: #1c1c1a;
    border-left: 4px solid var(--rb-accent, #6b9e5a);
    border-radius: 12px;
    box-shadow: 0 6px 20px rgba(4,60,44,.14);
    padding: 12px 14px; max-width: 240px;
    display: none;
    --rb-accent: #6b9e5a;
  }
  #rb-status-popover:not(.rb-collapsed) { animation: rb-pop-in 220ms ease-out; }
  @keyframes rb-pop-in {
    from { opacity: 0; transform: translateY(4px); }
    to { opacity: 1; transform: none; }
  }
  #rb-status-popover.rb-filling,
  #rb-status-popover.rb-ready,
  #rb-status-popover.rb-published { --rb-accent: #6b9e5a; }
  #rb-status-popover.rb-blocked,
  #rb-status-popover.rb-error { --rb-accent: #b3261e; }
  #rb-status-popover.rb-warn { --rb-accent: #b45309; }
  #rb-status-popover .rb-title {
    font-style: italic; font-weight: 600; font-size: 12.5px;
    margin: 0 22px 3px 0; /* keep clear of the × button */
  }
  #rb-status-popover .rb-body {
    font-size: 12px; color: #6a675c; line-height: 1.4;
  }
  #rb-status-popover .rb-close {
    position: absolute; top: 8px; right: 8px;
    width: 18px; height: 18px; padding: 0;
    border: 0; border-radius: 5px; background: transparent;
    color: #8a867a; font-size: 14px; line-height: 18px;
    text-align: center; cursor: pointer;
  }
  #rb-status-popover .rb-close:hover { background: #ece8db; color: #1c1c1a; }
  #rb-status-popover .rb-prog {
    height: 3px; border-radius: 2px; background: #e9e5d8;
    margin-top: 8px; overflow: hidden; display: none;
  }
  #rb-status-popover .rb-prog i {
    display: block; height: 100%; width: 0%;
    background: var(--rb-accent); border-radius: 2px;
    transition: width 300ms ease-out;
  }
  #rb-status-popover.rb-filling .rb-prog { display: block; }
  #rb-status-popover.rb-filling .rb-prog i { width: 55%; }
  #rb-status-popover.rb-ready .rb-prog { display: block; }
  #rb-status-popover.rb-ready .rb-prog i { width: 85%; }
  #rb-status-popover.rb-published .rb-prog { display: block; }
  #rb-status-popover.rb-published .rb-prog i { width: 100%; }
  /*
   * Collapsed = a 12px state-colored dot; the content is display:none so a
   * collapsed notification truly takes no more room than the dot itself.
   */
  #rb-status-popover.rb-collapsed {
    width: 12px; height: 12px; padding: 0; border: 0; border-radius: 50%;
    background: var(--rb-accent);
    box-shadow: 0 2px 8px rgba(4,60,44,.2);
    cursor: pointer;
  }
  #rb-status-popover.rb-collapsed .rb-title,
  #rb-status-popover.rb-collapsed .rb-body,
  #rb-status-popover.rb-collapsed .rb-close,
  #rb-status-popover.rb-collapsed .rb-prog { display: none; }
  #rb-status-popover:focus-visible { outline: 2px solid var(--rb-accent); outline-offset: 2px; }
  @media (prefers-reduced-motion: reduce) {
    #rb-status-popover,
    #rb-status-popover:not(.rb-collapsed) { animation: none; }
    #rb-status-popover .rb-prog i { transition: none; }
  }
`;
document.documentElement.appendChild(style);

const popover = document.createElement("div");
popover.id = "rb-status-popover";
popover.setAttribute("role", "status");
popover.setAttribute("tabindex", "0");
const titleEl = document.createElement("div");
titleEl.className = "rb-title";
titleEl.textContent = "RentBamboo";
const closeBtn = document.createElement("button");
closeBtn.type = "button";
closeBtn.className = "rb-close";
closeBtn.setAttribute("aria-label", "Hide RentBamboo status");
closeBtn.title = "Hide";
closeBtn.textContent = "✕";
const bodyEl = document.createElement("div");
bodyEl.className = "rb-body";
const progEl = document.createElement("div");
progEl.className = "rb-prog";
progEl.appendChild(document.createElement("i"));
popover.appendChild(titleEl);
popover.appendChild(closeBtn);
popover.appendChild(bodyEl);
popover.appendChild(progEl);
document.documentElement.appendChild(popover);

let showPopover = location.pathname.startsWith("/marketplace");
/** Set by the × button; reset when a new fill job starts. Page-scoped only. */
let dismissed = false;
/**
 * The member's "show Facebook status notifications" preference. When off,
 * routine progress / ready toasts are suppressed, but critical alerts
 * (error, blocked, published) still show so nothing is missed. Read from
 * storage at load and kept live via storage.onChanged.
 */
let statusNotificationsOn = true;
/** Once the notification has opened for this job, routine updates don't re-open it. */
let everExpanded = false;
/** Hover/focus holds the notification open (the collapse timer is paused). */
let hovered = false;
let currentState = "idle";
let collapseTimer: ReturnType<typeof setTimeout> | undefined;

// Idle starts as a green dot — the member can hover it for the hint above.
bodyEl.textContent = IDLE_TEXT;
popover.classList.add("rb-idle");
popover.classList.add("rb-collapsed");
popover.style.display = showPopover ? "block" : "none";
// The member may have turned status notifications off; read the preference
// and hide the idle dot (and future routine toasts) if so.
readNotificationSetting();

function setStateClass(state: string) {
  for (const c of [
    "rb-idle",
    "rb-filling",
    "rb-ready",
    "rb-published",
    "rb-blocked",
    "rb-error",
    "rb-warn",
  ]) {
    popover.classList.remove(c);
  }
  popover.classList.add(`rb-${state}`);
}

function expand() {
  popover.classList.remove("rb-collapsed");
  scheduleCollapse();
}

function collapse() {
  popover.classList.add("rb-collapsed");
}

function scheduleCollapse() {
  if (collapseTimer) clearTimeout(collapseTimer);
  // Dismissed notifications never decay to the dot: an interrupt re-shows
  // them and they stay put until the member dismisses them again.
  if (dismissed || hovered) return;
  const ms = EXPAND.has(currentState) ? COLLAPSE_IMPORTANT_MS : COLLAPSE_MS;
  collapseTimer = setTimeout(collapse, ms);
}

function dismiss() {
  dismissed = true;
  hovered = false;
  if (collapseTimer) clearTimeout(collapseTimer);
  popover.style.display = "none";
}

/**
 * Whether the popover should be visible right now. Notifications are off
 * only suppresses routine states — a critical alert (error / blocked /
 * published) always shows, exactly like a dismissal does.
 */
function shouldDisplay(): boolean {
  if (!showPopover) return false;
  if (dismissed && !INTERRUPT.has(currentState)) return false;
  if (!statusNotificationsOn && !INTERRUPT.has(currentState)) return false;
  return true;
}

/** Re-apply visibility after the setting loads or changes (no expand/collapse
 * change — that is driven by setStatus / user events). */
function syncVisibility(): void {
  if (!shouldDisplay()) {
    popover.style.display = "none";
  } else if (popover.style.display === "none") {
    // Restore whatever state it had (e.g. re-enabling re-shows the idle dot).
    popover.style.display = "block";
  }
}

/** Read the notification preference from storage (defaults to on). */
function readNotificationSetting(): void {
  try {
    chrome.storage.local
      .get(SETTING_KEY)
      .then((r) => {
        statusNotificationsOn = r?.[SETTING_KEY] !== false;
        syncVisibility();
      })
      .catch(() => {});
  } catch {
    // storage is unavailable in some contexts; default to showing.
  }
}

/**
 * Apply a driver status update. If already open, routine updates just
 * refresh the text and let the timer run; if collapsed, routine updates
 * stay collapsed (except the very first update of a job, which opens the
 * notification so the member learns what the dot means). EXPAND states
 * always open it, and after a dismissal only INTERRUPT states come back.
 */
function setStatus(state: string, text: string) {
  setStateClass(state);
  bodyEl.textContent = text;
  currentState = state;
  if (!shouldDisplay()) {
    popover.style.display = "none";
    return;
  }
  popover.style.display = "block";
  if (EXPAND.has(state) || !popover.classList.contains("rb-collapsed") || !everExpanded) {
    everExpanded = true;
    expand();
  } else {
    collapse();
  }
}

// Hover (or keyboard focus) expands the dot; leaving starts the quiet period.
popover.addEventListener("mouseenter", () => {
  hovered = true;
  expand();
});
popover.addEventListener("mouseleave", () => {
  hovered = false;
  scheduleCollapse();
});
popover.addEventListener("focusin", () => {
  hovered = true;
  expand();
});
popover.addEventListener("focusout", () => {
  hovered = false;
  scheduleCollapse();
});
popover.addEventListener("click", () => expand());
closeBtn.addEventListener("click", (ev) => {
  ev.stopPropagation(); // the popover's own click handler would expand it
  dismiss();
});

/* ── bridge ─────────────────────────────────────────────────────── */

/**
 * If `start-job` is accepted while the MAIN-world driver hasn't announced
 * `rb-driver-ready`, don't hold the job forever: report an explicit failure
 * (and clear pendingJob) after this window. Well under the service worker's
 * fill watchdog so the failure lands as a normal fill report.
 */
const DRIVER_READY_TIMEOUT_MS = 20_000;

let pendingJob: FbJob | null = null;
let driverReady = false;
let driverReadyTimer: ReturnType<typeof setTimeout> | undefined;

function clearDriverReadyTimer() {
  if (driverReadyTimer !== undefined) {
    clearTimeout(driverReadyTimer);
    driverReadyTimer = undefined;
  }
}

function failPendingDriver(timeoutMs: number) {
  driverReadyTimer = undefined;
  const job = pendingJob;
  if (!job || driverReady) return;
  pendingJob = null;
  setStatus(
    "error",
    "Facebook's posting form didn't respond — reload the tab and try again.",
  );
  const report: FillReport = {
    version: "0.1.0",
    steps: [],
    errors: ["driver_no_response"],
    next: { found: false, ariaDisabled: null },
    step2: { url: location.href, publishFound: false, skipped: "driver_no_response" },
    addressUnresolved: false,
  };
  chrome.runtime
    .sendMessage({ type: "rb-log", level: "warn", event: "driver-timeout", attrs: {
      listingId: job.listingId,
      url: location.href,
      stage: "awaiting-driver",
      timeoutMs,
    } })
    .catch(() => {});
  chrome.runtime
    .sendMessage({ type: "fill-report", report })
    .then((res: { ok?: boolean } | undefined) => {
      if (!res || !res.ok) {
        setStatus("error", "RentBamboo couldn't record the fill result.");
      }
    })
    .catch(() => {});
}

function deliverJob() {
  if (pendingJob && driverReady) {
    clearDriverReadyTimer();
    post({
      type: "rb-fill-job",
      payload: pendingJob.payload,
      jobId: pendingJob.listingId,
      mode: pendingJob.mode,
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
    clearDriverReadyTimer();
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
    const outcome = msg.outcome as { outcome?: string; message?: string } | undefined;
    const isPublished = outcome?.outcome === "published";
    const isDuplicate = /duplicate/i.test(outcome?.message ?? "");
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
        } else if (isDuplicate) {
          // Duplicate refusals alert as an error — they interrupt even a
          // dismissed notification and stay open, because the member must
          // know the listing is paused for good.
          setStatus(
            "error",
            "Facebook blocked this as a duplicate — it's paused and will clear from your queue.",
          );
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

// React live to the member toggling the notification preference in the popup.
try {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes[SETTING_KEY]) {
      statusNotificationsOn = changes[SETTING_KEY].newValue !== false;
      syncVisibility();
    }
  });
} catch {
  // storage unavailable; ignore (defaults to showing notifications).
}

chrome.runtime.onMessage.addListener((msg: unknown, _sender, sendResponse) => {
  const m = msg as { type?: string; job?: FbJob } | null;
  if (m?.type === "start-job" && m.job) {
    clearDriverReadyTimer();
    showPopover = true;
    dismissed = false;
    everExpanded = false;
    pendingJob = m.job;
    setStatus("filling", "Starting the fill…");
    deliverJob();
    // The driver may not have announced yet (startup race): ask it, and arm
    // a timeout so a missing driver reports a failure instead of holding the
    // job forever.
    if (!driverReady) {
      post({ type: "rb-driver-ping" });
      driverReadyTimer = setTimeout(
        () => failPendingDriver(DRIVER_READY_TIMEOUT_MS),
        DRIVER_READY_TIMEOUT_MS,
      );
    }
    sendResponse({ ok: true, delivered: driverReady });
    return false;
  }
  if (m?.type === "bridge-status") {
    sendResponse({
      ok: true,
      driverReady,
      pendingJobId: pendingJob?.listingId ?? null,
    });
    return false;
  }
  if (m?.type === "ping") {
    sendResponse({ ok: true });
    return false;
  }
  return undefined;
});
