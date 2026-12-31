/**
 * Extension service worker. Owns the RB API client (rides the member's Clerk
 * session via `credentials: "include"`), the per-tab job session, photo
 * fetching, and claim/report lifecycle. No tokens are stored anywhere — the
 * extension is authorized by the member's live RentBamboo session.
 */
import type { FbJob, FillReport } from "../shared/types";
import {
  clearLog,
  log,
  redactString,
  redactUrl,
  sendLogToRb,
  setRbClient,
  uploadLogOnceForJob,
  type LogLevel,
} from "./log";

const RB_BASE_DEFAULT = "https://rentbamboo.com";
const EXT_TOKEN_KEY = "rbExtToken";

async function getRbBase(): Promise<string> {
  const r = await chrome.storage.local.get("rbBase");
  return (r.rbBase as string) || RB_BASE_DEFAULT;
}

/* ── Install token (unattended API auth) ───────────────────────── */

async function getExtToken(): Promise<string | null> {
  try {
    const r = await chrome.storage.local.get(EXT_TOKEN_KEY);
    const v = r[EXT_TOKEN_KEY];
    return typeof v === "string" && v ? v : null;
  } catch {
    return null;
  }
}

async function setExtToken(token: string): Promise<void> {
  try {
    await chrome.storage.local.set({ [EXT_TOKEN_KEY]: token });
  } catch {
    // storage unavailable — direct fetch still works for this call
  }
}

async function clearExtToken(): Promise<void> {
  try {
    await chrome.storage.local.remove(EXT_TOKEN_KEY);
  } catch {
    // ignore
  }
}

function unwrapEnvelope<T>(body: unknown): T {
  if (body && typeof body === "object" && "data" in body) {
    return (body as { data: T }).data;
  }
  return body as T;
}

/**
 * Call an RB endpoint directly from the service worker with the install
 * bearer token (no RentBamboo tab needed).
 */
async function directRbFetch<T>(
  url: string,
  init: RequestInit | undefined,
  token: string,
): Promise<{ status: number; result: ApiResult<T> }> {
  try {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
    };
    if (init?.body) headers["Content-Type"] = "application/json";
    const res = await fetch(url, {
      method: init?.method,
      headers,
      body: init?.body,
    });
    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    const envelope = body as { message?: string; data?: unknown } | null;
    if (!res.ok) {
      return {
        status: res.status,
        result: { ok: false, status: res.status, data: null, reason: envelope?.message },
      };
    }
    return {
      status: res.status,
      result: { ok: true, status: res.status, data: unwrapEnvelope<T>(body) },
    };
  } catch (e) {
    return {
      status: 0,
      result: { ok: false, status: 0, data: null, reason: `network: ${(e as Error).message}` },
    };
  }
}

/**
 * Token bootstrap request body. The install id lets the backend keep one
 * active token per install (browser profile) instead of one per member, so
 * two installs signed into the same RentBamboo account never rotate each
 * other's token.
 */
async function bootstrapBody(): Promise<string> {
  const installId = await getInstallId().catch(() => undefined);
  return JSON.stringify(installId ? { installId } : {});
}

/**
 * Exchange the member's live RB-tab session for an install token via the
 * same-origin bridge. Returns null when the endpoint isn't available yet or
 * no bridge answers — callers then keep using the bridge path.
 */
async function bootstrapExtToken(
  base: string,
  tabs: chrome.tabs.Tab[],
): Promise<string | null> {
  const url = `${base}/api/marketplace/extension/token`;
  const requestBody = await bootstrapBody();
  for (const tab of tabs) {
    try {
      await ensureRbBridge(tab.id!);
      const res = await sendTabMessage<{
        ok: boolean;
        status: number;
        body: unknown;
        error?: string;
      }>(tab.id!, {
        type: "rb-fetch",
        url,
        init: { method: "POST", body: requestBody },
      });
      if (!res || res.error || !res.ok) continue;
      const body = res.body as
        | { data?: { token?: unknown }; token?: unknown }
        | null
        | undefined;
      const token = body?.data?.token ?? body?.token;
      if (typeof token === "string" && token) {
        await setExtToken(token);
        await log("info", "rb-token", { event: "bootstrapped" });
        return token;
      }
    } catch {
      // try the next tab / fall back to the bridge path
    }
  }
  await log("warn", "rb-token", { event: "bootstrap-failed" });
  return null;
}

/**
 * Mint the install token straight from the service worker using the
 * RentBamboo cookies this Chrome profile already holds — no RentBamboo tab
 * open, no bridge. Until 0.5.13 the token could only be bootstrapped through
 * an open RB tab, so a member whose RB tab was closed never authenticated:
 * no heartbeat, no claim, dashboard "not connected". Two attempts:
 *   1. a credentialed fetch (works when Chrome sends the Clerk cookie on
 *      the extension's request);
 *   2. the cookies read via chrome.cookies and passed in the header the token
 *      route verifies (works where SameSite keeps the cookie off the fetch).
 * The cookie value is never logged.
 */
async function bootstrapExtTokenDirect(base: string): Promise<string | null> {
  const url = `${base}/api/marketplace/extension/token`;
  const requestBody = await bootstrapBody();
  const asToken = (body: unknown): string | null => {
    const b = body as { data?: { token?: unknown }; token?: unknown } | null;
    const t = b?.data?.token ?? b?.token;
    return typeof t === "string" && t ? t : null;
  };
  const remember = async (token: string, event: string): Promise<string> => {
    await setExtToken(token);
    await log("info", "rb-token", { event });
    return token;
  };

  try {
    const res = await fetch(url, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: requestBody,
    });
    if (res.ok) {
      const token = asToken(await res.json().catch(() => null));
      if (token) return remember(token, "bootstrapped-direct");
    }
  } catch {
    // fall through to the explicit-cookie attempt
  }

  try {
    const cookies = await chrome.cookies.getAll({ url: base });
    const header = (cookies ?? [])
      .filter((c) => c?.name && typeof c.value === "string")
      .map((c) => `${c.name}=${c.value}`)
      .join("; ");
    if (header) {
      const res = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-rb-session-cookies": header.slice(0, 8000),
        },
        body: requestBody,
      });
      if (res.ok) {
        const token = asToken(await res.json().catch(() => null));
        if (token) return remember(token, "bootstrapped-cookie");
      }
    }
  } catch {
    // fall through to the RB-tab path
  }

  return null;
}

/**
 * Mint (or reuse) the install token, deduped across concurrent callers.
 *
 * Every bootstrap rotates the token stored for this install, so two
 * overlapping bootstraps (popup + heartbeat + auto-publish alarm all fire at
 * once) would invalidate each other's token and leave every caller 401ing in
 * a loop. All callers share one in-flight bootstrap, and a caller whose stale
 * token was already replaced by another caller reuses the new token instead
 * of minting yet another one.
 */
let tokenBootstrapInFlight: Promise<string | null> | null = null;

async function getFreshExtToken(base: string, staleToken: string | null): Promise<string | null> {
  const current = await getExtToken();
  if (current && current !== staleToken) return current;
  if (!tokenBootstrapInFlight) {
    tokenBootstrapInFlight = (async () => {
      try {
        if (staleToken) await clearExtToken();
        const direct = await bootstrapExtTokenDirect(base);
        if (direct) return direct;
        const tabs = await findRbTabs(base);
        if (!tabs.length) return null;
        return await bootstrapExtToken(base, tabs);
      } finally {
        tokenBootstrapInFlight = null;
      }
    })();
  }
  return tokenBootstrapInFlight;
}

