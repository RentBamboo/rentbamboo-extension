/**
 * MAIN-world composer driver. Runs in the page's JS world. Receives a fill
 * job from the isolated bridge, fills the rental composer, and stops at the
 * Publish button. It NEVER clicks Publish or Save — that is the assisted-
 * publish contract.
 */
import type { FbPayload, FillReport } from "../../shared/types";
import {
  composerSentinelsReady,
  injectPhotos,
  pickCombobox,
  clickSwitch,
  setText,
  selectAddress,
} from "./field-map";
import { detectOutcome, extractItemId } from "./outcome";
import { classifyLoadBlock } from "./load-block";

const VERSION = "0.1.0";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const post = (msg: unknown) => window.postMessage(msg, "*");
const status = (state: string, text: string) => post({ type: "rb-status", state, text });

/**
 * Composer settle constants. FB mounts the rental form asynchronously after
 * document_idle — the bridge can deliver a job before any field exists. We
 * poll until the core fields appear, then hold a settle window so the page
 * finishes loading before the first keystroke.
 */
const COMPOSER_POLL_MS = 750;
const COMPOSER_SETTLE_MS = 5_000;
/**
 * FB's rental composer can take a long time on first mount (heavy lazy
 * chunks, slow networks). 30s was cutting fills off before the form
 * appeared; the extra headroom is cheaper than a failed fill report and a
 * backoff cycle.
 */
const COMPOSER_TIMEOUT_MS = 45_000;

/** Jittered pause so field fills don't fire back-to-back like a bot. */
const humanPause = (min = 300, max = 800) => sleep(min + Math.random() * (max - min));

function makeReport(): FillReport {
  return {
    version: VERSION,
    steps: [],
    errors: [],
    next: { found: false, ariaDisabled: null },
    step2: { url: "", publishFound: false },
    addressUnresolved: false,
  };
}

async function fillCreate(payload: FbPayload, report: FillReport) {
  const steps = report.steps;
  const err = (m: string) => report.errors.push(m);

  status("filling", "Uploading photos…");

  // 1. Photos
  try {
    await injectPhotos(payload.photos, steps);
  } catch (e) {
    err(`photos: ${errMsg(e)}`);
  }

  status("filling", "Filling listing details…");

  // 2. Rent + rental type
  try {
    await pickCombobox(/home for sale or rent/i, /^rent$/i, "rent", steps);
    await pickCombobox(
      /rental type/i,
      new RegExp(payload.propertyType, "i"),
      "rentalType",
      steps,
    );
  } catch (e) {
    err(`type: ${errMsg(e)}`);
  }

  // 3. Beds / baths / price
  setText(/bedrooms/i, String(payload.bedrooms), "beds", steps);
  await humanPause();
  setText(/bathrooms/i, String(payload.bathrooms), "baths", steps);
  await humanPause();
  setText(/price/i, String(payload.price), "price", steps);

  // 4. Address (fail-safe)
  status("filling", "Resolving the address…");
  try {
    const addr = await selectAddress(payload.address, steps);
    if (addr.unresolved) {
      report.addressUnresolved = true;
      report.addressFinal = addr.finalValue;
    } else {
      report.addressCommitted = true;
      report.addressFinal = addr.finalValue;
    }
  } catch (e) {
    err(`address: ${errMsg(e)}`);
    report.addressUnresolved = true;
  }

  // 5. Description + advanced details
  await humanPause();
  setText(/description/i, payload.description, "description", steps);
  if (payload.squareFootage != null) {
    await humanPause();
    setText(/square feet/i, String(payload.squareFootage), "sqft", steps);
  }
  try {
    if (payload.laundry) {
      const label = {
        in_unit: "In-unit laundry",
        in_building: "Laundry in building",
        available: "Laundry available",
        none: "None",
      }[payload.laundry];
      await pickCombobox(/laundry/i, new RegExp(label, "i"), "laundry", steps);
    }
    if (payload.parking) {
      const label = {
        garage: "Garage parking",
        street: "Street parking",
        off_street: "Off-street parking",
        available: "Parking available",
        none: "None",
      }[payload.parking];
      await pickCombobox(/parking/i, new RegExp(label, "i"), "parking", steps);
    }
    if (payload.airConditioning) {
      await pickCombobox(/air conditioning/i, /central|air/i, "ac", steps);
    }
    if (payload.heating) {
      await pickCombobox(/heating/i, /central/i, "heating", steps);
    }
  } catch (e) {
    err(`amenities: ${errMsg(e)}`);
  }

  // 6. Pets
  try {
    await clickSwitch(/cat friendly/i, payload.pets.cats, "cats", steps);
    await clickSwitch(/dog friendly/i, payload.pets.dogs, "dogs", steps);
  } catch (e) {
    err(`pets: ${errMsg(e)}`);
  }

  // 7. Promote listing must stay OFF (would turn the listing into a paid ad)
  try {
    await clickSwitch(/promote listing/i, false, "promote", steps);
  } catch (e) {
    err(`promote: ${errMsg(e)}`);
  }
}

