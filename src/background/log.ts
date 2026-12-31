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
/** Listings whose failure diagnostics were already auto-uploaded. */
const AUTO_UPLOAD_KEY = "rbLogAutoUploaded";
/** Keep the dedupe registry bounded (newest entries win). */
const AUTO_UPLOAD_MAX = 200;

/** Keys/query params that must never leave the extension in logs. */
const SECRET_KEY_RE =
  /(token|secret|password|passwd|cookie|authorization|auth|session|api[_-]?key|credential|bearer|clerk|__session)/i;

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

/** Scrub bearer tokens and common credential shapes out of free text. */
export function redactString(input: string, maxLen = 500): string {
  return String(input ?? "")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]")
    .replace(
      /\b(access_token|refresh_token|__clerk_ticket|token|secret|password|passwd|cookie|session|__session|__client_uat|api[_-]?key)"?(\s*[=:]\s*)"?([^"&\s,}]+)"?/gi,
      "$1$2[redacted]",
    )
    .slice(0, maxLen);
}

/** Keep origin/path for diagnostics while scrubbing credentials in the URL. */
export function redactUrl(url: string, maxLen = 300): string {
  try {
    const u = new URL(url);
    u.username = "";
    u.password = "";
    for (const key of Array.from(u.searchParams.keys())) {
      if (SECRET_KEY_RE.test(key)) u.searchParams.set(key, "[redacted]");
    }
    return redactString(u.toString(), maxLen);
  } catch {
    return redactString(url, maxLen);
  }
}

/**
 * The backend `/extension/log` schema accepts flat primitive attrs (max 20
 * keys) only. Flatten/stringify nested values, drop undefined, and redact any
 * credential-looking keys so diagnostics can never leak tokens.
 */
export function sanitizeLogAttrs(
  attrs: Record<string, unknown> | undefined,
): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  if (!attrs || typeof attrs !== "object") return out;
  let count = 0;
  for (const [key, value] of Object.entries(attrs)) {
    if (count >= 20) break;
    if (value == null) continue;
    let clean: string | number | boolean;
    if (SECRET_KEY_RE.test(key)) {
      clean = "[redacted]";
    } else if (typeof value === "string") {
      clean = /url|href|uri/i.test(key) ? redactUrl(value, 300) : redactString(value);
    } else if (typeof value === "number") {
      clean = Number.isFinite(value) ? value : String(value);
    } else if (typeof value === "boolean") {
      clean = value;
    } else {
      try {
        clean = redactString(JSON.stringify(value));
      } catch {
        clean = "[unserializable]";
      }
    }
    out[key] = clean;
    count += 1;
  }
  return out;
}

/**
 * Push the newest entries to RB's extension-log endpoint (built by the
 * rentbamboo-com agent). One POST per entry with body
 * `{ listingId?, level, event, message, attrs? }`. A 404 just means the
 * endpoint isn't shipped yet — log the failure locally and move on.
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
    const rawAttrs = e.attrs ?? {};
    const attrs = sanitizeLogAttrs(rawAttrs);
    const hasAttrs = Object.keys(attrs).length > 0;
    const rawListingId = rawAttrs.listingId;
    const listingId =
      typeof rawListingId === "string" && rawListingId
        ? redactString(rawListingId, 128)
        : undefined;
    const rawMessage = rawAttrs.message;
    const message = hasAttrs
      ? JSON.stringify(attrs)
      : typeof rawMessage === "string" && rawMessage
        ? redactString(rawMessage, 2000)
        : e.event;
    const res = await rbClient("/api/marketplace/extension/log", {
      method: "POST",
      body: JSON.stringify({
        ...(listingId ? { listingId } : {}),
        level: e.level,
        event: e.event,
        message: message.slice(0, 2000),
        ...(hasAttrs ? { attrs } : {}),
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

async function readAutoUploaded(): Promise<Record<string, number>> {
  try {
    const r = await chrome.storage.local.get(AUTO_UPLOAD_KEY);
    const v = r[AUTO_UPLOAD_KEY];
    return v && typeof v === "object" ? (v as Record<string, number>) : {};
  } catch {
    return {};
  }
}

/** Serializes the check-and-mark so concurrent failures can't double-upload. */
let autoUploadLock: Promise<void> = Promise.resolve();

/**
 * Auto-upload the local diagnostic log on a job failure, at most once per
 * listing (deduped across service-worker restarts in chrome.storage.local).
 * Manual "Send log to RB" calls sendLogToRb() directly and is unaffected.
 */
export async function uploadLogOnceForJob(
  listingId: string,
  trigger: string,
): Promise<{
  uploaded: boolean;
  skipped?: "no-listing" | "already-uploaded";
  ok?: boolean;
  sent?: number;
  failed?: number;
  reason?: string;
}> {
  if (!listingId) return { uploaded: false, skipped: "no-listing" };
  const previous = autoUploadLock;
  let releaseLock!: () => void;
  autoUploadLock = new Promise<void>((resolve) => {
    releaseLock = resolve;
  });
  let shouldUpload = false;
  try {
    await previous;
    const map = await readAutoUploaded();
    if (map[listingId] != null) return { uploaded: false, skipped: "already-uploaded" };
    map[listingId] = Date.now();
    const entries = Object.entries(map)
      .sort((a, b) => b[1] - a[1])
      .slice(0, AUTO_UPLOAD_MAX);
    try {
      await chrome.storage.local.set({ [AUTO_UPLOAD_KEY]: Object.fromEntries(entries) });
    } catch {
      // Never let the dedupe registry failure block the diagnostic upload.
    }
    shouldUpload = true;
  } finally {
    releaseLock();
  }
  if (!shouldUpload) return { uploaded: false, skipped: "already-uploaded" };
  await log("info", "log-auto-upload", {
    listingId,
    trigger: redactString(trigger, 120),
  });
  const res = await sendLogToRb();
  return { uploaded: true, ...res };
}