/* ── RB API client ─────────────────────────────────────────────── */

interface ApiResult<T> {
  ok: boolean;
  status: number;
  data: T | null;
  reason?: string;
}

/** Extension-auth API surface: accepts the install bearer token. */
function isExtensionApi(path: string): boolean {
  return path.startsWith("/api/marketplace/extension/");
}

/**
 * Routes that can ride a stored install token. The property-links route
 * accepts it on current backends, but older backends 401 a bearer there —
 * that must fall back to the bridge WITHOUT rotating a perfectly good token.
 */
function acceptsStoredToken(path: string): boolean {
  return isExtensionApi(path) || path.startsWith("/api/teams/properties/insert-links");
}

async function rbRaw<T>(path: string, init?: RequestInit): Promise<ApiResult<T>> {
  try {
    const base = await getRbBase();
    const url = `${base}${path}`;
    const extensionApi = isExtensionApi(path);

    // 1. Bearer-token direct fetch: works with no RentBamboo tab open.
    if (acceptsStoredToken(path)) {
      const token = await getExtToken();
      if (token) {
        const direct = await directRbFetch<T>(url, init, token);
        if (direct.status !== 401) return direct.result;
        await log("warn", "rb-token", { event: "unauthorized", path });
        // Only extension-auth routes accept the install token; a 401 on any
        // other route (old backend) says nothing about the token's validity,
        // so keep it and let the bridge answer.
        if (extensionApi) {
          // 2. Unattended bootstrap: the member's RentBamboo cookies in this
          // Chrome profile (then an open RB tab) mint a fresh token — no open
          // tab needed. Deduped so concurrent callers never rotate each
          // other's token.
          const fresh = await getFreshExtToken(base, token);
          if (fresh) {
            const retry = await directRbFetch<T>(url, init, fresh);
            if (retry.status !== 401) return retry.result;
            await log("warn", "rb-token", { event: "unauthorized", path });
            const stored = await getExtToken();
            if (stored === fresh) await clearExtToken();
          }
        }
      } else if (extensionApi) {
        // No token yet: bootstrap from cookies, then an open RB tab.
        const boot = await getFreshExtToken(base, null);
        if (boot) {
          const direct = await directRbFetch<T>(url, init, boot);
          if (direct.status !== 401) return direct.result;
          await log("warn", "rb-token", { event: "unauthorized", path });
          const stored = await getExtToken();
          if (stored === boot) await clearExtToken();
        }
      }
    }

    // 3. Fallback: an open RentBamboo tab answers through the same-origin
    // bridge (an already-open tab can also bootstrap a token — the member
    // only needs to open the app once).
    const tabs = await findRbTabs(base);
    if (!tabs.length) {
      return { ok: false, status: 0, data: null, reason: "no-rb-tab" };
    }

    // Bridge fallback: same-origin fetch rides the member's Clerk session.
    let lastError = "no bridge listener in any RB tab";
    for (const tab of tabs) {
      try {
        await ensureRbBridge(tab.id!);
        const res = await sendTabMessage<{ ok: boolean; status: number; body: unknown; error?: string }>(
          tab.id!,
          {
            type: "rb-fetch",
            url,
            init: init ? { method: init.method, body: init.body } : undefined,
          },
        );
        if (!res) {
          lastError = `tab ${tab.id} (${redactUrl(tab.url ?? "")}) answered but bridge missing`;
          continue;
        }
        if (res.error) {
          lastError = res.error;
          continue;
        }
        const body = res.body as { message?: string; data?: unknown } | null;
        if (!res.ok) {
          return { ok: false, status: res.status, data: null, reason: body?.message };
        }
        // Unwrap the RB envelope: routes answer { message, status, data }.
        return { ok: true, status: res.status, data: unwrapEnvelope<T>(body) };
      } catch (e) {
        lastError = `tab ${tab.id} (${redactUrl(tab.url ?? "")}): ${(e as Error).message}`;
      }
    }
    return { ok: false, status: 0, data: null, reason: lastError };
  } catch (e) {
    return { ok: false, status: 0, data: null, reason: `network: ${(e as Error).message}` };
  }
}

/** rb() with a log entry for every call: path, status, duration, reason. */
async function rb<T>(path: string, init?: RequestInit): Promise<ApiResult<T>> {
  const startedAt = Date.now();
  const res = await rbRaw<T>(path, init);
  await log(res.ok ? "info" : "warn", "rb", {
    path,
    status: res.status,
    durationMs: Date.now() - startedAt,
    ...(res.ok || !res.reason ? {} : { reason: res.reason }),
  });
  return res;
}

// Give log.ts a handle on the client so sendLogToRb() can POST entries.
setRbClient(rb);

/** Find open tabs on the given RB origin (no match-pattern port quirks). */
async function findRbTabs(base: string): Promise<chrome.tabs.Tab[]> {
  const tabs = await withTimeout(chrome.tabs.query({}), 5000);
  return tabs
    .filter((t) => t.id != null && isRbUrl(t.url ?? "", base))
    .sort((a, b) => Number(b.active) - Number(a.active));
}

/** rentbamboo.com and www.rentbamboo.com are the same app. */
function isRbUrl(url: string, base: string): boolean {
  try {
    const u = new URL(url);
    const b = new URL(base);
    return u.hostname === b.hostname || u.hostname === `www.${b.hostname}`;
  } catch {
    return url.startsWith(base);
  }
}

/**
 * Race a chrome API promise against a timeout. Chrome's tab messaging /
 * scripting promises can hang forever on a tab that is mid-navigation or
 * discarded — without this, the SW stalls and the popup freezes on its
 * loading skeleton.
 */
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}

function sendTabMessage<T>(tabId: number, msg: unknown, timeoutMs = 5000): Promise<T | undefined> {
  return withTimeout(chrome.tabs.sendMessage(tabId, msg) as Promise<T | undefined>, timeoutMs);
}

/**
 * Ensure the RB bridge content script is present in the tab. Content scripts
 * only inject on page load, so an already-open RB tab can be missing the
 * bridge after an extension reload — which is the "Receiving end does not
 * exist" error. If the bridge doesn't answer a ping, inject it directly via
 * chrome.scripting so the tab is usable without a manual reload.
 */
async function ensureRbBridge(tabId: number): Promise<void> {
  try {
    const res = await sendTabMessage<{ ok?: boolean }>(tabId, { type: "ping" });
    if (res?.ok === true) return; // already there
  } catch {
    // fall through to inject
  }
  try {
    await withTimeout(
      chrome.scripting.executeScript({
        target: { tabId },
        files: ["src/content/rb-bridge.js"],
      }),
      4000,
    );
  } catch {
    // The tab may not be an RB page or may be mid-navigation; the caller
    // surfaces a clean error.
  }
}

export async function getState() {
  return rb<unknown>("/api/marketplace/extension/state");
}

