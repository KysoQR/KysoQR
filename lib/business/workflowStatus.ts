import type { WorkflowView } from '../cas/CasProvider';

/**
 * How a business workflow (`workflow` from /api/sign/status) maps onto the
 * signing wizard's own round states. CAS's overall `state` can stay open
 * after the workflow itself is over (someone refused, it expired, it was
 * cancelled), so the workflow status decides.
 */

export type WorkflowOutcome =
  | { kind: 'awaiting' }
  | { kind: 'running' }
  | { kind: 'completed' }
  /** The wizard's terminal status for it: STOPPED → REJECTED, EXPIRED,
   * CANCELLED → FAILED. */
  | { kind: 'ended'; status: 'REJECTED' | 'EXPIRED' | 'FAILED' };

export function workflowOutcome(
  workflow: Pick<WorkflowView, 'status'> | null | undefined
): WorkflowOutcome {
  switch (workflow?.status) {
    case 'AWAITING_AUTH':
      return { kind: 'awaiting' };
    case 'COMPLETED':
      return { kind: 'completed' };
    case 'STOPPED':
      return { kind: 'ended', status: 'REJECTED' };
    case 'EXPIRED':
      return { kind: 'ended', status: 'EXPIRED' };
    case 'CANCELLED':
      return { kind: 'ended', status: 'FAILED' };
    default:
      // RUNNING, CANCELLING, STOPPING (a REJECT on its way to STOPPED), or anything new: keep following it.
      return { kind: 'running' };
  }
}

/** Steps signed so far (the "Signing i/N" label shows the step being signed). */
export function signedCount(workflow: Pick<WorkflowView, 'steps'> | null | undefined): number {
  return workflow?.steps.filter((s) => s.status === 'SIGNED').length ?? 0;
}

export const WORKFLOW_STATUS_KEYS = [
  'AWAITING_AUTH',
  'RUNNING',
  'COMPLETED',
  'STOPPED',
  'EXPIRED',
  'CANCELLED',
  'CANCELLING',
  'STOPPING',
] as const;

/** i18n key for a workflow status, with a fallback for unknown values. */
export function workflowStatusKey(status: string | null | undefined): string {
  return (WORKFLOW_STATUS_KEYS as readonly string[]).includes(status ?? '')
    ? `business.workflowStatus.${status}`
    : 'business.workflowStatus.RUNNING';
}

export const STEP_STATUS_KEYS = [
  'WAITING',
  'ACTIVE',
  'LOCKED',
  'SENT',
  'SIGNED',
  'REJECTED',
  'EXPIRED',
  'CANCELLED',
] as const;

/** A step's status label. An ACTIVE step notified in the Cas ID app has
 * no emailed link, so it reads "waiting to sign in Cas ID" instead. */
export function stepStatusKey(
  status: string | null | undefined,
  notifyChannel?: string | null
): string {
  if (status === 'ACTIVE' && notifyChannel === 'CAS_ID') return 'business.stepStatus.ACTIVE_CAS_ID';
  return (STEP_STATUS_KEYS as readonly string[]).includes(status ?? '')
    ? `business.stepStatus.${status}`
    : 'business.stepStatus.WAITING';
}

/** Tabs of the "Submitted requests" review list. */
export type ReviewTab = 'all' | 'running' | 'completed' | 'stopped';

export function reviewTabOf(status: string): Exclude<ReviewTab, 'all'> {
  if (status === 'COMPLETED') return 'completed';
  if (status === 'STOPPED' || status === 'STOPPING' || status === 'EXPIRED' || status === 'CANCELLED')
    return 'stopped';
  return 'running';
}
