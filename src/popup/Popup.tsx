import { useEffect, useState } from "react";
import type { FbJob } from "../shared/types";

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

const FB_COMPOSER = "https://www.facebook.com/marketplace/create/rental";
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
        : "Bridge: NOT loaded — hard-reload your RentBamboo tab",
    );
  };

  const load = async () => {
    setLoading(true);
    setError(null);
    const res = (await chrome.runtime.sendMessage({ type: "rb-todo" })) as ApiResult<{
      groups: TodoGroup[];
    }>;
    if (!res || !res.ok) {
      if (res?.reason === "no-rb-tab") {
        setError("Open a RentBamboo tab first (see the button below).");
      } else {
        setError(
          res?.reason
            ? `${res.reason} (${res.status})`
            : "Could not load your queue. Are you signed into RentBamboo?",
        );
      }
    } else {
      setGroups(res.data?.groups ?? []);
    }
    setLoading(false);
  };

  const openRb = async () => {
    await chrome.runtime.sendMessage({ type: "open-rb" });
    setStatus("Opening RentBamboo… sign in there if needed, then click Refresh.");
  };

  useEffect(() => {
    const init = async () => {
      const base = (await chrome.runtime.sendMessage({ type: "get-rb-base" })) as string;
      setRbBase(base || PROD_BASE);
      await checkBridge();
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
    setStatus(`Opening ${row.title}…`);
    const fbUserId = (await chrome.runtime
      .sendMessage({ type: "get-fb-user-id" })
      .catch(() => null)) as string | null;
    if (!fbUserId) {
      setError("You don't appear to be signed into Facebook. Sign in, then retry.");
      return;
    }
    const job: FbJob = {
      listingId: row.listingId,
      teamId: "",
      accountId: "",
      action: row.action,
      payload: row.payload,
      fbItemId: row.fbItemId,
      fbListingUrl: row.fbListingUrl,
    };
    const tab = await chrome.tabs.create({ url: FB_COMPOSER, active: true });
    const res = (await chrome.runtime.sendMessage({
      type: "start-job",
      job,
      tabId: tab.id,
    })) as { ok: boolean; reason?: string; delivered?: boolean; tabUrl?: string; lastError?: string } | undefined;
    if (res && !res.ok) {
      setError(`Could not start the job: ${res.reason ?? "unknown"}`);
      if (tab.id != null) await chrome.tabs.remove(tab.id);
    } else {
      setStatus(
        res?.delivered
          ? `Fill is running on the new tab — watch the RentBamboo popover in the composer's top-right corner.`
          : `Tab opened but the fill handoff failed (${res?.lastError || "no bridge"}). Tab landed on: ${res?.tabUrl || "?"} — reload the composer tab and try again.`,
      );
    }
  };

  return (
    <div style={{ width: 360, fontFamily: "-apple-system, Segoe UI, sans-serif", padding: 12 }}>
      <h2 style={{ fontSize: 15, margin: "0 0 8px" }}>RentBamboo — Marketplace</h2>
      <div style={{ fontSize: 11, color: bridgeInfo.startsWith("Bridge: OK") ? "#1877f2" : "#b00", marginBottom: 8 }}>
        {bridgeInfo}
      </div>
      <label
        style={{
          display: "flex",
          alignItems: "center",
          gap: 6,
          fontSize: 12,
          marginBottom: 10,
        }}
      >
        <input
          type="checkbox"
          checked={rbBase === LOCAL_BASE}
          onChange={(e) => toggleLocal(e.target.checked)}
        />
        Dev: use local RentBamboo (localhost:3000)
      </label>
      {loading && <p>Loading…</p>}
      {error && <p style={{ color: "#b00", fontSize: 12 }}>{error}</p>}
      {error && error.includes("RentBamboo tab") && (
        <button onClick={openRb} style={{ fontSize: 12, marginBottom: 8 }}>
          Open RentBamboo
        </button>
      )}
      {!loading && !error && groups.length === 0 && (
        <p style={{ fontSize: 13 }}>Nothing due right now. Check back when a listing is queued.</p>
      )}
      {groups.map((g) => (
        <div key={g.teamId} style={{ marginBottom: 12 }}>
          <div style={{ fontWeight: 600, fontSize: 13 }}>
            {g.teamName} · {g.accountName || "no Facebook account"}
          </div>
          <div style={{ fontSize: 11, color: "#666", marginBottom: 4 }}>
            {g.postedToday}/{g.maxPerDay} posted today
          </div>
          {g.capNote && (
            <div style={{ fontSize: 11, color: "#b26a00", marginBottom: 4 }}>{g.capNote}</div>
          )}
          {g.rows.map((row) => {
            const supported = row.action === "create";
            return (
              <div
                key={row.listingId}
                style={{
                  border: "1px solid #ddd",
                  borderRadius: 8,
                  padding: 8,
                  marginBottom: 6,
                }}
              >
                <div style={{ fontSize: 13, fontWeight: 500 }}>{row.title}</div>
                <div style={{ fontSize: 12, color: "#555" }}>
                  ${row.price} · {row.action}
                </div>
                {supported ? (
                  <button
                    onClick={() => post(row)}
                    style={{
                      marginTop: 6,
                      background: "#1877f2",
                      color: "#fff",
                      border: 0,
                      borderRadius: 6,
                      padding: "6px 12px",
                      cursor: "pointer",
                    }}
                  >
                    Post
                  </button>
                ) : (
                  <div style={{ fontSize: 11, color: "#888", marginTop: 4 }}>
                    {row.action === "edit"
                      ? "Edits coming soon — use the dashboard for now."
                      : "Removals coming soon — use the dashboard for now."}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      ))}
      {status && <p style={{ fontSize: 12, color: "#1877f2" }}>{status}</p>}
      <button onClick={load} style={{ marginTop: 8, fontSize: 12 }}>
        Refresh
      </button>
    </div>
  );
}
