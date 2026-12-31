import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearLog,
  log,
  readLog,
  sendLogToRb,
  setRbClient,
  uploadLogOnceForJob,
} from "./log";

type LocalStore = Record<string, unknown>;

/** Minimal in-memory chrome.storage.local, matching the calls log.ts makes. */
function makeChrome() {
  const store = new Map<string, unknown>();
  return {
    storage: {
      local: {
        get: vi.fn(async (key: string | null) => {
          if (key == null) return Object.fromEntries(store);
          const out: LocalStore = {};
          for (const k of [key]) if (store.has(k)) out[k] = store.get(k);
          return out;
        }),
        set: vi.fn(async (obj: LocalStore) => {
          for (const [k, v] of Object.entries(obj)) store.set(k, v);
        }),
        remove: vi.fn(async (key: string) => {
          store.delete(key);
        }),
      },
    },
  };
}

describe("log ring buffer", () => {
  beforeEach(() => {
    vi.stubGlobal("chrome", makeChrome());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("stamps ts, level, event and attrs", async () => {
    await log("error", "boom", { reason: "test" });
    const entries = await readLog();
    expect(entries).toHaveLength(1);
    expect(entries[0].level).toBe("error");
    expect(entries[0].event).toBe("boom");
    expect(entries[0].attrs).toEqual({ reason: "test" });
    expect(typeof entries[0].ts).toBe("number");
  });

  it("keeps the newest 300 entries and drops the oldest", async () => {
    for (let i = 0; i < 350; i++) {
      await log("info", `evt-${i}`, { i });
    }
    const entries = await readLog();
    expect(entries).toHaveLength(300);
    expect(entries[0].event).toBe("evt-50");
    expect(entries[entries.length - 1].event).toBe("evt-349");
  });

  it("filters by level", async () => {
    await log("info", "a");
    await log("warn", "b");
    await log("error", "c");
    await log("warn", "d");
    expect((await readLog("warn")).map((e) => e.event)).toEqual(["b", "d"]);
    expect((await readLog("error")).map((e) => e.event)).toEqual(["c"]);
    expect((await readLog("info")).map((e) => e.event)).toEqual(["a"]);
    expect(await readLog()).toHaveLength(4);
  });

  it("clears the log", async () => {
    await log("info", "a");
    await log("warn", "b");
    await clearLog();
    expect(await readLog()).toEqual([]);
  });
});

describe("log upload", () => {
  let posts: Array<{ path: string; body: Record<string, unknown> }>;

  beforeEach(() => {
    vi.stubGlobal("chrome", makeChrome());
    posts = [];
    setRbClient(async (path, init) => {
      posts.push({
        path,
        body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {},
      });
      return { ok: true, status: 200, data: null };
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("auto-uploads once per listing job and skips duplicates", async () => {
    await log("warn", "fill-report", { listingId: "L1", errors: ["boom"] });

    const first = await uploadLogOnceForJob("L1", "fill_error");
    expect(first).toMatchObject({ uploaded: true, ok: true });
    const logPosts = () =>
      posts.filter((p) => p.path === "/api/marketplace/extension/log");
    const afterFirst = logPosts().length;
    expect(afterFirst).toBeGreaterThan(0);

    const second = await uploadLogOnceForJob("L1", "watchdog_timeout");
    expect(second).toMatchObject({ uploaded: false, skipped: "already-uploaded" });
    expect(logPosts().length).toBe(afterFirst);

    const other = await uploadLogOnceForJob("L2", "fill_error");
    expect(other.uploaded).toBe(true);
    expect(logPosts().length).toBeGreaterThan(afterFirst);
  });

  it("manual sendLogToRb still uploads after an automatic upload", async () => {
    await log("warn", "fill-report", { listingId: "L1", errors: ["boom"] });
    await uploadLogOnceForJob("L1", "fill_error");
    const afterAuto = posts.filter(
      (p) => p.path === "/api/marketplace/extension/log",
    ).length;
    const manual = await sendLogToRb();
    expect(manual.ok).toBe(true);
    expect(
      posts.filter((p) => p.path === "/api/marketplace/extension/log").length,
    ).toBeGreaterThan(afterAuto);
  });

  it("includes listingId top-level and redacts secrets/tokens", async () => {
    await log("error", "diag", {
      listingId: "L9",
      token: "super-secret-token",
      authorization: "Bearer abc.def.ghi",
      url: "https://www.facebook.com/marketplace/create/rental?token=secret123&ok=1",
      nested: { password: "hunter2" },
    });
    await sendLogToRb();

    const post = posts.find(
      (p) =>
        p.path === "/api/marketplace/extension/log" && p.body.event === "diag",
    );
    expect(post).toBeTruthy();
    expect(post?.body.listingId).toBe("L9");
    const serialized = JSON.stringify(post?.body);
    expect(serialized).not.toContain("super-secret-token");
    expect(serialized).not.toContain("secret123");
    expect(serialized).not.toContain("abc.def.ghi");
    expect(serialized).not.toContain("hunter2");
    expect(serialized).toContain("[redacted]");
    const attrs = post?.body.attrs as Record<string, unknown>;
    expect(attrs.token).toBe("[redacted]");
    expect(attrs.authorization).toBe("[redacted]");
    expect(typeof attrs.nested).toBe("string");
    expect(String(post?.body.message).length).toBeGreaterThan(0);
  });

  it("redacts Clerk sign-in tickets embedded in error text", async () => {
    await log("warn", "rb", {
      path: "/api/marketplace/extension/todo",
      reason:
        "tab 1 (http://localhost:3000/sign-in?__clerk_ticket=eyJhbGciOi.abc.def): timed out",
    });
    await sendLogToRb();

    const post = posts.find(
      (p) =>
        p.path === "/api/marketplace/extension/log" && p.body.event === "rb",
    );
    expect(post).toBeTruthy();
    const serialized = JSON.stringify(post?.body);
    expect(serialized).not.toContain("eyJhbGciOi.abc.def");
    expect(serialized).toContain("__clerk_ticket=[redacted]");
  });
});
