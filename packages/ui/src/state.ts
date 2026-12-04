// SPDX-License-Identifier: AGPL-3.0-or-later
import { createContext } from "preact";
import { useCallback, useContext, useEffect, useRef, useState } from "preact/hooks";
import { ApiError } from "./api";
import type { Meta } from "./types";

export interface Toast { id: number; text: string; tone: "ok" | "error" | "info" }
export interface AppCtx {
  meta: Meta;
  refreshMeta(): Promise<void>;
  toast(text: string, tone?: Toast["tone"]): void;
  can(scope: "read" | "write" | "admin"): boolean;
}
export const Ctx = createContext<AppCtx>(null as unknown as AppCtx);
export const useApp = () => useContext(Ctx);

export interface Async<T> { data: T | null; error: ApiError | Error | null; loading: boolean; reload(): Promise<void>; setData(d: T): void }

/** Load data; optionally refresh every `pollMs` while the tab is visible. */
export function useAsync<T>(fn: () => Promise<T>, deps: unknown[], pollMs = 0): Async<T> {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<ApiError | Error | null>(null);
  const [loading, setLoading] = useState(true);
  const fnRef = useRef(fn);
  fnRef.current = fn;
  const seq = useRef(0);
  const reload = useCallback(async () => {
    const my = ++seq.current;
    try {
      const d = await fnRef.current();
      if (my === seq.current) { setData(d); setError(null); }
    } catch (e) {
      if (my === seq.current) setError(e as Error);
    } finally {
      if (my === seq.current) setLoading(false);
    }
  }, []);
  useEffect(() => {
    setLoading(true);
    void reload();
    if (!pollMs) return;
    const t = setInterval(() => { if (document.visibilityState === "visible") void reload(); }, pollMs);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  return { data, error, loading, reload, setData };
}

/** Re-render every `ms` so relative times stay fresh. */
export function useNow(ms = 15_000): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), ms); return () => clearInterval(t); }, [ms]);
  return now;
}

export function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => { const t = setTimeout(() => setV(value), ms); return () => clearTimeout(t); }, [value, ms]);
  return v;
}
