/**
 * MAIN-world composer driver. Runs in the page's JS world. Receives a fill
 * job from the isolated bridge, fills the rental composer, and stops at the
 * Publish button. It NEVER clicks Publish or Save — that is the assisted-
 * publish contract.
 */
import type { FbPayload, FillReport } from "../../shared/types";
import { injectPhotos, pickCombobox, clickSwitch, setText, selectAddress } from "./field-map";
import { detectOutcome, extractItemId } from "./outcome";

const VERSION = "0.1.0";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const post = (msg: unknown) => window.postMessage(msg, "*");
const status = (state: string, text: string) => post({ type: "rb-status", state, text });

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
  setText(/bathrooms/i, String(payload.bathrooms), "baths", steps);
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
  setText(/description/i, payload.description, "description", steps);
  if (payload.squareFootage != null) {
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
    await sleep(2500);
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

export async function runFill(payload: FbPayload, autoPublish = false): Promise<FillReport> {
  const report = makeReport();
  await fillCreate(payload, report);
  await clickNextAndDetect(report);
  if (autoPublish && report.step2.publishFound) {
    status("filling", "Auto-publish: clicking Publish…");
    clickPublish();
    watchPublishOutcome();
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
function watchPublishOutcome(timeoutMs = 20 * 60_000) {
  // 20 min: generous for FB's slow publish flow, still under the 30-min
  // claim TTL. On timeout we surface an error outcome so RB's backoff
  // requeues the row with a visible error instead of silently releasing it
  // into a duplicate post.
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
  const autoPublish = msg.autoPublish === true;
  runFill(msg.payload, autoPublish)
    .then((report) => {
      post({ type: "rb-fill-report", report });
      // Assisted publish: watch for the member's Publish click. In auto mode
      // `runFill` already clicked Publish and started its own watcher.
      if (!report.addressUnresolved && !autoPublish) watchPublishOutcome();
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
