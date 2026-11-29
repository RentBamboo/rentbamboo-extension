import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearLog, log, readLog } from "./log";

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
