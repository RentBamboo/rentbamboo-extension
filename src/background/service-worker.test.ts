import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { FbJob, FillReport } from "../shared/types";

const TEST_PAYLOAD = { photos: [] } as unknown as FbJob["payload"];
import { readLog } from "./log";

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response;
}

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
  /** Simulate the token bootstrap bridge response (unset = old backend: no token). */
  tokenResponse?: { ok: boolean; status: number; body: unknown };
  /** RentBamboo cookies present in this Chrome profile (chrome.cookies.getAll). */
  rbCookies?: Array<{ name: string; value: string }>;
  /** What the bridge returns for start-job's `delivered` (driver ready) flag. */
  driverReady?: boolean;
  /** Force bridge-status probe's driverReady (defaults to `driverReady`). */
  bridgeDriverReady?: boolean;
  /** Override rb-fetch response for non-todo / non-token URLs. */
  apiResponse?: (url: string, init?: { method?: string; body?: string }) => {
    ok: boolean;
    status: number;
    body: unknown;
  };
}

function makeChrome(opts: ChromeOptions = {}) {
  const local = makeStorage(opts.localStore ?? {});
  const session = makeStorage(opts.activeJob != null ? { activeJob: opts.activeJob } : {});
  /** Every `start-job` message the SW sent to a tab (to assert job.mode). */
  const sentJobs: Array<{ tabId: number; msg: unknown }> = [];
  /** Every rb-fetch the SW sent through a tab bridge. */
  const fetches: Array<{
    tabId: number;
    url: string;
    init?: { method?: string; body?: string };
  }> = [];
  const driverReady = opts.driverReady ?? true;
  const chromeObj = {
    __sentJobs: sentJobs,
    __fetches: fetches,
    storage: { local, session },
    cookies: {
      get: vi.fn(async ({ name }: { name: string }) =>
        name === "c_user" ? { value: opts.fbCookie ?? null } : null,
      ),
      getAll: vi.fn(async () => opts.rbCookies ?? []),
    },
    tabs: {
      query: vi.fn(async () => opts.tabs ?? []),
      update: vi.fn(async (id: number) => ({ id })),
      create: vi.fn(async () => ({ id: 999 })),
      get: vi.fn(async (id: number) => ({
        id,
        url: "https://www.facebook.com/marketplace/create/rental",
      })),
      sendMessage: vi.fn(
        async (
          _tabId: number,
          msg: { type?: string; url?: string; init?: { method?: string; body?: string } },
        ) => {
          if (msg?.type === "start-job") {
            sentJobs.push({ tabId: _tabId, msg });
            return { ok: true, delivered: driverReady };
          }
          if (msg?.type === "ping") return { ok: true };
          if (msg?.type === "bridge-status") {
            return {
              ok: true,
              driverReady: opts.bridgeDriverReady ?? driverReady,
              pendingJobId: null,
            };
          }
          if (msg?.type === "rb-fetch") {
            fetches.push({ tabId: _tabId, url: msg.url ?? "", init: msg.init });
            if (msg.url?.includes("/extension/token")) {
              return (
                opts.tokenResponse ?? {
                  ok: true,
                  status: 200,
                  body: { message: "OK", status: 200, data: {} },
                }
              );
            }
            if (msg.url?.includes("/extension/todo")) {
              return { ok: true, status: 200, body: { data: opts.todoResponse } };
            }
            if (opts.apiResponse) return opts.apiResponse(msg.url ?? "", msg.init);
            return { ok: true, status: 200, body: { data: {} } };
          }
          return undefined;
        },
      ),
      onRemoved: { addListener: vi.fn() },
    },
    runtime: {
      onMessage: { addListener: vi.fn() },
      onStartup: { addListener: vi.fn() },
      onInstalled: { addListener: vi.fn() },
      getManifest: vi.fn(() => ({ version: "0.0.0" })),
      setUninstallURL: vi.fn(async () => undefined),
    },
    alarms: {
      create: vi.fn(),
      onAlarm: { addListener: vi.fn() },
    },
    scripting: { executeScript: vi.fn(async () => []) },
  };
  return chromeObj;
}

const RB_TAB = { id: 1, url: "https://rentbamboo.com/dashboard", active: true };

let sw: typeof import("./service-worker");

/** The chrome stub the module was imported against — holds the registered
 *  startup/install listeners, which later per-test stubs do not. */
