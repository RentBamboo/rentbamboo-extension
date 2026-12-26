import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FbJob, FillReport } from "../shared/types";

/**
 * The bridge runs DOM + chrome calls at import time, so every test stubs a
 * minimal document/window/chrome surface first, then imports the module
 * fresh (vi.resetModules) so the top-level setup runs against the stubs.
 * The "elements" are fakes, not real DOM — the popover logic only touches
 * id/classList/style/textContent and event listeners, so that is all we
 * model. Timers are faked to drive the quiet-period collapse.
 */

type Handler = (ev: unknown) => void;

interface El {
  id: string;
  className: string;
  textContent: string;
  type: string;
  title: string;
  style: Record<string, string>;
  attrs: Record<string, string>;
  children: El[];
  classes: Set<string>;
  listeners: Record<string, Handler[]>;
  classList: {
    add: (c: string) => void;
    remove: (c: string) => void;
    contains: (c: string) => boolean;
  };
  setAttribute: (k: string, v: string) => void;
  addEventListener: (t: string, h: Handler) => void;
  appendChild: (c: El) => void;
  dispatch: (t: string, ev?: Record<string, unknown>) => void;
}

function makeEl(): El {
  const el: El = {
    id: "",
    className: "",
    textContent: "",
    type: "",
    title: "",
    style: {},
    attrs: {},
    children: [],
    classes: new Set(),
    listeners: {},
    classList: {
      add: (c) => el.classes.add(c),
      remove: (c) => el.classes.delete(c),
      contains: (c) => el.classes.has(c),
    },
    setAttribute: (k, v) => {
      el.attrs[k] = v;
    },
    addEventListener: (t, h) => {
      (el.listeners[t] ??= []).push(h);
    },
    appendChild: (c) => {
      el.children.push(c);
    },
    dispatch: (t, ev = {}) => {
      for (const h of el.listeners[t] ?? []) h(ev);
    },
  };
  return el;
}

interface Ctx {
  created: El[];
  posted: unknown[];
  sent: unknown[];
  popover: El;
  closeBtn: El;
  body: El;
  startJob: (job: FbJob) => void;
  message: (data: unknown) => void;
  /** Simulate the popup toggling the show-status-notifications preference. */
  setNotifications: (on: boolean) => void;
}

let ctx: Ctx;

const JOB = {
  listingId: "L1",
  teamId: "t1",
  accountId: "a1",
  action: "create",
  payload: { photos: [] },
} as unknown as FbJob;

