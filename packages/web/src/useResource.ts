import { useCallback, useEffect, useRef, useState } from 'react';
import { errorMessage } from './api';

export interface Resource<T> {
  data: T | null;
  loading: boolean;
  error: string | null;
  /** Re-runs the loader, keeping the previously loaded data visible. */
  reload: () => void;
}

/**
 * Minimal fetch-on-mount hook: loading / error / data, abort on unmount, and a
 * manual reload. No cache, no library — every screen is small enough that a
 * refetch is cheaper than a store.
 *
 * `load` is read through a ref, so callers may pass an inline arrow function;
 * only `deps` and `enabled` trigger a refetch.
 */
export function useResource<T>(
  load: (signal: AbortSignal) => Promise<T>,
  deps: readonly unknown[],
  enabled = true,
): Resource<T> {
  const [data, setData] = useState<T | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);

  const loadRef = useRef(load);
  loadRef.current = load;

  useEffect(() => {
    if (!enabled) return;

    const controller = new AbortController();
    let cancelled = false;

    setLoading(true);
    setError(null);

    loadRef
      .current(controller.signal)
      .then((result) => {
        if (cancelled) return;
        setData(result);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        if (err instanceof DOMException && err.name === 'AbortError') return;
        setError(errorMessage(err));
        setLoading(false);
      });

    return () => {
      cancelled = true;
      controller.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, nonce, ...deps]);

  const reload = useCallback(() => {
    setNonce((n) => n + 1);
  }, []);

  return { data, loading, error, reload };
}
