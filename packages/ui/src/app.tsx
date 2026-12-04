// SPDX-License-Identifier: AGPL-3.0-or-later
import { useCallback, useEffect, useMemo, useState } from "preact/hooks";
import { api, onUnauthorized } from "./api";
import { ErrorBox, Loading } from "./components";
import { AlertsPage } from "./pages/alerts";
import { ChannelsPage } from "./pages/channels";
import { LoginPage } from "./pages/login";
import { MaintenancePage } from "./pages/maintenance";
import { MonitorDetailPage } from "./pages/monitor-detail";
import { MonitorFormPage } from "./pages/monitor-form";
import { MonitorsPage } from "./pages/monitors";
import { SettingsPage } from "./pages/settings";
import { match, navigate, useLocation } from "./router";
import { Ctx, useApp, type AppCtx, type Toast } from "./state";
import type { Meta } from "./types";

const NAV: [string, string][] = [["/", "Monitors"], ["/channels", "Alert channels"], ["/alerts", "Alert log"], ["/maintenance", "Maintenance"], ["/settings", "Settings"]];

function Route({ path }: { path: string }) {
  let m: Record<string, string> | null;
  if (path === "/" || path === "/monitors") return <MonitorsPage />;
  if (path === "/monitors/new") return <MonitorFormPage />;
  if ((m = match("/monitors/:id/edit", path))) return <MonitorFormPage id={m.id} />;
  if ((m = match("/monitors/:id", path))) return <MonitorDetailPage id={m.id!} />;
  if (path === "/channels") return <ChannelsPage />;
  if (path === "/alerts") return <AlertsPage />;
  if (path === "/maintenance") return <MaintenancePage />;
  if (path === "/settings") return <SettingsPage />;
  return <div class="empty"><h3>Page not found</h3><p><a href="/">Back to monitors</a></p></div>;
}

export function App() {
  const [meta, setMeta] = useState<Meta | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [menuOpen, setMenuOpen] = useState(false);
  const { path } = useLocation();

  const refreshMeta = useCallback(async () => {
    try { setMeta(await api.get<Meta>("/meta")); setError(null); } catch (e) { setError(e as Error); }
  }, []);
  useEffect(() => { void refreshMeta(); }, [refreshMeta]);
  useEffect(() => onUnauthorized(() => setMeta((m) => (m ? { ...m, authenticated: false } : m))), []);
  useEffect(() => setMenuOpen(false), [path]);
  useEffect(() => {
    const name = meta?.settings?.instanceName;
    document.title = name && name !== "cronlatch" ? `${name} · cronlatch` : "cronlatch";
  }, [meta?.settings?.instanceName]);

  const toast = useCallback((text: string, tone: Toast["tone"] = "ok") => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t, { id, text, tone }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), tone === "error" ? 6000 : 3000);
  }, []);

  const ctx = useMemo<AppCtx | null>(() => meta && {
    meta, refreshMeta, toast,
    can: (s) => !!meta.scopes?.includes(s),
  }, [meta, refreshMeta, toast]);

  if (error && !meta) return <main class="center"><ErrorBox error={error} onRetry={refreshMeta} /></main>;
  if (!meta || !ctx) return <main class="center"><Loading /></main>;
  if (!meta.authenticated) {
    if (meta.login === "external" && meta.loginUrl) { location.href = meta.loginUrl; return <main class="center"><Loading label="Redirecting to sign in…" /></main>; }
    return <Ctx.Provider value={ctx}><LoginPage onLogin={refreshMeta} /></Ctx.Provider>;
  }

  const active = (href: string) => (href === "/" ? path === "/" || path.startsWith("/monitors") : path.startsWith(href));
  const logout = async () => {
    try { await api.logout(); } finally { navigate("/", { replace: true }); await refreshMeta(); }
  };

  return (
    <Ctx.Provider value={ctx}>
      <div class={`shell ${menuOpen ? "menu-open" : ""}`}>
        <a class="skip" href="#main" data-native>Skip to content</a>
        <aside class="sidebar">
          <div class="brand">
            <a href="/" class="logo"><svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="2" /><path d="M12 7v5l3 2" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" /></svg><span>{meta.settings?.instanceName ?? "cronlatch"}</span></a>
            <button type="button" class="icon-btn menu-btn" aria-label="Menu" aria-expanded={menuOpen} onClick={() => setMenuOpen(!menuOpen)}>☰</button>
          </div>
          <nav aria-label="Main">
            {NAV.map(([href, label]) => <a href={href} class={active(href) ? "active" : ""} aria-current={active(href) ? "page" : undefined}>{label}</a>)}
            {meta.nav?.length ? <div class="nav-sep" /> : null}
            {meta.nav?.map((l) => <a href={l.href} data-native>{l.label}</a>)}
          </nav>
          <div class="sidebar-foot">
            {meta.usage ? <UsageMini /> : null}
            <div class="row between">
              <a class="muted small" href="/api/v1/openapi.json" target="_blank" rel="noopener">API</a>
              <a class="muted small" href={meta.sourceUrl ?? `https://github.com/koushikromel/cronlatch/tree/v${meta.version}`} target="_blank" rel="noopener" title="Source code for this version (AGPL-3.0)">v{meta.version}</a>
              {meta.login !== "external" ? <button type="button" class="link small" onClick={logout}>Sign out</button> : null}
            </div>
          </div>
        </aside>
        <main id="main" class="main">
          {meta.banner ? (
            <div class={`callout callout-${meta.banner.tone ?? "info"} banner`}>
              <span>{meta.banner.text}</span>
              {meta.banner.href ? <a href={meta.banner.href} data-native>Learn more</a> : null}
            </div>
          ) : null}
          <Route path={path} />
        </main>
      </div>
      <div class="toasts" aria-live="polite">
        {toasts.map((t) => <div class={`toast toast-${t.tone}`}>{t.text}</div>)}
      </div>
    </Ctx.Provider>
  );
}

function UsageMini() {
  const { meta } = useApp();
  const u = meta.usage;
  if (!u) return null;
  const pct = Math.min(100, Math.round((u.monitors / Math.max(1, u.limits.maxMonitors)) * 100));
  return (
    <div class="usage-mini" title={`${u.jobs} of ${u.limits.maxJobs} scheduled jobs`}>
      <div class="row between small"><span>Monitors</span><span>{u.monitors} / {u.limits.maxMonitors}</span></div>
      <div class="meter" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} aria-label="Monitors used"><span style={{ width: `${pct}%` }} /></div>
    </div>
  );
}
