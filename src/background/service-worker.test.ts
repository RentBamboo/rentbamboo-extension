import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { readLog } from "./log";

type LocalStore = Record<string, unknown>;

/**
 * The service worker module runs chrome API calls at import time (alarm
 * registration, message/tab listeners), so every test must stub a full chrome
 * surface before the module is imported — and re-stub it per test to control
 * the runtime behavior (active job, FB cookie, RB tabs, todo response).
 */
function makeStorage(initial: Record<string, unknown> = {}) {
  const store = new Map<string, unknown>(Object.entries(initial));
  return {
    get: vi.fn(async (key: string | null) => {
      if (key == null) return Object.fromEntries(store);
      const out: LocalStore = {};
      if (store.has(key)) out[key] = store.get(key);
      return out;
    }),
    set: vi.fn(async (obj: LocalStore) => {
      for (const [k, v] of Object.entries(obj)) store.set(k, v);
    }),
    remove: vi.fn(async (key: string) => {
      store.delete(key);
    }),
  };
}

interface ChromeOptions {
  activeJob?: unknown;
  fbCookie?: string | null;
  tabs?: unknown[];
  todoResponse?: unknown;
  /** Seed chrome.storage.local (e.g. the duplicate-blocked registry). */
  localStore?: Record<string, unknown>;
}

function makeChrome(opts: ChromeOptions = {}) {
  const local = makeStorage(opts.localStore ?? {});
  const session = makeStorage(opts.activeJob != null ? { activeJob: opts.activeJob } : {});
  return {
    storage: { local, session },
    cookies: {
      get: vi.fn(async ({ name }: { name: string }) =>
        name === "c_user" ? { value: opts.fbCookie ?? null } : null,
      ),
    },
    tabs: {
      query: vi.fn(async () => opts.tabs ?? []),
      update: vi.fn(async (id: number) => ({ id })),
      create: vi.fn(async () => ({ id: 999 })),
      get: vi.fn(async (id: number) => ({
        id,
        url: "https://www.facebook.com/marketplace/create/rental",
      })),
      sendMessage: vi.fn(async (_tabId: number, msg: { type?: string; url?: string }) => {
        if (msg?.type === "ping") return { ok: true };
        if (msg?.type === "start-job") return { ok: true, delivered: true };
        if (msg?.type === "rb-fetch") {
          if (msg.url?.includes("/extension/todo")) {
            return { ok: true, status: 200, body: { data: opts.todoResponse } };
          }
          return { ok: true, status: 200, body: { data: {} } };
        }
        return undefined;
      }),
      onRemoved: { addListener: vi.fn() },
    },
    runtime: {
      onMessage: { addListener: vi.fn() },
      onStartup: { addListener: vi.fn() },
      onInstalled: { addListener: vi.fn() },
      getManifest: vi.fn(() => ({ version: "0.0.0" })),
    },
    alarms: {
      create: vi.fn(),
      onAlarm: { addListener: vi.fn() },
    },
    scripting: { executeScript: vi.fn(async () => []) },
  };
}

const RB_TAB = { id: 1, url: "https://rentbamboo.com/dashboard", active: true };

let sw: typeof import("./service-worker");

