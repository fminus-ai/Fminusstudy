"use client";

import { useState, useEffect, useCallback } from "react";

// Private research dashboard for the app's aggregate usage stats — not linked from anywhere in
// the app's own nav, so it's only ever reached by typing the URL directly. Gated by the same
// ANALYTICS_SECRET as /api/analytics; the secret is kept in sessionStorage purely so a reload
// doesn't force retyping it, not as a real auth mechanism (real access control happens server
// side in the API route).

type Stats = {
  windowSize: number;
  uniqueUserCount: number;
  uniqueSessionCount: number;
  measuredSessionCount: number;
  avgSessionSeconds: number;
  eventCounts: Record<string, number>;
  pageViews: Record<string, number>;
  deletesByKind: Record<string, number>;
  themeDistributionByEvent: Record<string, number>;
  avgSessionSecondsByTheme: Record<string, { avgSeconds: number; sessionCount: number }>;
  setsCreated: number;
  notesCreated: number;
  flashcardsCreated: number;
  feedback?: { at: string; name: string; email: string; page: string; text: string }[];
};

function fmtDuration(seconds: number) {
  if (!seconds) return "0s";
  const m = Math.floor(seconds / 60);
  const s = Math.round(seconds % 60);
  return m > 0 ? `${m}m ${s}s` : `${s}s`;
}

function Table({ title, rows }: { title: string; rows: [string, number | string][] }) {
  return (
    <div style={{ background: "#181818", border: "1px solid #2a2a2a", borderRadius: 10, padding: "16px 20px", minWidth: 260 }}>
      <div style={{ fontSize: 13, fontWeight: 600, color: "#9aa", marginBottom: 10, textTransform: "uppercase", letterSpacing: 0.4 }}>{title}</div>
      {rows.length === 0 && <div style={{ color: "#666", fontSize: 14 }}>No data yet.</div>}
      {rows.map(([k, v]) => (
        <div key={k} style={{ display: "flex", justifyContent: "space-between", gap: 16, padding: "4px 0", fontSize: 14, borderTop: "1px solid #232323" }}>
          <span style={{ color: "#ccc" }}>{k}</span>
          <span style={{ color: "#fff", fontWeight: 600 }}>{v}</span>
        </div>
      ))}
    </div>
  );
}

function StatCard({ label, value }: { label: string; value: string | number }) {
  return (
    <div style={{ background: "#181818", border: "1px solid #2a2a2a", borderRadius: 10, padding: "16px 20px", minWidth: 160 }}>
      <div style={{ fontSize: 13, color: "#9aa", marginBottom: 6 }}>{label}</div>
      <div style={{ fontSize: 26, fontWeight: 700, color: "#fff" }}>{value}</div>
    </div>
  );
}

