import { describe, expect, it } from 'vitest';
import {
  WORKFLOW_TEMPLATES,
  buildStepsPayload,
  composeIssues,
  creditsNeeded,
  draftFromTemplate,
  draftHasInput,
  isDraftReady,
  moveSigner,
  parseStoredSigners,
  toStoredSigners,
  unassignedFields,
  type ComposeDraft,
  type PlacedField,
} from './workflows';
import { parseWorkflowSteps } from './workflowSteps';
import {
  reviewTabOf,
  signedCount,
  stepStatusKey,
  workflowOutcome,
  workflowStatusKey,
} from './workflowStatus';

const box = (signer?: string, page = 1): PlacedField => ({
  page,
  xRatio: 0.1,
  yRatio: 0.7,
  widthRatio: 0.3,
  heightRatio: 0.1,
  ...(signer ? { signer } : {}),
});

function filled(): ComposeDraft {
  const draft = draftFromTemplate('employee_director_company');
  draft.signers[0] = { ...draft.signers[0]!, cccd: '001099012345', email: 'a@example.com' };
  draft.signers[1] = {
    ...draft.signers[1]!,
    method: 'VNEID',
    cccd: '001099099999',
    email: 'c@example.com',
  };
  return draft;
}

describe('templates', () => {
  it('3 fixed templates: employee; employee + company; employee + director + company', () => {
    expect(WORKFLOW_TEMPLATES.map((t) => [t.key, t.steps.map((s) => `${s.roleKey}:${s.method}`)])).toEqual([
      ['employee', ['employee:VNEID']],
      ['employee_company', ['employee:VNEID', 'company:CASID_ORG']],
      ['employee_director_company', ['employee:VNEID', 'director:CAS_ID', 'company:CASID_ORG']],
    ]);
  });

  it('draftFromTemplate: empty signers with stable ids; unknown key → first template', () => {
    expect(draftFromTemplate('employee_company').signers.map((s) => [s.id, s.roleKey])).toEqual([
      ['s1', 'employee'],
      ['s2', 'company'],
    ]);
    expect(draftFromTemplate('nope').templateKey).toBe('employee');
    expect(draftHasInput(draftFromTemplate('employee_director_company'))).toBe(false);
    expect(draftHasInput(filled())).toBe(true);
  });

  it('credits: 1 per VNeID signer', () => {
    expect(creditsNeeded(draftFromTemplate('employee'))).toBe(1);
    expect(creditsNeeded(draftFromTemplate('employee_company'))).toBe(1);
    expect(creditsNeeded(draftFromTemplate('employee_director_company'))).toBe(1);
  });
});

describe('moveSigner', () => {
  it('reorders without touching ids', () => {
    const { signers } = draftFromTemplate('employee_director_company');
    expect(moveSigner(signers, 2, 0).map((s) => s.id)).toEqual(['s3', 's1', 's2']);
    expect(moveSigner(signers, 0, 9).map((s) => s.id)).toEqual(['s2', 's3', 's1']);
    expect(moveSigner(signers, 1, 1)).toBe(signers);
  });
});

describe('composeIssues', () => {
  it('a complete draft with a box per signer is ready', () => {
    const draft = filled();
    expect(isDraftReady(draft, [box('s1'), box('s2'), box('s3')])).toBe(true);
  });

  it('missing/incomplete CCCD, bad email, no box', () => {
    const draft = draftFromTemplate('employee_director_company');
    draft.signers[1] = { ...draft.signers[1]!, method: 'VNEID', cccd: '0010', email: 'x@' };
    const issues = composeIssues(draft, [box('s1')]);
    expect(issues.get('s1')).toEqual([{ kind: 'cccdMissing' }, { kind: 'emailMissing' }]);
    expect(issues.get('s2')).toEqual([
      { kind: 'cccdIncomplete' },
      { kind: 'emailInvalid' },
      { kind: 'noField' },
    ]);
    // The company step needs only a box.
    expect(issues.get('s3')).toEqual([{ kind: 'noField' }]);
  });

  it('duplicate CCCD points at the earlier step', () => {
    const draft = filled();
    draft.signers[1] = { ...draft.signers[1]!, cccd: '001099012345' };
    expect(composeIssues(draft, [box('s1'), box('s2'), box('s3')]).get('s2')).toEqual([
      { kind: 'cccdDuplicate', step: 1 },
    ]);
  });

  it('unassigned boxes are counted', () => {
    expect(unassignedFields(filled(), [box(), box('s1'), box('gone')])).toBe(2);
  });
});