async function clickNextAndDetect(report: FillReport) {
  const steps = report.steps;
  const btn = Array.from(document.querySelectorAll<HTMLElement>('[role="button"],button')).find(
    (b) => (b.textContent || "").trim() === "Next",
  );
  report.next = btn
    ? { found: true, ariaDisabled: btn.getAttribute("aria-disabled") }
    : { found: false, ariaDisabled: null };
  steps.push(`next: ${JSON.stringify(report.next)}`);

  if (report.addressUnresolved) {
    steps.push("FAIL-SAFE: address unresolved, not clicking Next");
    report.step2 = { url: location.href, publishFound: false, skipped: "address_unresolved" };
    status("blocked", "The address wasn't resolved — enter it manually, then click Next and Publish.");
    return;
  }
  if (btn && btn.getAttribute("aria-disabled") !== "true") {
    btn.click();
    await sleep(5000);
  }
  report.step2 = detectOutcome();
  steps.push(`step2: ${JSON.stringify(report.step2)}`);
  if (report.step2.publishFound) {
    status("ready", "Ready — review everything, then click Publish.");
  } else {
    status("error", "The Publish step didn't open. Check the composer and click Next manually if needed.");
  }
}

/**
 * Find the Publish button (the same selector `detectOutcome()` uses) and click
 * it, unless it's `aria-disabled`. Auto-publish mode only — the assisted path
 * never calls this.
 */
function clickPublish(): boolean {
  const btn = Array.from(document.querySelectorAll<HTMLElement>('[role="button"],button')).find(
    (b) => /publish/i.test(b.textContent || ""),
  );
  if (!btn || btn.getAttribute("aria-disabled") === "true") return false;
  btn.click();
  return true;
}

/**
 * Find the "Save draft" control on the review step and click it, unless it's
 * disabled. Auto-draft mode only — the assisted path never calls this.
 */
function clickSaveDraft(): boolean {
  const btn = Array.from(document.querySelectorAll<HTMLElement>('[role="button"],button,[role="link"]')).find(
    (b) => /save (a )?draft/i.test(b.textContent || ""),
  );
  if (!btn || btn.getAttribute("aria-disabled") === "true") return false;
  btn.click();
  return true;
}

/**
 * After the member/auto-draft clicks "Save draft", FB confirms with a toast
 * ("Draft saved") or lands on the drafts/selling page. Watch for that and
 * report `draft_saved` so RB retires the row ("Draft on Facebook"). Also
 * catches walls, same as the publish watcher. Timeout → error so the backoff
 * requeues the row instead of silently dropping it.
 */
function watchDraftOutcome(timeoutMs = 2 * 60_000) {
  const startedAt = Date.now();
  const timer = setInterval(() => {
    const href = location.href;
    const bodyText = document.body.innerText || "";

    if (/confirm (your )?identity|verify (your )?identity|upload (your )?(id|i\.?d\.?)/i.test(bodyText)) {
      clearInterval(timer);
      post({
        type: "rb-publish-outcome",
        outcome: { outcome: "error", message: "identity_verification" },
      });
      return;
    }
    if (/confirm it'?s you|checkpoint|two-?factor/i.test(bodyText)) {
      clearInterval(timer);
      post({
        type: "rb-publish-outcome",
        outcome: {
          outcome: "error",
          message: "Facebook checkpoint — confirm it's you to continue",
        },
      });
      return;
    }
    if (
      /draft (has been |was )?saved|saved (to|as a) draft|your draft/i.test(bodyText) ||
      /\/(marketplace\/you\/selling|marketplace\/drafts|sell\/drafts)/i.test(href)
    ) {
      clearInterval(timer);
      status("published", "Draft saved ✓ — publish it from the Facebook app.");
      post({
        type: "rb-publish-outcome",
        outcome: { outcome: "draft_saved" },
      });
      return;
    }
    if (Date.now() - startedAt > timeoutMs) {
      clearInterval(timer);
      status("warn", "Draft not detected — the listing will be offered again.");
      post({
        type: "rb-publish-outcome",
        outcome: { outcome: "error", message: "draft_not_detected_timeout" },
      });
    }
  }, 2000);
}

