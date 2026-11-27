import { useEffect, useState } from "react";
import type { FbJob } from "../shared/types";

interface TodoRow {
  listingId: string;
  title: string;
  price: number;
  action: "create" | "edit" | "remove";
  scheduledAt: string;
  payload: FbJob["payload"];
  fbItemId?: string | null;
  fbListingUrl?: string | null;
}

interface TodoGroup {
  teamName: string;
  accountName: string;
  fbUserId: string | null;
  postedToday: number;
  maxPerDay: number;
  rows: TodoRow[];
}

const FB_COMPOSER = "https://www.facebook.com/marketplace/create/rental";

export function Popup() {
  const [groups, setGroups] = useState<TodoGroup[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState("");

  const load = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch("https://app.rentbamboo.com/api/marketplace/extension/todo", {
        credentials: "include",
      });
      if (!res.ok) {
        setError(`Could not load your queue (${res.status}). Are you signed into RentBamboo?`);
        return;
      }
      const body = (await res.json()) as { data?: TodoGroup[] };
      setGroups(body.data ?? []);
    } catch (e) {
      setError(`Network error: ${(e as Error).message}`);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, []);

  const post = async (row: TodoRow) => {
    setStatus(`Opening ${row.title}…`);
    const fbUserId = await chrome.runtime.sendMessage({ type: "get-fb-user-id" }).catch(() => null);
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
    // Open the composer tab, then start the job on it.
    const tab = await chrome.tabs.create({ url: FB_COMPOSER, active: true });
    const res = (await chrome.runtime.sendMessage({ type: "start-job", job, tabId: tab.id })) as
      | { ok: boolean; reason?: string };
    if (res && !res.ok) {
      setError(`Could not start the job: ${res.reason ?? "unknown"}`);
      if (tab.id != null) await chrome.tabs.remove(tab.id);
    } else {
      setStatus(`Ready — fill "${row.title}" on the tab, review, then click Publish.`);
    }
  };

  return (
    <div style={{ width: 340, fontFamily: "-apple-system, Segoe UI, sans-serif", padding: 12 }}>
      <h2 style={{ fontSize: 15, margin: "0 0 8px" }}>RentBamboo — Marketplace</h2>
      {loading && <p>Loading…</p>}
      {error && <p style={{ color: "#b00" }}>{error}</p>}
      {!loading && !error && groups.length === 0 && (
        <p>Nothing due right now. Check back when a listing is queued.</p>
      )}
      {groups.map((g) => (
        <div key={g.teamName} style={{ marginBottom: 12 }}>
          <div style={{ fontWeight: 600, fontSize: 13 }}>
            {g.teamName} · {g.accountName}
          </div>
          <div style={{ fontSize: 11, color: "#666", marginBottom: 4 }}>
            {g.postedToday}/{g.maxPerDay} posted today
          </div>
          {g.rows.map((row) => (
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
            </div>
          ))}
        </div>
      ))}
      {status && <p style={{ fontSize: 12, color: "#1877f2" }}>{status}</p>}
      <button onClick={load} style={{ marginTop: 8, fontSize: 12 }}>
        Refresh
      </button>
    </div>
  );
}