export async function getTodo() {
  // Version in the query lets the backend tell current clients (update banner
  // from the response) apart from legacy clients (update notice in capNote).
  // Query works on both the direct bearer path and the RB-tab bridge.
  const version = getManifestVersion();
  const query = version !== "unknown" ? `?version=${encodeURIComponent(version)}` : "";
  return rb<unknown>(`/api/marketplace/extension/todo${query}`);
}

export async function getPropertyLinks(teamId: string) {
  return rb<unknown>(
    `/api/teams/properties/insert-links?teamId=${encodeURIComponent(teamId)}`,
  );
}

/**
 * Presence ping: the dashboard's Extension card reads the account's
 * `extension.lastHeartbeatAt` and shows Online while it stays fresh
 * (5-minute window). Fire-and-forget — presence is never logged or
 * alerted; an offline card IS the failure mode.
 */
export async function sendHeartbeat() {
  const fbUserId = await getFbUserId();
  const installId = await getInstallId().catch(() => undefined);
  return rb<unknown>("/api/marketplace/extension/heartbeat", {
    method: "POST",
    body: JSON.stringify({
      version: chrome.runtime.getManifest().version,
      fbUserId,
      installId,
    }),
  });
}

/* ── Install identity & uninstall signal ───────────────────────── */

const INSTALL_ID_KEY = "installId";

/**
 * UUID generated at install, persisted locally, and sent with every API
 * call. Lets RB count distinct installs and attribute activity per
 * install; the uninstall URL carries it so removals are observable too.
 */
export async function getInstallId(): Promise<string> {
  const existing = await chrome.storage.local.get(INSTALL_ID_KEY);
  if (typeof existing[INSTALL_ID_KEY] === "string") {
    return existing[INSTALL_ID_KEY];
  }
  const id = crypto.randomUUID();
  await chrome.storage.local.set({ [INSTALL_ID_KEY]: id });
  return id;
}

/**
 * Point Chrome's uninstall-survey URL at RB's uninstall endpoint. Chrome
 * opens it when the extension is removed — the only uninstall signal an
 * extension gets. Best-effort: telemetry must never break startup.
 */
async function setUninstallUrl(): Promise<void> {
  try {
    const base = await getRbBase();
    const installId = await getInstallId();
    await chrome.runtime.setUninstallURL(
      `${base}/api/marketplace/extension/uninstall?installId=${encodeURIComponent(installId)}`,
    );
  } catch {
    // ignore — the uninstall signal is best-effort
  }
}

export async function claim(listingId: string, fbUserId: string) {
  const r = await rb<unknown>("/api/marketplace/extension/claim", {
    method: "POST",
    body: JSON.stringify({ listingId, fbUserId }),
  });
  await log(r.ok ? "info" : "warn", "claim", {
    listingId,
    status: r.status,
    ...(r.ok || !r.reason ? {} : { reason: r.reason }),
  });
  return r;
}

export async function release(listingId: string, reason?: string) {
  const r = await rb<unknown>("/api/marketplace/extension/release", {
    method: "POST",
    body: JSON.stringify(reason ? { listingId, reason } : { listingId }),
  });
  await log(r.ok ? "info" : "warn", "release", {
    listingId,
    status: r.status,
    ...(r.ok || !r.reason ? {} : { reason: r.reason }),
  });
  return r;
}

export async function report(listingId: string, outcome: Record<string, unknown>) {
  const r = await rb<unknown>("/api/marketplace/extension/report", {
    method: "POST",
    body: JSON.stringify({ listingId, outcome }),
  });
  await log(r.ok ? "info" : "warn", "report", {
    listingId,
    outcome,
    ...(r.ok || !r.reason ? {} : { status: r.status, reason: r.reason }),
  });
  return r;
}

export async function getFbUserId(): Promise<string | null> {
  try {
    const cookie = await chrome.cookies.get({ url: "https://www.facebook.com", name: "c_user" });
    return cookie?.value ?? null;
  } catch (e) {
    // A thrown cookies.get() is an extension failure, not "signed out".
    await log("error", "fb-user-id", {
      reason: e instanceof Error ? e.message : String(e),
    });
    return null;
  }
}

/* ── Per-tab job session ───────────────────────────────────────── */

const FB_COMPOSER_URL = "https://www.facebook.com/marketplace/create/rental";

interface ActiveJob {
  listingId: string;
  tabId: number;
  claimedAt: number;
  teamId?: string;
  accountId?: string;
  mode?: "publish" | "draft";
  /** Lifecycle stage for watchdog diagnostics (e.g. awaiting_driver, filling). */
  stage?: string;
  /** Last known tab URL (redacted before upload). */
  url?: string;
  /** Whether the bridge reported the MAIN-world driver as ready. */
  driverReady?: boolean;
  lastError?: string;
  errors?: string[];
  deliveredAt?: number;
  /** Durable deadline so a suspended/restarted SW still catches stalls. */
  watchdogAt?: number;
}

async function getActive(): Promise<ActiveJob | null> {
  const r = await chrome.storage.session.get("activeJob");
  return (r.activeJob as ActiveJob) || null;
}
async function setActive(job: ActiveJob | null) {
  if (!job) clearAllFillWatchdogs();
  await chrome.storage.session.set({ activeJob: job });
}

async function updateActiveJob(
  listingId: string,
  patch: Partial<ActiveJob>,
): Promise<ActiveJob | null> {
  const active = await getActive();
  if (!active || active.listingId !== listingId) return null;
  const next = { ...active, ...patch };
  await setActive(next);
  return next;
}

async function clearActiveIf(listingId: string): Promise<void> {
  const cur = await getActive();
  if (cur && cur.listingId === listingId) await setActive(null);
}

/* ── Fill watchdog ─────────────────────────────────────────────── */

/**
 * After `start-job` is handed to the tab, expect a fill report/outcome within
 * this window. Above the driver's 45s composer wait + 5s settle (+ fill), well
 * below the 10-minute claim TTL, so a stalled job surfaces as an explicit
 * error outcome instead of a silent claim-ttl/tab-closed release.
 */
export const FILL_WATCHDOG_MS = 100_000;

const fillWatchdogs = new Map<string, ReturnType<typeof setTimeout>>();

function clearFillWatchdog(listingId: string): void {
  const timer = fillWatchdogs.get(listingId);
  if (timer != null) {
    clearTimeout(timer);
    fillWatchdogs.delete(listingId);
  }
}

function clearAllFillWatchdogs(): void {
  for (const timer of fillWatchdogs.values()) clearTimeout(timer);
  fillWatchdogs.clear();
}

function armFillWatchdog(job: ActiveJob): void {
  clearFillWatchdog(job.listingId);
  const timer = setTimeout(() => {
    fillWatchdogs.delete(job.listingId);
    void onFillWatchdogTimeout(job.listingId, job.tabId);
  }, FILL_WATCHDOG_MS);
  // Don't keep Node's test process alive on an armed watchdog.
  (timer as unknown as { unref?: () => void }).unref?.();
  fillWatchdogs.set(job.listingId, timer);
}

/** Best-effort bridge probe for watchdog diagnostics (driver-ready state). */
async function probeBridge(
  tabId: number,
): Promise<{ driverReady?: boolean; pendingJobId?: string; error?: string }> {
  try {
    const res = await sendTabMessage<{
      ok?: boolean;
      driverReady?: boolean;
      pendingJobId?: string | null;
    }>(tabId, { type: "bridge-status" }, 2000);
    if (res?.ok === true) {
      return {
        driverReady: res.driverReady === true,
        ...(res.pendingJobId ? { pendingJobId: res.pendingJobId } : {}),
      };
    }
    return { error: "bridge-status unavailable" };
  } catch (e) {
    return { error: redactString(e instanceof Error ? e.message : String(e), 200) };
  }
}

