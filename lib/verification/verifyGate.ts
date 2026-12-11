/**
 * Bounds what `/api/verify/upload` can cost the server, per process:
 * at most `maxConcurrent` verifications run at once (each holds a PDF of up
 * to 20MB plus its parsing and certificate downloads) and each answer comes
 * within `deadlineMs`. A slot is given back only when the work itself ends,
 * even after its caller got the timeout answer -- so a burst of slow files
 * can never stack up more work than `maxConcurrent`.
 */
export type GateOutcome<T> = { kind: 'done'; value: T } | { kind: 'busy' } | { kind: 'timeout' };

export function createVerifyGate(options: { maxConcurrent: number; deadlineMs: number }) {
  let running = 0;
  return {
    get running() {
      return running;
    },
    async run<T>(work: () => Promise<T>): Promise<GateOutcome<T>> {
      if (running >= options.maxConcurrent) return { kind: 'busy' };
      running += 1;
      const task = work().finally(() => {
        running -= 1;
      });
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<{ kind: 'timeout' }>((resolve) => {
        timer = setTimeout(() => resolve({ kind: 'timeout' }), options.deadlineMs);
      });
      // A failure after the deadline must not surface as an unhandled rejection.
      task.catch(() => undefined);
      try {
        return await Promise.race([task.then((value) => ({ kind: 'done' as const, value })), deadline]);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
