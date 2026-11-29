import { useEffect, useState } from "react";
import type { FbJob } from "../shared/types";
import "./popup.css";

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
  teamName: string;
  accountName: string;
  fbUserId: string | null;
  postedToday: number;
  maxPerDay: number;
  capNote: string | null;
  rows: TodoRow[];
}

const LOCAL_BASE = "http://localhost:3000";
const PROD_BASE = "https://app.rentbamboo.com";

interface ApiResult<T> {
  ok: boolean;
  status: number;
  data: T | null;
  reason?: string;
}

export function Popup() {
  const [groups, setGroups] = useState<TodoGroup[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState("");
  const [rbBase, setRbBase] = useState<string>(PROD_BASE);
  const [bridgeInfo, setBridgeInfo] = useState<string>("");
  const [fbInfo, setFbInfo] = useState<string>("");

  const load = async () => {
    setLoading(true);
    setError(null);
    const res = (await chrome.runtime.sendMessage({ type: "rb-todo" })) as ApiResult<{
      groups: TodoGroup[];
    }>;
    if (!res || !res.ok) {
      setError(
        res?.reason === "no-rb-tab"
          ? "Open RentBamboo in a tab first, then refresh."
          : res?.reason
            ? `Couldn't load your queue (${res.status}). Try again.`
            : "Couldn't load your queue. Are you signed into RentBamboo?",
      );
    } else {
      setGroups(res.data?.groups ?? []);
    }
    setLoading(false);
  };

  const openRb = async () => {
    await chrome.runtime.sendMessage({ type: "open-rb" });
    setStatus("Opening RentBamboo… sign in there if needed, then refresh.");
  };

  const checkBridge = async () => {
    const res = (await chrome.runtime.sendMessage({ type: "ping-bridge" })) as {
      ok: boolean;
      base?: string;
      tabs?: { tabId: number; url: string; bridge: boolean }[];
    };
    if (!res || !res.ok) {
      setBridgeInfo("Bridge check failed");
      return;
    }
    const ready = res.tabs?.filter((t) => t.bridge) ?? [];
    setBridgeInfo(
      ready.length
        ? `Bridge: OK (${ready.length} RentBamboo tab${ready.length === 1 ? "" : "s"})`
        : "Bridge: not loaded",
    );
  };

  const checkFb = async () => {
    const id = (await chrome.runtime.sendMessage({ type: "get-fb-user-id" })) as string | null;
    setFbInfo(id ? `Facebook account: ${id}` : "Not signed into Facebook");
  };

  useEffect(() => {
    const init = async () => {
      const base = (await chrome.runtime.sendMessage({ type: "get-rb-base" })) as string;
      setRbBase(base || PROD_BASE);
      await checkBridge();
      await checkFb();
      await load();
    };
    init();
  }, []);

  const toggleLocal = async (on: boolean) => {
    const base = on ? LOCAL_BASE : PROD_BASE;
    await chrome.runtime.sendMessage({ type: "set-rb-base", base });
    setRbBase(base);
    await load();
  };

  const post = async (row: TodoRow) => {
    setStatus(`Posting “${row.title}”…`);
    const res = (await chrome.runtime.sendMessage({
      type: "post-listing",
      row: {
        listingId: row.listingId,
        action: row.action,
        payload: row.payload,
        fbItemId: row.fbItemId,
        fbListingUrl: row.fbListingUrl,
      },
    })) as
      | { ok: boolean; reason?: string; delivered?: boolean; tabUrl?: string; lastError?: string }
      | undefined;
    if (!res) {
      setError("The extension didn't respond — reload it and retry.");
    } else if (!res.ok) {
      setError(`Could not post: ${res.reason ?? "unknown"}`);
    } else if (res.delivered) {
      setStatus("The composer is being filled — review it there, then click Publish.");
    } else {
      setError("Couldn't connect to the Facebook composer — reload the tab and retry.");
    }
  };

  return (
    <div className="rb-pop">
      <p className="rb-title">
        RentBamboo <em>Marketplace</em>
      </p>
      <p className="rb-sub">your listings, ready to post</p>

      {loading && <p className="rb-empty">Loading…</p>}

      {!loading && error && (
        <>
          <p className="rb-status rb-error">{error}</p>
          <button className="rb-btn" onClick={openRb} style={{ fontSize: 11.5 }}>
            Open RentBamboo
          </button>
        </>
      )}

      {!loading && !error && groups.length === 0 && (
        <p className="rb-empty">
          Nothing due right now — check back when a listing is queued.
        </p>
      )}

      {groups.map((g) => (
        <div key={g.teamId} style={{ marginBottom: 12 }}>
          <div className="rb-team">
            <span className="n">{g.teamName}</span>
            <span className="c">
              {g.accountName || "no Facebook account"} · {g.postedToday} of {g.maxPerDay} posted
              today
            </span>
          </div>
          {g.capNote && (
            <div className="rb-row">
              <span className="note">{g.capNote}</span>
            </div>
          )}
          {g.rows.map((row) => (
            <div className="rb-row" key={row.listingId}>
              {row.action === "create" ? (
                <>
                  <span className="rb-tag">Due</span>
                  <div className="t">{row.title}</div>
                  <div className="m">
                    ${row.price} · {row.action}
                  </div>
                  <button className="rb-btn" onClick={() => post(row)}>
                    Post to Marketplace
                  </button>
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
            </div>
          ))}
        </div>
      ))}

      {status && !error && <p className="rb-status">{status}</p>}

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
            <span className={bridgeInfo.startsWith("Bridge: OK") ? "ok" : "bad"}>{bridgeInfo}</span>
            <span>{fbInfo}</span>
          </div>
          <button className="rb-refresh" onClick={load}>
            Refresh
          </button>
        </div>
      </details>
    </div>
  );
}