describe('employee signing with Cas ID', () => {
  const casEmployee = (cccd: string): ComposeDraft => {
    const draft = draftFromTemplate('employee_company');
    draft.signers[0] = { ...draft.signers[0]!, method: 'CAS_ID', cccd };
    return draft;
  };

  it('needs a CCCD but no email; the company step needs neither', () => {
    const fields = [box('s1'), box('s2')];
    expect(composeIssues(casEmployee(''), fields).get('s1')).toEqual([{ kind: 'cccdMissing' }]);
    expect(composeIssues(casEmployee('001099012345'), fields).get('s1')).toEqual([]);
    expect(composeIssues(casEmployee('001099012345'), fields).get('s2')).toEqual([]);
    expect(creditsNeeded(casEmployee('001099012345'))).toBe(0);
  });

  it('payload carries the CCCD without an email -- accepted by the server rules', () => {
    const steps = buildStepsPayload(casEmployee('001099012345'), [box('s1'), box('s2')], (k) => k);
    expect(steps[0]).toEqual(
      expect.objectContaining({ method: 'CAS_ID', identificationNumber: '001099012345' })
    );
    expect(steps[0]).not.toHaveProperty('email');
    expect(steps[1]).not.toHaveProperty('identificationNumber');
    expect(parseWorkflowSteps(JSON.parse(JSON.stringify(steps))).ok).toBe(true);
  });
});

describe('buildStepsPayload', () => {
  it('signing order, roles by name, boxes grouped and untagged -- accepted by the server rules', () => {
    const draft = filled();
    draft.signers = moveSigner(draft.signers, 2, 0);
    const steps = buildStepsPayload(
      draft,
      [box('s1'), box('s3', 2), box('s2'), box('s1', 3)],
      (k) => `R:${k}`
    );
    expect(steps.map((s) => [s.method, s.role, s.signatureFields.length])).toEqual([
      ['CASID_ORG', 'R:company', 1],
      ['VNEID', 'R:employee', 2],
      ['VNEID', 'R:director', 1],
    ]);
    expect(steps[0]).not.toHaveProperty('identificationNumber');
    expect(steps[1]).toMatchObject({ identificationNumber: '001099012345', email: 'a@example.com' });
    expect(steps[1]!.signatureFields[0]).not.toHaveProperty('signer');
    expect(parseWorkflowSteps(JSON.parse(JSON.stringify(steps))).ok).toBe(true);
  });
});

describe('stored signers', () => {
  it('round-trips order/role/method only', () => {
    const stored = toStoredSigners(filled());
    expect(JSON.stringify(stored)).not.toContain('001099');
    expect(parseStoredSigners(JSON.stringify(stored))).toEqual(stored);
  });

  it('rejects junk', () => {
    expect(parseStoredSigners(null)).toBeNull();
    expect(parseStoredSigners('{')).toBeNull();
    expect(parseStoredSigners('[{"id":"s1","roleKey":"hacker","method":"VNEID"}]')).toBeNull();
  });
});

describe('workflowStatus', () => {
  it('maps the workflow status onto the wizard', () => {
    expect(workflowOutcome({ status: 'AWAITING_AUTH' })).toEqual({ kind: 'awaiting' });
    expect(workflowOutcome({ status: 'RUNNING' })).toEqual({ kind: 'running' });
    expect(workflowOutcome({ status: 'CANCELLING' })).toEqual({ kind: 'running' });
    // A REJECT's transitional state: keep following it until STOPPED.
    expect(workflowOutcome({ status: 'STOPPING' })).toEqual({ kind: 'running' });
    expect(workflowOutcome({ status: 'COMPLETED' })).toEqual({ kind: 'completed' });
    expect(workflowOutcome({ status: 'STOPPED' })).toEqual({ kind: 'ended', status: 'REJECTED' });
    expect(workflowOutcome({ status: 'EXPIRED' })).toEqual({ kind: 'ended', status: 'EXPIRED' });
    expect(workflowOutcome({ status: 'CANCELLED' })).toEqual({ kind: 'ended', status: 'FAILED' });
    expect(workflowOutcome(null)).toEqual({ kind: 'running' });
  });

  it('i18n keys fall back for unknown values; tabs group statuses', () => {
    expect(workflowStatusKey('STOPPED')).toBe('business.workflowStatus.STOPPED');
    expect(workflowStatusKey('WHATEVER')).toBe('business.workflowStatus.RUNNING');
    expect(stepStatusKey('LOCKED')).toBe('business.stepStatus.LOCKED');
    expect(stepStatusKey(null)).toBe('business.stepStatus.WAITING');
    expect(workflowStatusKey('STOPPING')).toBe('business.workflowStatus.STOPPING');
    expect(
      ['AWAITING_AUTH', 'RUNNING', 'COMPLETED', 'STOPPED', 'STOPPING', 'EXPIRED', 'CANCELLED'].map(
        reviewTabOf
      )
    ).toEqual(['running', 'running', 'completed', 'stopped', 'stopped', 'stopped', 'stopped']);
    // The notify channel only changes an ACTIVE step's label.
    expect(stepStatusKey('ACTIVE', 'CAS_ID')).toBe('business.stepStatus.ACTIVE_CAS_ID');
    expect(stepStatusKey('ACTIVE', 'EMAIL')).toBe('business.stepStatus.ACTIVE');
    expect(stepStatusKey('ACTIVE', null)).toBe('business.stepStatus.ACTIVE');
    expect(stepStatusKey('SIGNED', 'CAS_ID')).toBe('business.stepStatus.SIGNED');
    expect(signedCount({ steps: [{ status: 'SIGNED' }, { status: 'ACTIVE' }] as never })).toBe(1);
  });
});

