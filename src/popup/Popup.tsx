import { useEffect, useRef, useState } from "react";
import type { FbJob } from "../shared/types";
import { isVersionOutdated } from "../shared/version";
import { TeamSelect } from "./ui/team-select";
import { PropertyLinksSection } from "./PropertyLinks";
import "./popup.css";

interface UpdateInfo {
  latestVersion?: string;
  minSupportedVersion?: string;
  storeUrl?: string;
  zipUrl?: string;
  message?: string;
}

interface TodoRow {
  listingId: string;
  title: string;
  price: number;
  action: "create" | "edit" | "remove";
  scheduledAt: string | null;
  payload: FbJob["payload"];
  fbItemId?: string | null;
  fbListingUrl?: string | null;
}

interface TodoGroup {
  teamId: string;
  accountId?: string;
  teamName: string;
  teamLogo: string | null;
  accountName: string;
  fbUserId: string | null;
  postedToday: number;
  maxPerDay: number;
  capNote: string | null;
  /** Earliest FUTURE queued slot (ISO) — null when nothing is slotted ahead. */
  nextScheduledAt: string | null;
  rows: TodoRow[];
}

/** "in 3m" / "in 2h" / "in 1d" for the next scheduled slot. */
function rel(iso: string): string {
  const ms = new Date(iso).getTime() - Date.now();
  if (ms <= 0) return "now";
  const m = Math.round(ms / 60_000);
  if (m < 60) return `in ${m}m`;
  const h = Math.round(m / 60);
  if (h < 24) return `in ${h}h`;
  return `in ${Math.round(h / 24)}d`;
}

/** "Dec 1 · 5:00pm" — the hover-exact twin of rel(). */
function exact(iso: string): string {
  return new Date(iso).toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

const LOCAL_BASE = "http://localhost:3000";
const PROD_BASE = "https://rentbamboo.com";

interface ApiResult<T> {
  ok: boolean;
  status: number;
  data: T | null;
  reason?: string;
}

interface LogEntry {
  ts: number;
  level: "info" | "warn" | "error";
  event: string;
  attrs: Record<string, unknown>;
}

/** The popup is a horizontal pager over these full pages (Marketplace / Profile / Settings). */
const PAGE_COUNT = 3;
const PAGE_LABELS = ["Marketplace", "Profile", "Settings"];

/**
 * Every popup → service-worker message races a timeout so a hung SW (or a
 * hung tab the SW is waiting on) can never freeze the popup on the loading
 * skeleton. Returns null on timeout.
 */
function send<T>(msg: unknown, timeoutMs = 8000): Promise<T | null> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v: T | null) => {
      if (!done) {
        done = true;
        resolve(v);
      }
    };
    chrome.runtime.sendMessage(msg).then(
      (r) => finish(r as T),
      () => finish(null),
    );
    setTimeout(() => finish(null), timeoutMs);
  });
}