const bootChrome = makeChrome();

beforeAll(async () => {
  vi.stubGlobal("chrome", bootChrome);
  sw = await import("./service-worker");
});

beforeEach(() => {
  // Never let a test fall through to the real network: the direct token
  // bootstrap fires a fetch on every unauthenticated call. Tests that exercise
  // the credentialed path replace this stub with their own.
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      jsonResponse({ message: "Unauthorized", status: 401, data: null }, 401),
    ),
  );
});

afterEach(() => {
  vi.useRealTimers();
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
                  payload: TEST_PAYLOAD,
                  scheduledAt: "2026-01-01T00:00:00Z",
                },
                {
                  listingId: "L1-newer",
                  action: "create",
                  payload: TEST_PAYLOAD,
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

  it("auto-draft groups (autoDraft true) claim and deliver mode 'draft'", async () => {
    const chrome = makeChrome({
      fbCookie: "123",
      tabs: [RB_TAB],
      todoResponse: {
        groups: [
          {
            teamId: "t1",
            autoDraft: true,
            rows: [
              { listingId: "L1", action: "create", payload: { photos: [] } },
            ],
          },
        ],
      },
    });
    vi.stubGlobal("chrome", chrome);
    await sw.runAutoPublish();

    const entries = await readLog();
    expect(entries.filter((e) => e.event === "claim").map((c) => c.attrs.listingId)).toEqual([
      "L1",
    ]);
    const sent = chrome.__sentJobs.find(
      (s) => ((s.msg as { job?: { listingId?: string } }).job?.listingId) === "L1",
    );
    expect(sent).toBeTruthy();
    expect((sent!.msg as { job?: { mode?: string } }).job?.mode).toBe("draft");
  });

  it("auto-post groups deliver mode 'publish'", async () => {
    const chrome = makeChrome({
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
        ],
      },
    });
    vi.stubGlobal("chrome", chrome);
    await sw.runAutoPublish();

    const sent = chrome.__sentJobs.find(
      (s) => ((s.msg as { job?: { listingId?: string } }).job?.listingId) === "L1",
    );
    expect((sent!.msg as { job?: { mode?: string } }).job?.mode).toBe("publish");
  });

  it("a group with both toggles off is never claimed (assisted only)", async () => {
    const chrome = makeChrome({
      fbCookie: "123",
      tabs: [RB_TAB],
      todoResponse: {
        groups: [
          {
            teamId: "t1",
            autoPublish: false,
            autoDraft: false,
            rows: [{ listingId: "L1", action: "create", payload: { photos: [] } }],
          },
        ],
      },
    });
    vi.stubGlobal("chrome", chrome);
    await sw.runAutoPublish();

    const entries = await readLog();
    expect(entries.map((e) => e.event)).not.toContain("claim");
    expect(chrome.__sentJobs).toHaveLength(0);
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

describe("telemetry (heartbeat v2)", () => {
  type BridgeMsg = { type?: string; url?: string; init?: { body?: string } };

  /** Stub chrome, capturing the rb-fetch bridge messages the SW sends. */
  function chromeWithCapture(opts: ChromeOptions) {
    const chromeStub = makeChrome(opts);
    const captured: BridgeMsg[] = [];
    const origSend = chromeStub.tabs.sendMessage;
    chromeStub.tabs.sendMessage = vi.fn(
      async (tabId: number, msg: BridgeMsg) => {
        if (msg?.type === "rb-fetch") {
          captured.push({ type: "rb-fetch", url: msg.url ?? "", init: msg.init });
        }
        return origSend(tabId, msg);
      },
    );
    return { chromeStub, captured };
  }

  it("sends version, fbUserId and installId in the heartbeat", async () => {
    const { chromeStub, captured } = chromeWithCapture({
      fbCookie: "fb-cookie-123",
      tabs: [RB_TAB],
      localStore: { installId: "inst-9" },
    });
    vi.stubGlobal("chrome", chromeStub);

    const res = await sw.sendHeartbeat();
    expect(res.ok).toBe(true);

    const hb = captured.find((m) => m.url?.includes("/extension/heartbeat"));
    expect(hb).toBeTruthy();
    const body = JSON.parse(hb?.init?.body ?? "{}") as Record<string, unknown>;
    expect(body).toMatchObject({
      version: "0.0.0",
      fbUserId: "fb-cookie-123",
      installId: "inst-9",
    });
  });

  it("reports fbUserId null when signed out of Facebook", async () => {
    const { chromeStub, captured } = chromeWithCapture({
      fbCookie: null,
      tabs: [RB_TAB],
      localStore: { installId: "inst-9" },
    });
    vi.stubGlobal("chrome", chromeStub);

    await sw.sendHeartbeat();

    const hb = captured.find((m) => m.url?.includes("/extension/heartbeat"));
    const body = JSON.parse(hb?.init?.body ?? "{}") as Record<string, unknown>;
    expect(body.fbUserId).toBeNull();
  });

  it("generates and persists an installId on first use", async () => {
    const { chromeStub } = chromeWithCapture({ tabs: [RB_TAB] });
    vi.stubGlobal("chrome", chromeStub);

    const first = await sw.getInstallId();
    expect(first).toBeTruthy();

    const store = (await chromeStub.storage.local.get("installId")) as {
      installId?: string;
    };
    expect(store.installId).toBe(first);
    expect(await sw.getInstallId()).toBe(first);
  });

  it("registers the uninstall URL carrying the install id", async () => {
    const { chromeStub } = chromeWithCapture({
      tabs: [RB_TAB],
      localStore: { installId: "inst-9" },
    });
    const urls: string[] = [];
    chromeStub.runtime.setUninstallURL = vi.fn(async (url: string) => {
      urls.push(url);
    });
    vi.stubGlobal("chrome", chromeStub);

    const onInstalled = bootChrome.runtime.onInstalled.addListener.mock
      .calls[0][0] as () => void;
    onInstalled();

    await vi.waitFor(() => expect(urls.length).toBeGreaterThan(0));
    expect(urls[0]).toBe(
      "https://rentbamboo.com/api/marketplace/extension/uninstall?installId=inst-9",
    );
  });
});

describe("install token auth (direct API without an RB tab)", () => {
  it("token present: direct fetch works with no RentBamboo tab open", async () => {
    const chromeStub = makeChrome({
      localStore: { rbExtToken: "tok-1" },
      tabs: [],
    });
    vi.stubGlobal("chrome", chromeStub);
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
      jsonResponse({ message: "OK", status: 200, data: { listingId: "L1" } }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const res = await sw.getState();

    expect(res).toMatchObject({ ok: true, data: { listingId: "L1" } });
    expect(chromeStub.tabs.query).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://rentbamboo.com/api/marketplace/extension/state");
    expect(init.headers).toMatchObject({ Authorization: "Bearer tok-1" });
  });

  it("sends the manifest version on the todo request (update banner/notice)", async () => {
    const chromeStub = makeChrome({
      localStore: { rbExtToken: "tok-1" },
      tabs: [],
    });
    vi.stubGlobal("chrome", chromeStub);
    const fetchMock = vi.fn(async () =>
      jsonResponse({ message: "OK", status: 200, data: { groups: [], update: {} } }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const res = await sw.getTodo();

    expect(res.ok).toBe(true);
    const [url] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(
      "https://rentbamboo.com/api/marketplace/extension/todo?version=0.0.0",
    );
  });

  it("no token + RB tab: bootstraps a token once via the bridge, then uses direct fetch", async () => {
    const chromeStub = makeChrome({
      tabs: [RB_TAB],
      tokenResponse: {
        ok: true,
        status: 200,
        body: { message: "OK", status: 200, data: { token: "tok-boot" } },
      },
    });
    vi.stubGlobal("chrome", chromeStub);
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
      // No RentBamboo session via the direct cookie bootstrap: it must fall
      // through to the RB-tab bridge and mint the token there.
      if (url.endsWith("/api/marketplace/extension/token")) {
        return jsonResponse(
          { message: "Unauthorized", status: 401, data: null },
          401,
        );
      }
      return jsonResponse({ message: "OK", status: 200, data: { ok: true } });
    });
    vi.stubGlobal("fetch", fetchMock);

    const res = await sw.getState();

    expect(res).toMatchObject({ ok: true, data: { ok: true } });
    const store = (await chromeStub.storage.local.get("rbExtToken")) as {
      rbExtToken?: string;
    };
    expect(store.rbExtToken).toBe("tok-boot");
    // One direct-bootstrap attempt (401), then the state call with the token.
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [url, init] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(url).toContain("/api/marketplace/extension/state");
    expect(init.headers).toMatchObject({ Authorization: "Bearer tok-boot" });
    // Token came through the RB-tab bridge POST (direct bootstrap found none);
    // the state call did not.
    expect(
      chromeStub.__fetches.some(
        (f) =>
          f.url.includes("/api/marketplace/extension/token") &&
          f.init?.method === "POST",
      ),
    ).toBe(true);
    expect(
      chromeStub.__fetches.some((f) =>
        f.url.includes("/api/marketplace/extension/state"),
      ),
    ).toBe(false);
  });

  it("401 on direct fetch clears the token and falls back to the RB-tab bridge", async () => {
    const chromeStub = makeChrome({
      localStore: { rbExtToken: "tok-stale" },
      tabs: [RB_TAB],
      tokenResponse: { ok: false, status: 404, body: { message: "Not found", data: null } },
      apiResponse: () => ({
        ok: true,
        status: 200,
        body: { message: "OK", status: 200, data: { value: 42 } },
      }),
    });
    vi.stubGlobal("chrome", chromeStub);
    const fetchMock = vi.fn(async () =>
      jsonResponse({ message: "Unauthorized", status: 401, data: null }, 401),
    );
    vi.stubGlobal("fetch", fetchMock);

    const res = await sw.getState();

    expect(res).toMatchObject({ ok: true, data: { value: 42 } });
    const store = (await chromeStub.storage.local.get("rbExtToken")) as {
      rbExtToken?: string;
    };
    expect(store.rbExtToken).toBeUndefined();
    expect(
      chromeStub.__fetches.some((f) =>
        f.url.includes("/api/marketplace/extension/token"),
      ),
    ).toBe(true);
    expect(
      chromeStub.__fetches.some((f) =>
        f.url.includes("/api/marketplace/extension/state"),
      ),
    ).toBe(true);
  });

  it("401 on direct fetch re-bootstraps a fresh token once and retries directly", async () => {
    const chromeStub = makeChrome({
      localStore: { rbExtToken: "tok-stale" },
      tabs: [RB_TAB],
      tokenResponse: {
        ok: true,
        status: 200,
        body: { message: "OK", status: 200, data: { token: "tok-fresh" } },
      },
    });
    vi.stubGlobal("chrome", chromeStub);
    // The stale token 401s; the direct-cookie bootstrap finds no RB session
    // (no RB cookies in this stub, token endpoint 401s), so the RB-tab bridge
    // mints the fresh token and the retry succeeds directly.
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/api/marketplace/extension/token")) {
        return jsonResponse(
          { message: "Unauthorized", status: 401, data: null },
          401,
        );
      }
      const auth = (init?.headers as Record<string, string> | undefined)
        ?.Authorization;
      if (auth === "Bearer tok-stale") {
        return jsonResponse(
          { message: "Unauthorized", status: 401, data: null },
          401,
        );
      }
      return jsonResponse({ message: "OK", status: 200, data: { value: 7 } });
    });
    vi.stubGlobal("fetch", fetchMock);

    const res = await sw.getState();

    expect(res).toMatchObject({ ok: true, data: { value: 7 } });
    const store = (await chromeStub.storage.local.get("rbExtToken")) as {
      rbExtToken?: string;
    };
    expect(store.rbExtToken).toBe("tok-fresh");
    const freshCall = fetchMock.mock.calls.find(
      ([, init]) =>
        (init?.headers as Record<string, string> | undefined)?.Authorization ===
        "Bearer tok-fresh",
    );
    expect(freshCall?.[0]).toContain("/api/marketplace/extension/state");
    // No state call through the bridge — retry succeeded directly.
    expect(
      chromeStub.__fetches.some((f) =>
        f.url.includes("/api/marketplace/extension/state"),
      ),
    ).toBe(false);
  });

  it("no token + no RB tab + no RB cookies: tries the token endpoint, then returns no-rb-tab", async () => {
    const chromeStub = makeChrome({ tabs: [] });
    vi.stubGlobal("chrome", chromeStub);
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
      jsonResponse({ message: "Unauthorized", status: 401, data: null }, 401),
    );
    vi.stubGlobal("fetch", fetchMock);

    const res = await sw.getState();

    expect(res).toMatchObject({ ok: false, reason: "no-rb-tab" });
    // Only the credentialed token-bootstrap attempt hit the network — no
    // cookie header because the profile holds no RentBamboo cookies.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://rentbamboo.com/api/marketplace/extension/token");
    expect(init.credentials).toBe("include");
  });

  it("no token + no RB tab: bootstraps from the browser's RB cookies and calls the API directly", async () => {
    const chromeStub = makeChrome({
      tabs: [],
      rbCookies: [
        { name: "__session", value: "sess-secret" },
        { name: "__client_uat", value: "1" },
      ],
    });
    vi.stubGlobal("chrome", chromeStub);
    const fetchMock = vi
      .fn()
      // Credentialed fetch: SameSite kept the Clerk cookie off this request.
      .mockResolvedValueOnce(
        jsonResponse({ message: "Unauthorized", status: 401, data: null }, 401),
      )
      // Explicit cookie header: the token route verifies the session.
      .mockResolvedValueOnce(
        jsonResponse({ message: "OK", status: 200, data: { token: "tok-cookie" } }),
      )
      // The API call itself rides the install token.
      .mockResolvedValueOnce(
        jsonResponse({ message: "OK", status: 200, data: { listingId: "L9" } }),
      );
    vi.stubGlobal("fetch", fetchMock);

    const res = await sw.getState();

    expect(res).toMatchObject({ ok: true, data: { listingId: "L9" } });
    // Never needed an RB tab.
    expect(chromeStub.tabs.query).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const [tokenUrl, tokenInit] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(tokenUrl).toBe("https://rentbamboo.com/api/marketplace/extension/token");
    expect(tokenInit.headers).toMatchObject({
      "x-rb-session-cookies": "__session=sess-secret; __client_uat=1",
    });
    const [stateUrl, stateInit] = fetchMock.mock.calls[2] as [string, RequestInit];
    expect(stateUrl).toBe("https://rentbamboo.com/api/marketplace/extension/state");
    expect(stateInit.headers).toMatchObject({ Authorization: "Bearer tok-cookie" });
    const store = (await chromeStub.storage.local.get("rbExtToken")) as {
      rbExtToken?: string;
    };
    expect(store.rbExtToken).toBe("tok-cookie");
    // The cookie value never reaches the extension log.
    expect(JSON.stringify(await readLog())).not.toContain("sess-secret");
  });

  it("no token + no RB tab: a credentialed token fetch alone is enough", async () => {
    const chromeStub = makeChrome({ tabs: [] });
    vi.stubGlobal("chrome", chromeStub);
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({ message: "OK", status: 200, data: { token: "tok-cred" } }),
      )
      .mockResolvedValueOnce(
        jsonResponse({ message: "OK", status: 200, data: { value: 5 } }),
      );
    vi.stubGlobal("fetch", fetchMock);

    const res = await sw.getState();

    expect(res).toMatchObject({ ok: true, data: { value: 5 } });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(chromeStub.tabs.query).not.toHaveBeenCalled();
    const [tokenUrl, tokenInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(tokenUrl).toBe("https://rentbamboo.com/api/marketplace/extension/token");
    // The bootstrap carries the install id so each Chrome profile keeps its
    // own token instead of rotating the member's other installs.
    const body = JSON.parse(String(tokenInit.body)) as { installId?: string };
    expect(typeof body.installId).toBe("string");
    expect(body.installId).toBeTruthy();
  });

  it("property links: a 401 on the direct fetch keeps the token and falls back to the bridge (no rotation)", async () => {
    const chromeStub = makeChrome({
      localStore: { rbExtToken: "tok-1" },
      tabs: [RB_TAB],
    });
    vi.stubGlobal("chrome", chromeStub);
    // Old backend: insert-links only accepts the Clerk session, so the bearer
    // direct call 401s. That must NOT clear/rotate the good install token.
    const fetchMock = vi.fn(async () =>
      jsonResponse({ message: "Unauthorized", status: 401, data: null }, 401),
    );
    vi.stubGlobal("fetch", fetchMock);

    const res = await sw.getPropertyLinks("t1");

    expect(res).toMatchObject({ ok: true });
    const store = (await chromeStub.storage.local.get("rbExtToken")) as {
      rbExtToken?: string;
    };
    expect(store.rbExtToken).toBe("tok-1");
    // Only the one direct attempt hit fetch — no token bootstrap, no rotation.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(
      chromeStub.__fetches.some((f) =>
        f.url.includes("/api/marketplace/extension/token"),
      ),
    ).toBe(false);
    // The bridge answered the call instead.
    expect(
      chromeStub.__fetches.some((f) =>
        f.url.includes("/api/teams/properties/insert-links"),
      ),
    ).toBe(true);
  });

  it("concurrent calls with no token share one bootstrap (no rotation race)", async () => {
    const chromeStub = makeChrome({ tabs: [] });
    vi.stubGlobal("chrome", chromeStub);
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/api/marketplace/extension/token")) {
        return jsonResponse({ message: "OK", status: 200, data: { token: "tok-shared" } });
      }
      expect(init?.headers).toMatchObject({ Authorization: "Bearer tok-shared" });
      return jsonResponse({ message: "OK", status: 200, data: { ok: true } });
    });
    vi.stubGlobal("fetch", fetchMock);

    const [a, b] = await Promise.all([sw.getState(), sw.getState()]);

    expect(a).toMatchObject({ ok: true });
    expect(b).toMatchObject({ ok: true });
    const tokenCalls = fetchMock.mock.calls.filter(([url]) =>
      String(url).endsWith("/api/marketplace/extension/token"),
    );
    expect(tokenCalls).toHaveLength(1);
  });
});