beforeEach(async () => {
  vi.useFakeTimers();

  const created: El[] = [];
  const makeTracked = () => {
    const el = makeEl();
    created.push(el);
    return el;
  };
  const doc = {
    createElement: () => makeTracked(),
    documentElement: { appendChild: vi.fn() },
  };

  const posted: unknown[] = [];
  const winListeners: Record<string, Handler[]> = {};
  const win = {
    postMessage: (m: unknown) => {
      posted.push(m);
    },
    addEventListener: (t: string, h: Handler) => {
      (winListeners[t] ??= []).push(h);
    },
  };

  const sent: unknown[] = [];
  const runtimeListeners: Array<
    (m: unknown, s: unknown, r: (v: unknown) => void) => unknown
  > = [];
  let storageChangeHandler:
    | ((changes: Record<string, { newValue?: unknown }>, area: string) => void)
    | undefined;
  const chrome = {
    runtime: {
      sendMessage: vi.fn(async (m: unknown) => {
        sent.push(m);
        return { ok: true };
      }),
      onMessage: {
        addListener: (h: (m: unknown, s: unknown, r: (v: unknown) => void) => unknown) =>
          runtimeListeners.push(h),
      },
    },
    storage: {
      local: {
        get: vi.fn(async () => ({})),
      },
      onChanged: {
        addListener: (
          h: (changes: Record<string, { newValue?: unknown }>, area: string) => void,
        ) => {
          storageChangeHandler = h;
        },
      },
    },
  };

  vi.stubGlobal("location", { pathname: "/marketplace/create/rental" });
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", win);
  vi.stubGlobal("chrome", chrome);
  vi.resetModules();
  await import("./isolated-bridge");

  const popover = created.find((e) => e.id === "rb-status-popover");
  if (!popover) throw new Error("popover was not created");
  ctx = {
    created,
    posted,
    sent,
    popover,
    closeBtn: popover.children.find((c) => c.className === "rb-close")!,
    body: popover.children.find((c) => c.className === "rb-body")!,
    startJob: (job) => {
      for (const h of runtimeListeners) h({ type: "start-job", job }, {}, () => undefined);
    },
    message: (data) => {
      for (const h of winListeners["message"] ?? []) h({ source: win, data });
    },
    setNotifications: (on) => {
      storageChangeHandler?.({ showStatusNotifications: { newValue: on } }, "local");
    },
  };
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("status notification", () => {
  it("idles as a collapsed dot on /marketplace pages", () => {
    expect(ctx.popover.style.display).toBe("block");
    expect(ctx.popover.classList.contains("rb-collapsed")).toBe(true);
    expect(ctx.body.textContent).toContain("Ready when you are");
  });

  it("stays hidden off /marketplace pages", async () => {
    vi.stubGlobal("location", { pathname: "/groups/feed" });
    vi.resetModules();
    await import("./isolated-bridge");
    const popovers = ctx.created.filter((e) => e.id === "rb-status-popover");
    expect(popovers[popovers.length - 1].style.display).toBe("none");
  });

  it("dismissal hides routine updates; a new job brings it back", () => {
    ctx.closeBtn.dispatch("click", { stopPropagation: vi.fn() });
    expect(ctx.popover.style.display).toBe("none");

    // Routine progress must not re-appear mid-fill after a dismissal.
    ctx.message({ type: "rb-status", state: "filling", text: "Uploading photos…" });
    expect(ctx.popover.style.display).toBe("none");

    // A new fill job starts fresh: dismissed is reset and it opens.
    ctx.startJob(JOB);
    expect(ctx.popover.style.display).toBe("block");
    expect(ctx.popover.classList.contains("rb-collapsed")).toBe(false);
    expect(ctx.body.textContent).toBe("Starting the fill…");
  });

  it("error re-shows even when dismissed and stays open for the member", () => {
    ctx.closeBtn.dispatch("click", { stopPropagation: vi.fn() });
    ctx.message({ type: "rb-status", state: "error", text: "Something went wrong." });

    expect(ctx.popover.style.display).toBe("block");
    expect(ctx.popover.classList.contains("rb-collapsed")).toBe(false);
    expect(ctx.body.textContent).toBe("Something went wrong.");

    // Interrupts don't decay to the dot while dismissed — they wait for the ×.
    vi.advanceTimersByTime(20_000);
    expect(ctx.popover.classList.contains("rb-collapsed")).toBe(false);

    // Routine updates after the interrupt respect the dismissal again.
    ctx.message({ type: "rb-status", state: "filling", text: "Still going…" });
    expect(ctx.popover.style.display).toBe("none");
  });

  it("collapses routine updates to a dot after a quiet period; hover expands", () => {
    ctx.startJob(JOB);
    expect(ctx.popover.classList.contains("rb-collapsed")).toBe(false);

    vi.advanceTimersByTime(4000);
    expect(ctx.popover.classList.contains("rb-collapsed")).toBe(true);

    // Routine updates while collapsed only refresh the dot's text.
    ctx.message({ type: "rb-status", state: "filling", text: "Uploading photos…" });
    expect(ctx.popover.classList.contains("rb-collapsed")).toBe(true);
    expect(ctx.body.textContent).toBe("Uploading photos…");

    // Hover opens it and holds it open until the mouse leaves.
    ctx.popover.dispatch("mouseenter");
    expect(ctx.popover.classList.contains("rb-collapsed")).toBe(false);
    vi.advanceTimersByTime(10_000);
    expect(ctx.popover.classList.contains("rb-collapsed")).toBe(false);
    ctx.popover.dispatch("mouseleave");
    vi.advanceTimersByTime(4000);
    expect(ctx.popover.classList.contains("rb-collapsed")).toBe(true);
  });

  it("ready auto-expands from the dot and holds open longer than routine states", () => {
    ctx.startJob(JOB);
    vi.advanceTimersByTime(4000);
    expect(ctx.popover.classList.contains("rb-collapsed")).toBe(true);

    ctx.message({
      type: "rb-status",
      state: "ready",
      text: "Ready — review everything, then click Publish.",
    });
    expect(ctx.popover.classList.contains("rb-collapsed")).toBe(false);

    vi.advanceTimersByTime(4000); // routine delay — important states hold longer
    expect(ctx.popover.classList.contains("rb-collapsed")).toBe(false);
    vi.advanceTimersByTime(4000); // 8s total
    expect(ctx.popover.classList.contains("rb-collapsed")).toBe(true);
  });
});

describe("show status notifications preference", () => {
  it("turning notifications off hides the idle dot", () => {
    expect(ctx.popover.style.display).toBe("block");
    ctx.setNotifications(false);
    expect(ctx.popover.style.display).toBe("none");
  });

  it("routine progress and ready toasts stay hidden when off", () => {
    ctx.setNotifications(false);
    ctx.startJob(JOB);
    // "Starting the fill…" is routine and must not appear.
    expect(ctx.popover.style.display).toBe("none");

    ctx.message({ type: "rb-status", state: "filling", text: "Uploading photos…" });
    expect(ctx.popover.style.display).toBe("none");

    ctx.message({
      type: "rb-status",
      state: "ready",
      text: "Ready — review everything, then click Publish.",
    });
    expect(ctx.popover.style.display).toBe("none");
  });

  it("critical alerts (error / blocked / published) still show when off", () => {
    ctx.setNotifications(false);

    ctx.message({ type: "rb-status", state: "error", text: "Something went wrong." });
    expect(ctx.popover.style.display).toBe("block");
    expect(ctx.popover.classList.contains("rb-collapsed")).toBe(false);
    expect(ctx.body.textContent).toBe("Something went wrong.");

    // Published (a fill-report with publish found) also surfaces.
    const report: FillReport = {
      version: "0.1.0",
      steps: [],
      errors: [],
      next: { found: true, ariaDisabled: null },
      step2: { url: "https://www.facebook.com/marketplace/create/rental", publishFound: true },
      addressUnresolved: false,
    };
    ctx.message({ type: "rb-fill-report", report });
    expect(ctx.body.textContent).toBe("Ready — review everything, then click Publish.");
    // ...but "ready" is routine, so the popover hides again.
    expect(ctx.popover.style.display).toBe("none");

    // A blocked state re-surfaces and stays open.
    ctx.message({
      type: "rb-status",
      state: "blocked",
      text: "Address wasn't resolved — enter it manually.",
    });
    expect(ctx.popover.style.display).toBe("block");
    expect(ctx.popover.classList.contains("rb-collapsed")).toBe(false);
  });

  it("re-enabling notifications brings the idle dot back", () => {
    ctx.setNotifications(false);
    expect(ctx.popover.style.display).toBe("none");

    ctx.setNotifications(true);
    expect(ctx.popover.style.display).toBe("block");
    expect(ctx.popover.classList.contains("rb-collapsed")).toBe(true);
  });
});

describe("bridge contracts", () => {
  it("holds the job until the driver announces, then delivers it", () => {
    ctx.startJob(JOB);
    expect(ctx.posted).toContainEqual({ type: "rb-driver-ping" });

    ctx.message({ type: "rb-driver-ready" });
    const fillJob = ctx.posted.find(
      (m) => (m as { type?: string }).type === "rb-fill-job",
    );
    expect(fillJob).toEqual({
      type: "rb-fill-job",
      payload: JOB.payload,
      jobId: "L1",
      mode: undefined,
    });
  });

  it("delivers the automation mode to the driver", () => {
    ctx.startJob({ ...JOB, mode: "draft" });
    ctx.message({ type: "rb-driver-ready" });
    const fillJob = ctx.posted.find(
      (m) => (m as { type?: string }).type === "rb-fill-job",
    );
    expect((fillJob as { mode?: string }).mode).toBe("draft");
  });

  it("forwards fill reports to the service worker and shows the derived status", async () => {
    const report: FillReport = {
      version: "0.1.0",
      steps: [],
      errors: [],
      next: { found: true, ariaDisabled: null },
      step2: { url: "https://www.facebook.com/marketplace/create/rental", publishFound: true },
      addressUnresolved: false,
    };
    ctx.message({ type: "rb-fill-report", report });
    await vi.advanceTimersByTimeAsync(0); // flush the sendMessage promise chain

    expect(ctx.sent).toContainEqual({ type: "fill-report", report });
    expect(ctx.body.textContent).toBe("Ready — review everything, then click Publish.");
  });

  it("shows published only after the service worker confirms the outcome", async () => {
    ctx.message({
      type: "rb-publish-outcome",
      outcome: { outcome: "published", fbItemId: "123" },
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(ctx.sent).toContainEqual({
      type: "publish-outcome",
      outcome: { outcome: "published", fbItemId: "123" },
    });
    expect(ctx.body.textContent).toBe("Published ✓ — RentBamboo has been updated.");
  });

  it("reports driver_no_response and clears pendingJob when the driver never announces", async () => {
    ctx.startJob(JOB);
    expect(ctx.posted).toContainEqual({ type: "rb-driver-ping" });

    await vi.advanceTimersByTimeAsync(20_000);

    const fillReport = ctx.sent.find(
      (m) => (m as { type?: string }).type === "fill-report",
    ) as { report?: FillReport } | undefined;
    expect(fillReport?.report?.errors).toEqual(["driver_no_response"]);
    expect(fillReport?.report?.step2?.skipped).toBe("driver_no_response");
    expect(
      ctx.sent.some(
        (m) =>
          (m as { type?: string }).type === "rb-log" &&
          (m as { event?: string }).event === "driver-timeout",
      ),
    ).toBe(true);
    expect(ctx.body.textContent).toContain("didn't respond");

    // A late driver announcement must not deliver the timed-out job.
    ctx.message({ type: "rb-driver-ready" });
    expect(
      ctx.posted.some((m) => (m as { type?: string }).type === "rb-fill-job"),
    ).toBe(false);
  });

  it("does not time out when the driver announces before the deadline", async () => {
    ctx.startJob(JOB);
    ctx.message({ type: "rb-driver-ready" });
    await vi.advanceTimersByTimeAsync(60_000);

    expect(
      ctx.sent.some((m) => (m as { type?: string }).type === "fill-report"),
    ).toBe(false);
  });
});
