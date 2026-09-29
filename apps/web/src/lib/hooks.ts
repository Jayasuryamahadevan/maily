'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError, errorMessage, type Query } from './api';

export interface QueryState<T> {
  data: T | undefined;
  error: string | null;
  /** The raw error (to check `.status`, e.g. 404 vs 403). */
  errorObj: unknown;
  loading: boolean;
  reload: () => void;
  setData: (d: T | ((prev: T | undefined) => T)) => void;
}

/**
 * GET a resource. Pass `null` as the path to skip (e.g. until a dependency is known).
 * Re-fetches when the path or query changes. Aborts stale requests.
 */
export function useApi<T>(path: string | null, query?: Query): QueryState<T> {
  const [data, setData] = useState<T | undefined>(undefined);
  const [errorObj, setErrorObj] = useState<unknown>(null);
  const [loading, setLoading] = useState<boolean>(path !== null);
  const [tick, setTick] = useState(0);
  const qKey = JSON.stringify(query ?? {});

  useEffect(() => {
    if (path === null) { setLoading(false); return; }
    const ctrl = new AbortController();
    setLoading(true);
    setErrorObj(null);
    api.get<T>(path, { query: JSON.parse(qKey) as Query, signal: ctrl.signal })
      .then((d) => { setData(d); setLoading(false); })
      .catch((e) => {
        if ((e as Error).name === 'AbortError') return;
        setErrorObj(e);
        setLoading(false);
      });
    return () => ctrl.abort();
  }, [path, qKey, tick]);

  const reload = useCallback(() => setTick((t) => t + 1), []);
  return {
    data,
    error: errorObj ? errorMessage(errorObj) : null,
    errorObj,
    loading,
    reload,
    setData: setData as QueryState<T>['setData'],
  };
}

export interface MutationState<A extends unknown[], R> {
  run: (...args: A) => Promise<R | undefined>;
  pending: boolean;
  error: string | null;
  errorObj: unknown;
  reset: () => void;
}

/** Wraps an async action with pending/error state. Errors are captured, not thrown (returns undefined). */
export function useMutation<A extends unknown[], R>(fn: (...args: A) => Promise<R>): MutationState<A, R> {
  const [pending, setPending] = useState(false);
  const [errorObj, setErrorObj] = useState<unknown>(null);
  const fnRef = useRef(fn);
  fnRef.current = fn;
  const run = useCallback(async (...args: A) => {
    setPending(true);
    setErrorObj(null);
    try {
      return await fnRef.current(...args);
    } catch (e) {
      setErrorObj(e);
      return undefined;
    } finally {
      setPending(false);
    }
  }, []);
  return { run, pending, error: errorObj ? errorMessage(errorObj) : null, errorObj, reset: () => setErrorObj(null) };
}

export function useDebounced<T>(value: T, ms = 400): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

export const isNotFound = (e: unknown) => e instanceof ApiError && e.status === 404;
export const isForbidden = (e: unknown) => e instanceof ApiError && e.status === 403;

export interface PagedState<T> {
  items: T[] | undefined;
  error: string | null;
  loading: boolean;
  hasMore: boolean;
  loadMore: () => void;
  reload: () => void;
  /** Extra top-level fields of the first page (e.g. `summary`). */
  first: Record<string, unknown> | undefined;
}

/** Cursor-paged list (`{ data, nextCursor }`) with "Load more". Resets when path/query change. */
export function usePaged<T>(path: string | null, query?: Query): PagedState<T> {
  const [pages, setPages] = useState<{ data: T[]; nextCursor: string | null }[] | undefined>(undefined);
  const [first, setFirst] = useState<Record<string, unknown> | undefined>(undefined);
  const [errorObj, setErrorObj] = useState<unknown>(null);
  const [loading, setLoading] = useState(path !== null);
  const [tick, setTick] = useState(0);
  const qKey = JSON.stringify(query ?? {});
  const ctrlRef = useRef<AbortController | null>(null);

  useEffect(() => {
    if (path === null) { setLoading(false); return; }
    const ctrl = new AbortController();
    ctrlRef.current?.abort();
    ctrlRef.current = ctrl;
    setLoading(true);
    setErrorObj(null);
    api.get<{ data: T[]; nextCursor: string | null } & Record<string, unknown>>(path, { query: JSON.parse(qKey) as Query, signal: ctrl.signal })
      .then((d) => { setPages([{ data: d.data, nextCursor: d.nextCursor }]); setFirst(d); setLoading(false); })
      .catch((e) => { if ((e as Error).name === 'AbortError') return; setErrorObj(e); setLoading(false); });
    return () => ctrl.abort();
  }, [path, qKey, tick]);

  const cursor = pages?.[pages.length - 1]?.nextCursor ?? null;
  const loadMore = useCallback(() => {
    if (!path || !cursor) return;
    const ctrl = new AbortController();
    ctrlRef.current = ctrl;
    setLoading(true);
    setErrorObj(null);
    api.get<{ data: T[]; nextCursor: string | null }>(path, { query: { ...(JSON.parse(qKey) as Query), cursor }, signal: ctrl.signal })
      .then((d) => { setPages((p) => [...(p ?? []), { data: d.data, nextCursor: d.nextCursor }]); setLoading(false); })
      .catch((e) => { if ((e as Error).name === 'AbortError') return; setErrorObj(e); setLoading(false); });
  }, [path, qKey, cursor]);

  return {
    items: pages?.flatMap((p) => p.data),
    error: errorObj ? errorMessage(errorObj) : null,
    loading, hasMore: cursor !== null, loadMore,
    reload: useCallback(() => setTick((t) => t + 1), []),
    first,
  };
}
