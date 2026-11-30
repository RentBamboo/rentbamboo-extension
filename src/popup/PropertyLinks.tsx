import { useEffect, useState } from "react";
import type { PropertyLink } from "../shared/types";

/**
 * Property links section (accordion). Read-only: renders each property's
 * Tour / Application / Virtual-tour links with one-tap copy. "Not set" rows
 * are muted. Uses the same RB endpoint as the composer's Insert menu
 * (`/api/teams/properties/insert-links?teamId=...&includePhotos=1`), so the
 * resolved URLs and ordering match the app exactly.
 */

interface ApiResult<T> {
  ok: boolean;
  status: number;
  data: T | null;
  reason?: string;
}

const SCHEDULE_BASE = "https://rentbamboo.com/schedule";

function resolvedUrl(p: PropertyLink, kind: "tour" | "application" | "virtual"): string | null {
  if (kind === "tour") return p.customScheduleUrl ?? `${SCHEDULE_BASE}/${encodeURIComponent(p.id)}`;
  if (kind === "application") return p.applicationUrl || null;
  // Virtual: the named video gallery wins; the legacy single URL is a fallback.
  return p.videos?.[0]?.url || p.virtualTourUrl || null;
}

const KINDS: { key: "tour" | "application" | "virtual"; label: string; empty: string }[] = [
  { key: "tour", label: "Tour URL", empty: "No tour URL set" },
  { key: "application", label: "Application URL", empty: "No application URL set" },
  { key: "virtual", label: "Virtual tour link", empty: "No virtual tour link set" },
];

export function PropertyLinksSection({
  teamId,
  teamName,
}: {
  teamId: string;
  teamName: string;
}) {
  const [properties, setProperties] = useState<PropertyLink[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      setLoading(true);
      setError(null);
      try {
        const res = await chrome.runtime.sendMessage({
          type: "rb-property-links",
          teamId,
        });
        if (cancelled) return;
        const r = res as ApiResult<PropertyLink[]>;
        if (r && r.ok) {
          setProperties(r.data ?? []);
        } else {
          setError(r?.reason ? `Couldn't load links (${r.status}).` : "Couldn't load links.");
        }
      } catch {
        if (!cancelled) setError("The extension didn't respond — reload and retry.");
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    load();
    return () => {
      cancelled = true;
    };
  }, [teamId]);

  const copy = async (url: string) => {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(url);
      setTimeout(() => setCopied(null), 1200);
    } catch {
      setError("Couldn't copy — select and copy the URL manually.");
    }
  };
  const [copied, setCopied] = useState<string | null>(null);

  return (
    <div className="rb-section">
      <div className="rb-section-label">
        <span className="rb-section-bar" />
        <span className="rb-section-txt">Property links</span>
        {!loading && !error && (
          <span className="rb-section-count">
            {properties.length} prop{properties.length === 1 ? "" : "s"}
          </span>
        )}
      </div>

      {loading && <p className="rb-empty">Loading properties…</p>}
      {error && <p className="rb-status rb-error">{error}</p>}

      {!loading && !error && properties.length === 0 && (
        <p className="rb-empty">No properties for {teamName} yet.</p>
      )}

      {!loading &&
        !error &&
        properties.map((p) => {
          const open = openId === p.id;
          return (
            <div key={p.id} className={`rb-acc ${open ? "rb-acc-open" : ""}`}>
              <button
                type="button"
                className="rb-acc-head"
                onClick={() => setOpenId(open ? null : p.id)}
              >
                <span className="rb-acc-thumb">
                  {p.photo ? (
                    <img src={p.photo} alt="" />
                  ) : (
                    <span className="rb-acc-initial">
                      {(p.propertyName || "?").charAt(0).toUpperCase()}
                    </span>
                  )}
                </span>
                <span className="rb-acc-meta">
                  <span className="rb-acc-name">{p.propertyName}</span>
                </span>
                <span className="rb-acc-chev" aria-hidden>
                  ›
                </span>
              </button>
              <div className="rb-acc-body">
                {KINDS.map((k) => {
                  const url = resolvedUrl(p, k.key);
                  return (
                    <button
                      key={k.key}
                      type="button"
                      className={`rb-lnk ${url ? "" : "rb-lnk-muted"}`}
                      disabled={!url}
                      onClick={() => url && copy(url)}
                    >
                      <span className="rb-lnk-label">{k.label}</span>
                      <span className="rb-lnk-ca">
                        {url ? (copied === url ? "Copied ✓" : "Copy") : k.empty}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          );
        })}
    </div>
  );
}
