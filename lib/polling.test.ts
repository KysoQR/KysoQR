import { describe, expect, it } from 'vitest';
import { POLL_WINDOW_MS, createPollBudget, maxPolls } from './polling';

describe('polling budget', () => {
  it('about 5 minutes of polls at the given interval', () => {
    expect(POLL_WINDOW_MS).toBe(300_000);
    expect(maxPolls(4000)).toBe(75);
    expect(maxPolls(3000)).toBe(100);
    expect(maxPolls(0)).toBeGreaterThan(0);
  });

  it('take() allows max polls, then says stop; reset starts over', () => {
    const budget = createPollBudget(3);
    expect([budget.take(), budget.take()]).toEqual([true, true]);
    expect(budget.exhausted).toBe(false);
    // The 3rd poll runs but no 4th is scheduled.
    expect(budget.take()).toBe(false);
    expect(budget.exhausted).toBe(true);
    expect(budget.take()).toBe(false);
    budget.reset();
    expect(budget.exhausted).toBe(false);
    expect(budget.take()).toBe(true);
  });
});
