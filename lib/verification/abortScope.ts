import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Lets one verification be told to stop. The upload route runs each
 * verification inside a scope tied to its deadline; the downloads it starts
 * (certificates, CRLs, OCSP) look the signal up here, several calls deep,
 * instead of every function in between passing it along.
 */
const scope = new AsyncLocalStorage<AbortSignal>();

export function runWithAbortSignal<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  return scope.run(signal, work);
}

/** The signal of the verification this code runs for, if it has one. */
export function currentAbortSignal(): AbortSignal | undefined {
  return scope.getStore();
}