/**
 * Wait until FB's composer form has actually mounted, then hold a settle
 * window so the page finishes loading. The bridge delivers the job at
 * document_idle — without this the fill starts on a page whose fields don't
 * exist yet, and photos in particular would be silently skipped forever.
 */
async function waitForComposer(): Promise<boolean> {
  const start = Date.now();
  let readySince: number | null = null;
  while (Date.now() - start < COMPOSER_TIMEOUT_MS) {
    if (composerSentinelsReady().ok) {
      if (readySince == null) readySince = Date.now();
      if (Date.now() - readySince >= COMPOSER_SETTLE_MS) return true;
    } else {
      readySince = null;
    }
    await sleep(COMPOSER_POLL_MS);
  }
  return false;
}

export async function runFill(payload: FbPayload, mode?: "publish" | "draft"): Promise<FillReport> {
  const report = makeReport();
  status("filling", "Waiting for Facebook's posting form to load…");
  if (!(await waitForComposer())) {
    // Walls at load: FB can bounce the composer straight into a login page,
    // an identity check or a checkpoint before any form field mounts. Name
    // each precisely so RB's profile ledger transitions (signed_out /
    // identity_wall / challenged) — the generic "form never loaded" carries
    // no state implication.
    const probe = composerSentinelsReady();
    post({
      type: "rb-log",
      level: "warn",
      event: "composer-timeout",
      message: "The Facebook posting form never loaded",
      attrs: {
        href: location.href,
        missing: probe.missing.join(",") || "none",
        body: (document.body.innerText || "").replace(/\s+/g, " ").slice(0, 240),
      },
    });
    const block = classifyLoadBlock(location.href, document.body.innerText || "");
    if (block === "redirected_to_login") {
      report.errors.push("redirected to login");
      report.step2 = { url: location.href, publishFound: false, skipped: "redirected_to_login" };
      status("error", "Facebook signed you out — sign back in and try again.");
      return report;
    }
    if (block === "identity_wall") {
      report.errors.push("identity_verification");
      report.step2 = { url: location.href, publishFound: false, skipped: "identity_wall" };
      status("error", "Facebook needs you to verify your identity before you can post.");
      return report;
    }
    if (block === "checkpoint_wall") {
      report.errors.push("Facebook checkpoint — confirm it's you to continue");
      report.step2 = { url: location.href, publishFound: false, skipped: "checkpoint_wall" };
      status("error", "Facebook is asking you to confirm it's you. Complete the checkpoint, then try again.");
      return report;
    }
    report.errors.push("The Facebook posting form never loaded");
    report.step2 = { url: location.href, publishFound: false, skipped: "composer_not_loaded" };
    status("error", "Facebook's form didn't load. Close the tab and try again — or fill it manually.");
    return report;
  }
  await fillCreate(payload, report);
  await clickNextAndDetect(report);
  if (mode === "publish" && report.step2.publishFound) {
    status("filling", "Auto-publish: clicking Publish…");
    clickPublish();
    watchPublishOutcome();
  } else if (mode === "draft" && report.step2.publishFound) {
    status("filling", "Auto-draft: clicking Save draft…");
    clickSaveDraft();
    watchDraftOutcome();
  }
  return report;
}

/**
 * After the member clicks Publish, FB lands on the seller dashboard or the
 * item page. Watch for that, extract the item id, and post the outcome so
 * the bridge → service worker → RB chain can mark the row live. Also catches
 * FB's duplicate-refusal banner (post was blocked) and reports it as an
 * error so RB's backoff handles it instead of the row hanging.
 */