export default function AnalyticsDashboard() {
  const [key, setKey] = useState(() => (typeof window !== "undefined" ? sessionStorage.getItem("fminus:analyticsKey") || "" : ""));
  const [stats, setStats] = useState<Stats | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const load = useCallback(async (k: string) => {
    if (!k) return;
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`/api/analytics?key=${encodeURIComponent(k)}`);
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || `Request failed (${res.status})`);
      setStats(json);
      sessionStorage.setItem("fminus:analyticsKey", k);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Something went wrong.");
      setStats(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    // Deferred a tick so this doesn't set state synchronously during the effect itself —
    // this only fires once on mount, to auto-load if a key was already saved in sessionStorage.
    const id = setTimeout(() => { if (key) load(key); }, 0);
    return () => clearTimeout(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div style={{ minHeight: "100vh", background: "#0e0e0e", color: "#fff", fontFamily: "system-ui, sans-serif", padding: "40px 24px" }}>
      <div style={{ maxWidth: 960, margin: "0 auto" }}>
        <h1 style={{ fontSize: 22, fontWeight: 700, marginBottom: 4 }}>F-Minus usage analytics</h1>
        <p style={{ color: "#888", fontSize: 14, marginBottom: 24 }}>
          Aggregate stats only — this never shows individual users&apos; activity, just totals and averages across everyone.
        </p>

        <form
          onSubmit={(e) => { e.preventDefault(); load(key); }}
          style={{ display: "flex", gap: 8, marginBottom: 28 }}
        >
          <input
            type="password"
            placeholder="Analytics secret key"
            value={key}
            onChange={(e) => setKey(e.target.value)}
            style={{ flex: 1, maxWidth: 320, padding: "10px 14px", borderRadius: 8, border: "1px solid #333", background: "#151515", color: "#fff", fontSize: 14 }}
          />
          <button
            type="submit"
            disabled={loading}
            style={{ padding: "10px 18px", borderRadius: 8, border: "none", background: "#4c8bf5", color: "#fff", fontWeight: 600, fontSize: 14, cursor: "pointer", opacity: loading ? 0.6 : 1 }}
          >
            {loading ? "Loading..." : "View stats"}
          </button>
        </form>

        {error && (
          <div style={{ background: "#3a1414", border: "1px solid #6b2626", color: "#f3a", borderRadius: 8, padding: "12px 16px", marginBottom: 24, fontSize: 14 }}>
            {error}
          </div>
        )}

        {stats && (
          <>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 12, marginBottom: 24 }}>
              <StatCard label="Unique users" value={stats.uniqueUserCount} />
              <StatCard label="Sessions" value={stats.uniqueSessionCount} />
              <StatCard label="Avg. session length" value={fmtDuration(stats.avgSessionSeconds)} />
              <StatCard label="Sets created" value={stats.setsCreated} />
              <StatCard label="Notes created" value={stats.notesCreated} />
              <StatCard label="Flashcards created" value={stats.flashcardsCreated} />
            </div>

            <div style={{ display: "flex", flexWrap: "wrap", gap: 16, marginBottom: 16 }}>
              <Table title="Events by type" rows={Object.entries(stats.eventCounts).sort((a, b) => b[1] - a[1])} />
              <Table title="Page views" rows={Object.entries(stats.pageViews).sort((a, b) => b[1] - a[1])} />
              <Table title="Deletes by kind" rows={Object.entries(stats.deletesByKind).sort((a, b) => b[1] - a[1])} />
            </div>

            <div style={{ display: "flex", flexWrap: "wrap", gap: 16, marginBottom: 16 }}>
              <Table title="Theme popularity (events tagged)" rows={Object.entries(stats.themeDistributionByEvent).sort((a, b) => b[1] - a[1])} />
              <Table
                title="Avg. session length by theme"
                rows={Object.entries(stats.avgSessionSecondsByTheme)
                  .sort((a, b) => b[1].sessionCount - a[1].sessionCount)
                  .map(([theme, v]) => [theme, `${fmtDuration(v.avgSeconds)} (${v.sessionCount} sessions)`])}
              />
            </div>

            <div style={{ background: "#181818", border: "1px solid #2a2a2a", borderRadius: 10, padding: "16px 20px", marginTop: 16 }}>
              <div style={{ fontSize: 13, fontWeight: 600, color: "#9aa", marginBottom: 10, textTransform: "uppercase", letterSpacing: 0.4 }}>Feedback ({(stats.feedback || []).length})</div>
              {!(stats.feedback || []).length && <div style={{ color: "#666", fontSize: 14 }}>No feedback yet.</div>}
              {(stats.feedback || []).map((f, i) => (
                <div key={i} style={{ padding: "10px 0", borderTop: "1px solid #232323", fontSize: 14 }}>
                  <div style={{ color: "#9aa", fontSize: 12, marginBottom: 4 }}>{new Date(f.at).toLocaleString()} · {f.name || "(no name)"} {f.email ? `<${f.email}>` : ""}{f.page ? ` · ${f.page}` : ""}</div>
                  <div style={{ whiteSpace: "pre-wrap", color: "#e5e5e5" }}>{f.text}</div>
                </div>
              ))}
            </div>

            <div style={{ color: "#555", fontSize: 12, marginTop: 24 }}>
              Based on the last {stats.windowSize.toLocaleString()} recorded events · {stats.measuredSessionCount} sessions had a measurable duration.
            </div>
          </>
        )}
      </div>
    </div>
  );
}
