import { describe, expect, it } from 'vitest';
import { createVerifyGate } from './verifyGate';

const later = <T>(ms: number, value: T) => new Promise<T>((resolve) => setTimeout(() => resolve(value), ms));

describe('createVerifyGate', () => {
  it('runs the work and returns its value', async () => {
    const gate = createVerifyGate({ maxConcurrent: 1, deadlineMs: 1000 });
    await expect(gate.run(() => later(5, 'ok'))).resolves.toEqual({ kind: 'done', value: 'ok' });
    expect(gate.running).toBe(0);
  });

  it('answers busy once maxConcurrent are running', async () => {
    const gate = createVerifyGate({ maxConcurrent: 2, deadlineMs: 1000 });
    const a = gate.run(() => later(30, 1));
    const b = gate.run(() => later(30, 2));
    await expect(gate.run(() => later(1, 3))).resolves.toEqual({ kind: 'busy' });
    await Promise.all([a, b]);
    await expect(gate.run(() => later(1, 4))).resolves.toEqual({ kind: 'done', value: 4 });
  });

  it('answers timeout at the deadline but keeps the slot until the work really ends', async () => {
    const gate = createVerifyGate({ maxConcurrent: 1, deadlineMs: 10 });
    let finish!: () => void;
    const work = new Promise<void>((resolve) => (finish = resolve));
    await expect(gate.run(() => work)).resolves.toEqual({ kind: 'timeout' });
    expect(gate.running).toBe(1);
    await expect(gate.run(() => later(1, 'x'))).resolves.toEqual({ kind: 'busy' });
    finish();
    await work;
    await later(0, null);
    expect(gate.running).toBe(0);
  });

  it('passes a failure through and frees the slot', async () => {
    const gate = createVerifyGate({ maxConcurrent: 1, deadlineMs: 1000 });
    await expect(gate.run(() => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    expect(gate.running).toBe(0);
  });
});