export function Popup() {
  // Developer tools are for us, not the customer: the Developer panel (log
  // viewer, "Send log to RB", local-backend toggle) only exists in dev
  // builds. Store builds never see it.
  const isDev = import.meta.env.DEV;
  const [groups, setGroups] = useState<TodoGroup[]>([]);
  const [activeTeamId, setActiveTeamId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState("");
  const [rbBase, setRbBase] = useState<string>(PROD_BASE);
  const [bridgeInfo, setBridgeInfo] = useState<string>("");
  const [fbUserId, setFbUserId] = useState<string | null>(null);
  const [logEntries, setLogEntries] = useState<LogEntry[]>([]);
  const [needsRbTab, setNeedsRbTab] = useState(false);
  const [dupBlocked, setDupBlocked] = useState<Record<string, { blockedAt: number }>>({});
  const [showNotifications, setShowNotifications] = useState(true);
  const [page, setPage] = useState(0);
  const [updateInfo, setUpdateInfo] = useState<UpdateInfo | null>(null);
  const [dismissedUpdate, setDismissedUpdate] = useState<string | null>(null);
  const [isUnpacked, setIsUnpacked] = useState(false);
  const version = chrome.runtime.getManifest().version;
  const updateAvailable =
    updateInfo != null &&
    isVersionOutdated(version, updateInfo.latestVersion) &&
    dismissedUpdate !== updateInfo.latestVersion;
  const updateUrl = isUnpacked ? updateInfo?.zipUrl : updateInfo?.storeUrl;

  // Pager: swipe / arrow navigation between the three full pages.
  const pagerViewport = useRef<HTMLDivElement>(null);
  const swipeStart = useRef<number | null>(null);
  const goPage = (n: number) => setPage(Math.max(0, Math.min(PAGE_COUNT - 1, n)));
  const onPointerDown = (e: React.PointerEvent) => {
    swipeStart.current = e.clientX;
  };
  const onPointerUp = (e: React.PointerEvent) => {
    if (swipeStart.current == null) return;
    const dx = e.clientX - swipeStart.current;
    if (Math.abs(dx) > 30) goPage(page + (dx < 0 ? 1 : -1));
    swipeStart.current = null;
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "ArrowRight") goPage(page + 1);
      else if (e.key === "ArrowLeft") goPage(page - 1);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [page]);

  const activeGroup = groups.find((g) => g.teamId === activeTeamId) ?? groups[0] ?? null;
  const currentTeamId = activeGroup?.teamId ?? null;
  /** Client-side daily-cap backstop; the backend feed remains authoritative. */
  const atCap =
    activeGroup != null &&
    activeGroup.maxPerDay > 0 &&
    activeGroup.postedToday >= activeGroup.maxPerDay;

  const load = async () => {
    setLoading(true);
    setError(null);
    setNeedsRbTab(false);
    try {
      const res = await send<ApiResult<{ groups: TodoGroup[]; update?: UpdateInfo }>>({
        type: "rb-todo",
      });
      if (!res) {
        setError("Taking too long to reach RentBamboo — reload the extension and try again.");
        return;
      }
      if (!res.ok) {
        if (res?.reason === "no-rb-tab") {
          // First-run moment: no RentBamboo tab is open yet. Not an error —
          // a friendly setup step.
          setNeedsRbTab(true);
        } else if (res?.status === 401) {
          setError("Couldn't load your queue — sign in to RentBamboo again, then retry.");
        } else {
          setError(
            res?.reason
              ? `Couldn't load your queue (${res.status}). Try again.`
              : "Couldn't load your queue. Are you signed into RentBamboo?",
          );
        }
      } else {
        const g = res.data?.groups ?? [];
        setGroups(g);
        setUpdateInfo(res.data?.update ?? null);
        // Keep the previously selected team if it's still present, else first.
        if (!g.some((x) => x.teamId === activeTeamId)) {
          setActiveTeamId(g[0]?.teamId ?? null);
        }
      }
    } catch {
      setError("The extension didn't respond — reload it and retry.");
    } finally {
      setLoading(false);
    }
  };

  const openRb = async () => {
    await send({ type: "open-rb" });
    setStatus("Opening RentBamboo… sign in there if needed, then this refreshes.");
    // Give the tab a moment to load and the bridge to inject, then reload.
    setTimeout(() => {
      void load();
      void checkBridge();
    }, 2500);
  };

  const checkBridge = async () => {
    try {
      const res = await send<{
        ok: boolean;
        base?: string;
        tabs?: { tabId: number; url: string; bridge: boolean }[];
      }>({ type: "ping-bridge" });
      if (!res || !res.ok) {
        setBridgeInfo("Bridge check failed");
        return;
      }
      const ready = res.tabs?.filter((t) => t.bridge) ?? [];
      setBridgeInfo(
        ready.length
          ? `Bridge: OK (${ready.length} RentBamboo tab${ready.length === 1 ? "" : "s"})`
          : "Bridge: waiting for a RentBamboo tab",
      );
    } catch {
      setBridgeInfo("Bridge check failed");
    }
  };

  const checkFb = async () => {
    try {
      const id = await send<string | null>({ type: "get-fb-user-id" });
      setFbUserId(id);
    } catch {
      setFbUserId(null);
    }
  };

  const loadLog = async () => {
    try {
      const r = await chrome.storage.local.get("rbLog");
      const entries = Array.isArray(r.rbLog) ? (r.rbLog as LogEntry[]) : [];
      setLogEntries(entries.slice(-30).reverse());
    } catch {
      setLogEntries([]);
    }
  };

  const clearLog = async () => {
    try {
      await send({ type: "log-clear" });
    } catch {
      // fall through to reload
    }
    await loadLog();
  };

  const sendLog = async () => {
    try {
      // Up to 50 entries upload sequentially — the default 8s timeout is too
      // short and would show a failure toast while the upload is still going.
      const res = await send<{ ok?: boolean; sent?: number; failed?: number; reason?: string } | undefined>(
        { type: "log-send" },
        60_000,
      );
      setStatus(
        res?.ok
          ? `Log sent to RentBamboo (${res.sent ?? 0} entries).`
          : `Couldn't send the log${res?.reason ? ` — ${res.reason}` : ""}.`,
      );
    } catch {
      setStatus("Couldn't send the log — the extension didn't respond.");
    }
    await loadLog();
  };

  useEffect(() => {
    const init = async () => {
      try {
        const base = await send<string>({ type: "get-rb-base" });
        setRbBase(base || PROD_BASE);
        await checkBridge();
        await checkFb();
        await load();
        if (isDev) await loadLog();
        const dup = await send<Record<string, { blockedAt: number }>>({
          type: "get-dup-blocked",
        });
        if (dup) setDupBlocked(dup);
        const prefs = await chrome.storage.local.get("showStatusNotifications");
        setShowNotifications(prefs.showStatusNotifications !== false);
      } catch {
        setError("The extension didn't respond — reload it and retry.");
        setLoading(false);
      }
    };
    init();
  }, []);

  useEffect(() => {
    try {
      // No "management" permission needed for getSelf(): tells us whether this
      // is a store install (auto-updates) or an unpacked zip (manual reload).
      chrome.management
        ?.getSelf?.()
        .then((info) => {
          if (info?.installType === "development") setIsUnpacked(true);
        })
        .catch(() => {});
    } catch {
      // management API unavailable — treat as a store install
    }
    chrome.storage.local
      .get("dismissedUpdateVersion")
      .then((r) => {
        if (typeof r.dismissedUpdateVersion === "string") {
          setDismissedUpdate(r.dismissedUpdateVersion);
        }
      })
      .catch(() => {});
  }, []);

  const dismissUpdate = async () => {
    const latest = updateInfo?.latestVersion;
    if (!latest) return;
    setDismissedUpdate(latest);
    try {
      await chrome.storage.local.set({ dismissedUpdateVersion: latest });
    } catch {
      // storage unavailable — the banner just stays hidden for this session
    }
  };

  const toggleLocal = async (on: boolean) => {
    const base = on ? LOCAL_BASE : PROD_BASE;
    await send({ type: "set-rb-base", base });
    setRbBase(base);
    await load();
  };

  const toggleNotifications = async (on: boolean) => {
    setShowNotifications(on);
    try {
      await chrome.storage.local.set({ showStatusNotifications: on });
    } catch {
      setStatus("Couldn't save the notification setting.");
    }
  };

  const post = async (row: TodoRow) => {
    setStatus(`Posting “${row.title}”…`);
    try {
      const res = await send<{
        ok: boolean;
        reason?: string;
        delivered?: boolean;
        tabUrl?: string;
        lastError?: string;
      } | undefined>(
        {
          type: "post-listing",
          row: {
            listingId: row.listingId,
            action: row.action,
            payload: row.payload,
            fbItemId: row.fbItemId,
            fbListingUrl: row.fbListingUrl,
            teamId: activeGroup?.teamId,
            accountId: activeGroup?.accountId,
          },
        },
        // Claim + photo download + opening the FB composer and waiting for its
        // bridge can exceed the default 8s. Timing out early showed "the
        // extension didn't respond" and invited a duplicate click while the
        // post was in fact starting.
        120_000,
      );
      if (!res) {
        setError("The extension didn't respond — reload it and retry.");
      } else if (!res.ok) {
        setError(`Could not post: ${res.reason ?? "unknown"}`);
      } else if (res.delivered) {
        setStatus("The composer is being filled — review it there, then click Publish.");
      } else {
        setError("Couldn't connect to the Facebook composer — reload the tab and retry.");
      }
    } catch {
      setError("The extension didn't respond — reload it and retry.");
    }
  };

  return (
    <div className="rb-pop">
      <p className="rb-title">
        RentBamboo <em>Marketplace</em>
      </p>
      <p className="rb-sub">your listings, ready to post</p>

      {updateAvailable && updateUrl && (
        <div className="rb-update-banner" role="status">
          <div className="rb-update-copy">
            <strong>Update available</strong>
            <span>
              You&apos;re on v{version}. Update to v{updateInfo?.latestVersion} to keep posting
              reliably.
            </span>
          </div>
          <div className="rb-update-actions">
            <a
              className="rb-update-btn"
              href={updateUrl}
              target="_blank"
              rel="noreferrer"
              onClick={() => void dismissUpdate()}
            >
              {isUnpacked ? "Download zip" : "Update"}
            </a>
            <button
              type="button"
              className="rb-update-dismiss"
              onClick={() => void dismissUpdate()}
              aria-label="Dismiss update notice"
              title="Dismiss"
            >
              ×
            </button>
          </div>
        </div>
      )}

      <div className="rb-pager-dots" aria-hidden="true">
        {PAGE_LABELS.map((label, i) => (
          <span
            key={label}
            className={`rb-pager-dot ${page === i ? "rb-pager-dot-active" : ""}`}
          />
        ))}
      </div>

      <div
        className="rb-pager-viewport"
        ref={pagerViewport}
        onPointerDown={onPointerDown}
        onPointerUp={onPointerUp}
      >
        <div className="rb-pager-track" style={{ transform: `translateX(-${page * 100}%)` }}>
          <div className="rb-pager-page" aria-label="Marketplace">
      {loading && (
        <div className="rb-fade-in" role="status" aria-label="Loading">
          <div className="rb-skeleton">
            <div className="sk-line w60" />
            <div className="sk-line w80" />
            <div className="sk-line w40" />
          </div>
          <div className="rb-skeleton">
            <div className="sk-line w80" />
            <div className="sk-line w60" />
            <div className="sk-line w40" />
          </div>
        </div>
      )}

      {!loading && needsRbTab && !error && (
        <div className="rb-empty-state">
          <span className="rb-empty-icon">🌿</span>
          <p className="rb-empty-title">Connect to RentBamboo</p>
          <p className="rb-empty-copy">
            Open RentBamboo in a tab and sign in once — after that the extension
            keeps working with the tab closed and your listings show up here
            automatically.
          </p>
          <button className="rb-btn" onClick={openRb} style={{ marginTop: 10 }}>
            Open RentBamboo
          </button>
        </div>
      )}

      {!loading && error && (
        <>
          <p className="rb-status rb-error">{error}</p>
          <button className="rb-btn" onClick={openRb} style={{ fontSize: 11.5 }}>
            Open RentBamboo
          </button>
        </>
      )}

      {!loading && !error && !needsRbTab && activeGroup && (
        <>
          <div className="rb-section">
            <div className="rb-section-label">
              <span className="rb-section-bar" />
              <span className="rb-section-txt">Marketplace posting</span>
              <span className="rb-section-count">
                {activeGroup.rows.length} due
              </span>
              {activeGroup.nextScheduledAt &&
                new Date(activeGroup.nextScheduledAt).getTime() > Date.now() && (
                  <span
                    className="rb-section-next"
                    title={exact(activeGroup.nextScheduledAt)}
                  >
                    · next {rel(activeGroup.nextScheduledAt)}
                  </span>
                )}
            </div>

            {/* Team selector — one team at a time, image + name */}
            <div className="rb-team-select">
            <span className="rb-team-avatar">
              {activeGroup.teamLogo ? (
                <img src={activeGroup.teamLogo} alt="" />
              ) : (
                <span className="rb-team-initial">
                  {(activeGroup.teamName || "?").charAt(0).toUpperCase()}
                </span>
              )}
            </span>
            <TeamSelect
              value={currentTeamId ?? ""}
              onValueChange={setActiveTeamId}
              options={groups.map((g) => ({
                value: g.teamId,
                label: g.teamName,
                logo: g.teamLogo,
              }))}
            />
          </div>
          <div className="rb-team-meta">
            {activeGroup.accountName || "no Facebook account"} · {activeGroup.postedToday} of{" "}
            {activeGroup.maxPerDay} posted today
          </div>

          {activeGroup.capNote && (
            <div className="rb-row">
              <span className="note">{activeGroup.capNote}</span>
            </div>
          )}

          {atCap && !activeGroup.capNote && (
            <div className="rb-row">
              <span className="note">
                Today's posting limit is reached — more posting unlocks tomorrow.
              </span>
            </div>
          )}

          {activeGroup.rows.length === 0 && (
            <div className="rb-empty-state">
              <span className="rb-empty-icon">🏡</span>
              <p className="rb-empty-title">All caught up</p>
              <p className="rb-empty-copy">
                Nothing is due for {activeGroup.teamName} right now. New listings appear here when
                they're ready to post.
              </p>
              {activeGroup.nextScheduledAt &&
                new Date(activeGroup.nextScheduledAt).getTime() > Date.now() && (
                  <p
                    className="rb-empty-copy"
                    title={exact(activeGroup.nextScheduledAt)}
                  >
                    Next post {rel(activeGroup.nextScheduledAt)}
                  </p>
                )}
            </div>
          )}

          {activeGroup.rows.length > 0 && (
            <div className="rb-fade-in">
              {activeGroup.rows.map((row) => (
                <div className="rb-row rb-row-card" key={row.listingId}>
                  <span className="rb-thumb">
                    {row.payload?.photos?.[0] ? (
                      <img src={row.payload.photos[0]} alt="" />
                    ) : (
                      <span className="rb-thumb-empty">🏠</span>
                    )}
                  </span>
                  <span className="rb-row-body">
                    {row.action === "create" ? (
                      <>
                        <span
                          className="rb-tag"
                          title={
                            row.scheduledAt
                              ? `Due since ${exact(row.scheduledAt)}`
                              : "Ready now"
                          }
                        >
                          Due
                        </span>
                        <div className="t">{row.title}</div>
                        <div className="m">
                          ${row.price} · {row.action}
                        </div>
                        {dupBlocked[row.listingId] ? (
                          <div className="note">
                            Facebook blocked this as a duplicate — it's paused and will clear
                            from your queue.
                          </div>
                        ) : (
                          <button
                            className="rb-btn"
                            disabled={atCap}
                            onClick={() => post(row)}
                          >
                            Post to Marketplace
                          </button>
                        )}
                      </>
                    ) : (
                      <>
                        <div className="t">{row.title}</div>
                        <div className="m">
                          ${row.price} · {row.action}
                        </div>
                        <div className="note">
                          {row.action === "edit"
                            ? "Edits are on their way — use the dashboard for now."
                            : "Removals are on their way — use the dashboard for now."}
                        </div>
                      </>
                    )}
                  </span>
                </div>
              ))}
            </div>
          )}
          </div>

          <div className="rb-divider" />

          <PropertyLinksSection teamId={currentTeamId ?? ""} teamName={activeGroup.teamName} />
        </>
      )}

      {!loading && !error && !needsRbTab && !activeGroup && (
        <div className="rb-empty-state">
          <span className="rb-empty-icon">🏡</span>
          <p className="rb-empty-title">All caught up</p>
          <p className="rb-empty-copy">
            Nothing is due right now — check back when a listing is queued.
          </p>
        </div>
      )}

          </div>

          <div className="rb-pager-page" aria-label="Profile">
          <div className="rb-section-label">
            <span className="rb-section-bar" />
            <span className="rb-section-txt">Profile</span>
          </div>

          <div className="rb-profile-card">
            <div className="rb-profile-row">
              <span className="rb-profile-label">Facebook account</span>
              <span className="rb-profile-value">
                {fbUserId == null ? "Not signed in" : fbUserId}
              </span>
            </div>
            <div className="rb-profile-row">
              <span className="rb-profile-label">RentBamboo team</span>
              <span className="rb-profile-value">{activeGroup?.teamName || "—"}</span>
            </div>
            <div className="rb-profile-row">
              <span className="rb-profile-label">Posting as</span>
              <span className="rb-profile-value">
                {activeGroup?.accountName || "no Facebook account"}
              </span>
            </div>
            <div className="rb-profile-row">
              <span className="rb-profile-label">Extension</span>
              <span className="rb-profile-value">v{version}</span>
            </div>
          </div>

          <p className="rb-profile-hint">
            {activeGroup
              ? `${activeGroup.accountName || "No account"} · ${activeGroup.postedToday} of ${
                  activeGroup.maxPerDay
                } posted today.`
              : "Your posting account shows up once your RentBamboo queue loads."}
          </p>
          </div>

          <div className="rb-pager-page" aria-label="Settings">
          <div className="rb-section-label">
            <span className="rb-section-bar" />
            <span className="rb-section-txt">Settings</span>
          </div>

          <div className="rb-setting">
            <label className="rb-notif-toggle">
              <input
                type="checkbox"
                checked={showNotifications}
                onChange={(e) => toggleNotifications(e.target.checked)}
              />
              <span>Show status notifications</span>
            </label>
            <p className="rb-setting-hint">
              Routine progress toasts stay hidden on Facebook. Errors, blocked, and published
              alerts still appear so you never miss a failed or duplicate listing.
            </p>
          </div>

          {isDev && (
            <details className="rb-dev-panel">
              <summary>Developer</summary>
              <div className="rb-dev">
                <label className="rb-dev-toggle">
                  <input
                    type="checkbox"
                    checked={rbBase === LOCAL_BASE}
                    onChange={(e) => toggleLocal(e.target.checked)}
                  />
                  Use local RentBamboo
                </label>
                <div className="rb-meta">
                  <span className={bridgeInfo.startsWith("Bridge: OK") ? "ok" : ""}>
                    {bridgeInfo}
                  </span>
                </div>
                <button className="rb-refresh" onClick={load}>
                  Refresh
                </button>
              </div>
              <div className="rb-log">
                <div className="rb-log-head">
                  <span>Log</span>
                  <span className="rb-log-actions">
                    <button className="rb-refresh" onClick={clearLog}>
                      Clear
                    </button>
                    <button className="rb-refresh" onClick={sendLog}>
                      Send log to RB
                    </button>
                  </span>
                </div>
                <div className="rb-log-list">
                  {logEntries.length === 0 ? (
                    <span className="rb-log-empty">No entries yet.</span>
                  ) : (
                    logEntries.map((e, i) => (
                      <div key={`${e.ts}-${i}`} className={`rb-log-entry rb-log-${e.level}`}>
                        <span className="rb-log-ts">
                          {new Date(e.ts).toLocaleTimeString([], { hour12: false })}
                        </span>
                        <span className="rb-log-event">{e.event}</span>
                        {Object.keys(e.attrs ?? {}).length > 0 && (
                          <span className="rb-log-attrs">{JSON.stringify(e.attrs)}</span>
                        )}
                      </div>
                    ))
                  )}
                </div>
              </div>
            </details>
          )}
          </div>
        </div>
      </div>

      <div className="rb-pager-nav">
        <button
          className="rb-pager-arrow"
          onClick={() => goPage(page - 1)}
          disabled={page === 0}
          aria-label="Previous page"
        >
          ‹
        </button>
        <span className="rb-pager-hint">swipe or use ← →</span>
        <button
          className="rb-pager-arrow"
          onClick={() => goPage(page + 1)}
          disabled={page === PAGE_COUNT - 1}
          aria-label="Next page"
        >
          ›
        </button>
      </div>

      {status && !error && <p className="rb-status">{status}</p>}
    </div>
  );
}