async function onFillWatchdogTimeout(listingId: string, tabId: number): Promise<void> {
  try {
    const active = await getActive();
    if (!active || active.listingId !== listingId || active.tabId !== tabId) return;
    clearFillWatchdog(listingId);

    let tabUrl = active.url ?? "";
    let tabError: string | undefined;
    try {
      const tab = await chrome.tabs.get(tabId);
      tabUrl = tab.url ?? tabUrl;
    } catch (e) {
      tabError = redactString(e instanceof Error ? e.message : String(e), 200);
    }

    const probe = tabError ? {} : await probeBridge(tabId);
    const driverReady = probe.driverReady ?? active.driverReady ?? false;
    const stage = active.stage ?? "delivered";
    const reason = driverReady ? "composer_stalled" : "driver_no_response";
    const errors = [
      reason,
      ...(active.errors ?? []),
      ...(active.lastError ? [active.lastError] : []),
      ...(tabError ? [`tab: ${tabError}`] : []),
      ...(probe.error ? [`bridge: ${probe.error}`] : []),
    ];
    const errorText = errors.length ? redactString(errors.join("; "), 400) : "none";
    const elapsedMs = Date.now() - (active.deliveredAt ?? active.claimedAt);

    // A single durable, redacted snapshot entry — compressed into the last
    // 50 entries that sendLogToRb() / uploadLogOnceForJob() pushes.
    await log("error", "fill-watchdog-timeout", {
      listingId,
      jobId: listingId,
      tabId,
      ...(active.teamId ? { teamId: active.teamId } : {}),
      ...(active.accountId ? { accountId: active.accountId } : {}),
      mode: active.mode ?? "assisted",
      driverReady,
      url: redactUrl(tabUrl),
      stage,
      errors: errorText,
      error: reason,
      elapsedMs,
      ...(probe.pendingJobId ? { pendingJobId: probe.pendingJobId } : {}),
      extensionVersion: getManifestVersion(),
    });
    await updateActiveJob(listingId, {
      stage: "watchdog_timeout",
      url: redactUrl(tabUrl),
      driverReady,
      lastError: reason,
    });
    await uploadLogOnceForJob(listingId, "watchdog_timeout");

    const reported = await report(listingId, { outcome: "error", message: reason });
    if (reported.ok) {
      await clearActiveIf(listingId);
      await log("info", "fill-watchdog-handled", { listingId, reason, action: "reported" });
      return;
    }
    await log("warn", "fill-watchdog-report-failed", {
      listingId,
      reason,
      status: reported.status,
      ...(reported.reason ? { reportReason: reported.reason } : {}),
    });
    if (reported.status === 0 || reported.status >= 500) {
      // Keep the error outcome queued so the retry alarm reports it once RB is
      // reachable again; clear the local active job so the queue isn't blocked.
      await enqueuePendingOutcome(listingId, { outcome: "error", message: reason });
      await clearActiveIf(listingId);
      return;
    }
    // Terminal report failure (e.g. claim already gone): release with the same
    // reason so the backend still records an explicit release cause.
    const rel = await release(listingId, reason);
    await log(rel.ok ? "warn" : "error", "fill-watchdog-release-fallback", {
      listingId,
      reason,
      released: rel.ok,
      status: rel.status,
      ...(rel.ok || !rel.reason ? {} : { releaseReason: rel.reason }),
    });
    await clearActiveIf(listingId);
  } catch (e) {
    await log("error", "fill-watchdog-error", {
      listingId,
      reason: redactString(e instanceof Error ? e.message : String(e), 200),
    });
    await clearActiveIf(listingId);
  }
}

function getManifestVersion(): string {
  try {
    return chrome.runtime.getManifest().version;
  } catch {
    return "unknown";
  }
}

/* ── Messages from popup / content ─────────────────────────────── */

chrome.runtime.onMessage.addListener((msg: unknown, sender, sendResponse) => {
  const m = msg as {
    type?: string;
    job?: FbJob;
    report?: FillReport;
    tabId?: number;
    base?: string;
    teamId?: string;
    outcome?: Record<string, unknown>;
    level?: LogLevel;
    event?: string;
    attrs?: Record<string, unknown>;
    message?: string;
    row?: {
      listingId: string;
      action: "create" | "edit" | "remove";
      payload: FbJob["payload"];
      fbItemId?: string | null;
      fbListingUrl?: string | null;
      mode?: "publish" | "draft";
      teamId?: string;
      accountId?: string;
    };
  } | null;

  if (m?.type === "get-fb-user-id") {
    getFbUserId().then((id) => sendResponse(id));
    return true;
  }

  if (m?.type === "rb-todo") {
    getTodo().then((r) => sendResponse(r));
    return true;
  }

  if (m?.type === "rb-property-links" && typeof m.teamId === "string") {
    getPropertyLinks(m.teamId).then((r) => sendResponse(r));
    return true;
  }

  if (m?.type === "rb-state") {
    getState().then((r) => sendResponse(r));
    return true;
  }

  if (m?.type === "ping-bridge") {
    getRbBase()
      .then(async (base) => {
        const tabs = await findRbTabs(base);
        const results: { tabId: number; url: string; bridge: boolean }[] = [];
        for (const t of tabs) {
          await ensureRbBridge(t.id!);
          try {
            const res = await sendTabMessage<{ ok?: boolean }>(t.id!, { type: "ping" });
            results.push({ tabId: t.id!, url: t.url ?? "", bridge: res?.ok === true });
          } catch {
            results.push({ tabId: t.id!, url: t.url ?? "", bridge: false });
          }
        }
        sendResponse({ ok: true, base, tabs: results });
      })
      .catch((e) => sendResponse({ ok: false, reason: String(e) }));
    return true;
  }

  if (m?.type === "get-rb-base") {
    getRbBase().then((base) => sendResponse(base));
    return true;
  }

  if (m?.type === "get-dup-blocked") {
    getDupBlocked().then((map) => sendResponse(map));
    return true;
  }

  if (m?.type === "open-rb") {
    getRbBase()
      .then(async (base) => {
        const existing = await findRbTabs(base);
        if (existing.length) {
          await chrome.tabs.update(existing[0].id!, { active: true });
        } else {
          await chrome.tabs.create({ url: base, active: true });
        }
        sendResponse({ ok: true });
      })
      .catch((e) => sendResponse({ ok: false, reason: String(e) }));
    return true;
  }

  if (m?.type === "set-rb-base" && typeof m.base === "string") {
    chrome.storage.local
      .set({ rbBase: m.base || RB_BASE_DEFAULT })
      .then(() => sendResponse({ ok: true, base: m.base || RB_BASE_DEFAULT }));
    return true;
  }

  if (m?.type === "post-listing" && m.row) {
    const row = m.row;
    // Look up the row's group in the todo feed to enforce the daily cap
    // client-side as a backstop (the feed already gates it server-side).
    // Fails open when the cap can't be determined — claim + backend remain
    // the authoritative gates.
    getTodo()
      .then((todoRes) => {
        let cap: { postedToday: number; maxPerDay: number } | undefined;
        let teamId = row.teamId;
        let accountId = row.accountId;
        if (todoRes.ok) {
          const data = todoRes.data as { groups?: TodoGroup[] } | null;
          const group = data?.groups?.find((g) =>
            (g.rows ?? []).some((r) => r.listingId === row.listingId),
          );
          if (group) {
            teamId = teamId || group.teamId;
            accountId = accountId || group.accountId;
          }
          if (group && group.maxPerDay != null) {
            cap = { postedToday: group.postedToday ?? 0, maxPerDay: group.maxPerDay };
          }
        }
        return handlePostListing({ ...row, teamId, accountId }, cap);
      })
      .then((r) => sendResponse(r))
      .catch((e) => sendResponse({ ok: false, reason: String(e) }));
    return true;
  }

  if (m?.type === "start-job" && m.job) {
    handleStartJob(m.job, m.tabId).then((r) => sendResponse(r));
    return true;
  }

  if (m?.type === "fill-report" && m.report && sender.tab?.id) {
    handleFillReport(sender.tab.id, m.report).then((r) => sendResponse(r));
    return true;
  }

  if (m?.type === "publish-outcome" && m.outcome && sender.tab?.id) {
    handlePublishOutcome(sender.tab.id, m.outcome as Record<string, unknown>).then((r) =>
      sendResponse(r),
    );
    return true;
  }

  if (m?.type === "release") {
    handleRelease(m.job?.listingId ?? "").then((r) => sendResponse(r));
    return true;
  }

  if (m?.type === "rb-log" && m.level && m.event) {
    const level: LogLevel = m.level === "warn" || m.level === "error" ? m.level : "info";
    log(level, m.event, {
      ...(m.attrs ?? {}),
      ...(m.message ? { message: m.message } : {}),
    }).then(() => sendResponse({ ok: true }));
    return true;
  }

  if (m?.type === "log-clear") {
    clearLog().then(() => sendResponse({ ok: true }));
    return true;
  }

  if (m?.type === "log-send") {
    sendLogToRb().then((r) => sendResponse(r));
    return true;
  }

  return undefined;
});

