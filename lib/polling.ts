'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * How long a screen keeps polling an API by itself: about 5 minutes (a
 * VNeID confirmation window). Past it the loop stops and the screen shows
 * a "Refresh status" button -- each click reads the status once, it does not
 * start the loop again. Reads the user triggers (a click, a countdown that
 * ran out, another tab's event) are not counted.
 */
export const POLL_WINDOW_MS = 5 * 60_000;

/** Automatic polls allowed at `intervalMs` within POLL_WINDOW_MS. */
export function maxPolls(intervalMs: number): number {
  return Math.max(1, Math.ceil(POLL_WINDOW_MS / Math.max(1, intervalMs)));
}

/** The counter behind usePollBudget (pure, for tests). */
export function createPollBudget(max: number) {
  let used = 0;
  return {
    /** One more automatic poll: false once `max` were taken (stop polling). */
    take(): boolean {
      if (used >= max) return false;
      used += 1;
      return used < max;
    },
    get exhausted() {
      return used >= max;
    },
    reset() {
      used = 0;
    },
  };
}

/**
 * Counts a polling loop's automatic polls; `key` names what is polled (a
 * sign request, a send round, an order): a new key starts a fresh budget.
 * Call `take()` before scheduling the next poll -- false = don't, the
 * budget is spent and `exhausted` turns true (show the refresh button).
 */
export function usePollBudget(key: string | null, intervalMs: number) {
  const max = maxPolls(intervalMs);
  const budgetRef = useRef<{ key: string | null; budget: ReturnType<typeof createPollBudget> } | null>(null);
  const [exhausted, setExhausted] = useState(false);
  const [forKey, setForKey] = useState(key);
  if (forKey !== key) {
    setForKey(key);
    setExhausted(false);
  }
  // Declared before the caller's polling effect, so it runs first.
  useEffect(() => {
    if (budgetRef.current?.key !== key) budgetRef.current = { key, budget: createPollBudget(max) };
  }, [key, max]);
  const take = useCallback(() => {
    const budget = budgetRef.current?.budget;
    if (!budget) return true;
    const more = budget.take();
    if (!more) setExhausted(true);
    return more;
  }, []);
  return { take, exhausted };
}