beforeAll(async () => {
  vi.stubGlobal("chrome", makeChrome());
  sw = await import("./service-worker");
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("runAutoPublish", () => {
  it("skips (no claim) when a job is already active", async () => {
    vi.stubGlobal(
      "chrome",
      makeChrome({
        activeJob: { listingId: "busy", tabId: 1, claimedAt: Date.now() },
        fbCookie: "123",
        tabs: [RB_TAB],
      }),
    );
    await sw.runAutoPublish();

    const entries = await readLog();
    const events = entries.map((e) => e.event);
    expect(events).not.toContain("claim");
    expect(events).not.toContain("auto-publish/precondition");
    const auto = entries.find((e) => e.event === "auto-publish");
    expect(auto?.attrs).toMatchObject({ skipped: "active-job" });
  });

  it("no-ops with a precondition warn when not signed into Facebook", async () => {
    vi.stubGlobal("chrome", makeChrome({ fbCookie: null, tabs: [RB_TAB] }));
    await sw.runAutoPublish();

    const warnEvents = (await readLog("warn")).map((e) => e.event);
    expect(warnEvents).toContain("auto-publish/precondition");
    expect((await readLog()).map((e) => e.event)).not.toContain("claim");
  });

  it("no-ops with a precondition warn when no RentBamboo tab is open", async () => {
    vi.stubGlobal("chrome", makeChrome({ fbCookie: "123", tabs: [] }));
    await sw.runAutoPublish();

    const warnEvents = (await readLog("warn")).map((e) => e.event);
    expect(warnEvents).toContain("auto-publish/precondition");
    expect((await readLog()).map((e) => e.event)).not.toContain("claim");
  });

  it("claims only the oldest due create row of groups with autoPublish === true", async () => {
    vi.stubGlobal(
      "chrome",
      makeChrome({
        fbCookie: "123",
        tabs: [RB_TAB],
        todoResponse: {
          groups: [
            {
              teamId: "t1",
              autoPublish: true,
              rows: [
                {
                  listingId: "L1-oldest",
                  action: "create",
                  payload: { photos: [] },
                  scheduledAt: "2026-01-01T00:00:00Z",
                },
                {
                  listingId: "L1-newer",
                  action: "create",
                  payload: { photos: [] },
                  scheduledAt: "2026-01-02T00:00:00Z",
                },
              ],
            },
            {
              teamId: "t2",
              autoPublish: false,
              rows: [{ listingId: "L2", action: "create", payload: { photos: [] } }],
            },
          ],
        },
      }),
    );
    await sw.runAutoPublish();

    const entries = await readLog();
    const claims = entries.filter((e) => e.event === "claim");
    expect(claims.map((c) => c.attrs.listingId)).toEqual(["L1-oldest"]);

    const auto = entries.find((e) => e.event === "auto-publish");
    expect(auto?.attrs).toMatchObject({ claimed: 1 });
  });

  it("claims only one team per tick (breaks after the first active job)", async () => {
    vi.stubGlobal(
      "chrome",
      makeChrome({
        fbCookie: "123",
        tabs: [RB_TAB],
        todoResponse: {
          groups: [
            {
              teamId: "t1",
              autoPublish: true,
              rows: [
                { listingId: "L1", action: "create", payload: { photos: [] } },
              ],
            },
            {
              teamId: "t2",
              autoPublish: true,
              rows: [
                { listingId: "L2", action: "create", payload: { photos: [] } },
              ],
            },
          ],
        },
      }),
    );
    await sw.runAutoPublish();

    const entries = await readLog();
    const claims = entries.filter((e) => e.event === "claim");
    // Only t1's row is claimed; the loop stops before clobbering `activeJob`
    // with t2's row. t2 is picked up on the next alarm tick.
    expect(claims.map((c) => c.attrs.listingId)).toEqual(["L1"]);

    const auto = entries.find((e) => e.event === "auto-publish");
    expect(auto?.attrs).toMatchObject({ claimed: 1 });
  });

  it("skips teams already at their daily cap (quiet no-op, no claim)", async () => {
    vi.stubGlobal(
      "chrome",
      makeChrome({
        fbCookie: "123",
        tabs: [RB_TAB],
        todoResponse: {
          groups: [
            {
              teamId: "t1",
              autoPublish: true,
              postedToday: 5,
              maxPerDay: 5,
              rows: [
                { listingId: "L1", action: "create", payload: { photos: [] } },
              ],
            },
          ],
        },
      }),
    );
    await sw.runAutoPublish();

    const entries = await readLog();
    expect(entries.map((e) => e.event)).not.toContain("claim");
    const skipped = entries.find(
      (e) =>
        e.event === "auto-publish" &&
        (e.attrs as { skipped?: string }).skipped === "daily-cap",
    );
    expect(skipped?.attrs).toMatchObject({ teamId: "t1", skipped: "daily-cap" });
  });

  it("never re-posts rows Facebook blocked as duplicates", async () => {
    vi.stubGlobal(
      "chrome",
      makeChrome({
        fbCookie: "123",
        tabs: [RB_TAB],
        localStore: { dupBlocked: { L1: { blockedAt: Date.now() } } },
        todoResponse: {
          groups: [
            {
              teamId: "t1",
              autoPublish: true,
              rows: [
                { listingId: "L1", action: "create", payload: { photos: [] } },
              ],
            },
          ],
        },
      }),
    );
    await sw.runAutoPublish();

    const entries = await readLog();
    expect(entries.map((e) => e.event)).not.toContain("claim");
    const skipped = entries.find(
      (e) =>
        e.event === "auto-publish" &&
        (e.attrs as { skipped?: string }).skipped === "duplicate-blocked",
    );
    expect(skipped?.attrs).toMatchObject({
      listingId: "L1",
      skipped: "duplicate-blocked",
    });
  });

  it("reports duplicate-blocked rows to RB for clearing after 2 days", async () => {
    const chromeStub = makeChrome({
      fbCookie: "123",
      tabs: [RB_TAB],
      localStore: {
        dupBlocked: {
          "L-old": { blockedAt: Date.now() - 49 * 60 * 60 * 1000 },
          "L-fresh": { blockedAt: Date.now() },
        },
      },
    });
    vi.stubGlobal("chrome", chromeStub);
    await sw.sweepDupBlocked();

    const entries = await readLog();
    const reports = entries.filter((e) => e.event === "report");
    expect(reports.some((r) => r.attrs.listingId === "L-old")).toBe(true);
    expect(reports.some((r) => r.attrs.listingId === "L-fresh")).toBe(false);

    const store = (await chromeStub.storage.local.get("dupBlocked")) as {
      dupBlocked?: Record<string, { blockedAt: number; terminalReported?: boolean }>;
    };
    expect(store.dupBlocked?.["L-old"].terminalReported).toBe(true);
    expect(store.dupBlocked?.["L-fresh"].terminalReported).toBeUndefined();
  });
});