describe("fill watchdog", () => {
  const okReport: FillReport = {
    version: "0.1.0",
    steps: [],
    errors: [],
    next: { found: true, ariaDisabled: null },
    step2: { url: "https://www.facebook.com/marketplace/create/rental", publishFound: true },
    addressUnresolved: false,
  };

  it("fires when no fill report arrives, uploads diagnostics, reports and clears the active job", async () => {
    vi.useFakeTimers();
    const chromeStub = makeChrome({ fbCookie: "123", tabs: [RB_TAB], driverReady: true });
    vi.stubGlobal("chrome", chromeStub);

    const res = await sw.handlePostListing({
      listingId: "L1",
      action: "create",
      payload: TEST_PAYLOAD,
      teamId: "t1",
      accountId: "a1",
    });
    expect(res.ok).toBe(true);
    const sentJob = chromeStub.__sentJobs[0].msg as {
      job: { teamId: string; accountId: string };
    };
    expect(sentJob.job).toMatchObject({ teamId: "t1", accountId: "a1" });

    await vi.advanceTimersByTimeAsync(sw.FILL_WATCHDOG_MS);
    await vi.advanceTimersByTimeAsync(0);

    const entries = await readLog();
    const diag = entries.find((e) => e.event === "fill-watchdog-timeout");
    expect(diag).toBeTruthy();
    expect(diag?.attrs).toMatchObject({
      listingId: "L1",
      jobId: "L1",
      driverReady: true,
      url: "https://www.facebook.com/marketplace/create/rental",
      stage: "filling",
      error: "composer_stalled",
    });
    expect(String(diag?.attrs.errors)).toContain("composer_stalled");
    expect(
      entries.some(
        (e) =>
          e.event === "report" &&
          e.attrs.listingId === "L1" &&
          (e.attrs.outcome as { outcome?: string; message?: string })?.outcome === "error" &&
          (e.attrs.outcome as { message?: string })?.message === "composer_stalled",
      ),
    ).toBe(true);
    expect(
      entries.some((e) => e.event === "log-auto-upload" && e.attrs.listingId === "L1"),
    ).toBe(true);
    expect(
      chromeStub.__fetches.some((f) => f.url.includes("/api/marketplace/extension/log")),
    ).toBe(true);
    const after = (await chromeStub.storage.session.get("activeJob")) as {
      activeJob?: unknown;
    };
    expect(after.activeJob ?? null).toBeNull();
  });

  it("reports driver_no_response when the bridge never saw the driver ready", async () => {
    vi.useFakeTimers();
    const chromeStub = makeChrome({
      fbCookie: "123",
      tabs: [RB_TAB],
      driverReady: false,
      bridgeDriverReady: false,
    });
    vi.stubGlobal("chrome", chromeStub);

    await sw.handlePostListing({
      listingId: "L2",
      action: "create",
      payload: TEST_PAYLOAD,
    });
    await vi.advanceTimersByTimeAsync(sw.FILL_WATCHDOG_MS);
    await vi.advanceTimersByTimeAsync(0);

    const entries = await readLog();
    const diag = entries.find((e) => e.event === "fill-watchdog-timeout");
    expect(diag?.attrs).toMatchObject({
      listingId: "L2",
      driverReady: false,
      stage: "awaiting_driver",
      error: "driver_no_response",
    });
    expect(
      entries.some(
        (e) =>
          e.event === "report" &&
          (e.attrs.outcome as { message?: string })?.message === "driver_no_response",
      ),
    ).toBe(true);
  });

  it("does not fire when a fill report arrives in time", async () => {
    vi.useFakeTimers();
    const chromeStub = makeChrome({ fbCookie: "123", tabs: [RB_TAB] });
    vi.stubGlobal("chrome", chromeStub);

    await sw.handlePostListing({
      listingId: "L3",
      action: "create",
      payload: TEST_PAYLOAD,
    });
    const tabId = chromeStub.__sentJobs[0].tabId;
    const fill = await sw.handleFillReport(tabId, okReport);
    expect(fill.ok).toBe(true);

    await vi.advanceTimersByTimeAsync(sw.FILL_WATCHDOG_MS + 5_000);
    await vi.advanceTimersByTimeAsync(0);

    const entries = await readLog();
    expect(entries.some((e) => e.event === "fill-watchdog-timeout")).toBe(false);
    expect(entries.some((e) => e.event === "report")).toBe(false);
    const active = (await chromeStub.storage.session.get("activeJob")) as {
      activeJob?: { stage?: string };
    };
    expect(active.activeJob).toMatchObject({ listingId: "L3", stage: "fill_reported" });
  });
});