/**
 * Delivery failed before the bridge accepted start-job (no bridge listener,
 * bridge rejected, messaging threw). Report an explicit error instead of
 * leaving the claim to rot until claim-ttl.
 */
async function handleDeliveryFailure(
  listingId: string,
  reason: string,
  url: string,
  error: string,
): Promise<void> {
  const active = await getActive();
  if (!active || active.listingId !== listingId) return;
  clearFillWatchdog(listingId);
  await log("error", "delivery-failed", {
    listingId,
    jobId: listingId,
    tabId: active.tabId,
    ...(active.teamId ? { teamId: active.teamId } : {}),
    ...(active.accountId ? { accountId: active.accountId } : {}),
    driverReady: false,
    url: redactUrl(url),
    stage: "delivery_failed",
    errors: redactString(error || reason, 300),
    error: reason,
  });
  await uploadLogOnceForJob(listingId, "delivery_failure");
  const reported = await report(listingId, { outcome: "error", message: reason });
  if (reported.ok) {
    await clearActiveIf(listingId);
    return;
  }
  if (reported.status === 0 || reported.status >= 500) {
    await enqueuePendingOutcome(listingId, { outcome: "error", message: reason });
    await clearActiveIf(listingId);
    return;
  }
  await release(listingId, reason);
  await clearActiveIf(listingId);
}

/**
 * Hand a prepared job to the tab's bridge, arm the fill watchdog once the
 * bridge accepts it, and fail loudly (report + release fallback) when the
 * job never reaches the bridge.
 */
async function deliverJobToTab(
  job: FbJob,
  tabId: number,
  wait: { ok: boolean; url: string; error: string },
): Promise<{ ok: boolean; delivered?: boolean; tabUrl?: string; lastError?: string }> {
  if (!wait.ok) {
    await updateActiveJob(job.listingId, {
      stage: "bridge_wait_failed",
      url: wait.url,
      lastError: wait.error,
    });
    await handleDeliveryFailure(job.listingId, "driver_no_response", wait.url, wait.error);
    return { ok: true, delivered: false, tabUrl: wait.url, lastError: wait.error };
  }
  try {
    const res = await sendTabMessage<{ ok?: boolean; delivered?: boolean }>(tabId, {
      type: "start-job",
      job,
    });
    const accepted = res?.ok === true;
    const driverReady = res?.delivered === true;
    await log(accepted ? "info" : "warn", "bridge-delivery", {
      listingId: job.listingId,
      tabId,
      delivered: accepted,
      ...(accepted ? { driverReady } : {}),
    });
    if (!accepted) {
      await updateActiveJob(job.listingId, {
        stage: "delivery_failed",
        url: wait.url,
        driverReady: false,
        lastError: "bridge rejected start-job",
      });
      await handleDeliveryFailure(
        job.listingId,
        "driver_no_response",
        wait.url,
        "bridge rejected start-job",
      );
      return {
        ok: true,
        delivered: false,
        tabUrl: wait.url,
        lastError: "bridge rejected start-job",
      };
    }
    await updateActiveJob(job.listingId, {
      stage: driverReady ? "filling" : "awaiting_driver",
      url: wait.url,
      driverReady,
      deliveredAt: Date.now(),
      watchdogAt: Date.now() + FILL_WATCHDOG_MS,
    });
    const active = await getActive();
    if (active && active.listingId === job.listingId) armFillWatchdog(active);
    return { ok: true, delivered: true, tabUrl: wait.url };
  } catch (e) {
    const message = (e as Error).message;
    await log("warn", "bridge-delivery", {
      listingId: job.listingId,
      tabId,
      delivered: false,
      error: message,
    });
    await updateActiveJob(job.listingId, {
      stage: "delivery_failed",
      url: wait.url,
      driverReady: false,
      lastError: message,
    });
    await handleDeliveryFailure(job.listingId, "driver_no_response", wait.url, message);
    return { ok: true, delivered: false, tabUrl: wait.url, lastError: message };
  }
}

async function handleStartJob(
  job: FbJob,
  tabId?: number,
): Promise<{ ok: boolean; reason?: string; delivered?: boolean; tabUrl?: string; lastError?: string }> {
  if (!tabId) return { ok: false, reason: "no tab" };
  const fbUserId = await getFbUserId();
  if (!fbUserId) {
    return { ok: false, reason: "not signed into Facebook" };
  }
  const claimRes = await claim(job.listingId, fbUserId);
  if (!claimRes.ok) {
    return { ok: false, reason: claimRes.reason ?? `claim failed (${claimRes.status})` };
  }
  await setActive({
    listingId: job.listingId,
    tabId,
    claimedAt: Date.now(),
    teamId: job.teamId ?? "",
    accountId: job.accountId ?? "",
    mode: job.mode,
    stage: "claimed",
  });
  // Download the listing's photos up front: the MAIN-world driver injects
  // data URLs into FB's file input.
  const photos = await photosToDataUrls(job.payload.photos ?? []);
  const fillJob: FbJob = { ...job, payload: { ...job.payload, photos } };
  const wait = await waitForBridge(tabId);
  await log(wait.ok ? "info" : "warn", "bridge-wait", {
    listingId: job.listingId,
    tabId,
    ok: wait.ok,
    url: wait.url,
    ...(wait.ok ? {} : { error: wait.error }),
  });
  return deliverJobToTab(fillJob, tabId, wait);
}

