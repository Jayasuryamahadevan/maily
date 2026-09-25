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
