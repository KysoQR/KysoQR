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
  const draft = draftFromTemplate('labor_contract');
  draft.signers[0] = { ...draft.signers[0]!, cccd: '001099012345', email: 'a@b.vn' };
  draft.signers[1] = { ...draft.signers[1]!, cccd: '001099099999', email: 'c@d.vn' };
  return draft;
}

describe('templates', () => {
  it('3 fixed templates, each ending with the company on Cas ID', () => {
    expect(WORKFLOW_TEMPLATES.map((t) => t.key)).toEqual([
      'labor_contract',
      'contract_annex',
      'handover_minutes',
    ]);
    for (const t of WORKFLOW_TEMPLATES)
      expect(t.steps.at(-1)).toEqual({ roleKey: 'company', method: 'CASID_ORG' });
  });

  it('draftFromTemplate: empty signers with stable ids; unknown key → first template', () => {
    expect(draftFromTemplate('contract_annex').signers.map((s) => [s.id, s.roleKey])).toEqual([
      ['s1', 'employee'],
      ['s2', 'company'],
    ]);
    expect(draftFromTemplate('nope').templateKey).toBe('labor_contract');
    expect(draftHasInput(draftFromTemplate('labor_contract'))).toBe(false);
    expect(draftHasInput(filled())).toBe(true);
  });

  it('credits: 1 per VNeID signer', () => {
    expect(creditsNeeded(draftFromTemplate('labor_contract'))).toBe(2);
    expect(creditsNeeded(draftFromTemplate('contract_annex'))).toBe(1);
  });
});

describe('moveSigner', () => {
  it('reorders without touching ids', () => {
    const { signers } = draftFromTemplate('labor_contract');
    expect(moveSigner(signers, 2, 0).map((s) => s.id)).toEqual(['s3', 's1', 's2']);
    expect(moveSigner(signers, 0, 9).map((s) => s.id)).toEqual(['s2', 's3', 's1']);
    expect(moveSigner(signers, 1, 1)).toBe(signers);
  });
});

describe('composeIssues (2.2a)', () => {
  it('a complete draft with a box per signer is ready', () => {
    const draft = filled();
    expect(isDraftReady(draft, [box('s1'), box('s2'), box('s3')])).toBe(true);
  });

  it('missing/incomplete CCCD, bad email, no box', () => {
    const draft = draftFromTemplate('labor_contract');
    draft.signers[1] = { ...draft.signers[1]!, cccd: '0010', email: 'x@' };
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
    expect(steps[1]).toMatchObject({ identificationNumber: '001099012345', email: 'a@b.vn' });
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
    expect(
      ['AWAITING_AUTH', 'RUNNING', 'COMPLETED', 'STOPPED', 'EXPIRED', 'CANCELLED'].map(reviewTabOf)
    ).toEqual(['running', 'running', 'completed', 'stopped', 'stopped', 'stopped']);
    expect(signedCount({ steps: [{ status: 'SIGNED' }, { status: 'ACTIVE' }] as never })).toBe(1);
  });
});