/** The popup's single-click path: claim → take over an FB tab → fill. */
export async function handlePostListing(
  row: {
    listingId: string;
    action: "create" | "edit" | "remove";
    payload: FbJob["payload"];
    fbItemId?: string | null;
    fbListingUrl?: string | null;
    mode?: "publish" | "draft";
    teamId?: string;
    accountId?: string;
  },
  cap?: { postedToday: number; maxPerDay: number },
): Promise<{ ok: boolean; reason?: string; delivered?: boolean; tabUrl?: string; lastError?: string }> {
  const fbUserId = await getFbUserId();
  if (!fbUserId) {
    return { ok: false, reason: "not signed into Facebook" };
  }
  // Duplicate-blocked backstop: once FB refuses a listing as a duplicate,
  // the extension never re-posts it. The backend may keep offering it until
  // it clears the row; the member sees the same friendly refusal.
  if ((await getDupBlocked())[row.listingId]) {
    return {
      ok: false,
      reason:
        "Facebook blocked this listing as a duplicate — it's paused and will clear from your queue.",
    };
  }
  // Daily-cap backstop (defense in depth): the backend already gates the
  // feed, but the extension refuses too so a stale feed can never over-post.
  // Only "create" counts against the cap; edits/removals pass through.
  if (cap && row.action === "create" && cap.maxPerDay > 0 && cap.postedToday >= cap.maxPerDay) {
    return {
      ok: false,
      reason: "Today's posting limit is reached — more posting unlocks tomorrow.",
    };
  }
  const claimRes = await claim(row.listingId, fbUserId);
  if (!claimRes.ok) {
    return { ok: false, reason: claimRes.reason ?? `claim failed (${claimRes.status})` };
  }

  const tabId = await findOrCreateFbTab();
  const job: FbJob = {
    listingId: row.listingId,
    teamId: row.teamId ?? "",
    accountId: row.accountId ?? "",
    action: row.action,
    payload: { ...row.payload, photos: [] },
    fbItemId: row.fbItemId,
    fbListingUrl: row.fbListingUrl,
  };
  // Thread the automation mode through to the driver; the popup passes
  // nothing for now, so the assisted-publish path stays mode-less.
  job.mode = row.mode;
  await setActive({
    listingId: row.listingId,
    tabId,
    claimedAt: Date.now(),
    teamId: job.teamId,
    accountId: job.accountId,
    mode: job.mode,
    stage: "claimed",
  });

  const photos = await photosToDataUrls(row.payload.photos ?? []);
  job.payload = { ...job.payload, photos };

  const wait = await waitForBridge(tabId);
  await log(wait.ok ? "info" : "warn", "bridge-wait", {
    listingId: row.listingId,
    tabId,
    ok: wait.ok,
    url: wait.url,
    ...(wait.ok ? {} : { error: wait.error }),
  });
  return deliverJobToTab(job, tabId, wait);
}

/**
 * Prefer an existing composer tab; otherwise open a fresh one. NEVER
 * navigate an arbitrary facebook.com tab — that hijacks the member's live
 * FB session mid-activity (ban risk) and the member closes the surprised
 * tab, which releases the claim seconds after it was made.
 */
async function findOrCreateFbTab(): Promise<number> {
  const tabs = await chrome.tabs.query({});
  const composer = tabs.find(
    (t) => t.id != null && (t.url ?? "").includes("/marketplace/create"),
  );
  if (composer) {
    await chrome.tabs.update(composer.id!, { url: FB_COMPOSER_URL, active: true });
    return composer.id!;
  }
  const tab = await chrome.tabs.create({ url: FB_COMPOSER_URL, active: true });
  return tab.id!;
}

/** Poll the tab until its bridge content script answers (no load-event races). */
async function waitForBridge(
  tabId: number,
  timeoutMs = 25000,
): Promise<{ ok: boolean; url: string; error: string }> {
  const start = Date.now();
  let url = "";
  let lastError = "";
  while (Date.now() - start < timeoutMs) {
    try {
      const tab = await chrome.tabs.get(tabId);
      url = tab.url ?? "";
      const res = await sendTabMessage<{ ok?: boolean }>(tabId, { type: "ping" });
      if (res?.ok === true) return { ok: true, url, error: "" };
    } catch (e) {
      lastError = (e as Error).message;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  return { ok: false, url, error: lastError };
}

/**
 * Download the payload's photo URLs and return them as data URLs, which is
 * what the MAIN-world driver injects into FB's file input. A photo that
 * can't be fetched is skipped (never blocks the fill).
 */
async function photosToDataUrls(urls: string[]): Promise<string[]> {
  const out: string[] = [];
  let skipped = 0;
  for (const u of urls) {
    try {
      const res = await fetch(u);
      if (!res.ok) {
        skipped += 1;
        continue;
      }
      const bytes = new Uint8Array(await res.arrayBuffer());
      let bin = "";
      for (let i = 0; i < bytes.length; i += 0x8000) {
        bin += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + 0x8000)));
      }
      out.push("data:image/jpeg;base64," + btoa(bin));
    } catch {
      skipped += 1;
    }
  }
  if (skipped > 0) {
    await log("warn", "photos-skipped", { skipped, total: urls.length });
  }
  return out;
}

export async function handleFillReport(tabId: number, fillReport: FillReport) {
  const active = await getActive();
  if (!active || active.tabId !== tabId) return { ok: false, reason: "no active job for tab" };
  clearFillWatchdog(active.listingId);
  await updateActiveJob(active.listingId, {
    stage: "fill_reported",
    watchdogAt: undefined,
    errors: fillReport.errors,
    ...(fillReport.errors.length ? { lastError: fillReport.errors[0] } : {}),
  });
  const failed = fillReport.addressUnresolved || fillReport.errors.length > 0;
  await log(failed ? "warn" : "info", "fill-report", {
    listingId: active.listingId,
    ...(active.teamId ? { teamId: active.teamId } : {}),
    ...(active.accountId ? { accountId: active.accountId } : {}),
    steps: fillReport.steps,
    errors: fillReport.errors,
    next: fillReport.next,
    step2: fillReport.step2,
    addressUnresolved: fillReport.addressUnresolved,
  });
  // The fill completing is not a terminal state — the row stays claimed
  // while the member reviews. Only an unresolved address is fatal to the
  // fill: report it so the backoff requeues the row for a retry.
  if (fillReport.addressUnresolved) {
    const r = await report(active.listingId, { outcome: "error", message: "address_unresolved" });
    await uploadLogOnceForJob(active.listingId, "address_unresolved");
    await clearActiveIf(active.listingId);
    return { ok: r.ok, reason: r.reason };
  }
  // Composer breakage (photos, fields, etc.): hand it to RB's backoff ladder
  // like any worker error instead of leaving the row hanging.
  if (fillReport.errors.length > 0) {
    const r = await report(active.listingId, {
      outcome: "error",
      message: "fill incomplete: " + fillReport.errors.slice(0, 3).join("; "),
    });
    await uploadLogOnceForJob(active.listingId, "fill_error");
    if (r.ok) await clearActiveIf(active.listingId);
    return { ok: r.ok, reason: r.reason };
  }
  return { ok: true };
}

