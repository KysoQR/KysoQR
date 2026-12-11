'use client';

import { useMemo, useRef } from 'react';

/**
 * A lock for a button's API call against double / triple clicks. `busy`
 * state plus `disabled` alone can let a second call through: the handler
 * reads `busy` from the render it was made in (a retry button in a modal, a
 * callback kept in a ref, Enter pressed again), so two calls can start
 * before React re-renders. This one is a ref: the second call sees it at once.
 *
 *   if (!lock.start()) return;   // a call is already running: ignore this one
 *   try { await postJson(...) } finally { lock.end(); }
 */
export function useInFlight() {
  const running = useRef(false);
  return useMemo(
    () => ({
      /** false = a call is already running (drop this one); true = go, then end(). */
      start(): boolean {
        if (running.current) return false;
        running.current = true;
        return true;
      },
      end(): void {
        running.current = false;
      },
    }),
    []
  );
}