describe("failure diagnostics auto-upload", () => {
  it("auto-uploads the log once per job on fill failure (dedupe)", async () => {
    const chromeStub = makeChrome({ fbCookie: "123", tabs: [RB_TAB] });
    vi.stubGlobal("chrome", chromeStub);
    const badReport: FillReport = {
      version: "0.1.0",
      steps: [],
      errors: ["photos: boom"],
      next: { found: false, ariaDisabled: null },
      step2: { url: "https://www.facebook.com/marketplace/create/rental", publishFound: false },
      addressUnresolved: false,
    };

    await sw.handlePostListing({
      listingId: "L1",
      action: "create",
      payload: TEST_PAYLOAD,
    });
    const tabId = chromeStub.__sentJobs[0].tabId;
    await sw.handleFillReport(tabId, badReport);

    const entries = await readLog();
    const autoUploads = () =>
      entries.filter((e) => e.event === "log-auto-upload" && e.attrs.listingId === "L1");
    expect(autoUploads()).toHaveLength(1);
    const logPostsAfterFirst = chromeStub.__fetches.filter((f) =>
      f.url.includes("/api/marketplace/extension/log"),
    ).length;
    expect(logPostsAfterFirst).toBeGreaterThan(0);

    // Same listing fails again: no second automatic upload for this job.
    await sw.handlePostListing({
      listingId: "L1",
      action: "create",
      payload: TEST_PAYLOAD,
    });
    const tabId2 = chromeStub.__sentJobs[1].tabId;
    await sw.handleFillReport(tabId2, badReport);

    const entriesAfter = await readLog();
    expect(
      entriesAfter.filter(
        (e) => e.event === "log-auto-upload" && e.attrs.listingId === "L1",
      ),
    ).toHaveLength(1);
    expect(
      chromeStub.__fetches.filter((f) =>
        f.url.includes("/api/marketplace/extension/log"),
      ).length,
    ).toBe(logPostsAfterFirst);
  });

  it("auto-uploads on a failed publish outcome and clears the active job", async () => {
    const chromeStub = makeChrome({ fbCookie: "123", tabs: [RB_TAB] });
    vi.stubGlobal("chrome", chromeStub);

    await sw.handlePostListing({
      listingId: "L4",
      action: "create",
      payload: TEST_PAYLOAD,
    });
    const tabId = chromeStub.__sentJobs[0].tabId;
    const outcome = await sw.handlePublishOutcome(tabId, {
      outcome: "error",
      message: "draft_not_detected_timeout",
    });

    expect(outcome.ok).toBe(true);
    const entries = await readLog();
    expect(
      entries.some((e) => e.event === "log-auto-upload" && e.attrs.listingId === "L4"),
    ).toBe(true);
    expect(
      chromeStub.__fetches.some((f) =>
        f.url.includes("/api/marketplace/extension/log"),
      ),
    ).toBe(true);
    const active = (await chromeStub.storage.session.get("activeJob")) as {
      activeJob?: unknown;
    };
    expect(active.activeJob ?? null).toBeNull();
  });
});
