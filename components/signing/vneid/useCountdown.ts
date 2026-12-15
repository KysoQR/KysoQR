'use client';

import { useEffect, useState } from 'react';

/**
 * Whole seconds left until `targetMs` (epoch ms), ticking every second;
 * null when there is no target. `onDone` fires once when it reaches 0.
 */
export function useCountdown(targetMs: number | null, onDone?: () => void): number | null {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (targetMs === null) return;
    let fired = false;
    const tick = () => {
      const current = Date.now();
      setNow(current);
      if (!fired && current >= targetMs) {
        fired = true;
        onDone?.();
      }
    };
    tick();
    const id = window.setInterval(tick, 1000);
    return () => window.clearInterval(id);
  }, [targetMs, onDone]);

  if (targetMs === null) return null;
  return Math.max(0, Math.ceil((targetMs - now) / 1000));
}