/* ── Pending publish outcomes ──────────────────────────────────── */

interface PendingOutcome {
  id: string;
  listingId: string;
  outcome: Record<string, unknown>;
  queuedAt: number;
}

const PENDING_KEY = "pendingOutcomes";

async function getPending(): Promise<PendingOutcome[]> {
  try {
    const r = await chrome.storage.session.get(PENDING_KEY);
    const v = r[PENDING_KEY];
    return Array.isArray(v) ? (v as PendingOutcome[]) : [];
  } catch {
    return [];
  }
}

async function setPending(list: PendingOutcome[]): Promise<void> {
  try {
    await chrome.storage.session.set({ [PENDING_KEY]: list });
  } catch (e) {
    await log("error", "pending-store", {
      reason: e instanceof Error ? e.message : String(e),
    });
  }
}

async function enqueuePendingOutcome(
  listingId: string,
  outcome: Record<string, unknown>,
): Promise<string> {
  const pending = await getPending();
  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  pending.push({ id, listingId, outcome, queuedAt: Date.now() });
  await setPending(pending);
  return id;
}

function isFailureOutcome(outcome: Record<string, unknown>): boolean {
  return (
    outcome.outcome === "error" ||
    outcome.outcome === "failed" ||
    Boolean(outcome.error)
  );
}

export async function handlePublishOutcome(tabId: number, outcome: Record<string, unknown>) {
  const active = await getActive();
  if (!active || active.tabId !== tabId) return { ok: false, reason: "no active job for tab" };
  const listingId = active.listingId;
  clearFillWatchdog(listingId);
  await updateActiveJob(listingId, {
    stage: "publish_outcome",
    watchdogAt: undefined,
    ...(isFailureOutcome(outcome)
      ? { lastError: String(outcome.message ?? "error") }
      : {}),
  });
  // A duplicate refusal is a hard stop: remember it so the row is never
  // re-posted, and the 2-day sweep can ask RB to clear it from the queue.
  if (outcome.outcome === "error" && /duplicate/i.test(String(outcome.message ?? ""))) {
    await markDupBlocked(listingId);
  }
  // Persist first: if the report fails or the SW dies mid-call, the retry
  // alarm still owns the outcome — the bridge only claims success when we
  // answer { ok: true }.
  const id = await enqueuePendingOutcome(listingId, outcome);
  const r = await report(listingId, outcome);
  if (r.ok) {
    const rest = (await getPending()).filter((p) => p.id !== id);
    await setPending(rest);
    await clearActiveIf(listingId);
    if (isFailureOutcome(outcome)) {
      await uploadLogOnceForJob(listingId, "publish_outcome_error");
    }
    return { ok: true };
  }
  if (isFailureOutcome(outcome)) {
    await uploadLogOnceForJob(listingId, "publish_outcome_error");
  }
  return { ok: false, reason: r.reason };
}

/** Retry every queued outcome; failures stay queued for the next tick. */
async function drainPendingOutcomes(): Promise<void> {
  const pending = await getPending();
  if (!pending.length) return;
  const remaining: PendingOutcome[] = [];
  for (const p of pending) {
    const r = await report(p.listingId, p.outcome);
    if (r.ok) {
      // The outcome is terminal for that claim — drop the local job too.
      const active = await getActive();
      if (active && active.listingId === p.listingId) await setActive(null);
    } else if (r.status === 400 || r.status === 404 || r.status === 409) {
      // Terminal rejection (claim gone / invalid payload): retrying forever
      // would wedge the queue. Drop it with a local warning instead.
      await log("warn", "pending-dropped", {
        listingId: p.listingId,
        status: r.status,
        ...(r.reason ? { reason: r.reason } : {}),
      });
    } else {
      remaining.push(p); // report() already rb-logged the failure
    }
  }
  await setPending(remaining);
}

/* ── Duplicate-blocked registry ─────────────────────────────────── */

const DUP_KEY = "dupBlocked";
/** Two days: if FB's duplicate refusal isn't resolved by then, ask RB to clear it. */
const DUP_CLEAR_MS = 48 * 60 * 60 * 1000;

interface DupEntry {
  blockedAt: number;
  /** True once the 2-day terminal report reached RB (never re-report). */
  terminalReported?: boolean;
}

async function getDupBlocked(): Promise<Record<string, DupEntry>> {
  try {
    const r = await chrome.storage.local.get(DUP_KEY);
    const v = r[DUP_KEY];
    return v && typeof v === "object" ? (v as Record<string, DupEntry>) : {};
  } catch {
    return {};
  }
}

/** Remember a duplicate refusal forever: the extension never re-posts it. */
async function markDupBlocked(listingId: string): Promise<void> {
  const map = await getDupBlocked();
  if (map[listingId]) return;
  map[listingId] = { blockedAt: Date.now() };
  await chrome.storage.local.set({ [DUP_KEY]: map });
  await log("info", "dup-blocked", { listingId });
}

/**
 * Two-day rule: when a duplicate-blocked listing is still unresolved after
 * 48h, send RB a terminal report so the row can be cleared from the queue.
 * The local suppression stays regardless — a duplicate-blocked listing is
 * never re-posted by this extension.
 */
export async function sweepDupBlocked(now = Date.now()): Promise<void> {
  const map = await getDupBlocked();
  let changed = false;
  for (const [listingId, entry] of Object.entries(map)) {
    if (entry.terminalReported) continue;
    if (now - entry.blockedAt < DUP_CLEAR_MS) continue;
    const r = await report(listingId, {
      outcome: "error",
      message: "duplicate_unresolved_48h",
    });
    if (r.ok) {
      entry.terminalReported = true;
      changed = true;
    } else {
      await log("warn", "dup-sweep", {
        listingId,
        reason: r.reason ?? `status ${r.status}`,
      });
    }
  }
  if (changed) await chrome.storage.local.set({ [DUP_KEY]: map });
}

async function handleRelease(listingId: string) {
  const active = await getActive();
  if (!active) return { ok: true };
  if (listingId && active.listingId !== listingId) return { ok: true };
  const r = await release(active.listingId, "manual");
  if (r.ok) {
    await setActive(null);
    return { ok: true };
  }
  // Keep the job so the retry alarm can release it later.
  await log("warn", "release-failed", {
    listingId: active.listingId,
    trigger: "manual",
    status: r.status,
    reason: r.reason,
  });
  return { ok: false, reason: r.reason };
}

/**
 * Release an active job, keeping it in place on failure so the retry alarms
 * can release it later (a failed release must never silently strand the row).
 */
async function tryReleaseActive(active: ActiveJob, trigger: string): Promise<boolean> {
  const r = await release(active.listingId, trigger);
  if (r.ok) {
    await setActive(null);
    return true;
  }
  await log("warn", "release-failed", {
    listingId: active.listingId,
    trigger,
    status: r.status,
    reason: r.reason,
  });
  return false;
}

