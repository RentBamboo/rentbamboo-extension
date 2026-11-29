/**
 * Ring-buffer log for the service worker. Every extension-side outcome
 * (RB calls, claims, releases, reports, bridge delivery) lands here so the
 * popup's Developer panel and the RB backend can see what actually happened.
 * Storage failures are swallowed — logging must never break a job.
 */

export type LogLevel = "info" | "warn" | "error";

export interface LogEntry {
  ts: number;
  level: LogLevel;
  event: string;
  attrs: Record<string, unknown>;
}

export interface RbResult<T> {
  ok: boolean;
  status: number;
  data: T | null;
  reason?: string;
}

type RbClient = <T>(path: string, init?: RequestInit) => Promise<RbResult<T>>;

const KEY = "rbLog";
const MAX = 300;
/** How many of the newest entries sendLogToRb() pushes to the backend. */
const SEND_COUNT = 50;

/** Serialize read-modify-write cycles so concurrent log() calls can't drop entries. */
let chain: Promise<void> = Promise.resolve();

/** Injected by the service worker (log.ts must not import the SW module). */
let rbClient: RbClient | null = null;

export function setRbClient(fn: RbClient): void {
  rbClient = fn;
}

async function readStored(): Promise<LogEntry[]> {
  try {
    const r = await chrome.storage.local.get(KEY);
    const v = r[KEY];
    return Array.isArray(v) ? (v as LogEntry[]) : [];
  } catch {
    return [];
  }
}

export function log(
  level: LogLevel,
  event: string,
  attrs: Record<string, unknown> = {},
): Promise<void> {
  const entry: LogEntry = { ts: Date.now(), level, event, attrs };
  chain = chain
    .then(async () => {
      try {
        const entries = await readStored();
        entries.push(entry);
        while (entries.length > MAX) entries.shift();
        await chrome.storage.local.set({ [KEY]: entries });
      } catch {
        // never let logging break the service worker
      }
    })
    .catch(() => {});
  return chain;
}

export async function readLog(level?: LogLevel): Promise<LogEntry[]> {
  const entries = await readStored();
  return level ? entries.filter((e) => e.level === level) : entries;
}

export async function clearLog(): Promise<void> {
  try {
    await chrome.storage.local.remove(KEY);
  } catch {
    // ignore
  }
}

/**
 * Push the newest entries to RB's extension-log endpoint (built by the
 * rentbamboo-com agent). One POST per entry with body
 * `{ level, event, message, attrs }`. A 404 just means the endpoint isn't
 * shipped yet — log the failure locally and move on.
 */
export async function sendLogToRb(): Promise<{
  ok: boolean;
  sent: number;
  failed: number;
  reason?: string;
}> {
  const entries = (await readLog()).slice(-SEND_COUNT);
  if (!rbClient) {
    await log("warn", "log-send", { reason: "rb client not wired" });
    return { ok: false, sent: 0, failed: entries.length, reason: "rb client not wired" };
  }
  let sent = 0;
  let failed = 0;
  let lastReason: string | undefined;
  for (const e of entries) {
    const attrs = e.attrs ?? {};
    const hasAttrs = Object.keys(attrs).length > 0;
    const res = await rbClient("/api/marketplace/extension/log", {
      method: "POST",
      body: JSON.stringify({
        level: e.level,
        event: e.event,
        message: hasAttrs ? JSON.stringify(attrs) : undefined,
        attrs: hasAttrs ? attrs : undefined,
      }),
    });
    if (res.ok) {
      sent += 1;
    } else {
      failed += 1;
      lastReason =
        res.status === 404
          ? "log endpoint 404 (not shipped yet)"
          : (res.reason ?? `status ${res.status}`);
    }
  }
  if (failed > 0) {
    await log("warn", "log-send", { sent, failed, reason: lastReason });
    return { ok: false, sent, failed, reason: lastReason };
  }
  await log("info", "log-send", { sent });
  return { ok: true, sent, failed: 0 };
}