function watchPublishOutcome(timeoutMs = 8 * 60_000) {
  // 8 min: roomy for FB's usual publish flow, still under the 10-min claim
  // TTL. On timeout we surface an error outcome so RB's backoff requeues the
  // row with a visible error instead of silently releasing it into a
  // duplicate post.
  const startedAt = Date.now();
  const timer = setInterval(() => {
    const href = location.href;
    const bodyText = document.body.innerText || "";
    const duplicateText = /this looks like a duplicate/i.test(bodyText);

    // Identity wall: FB demands a confirm/verify/upload step before it will
    // publish. Detect it immediately (instead of waiting the full timeout) so
    // RB's backoff ladder can surface the failure and the member posts manually.
    if (/confirm (your )?identity|verify (your )?identity|upload (your )?(id|i\.?d\.?)/i.test(bodyText)) {
      clearInterval(timer);
      post({
        type: "rb-publish-outcome",
        outcome: { outcome: "error", message: "identity_verification" },
      });
      return;
    }
    // Checkpoint / 2FA wall: FB bounced the publish into a "confirm it's you"
    // flow. The stable message lets RB's profile ledger mark the account
    // `challenged` so the dashboard can prompt the member to solve it.
    if (/confirm it'?s you|checkpoint|two-?factor/i.test(bodyText)) {
      clearInterval(timer);
      post({
        type: "rb-publish-outcome",
        outcome: {
          outcome: "error",
          message: "Facebook checkpoint — confirm it's you to continue",
        },
      });
      return;
    }
    // The member's session died mid-flow (logged out, or FB force-logged the
    // tab). RB's ledger marks the profile `signed_out`; the member reconnects.
    if (href.includes("/login")) {
      clearInterval(timer);
      post({
        type: "rb-publish-outcome",
        outcome: { outcome: "error", message: "redirected to login" },
      });
      return;
    }
    const direct = href.match(/\/marketplace\/item\/(\d+)/);
    if (direct && !duplicateText) {
      clearInterval(timer);
      window.postMessage(
        {
          type: "rb-publish-outcome",
          outcome: { outcome: "published", fbItemId: direct[1], fbListingUrl: href },
        },
        "*",
      );
      return;
    }
    if (href.includes("/marketplace/you/selling") || duplicateText) {
      const item = !duplicateText ? extractItemId() : null;
      clearInterval(timer);
      if (duplicateText) {
        window.postMessage(
          {
            type: "rb-publish-outcome",
            outcome: { outcome: "error", message: "Facebook blocked the post as a duplicate" },
          },
          "*",
        );
      } else if (item) {
        window.postMessage(
          {
            type: "rb-publish-outcome",
            outcome: {
              outcome: "published",
              fbItemId: item.fbItemId,
              fbListingUrl: item.fbListingUrl,
            },
          },
          "*",
        );
      }
      return;
    }
    if (Date.now() - startedAt > timeoutMs) {
      clearInterval(timer);
      post({
        type: "rb-status",
        state: "warn",
        text: "Still waiting — if you clicked Publish, tell RentBamboo; the listing will be offered again",
      });
      post({
        type: "rb-publish-outcome",
        outcome: { outcome: "error", message: "publish_not_detected_timeout" },
      });
    }
  }, 2000);
}

// Bridge entry: the isolated-world bridge sends a job here. The driver
// announces itself so the bridge never loses a job to a startup race.
window.addEventListener("message", (ev) => {
  if (ev.source !== window) return;
  const msg = ev.data;
  if (!msg) return;
  if (msg.type === "rb-driver-ping") {
    post({ type: "rb-driver-ready" });
    return;
  }
  if (msg.type !== "rb-fill-job") return;
  const mode = msg.mode === "draft" ? "draft" : msg.mode === "publish" ? "publish" : undefined;
  runFill(msg.payload, mode)
    .then((report) => {
      post({ type: "rb-fill-report", report });
      // Assisted publish: watch for the member's Publish click. In auto modes
      // `runFill` already clicked Publish / Save draft and started its own
      // watcher. Skips are fatal for the fill (address unresolved, composer
      // never loaded) — don't start a 20-minute watcher on a form that won't
      // publish.
      if (!report.addressUnresolved && !mode && !report.step2?.skipped) watchPublishOutcome();
    })
    .catch((e) => {
      status("error", `Fill crashed: ${errMsg(e)}`);
      post({
        type: "rb-fill-report",
        report: { ...makeReport(), errors: [`fill crashed: ${errMsg(e)}`] },
      });
    });
});

// Announce ourselves once the page settles (the bridge holds any job that
// arrived first and delivers it on this signal).
post({ type: "rb-driver-ready" });