/** If an active job's tab is gone (its release failed when it closed), retry. */
async function retryOrphanedRelease(): Promise<void> {
  const active = await getActive();
  if (!active) return;
  try {
    await chrome.tabs.get(active.tabId); // throws when the tab is gone
  } catch {
    await tryReleaseActive(active, "retry-orphan");
  }
}

/* ── Auto-publish alarm loop ───────────────────────────────────── */

/** The shape of one row inside a `/extension/todo` group (backend-sorted oldest-first). */
interface TodoRow {
  listingId: string;
  action: "create" | "edit" | "remove";
  payload: FbJob["payload"];
  fbItemId?: string | null;
  fbListingUrl?: string | null;
  scheduledAt?: string | null;
}

/** The shape of one group inside a `/extension/todo` response. */
interface TodoGroup {
  teamId: string;
  accountId?: string;
  autoPublish?: boolean;
  autoDraft?: boolean;
  rows?: TodoRow[];
  /** Backend-reported daily posting counts — displayed and used as the
   * client-side cap backstop (the backend feed remains authoritative). */
  postedToday?: number;
  maxPerDay?: number;
}

/** Guards overlapping alarm ticks (1-min period vs. a slow fill). */
let autoPublishInFlight = false;

/**
 * The opt-in automation alarm loop: for every team whose account has
 * `autoPublish === true` (auto-post) or `autoDraft === true` (auto-draft),
 * claim the oldest due `create` row and hand it to the
 * same claim → fill → publish/draft path the popup uses. Creates only —
 * edits and removals stay human-assisted. Any missing precondition (a job
 * already active, FB signed out, no RB tab) is a quiet no-op, not an error.
 */
export async function runAutoPublish(): Promise<void> {
  if (autoPublishInFlight) return;
  autoPublishInFlight = true;
  try {
    const active = await getActive();
    if (active) {
      await log("info", "auto-publish", { skipped: "active-job" });
      return;
    }
    const fbUserId = await getFbUserId();
    if (!fbUserId) {
      await log("warn", "auto-publish/precondition", {
        reason: "not signed into Facebook",
      });
      return;
    }
    const todoRes = await getTodo();
    if (!todoRes.ok) {
      await log("warn", "auto-publish/precondition", {
        reason: todoRes.reason ?? `todo failed (${todoRes.status})`,
      });
      return;
    }
    const data = todoRes.data as { groups?: TodoGroup[] } | null;
    const groups = data?.groups ?? [];
    const dupBlocked = await getDupBlocked();
    let claimed = 0;
    for (const group of groups) {
      // Automation mode: auto-post (click Publish) or auto-draft (click
      // "Save draft"). Mutually exclusive on the backend; neither = assisted
      // publish only (no alarm work).
      const mode = group.autoPublish === true ? "publish" : group.autoDraft === true ? "draft" : null;
      if (!mode) continue;
      // Skip teams already at their daily cap — quiet no-op, not an error.
      // (handlePostListing also refuses, so this only avoids noisy warn logs
      // every tick while a capped team still has rows in the feed.)
      if (
        group.maxPerDay != null &&
        group.maxPerDay > 0 &&
        (group.postedToday ?? 0) >= group.maxPerDay
      ) {
        await log("info", "auto-publish", { teamId: group.teamId, skipped: "daily-cap" });
        continue;
      }
      const createRows = (group.rows ?? [])
        .filter((r) => r.action === "create")
        .sort((a, b) => (a.scheduledAt ?? "").localeCompare(b.scheduledAt ?? ""));
      const row = createRows[0];
      if (!row) continue;
      // Never re-post a listing FB already blocked as a duplicate — the
      // backend may keep offering it until the 2-day clear lands.
      if (dupBlocked[row.listingId]) {
        await log("info", "auto-publish", {
          listingId: row.listingId,
          skipped: "duplicate-blocked",
        });
        continue;
      }
      const res = await handlePostListing(
        {
          ...row,
          mode,
          teamId: group.teamId,
          accountId: group.accountId,
        },
        group.maxPerDay != null
          ? { postedToday: group.postedToday ?? 0, maxPerDay: group.maxPerDay }
          : undefined,
      );
      if (res.ok) {
        // One job at a time: `handlePostListing` just claimed a row and set
        // `activeJob`. Claiming a second team in this tick would clobber the
        // active job and drop its fill/publish outcome — stop here and let the
        // next alarm tick pick up the next team.
        claimed += 1;
        break;
      }
      await log("warn", "auto-publish", {
        listingId: row.listingId,
        reason: res.reason ?? "claim failed",
      });
    }
    await log("info", "auto-publish", { claimed });
  } catch (e) {
    await log("error", "auto-publish", {
      reason: e instanceof Error ? e.message : String(e),
    });
  } finally {
    autoPublishInFlight = false;
  }
}

/* ── Tab lifecycle: release a job when its tab closes ──────────── */

chrome.tabs.onRemoved.addListener((tabId) => {
  void (async () => {
    try {
      const active = await getActive();
      if (active && active.tabId === tabId) {
        await tryReleaseActive(active, "tab-closed");
      }
    } catch (e) {
      await log("error", "tab-removed", {
        tabId,
        reason: e instanceof Error ? e.message : String(e),
      });
    }
  })();
});

/**
 * A claim older than this is released so the row returns to the queue.
 * Keep the publish watcher's timeout (driver.ts) under this value.
 */
const CLAIM_TTL_MS = 10 * 60 * 1000;

chrome.alarms.create("claim-ttl", { periodInMinutes: 1 });
chrome.alarms.create("retry-outcomes", { periodInMinutes: 2 });
chrome.alarms.create("heartbeat", { periodInMinutes: 1 });
chrome.alarms.create("auto-publish", { periodInMinutes: 1 });
chrome.alarms.onAlarm.addListener((alarm) => {
  void (async () => {
    try {
      if (alarm.name === "heartbeat") {
        await sendHeartbeat();
      }
      if (alarm.name === "auto-publish") {
        await runAutoPublish();
      }
      if (alarm.name === "claim-ttl") {
        const active = await getActive();
        if (active) {
          // Durable watchdog fallback: if the SW was suspended/restarted the
          // in-memory timer is gone, but the active job still carries its
          // deadline. Handle the stall before claim-ttl silently releases it.
          if (
            active.watchdogAt != null &&
            Date.now() >= active.watchdogAt &&
            !fillWatchdogs.has(active.listingId)
          ) {
            await onFillWatchdogTimeout(active.listingId, active.tabId);
          }
          const stillActive = await getActive();
          if (stillActive && Date.now() - stillActive.claimedAt > CLAIM_TTL_MS) {
            await tryReleaseActive(stillActive, "claim-ttl");
          }
        }
      }
      if (alarm.name === "claim-ttl" || alarm.name === "retry-outcomes") {
        await drainPendingOutcomes();
        await retryOrphanedRelease();
        await sweepDupBlocked();
      }
    } catch (e) {
      await log("error", "alarm", {
        name: alarm.name,
        reason: e instanceof Error ? e.message : String(e),
      });
    }
  })();
});

// Snappy presence: ping right away after install/startup so the dashboard
// flips to Online without waiting for the first alarm tick.
chrome.runtime.onStartup.addListener(() => {
  void sendHeartbeat();
  void setUninstallUrl();
});
chrome.runtime.onInstalled.addListener(() => {
  void sendHeartbeat();
  void setUninstallUrl();
});
