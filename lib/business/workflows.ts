import type { SignatureFieldProps } from '../domain/SignatureField';
import {
  WORKFLOW_STEP_METHODS,
  methodTakesCccd,
  type WorkflowStepMethod,
} from '../cas/CasProvider';
import { MAX_WORKFLOW_STEPS, isValidEmail } from './workflowSteps';

/**
 * "Doanh nghiệp · Trình ký qua VNeID": the 3 fixed workflow templates and
 * the compose model behind BusinessComposePanel -- who signs, in what
 * order, with which boxes -- plus its validation (screen 2.2a) and the
 * `steps` payload for POST /api/sign/request. Pure: no React, no storage.
 */

export type RoleKey = 'employee' | 'director' | 'company';

export interface WorkflowTemplateStep {
  /** i18n: business.roles.{roleKey} */
  roleKey: RoleKey;
  method: WorkflowStepMethod;
}

export interface WorkflowTemplate {
  /** Sent to CAS as `templateKey`, shown in the review list. */
  key: string;
  /** i18n: business.templates.{key} */
  steps: WorkflowTemplateStep[];
}

/** Fixed by product decision: no "custom" template (order can still change). */
export const WORKFLOW_TEMPLATES: readonly WorkflowTemplate[] = [
  {
    key: 'employee',
    steps: [{ roleKey: 'employee', method: 'VNEID' }],
  },
  {
    key: 'employee_company',
    steps: [
      { roleKey: 'employee', method: 'VNEID' },
      { roleKey: 'company', method: 'CASID_ORG' },
    ],
  },
  {
    key: 'employee_director_company',
    steps: [
      { roleKey: 'employee', method: 'VNEID' },
      // Directors usually sign with Cas ID; the composer may switch to VNeID.
      { roleKey: 'director', method: 'CAS_ID' },
      { roleKey: 'company', method: 'CASID_ORG' },
    ],
  },
];

/** Roles whose signing method the composer may switch (VNEID ⇄ CAS_ID);
 * the others keep their template's method. */
export const METHOD_CHOOSABLE_ROLES: ReadonlySet<RoleKey> = new Set<RoleKey>([
  'employee',
  'director',
]);

export const DEFAULT_TEMPLATE_KEY = WORKFLOW_TEMPLATES[0]!.key;

/** One color per role (mockup: employee blue, director purple, company green). */
export const ROLE_COLORS: Record<RoleKey, string> = {
  employee: '#2563eb',
  director: '#9333ea',
  company: '#00a85e',
};

export function templateByKey(key: string | null | undefined): WorkflowTemplate | null {
  return WORKFLOW_TEMPLATES.find((tpl) => tpl.key === key) ?? null;
}

/** A signer being composed. `id` is stable across reordering: boxes point
 * at it (`signer` on the box), not at a position. */
export interface ComposeSigner {
  id: string;
  roleKey: RoleKey;
  method: WorkflowStepMethod;
  /** Digits only (the input groups them 4-4-4 for display). */
  cccd: string;
  email: string;
}

export interface ComposeDraft {
  templateKey: string;
  /** In signing order. */
  signers: ComposeSigner[];
}

/** A box on the PDF, tagged with the signer it belongs to. */
export type PlacedField = SignatureFieldProps & { signer?: string };

export function draftFromTemplate(key: string): ComposeDraft {
  const template = templateByKey(key) ?? WORKFLOW_TEMPLATES[0]!;
  return {
    templateKey: template.key,
    signers: template.steps.map((step, index) => ({
      id: `s${index + 1}`,
      roleKey: step.roleKey,
      method: step.method,
      cccd: '',
      email: '',
    })),
  };
}

/** True once anything was typed (switching template then asks first). */
export function draftHasInput(draft: ComposeDraft): boolean {
  return draft.signers.some((s) => s.cccd !== '' || s.email.trim() !== '');
}

/** The choices of the method toggle, in display order. */
export const CHOOSABLE_METHODS = [
  'VNEID',
  'CAS_ID',
] as const satisfies readonly WorkflowStepMethod[];

/** Whether this signer is identified by CCCD: VNeID and personal Cas ID
 * signers; not the business (CASID_ORG). */
export function needsCccd(signer: Pick<ComposeSigner, 'method'>): boolean {
  return methodTakesCccd(signer.method);
}

/** Moves the signer at `from` to `to` (both clamped), returning a new list. */
export function moveSigner(signers: ComposeSigner[], from: number, to: number): ComposeSigner[] {
  const last = signers.length - 1;
  const a = Math.max(0, Math.min(last, from));
  const b = Math.max(0, Math.min(last, to));
  if (a === b) return signers;
  const next = signers.slice();
  const [moved] = next.splice(a, 1);
  next.splice(b, 0, moved!);
  return next;
}

/** "Lượt cần dùng": 1 credit per VNeID signer; Cas ID (business) is free. */
export function creditsNeeded(draft: ComposeDraft): number {
  return draft.signers.filter((s) => s.method === 'VNEID').length;
}

export type SignerIssue =
  | { kind: 'cccdMissing' }
  | { kind: 'cccdIncomplete' }
  /** Same CCCD as the signer at 1-based position `step`. */
  | { kind: 'cccdDuplicate'; step: number }
  | { kind: 'emailMissing' }
  | { kind: 'emailInvalid' }
  | { kind: 'noField' };

/** Every problem per signer id (empty list = ready). */
export function composeIssues(
  draft: ComposeDraft,
  fields: readonly PlacedField[]
): Map<string, SignerIssue[]> {
  const issues = new Map<string, SignerIssue[]>();
  const firstByCccd = new Map<string, number>();
  draft.signers.forEach((signer, index) => {
    const list: SignerIssue[] = [];
    if (needsCccd(signer)) {
      if (signer.cccd === '') list.push({ kind: 'cccdMissing' });
      else if (!/^\d{12}$/.test(signer.cccd)) list.push({ kind: 'cccdIncomplete' });
      else {
        const earlier = firstByCccd.get(signer.cccd);
        if (earlier !== undefined) list.push({ kind: 'cccdDuplicate', step: earlier + 1 });
        else firstByCccd.set(signer.cccd, index);
      }
    }
    if (signer.method === 'VNEID') {
      const email = signer.email.trim();
      if (email === '') list.push({ kind: 'emailMissing' });
      else if (!isValidEmail(email)) list.push({ kind: 'emailInvalid' });
    }
    if (!fields.some((field) => field.signer === signer.id)) list.push({ kind: 'noField' });
    issues.set(signer.id, list);
  });
  return issues;
}

export function isDraftReady(draft: ComposeDraft, fields: readonly PlacedField[]): boolean {
  if (draft.signers.length < 1 || draft.signers.length > MAX_WORKFLOW_STEPS) return false;
  for (const list of composeIssues(draft, fields).values()) if (list.length > 0) return false;
  return true;
}

/** Boxes with no (or an unknown) signer -- e.g. placed before switching to
 * the business flow. Not sent; the panel asks to assign or remove them. */
export function unassignedFields(draft: ComposeDraft, fields: readonly PlacedField[]): number {
  const ids = new Set(draft.signers.map((s) => s.id));
  return fields.filter((f) => !f.signer || !ids.has(f.signer)).length;
}

export interface WorkflowStepPayload {
  method: WorkflowStepMethod;
  role: string;
  identificationNumber?: string;
  email?: string;
  signatureFields: SignatureFieldProps[];
}

/** The `steps` field for POST /api/sign/request, in signing order; boxes
 * lose their `signer` tag. `roleName` turns a roleKey into its label. */
export function buildStepsPayload(
  draft: ComposeDraft,
  fields: readonly PlacedField[],
  roleName: (roleKey: RoleKey) => string
): WorkflowStepPayload[] {
  return draft.signers.map((signer) => ({
    method: signer.method,
    role: roleName(signer.roleKey),
    ...(needsCccd(signer) ? { identificationNumber: signer.cccd } : {}),
    ...(signer.method === 'VNEID' ? { email: signer.email.trim() } : {}),
    signatureFields: fields
      .filter((field) => field.signer === signer.id)
      .map(({ page, xRatio, yRatio, widthRatio, heightRatio }) => ({
        page,
        xRatio,
        yRatio,
        widthRatio,
        heightRatio,
      })),
  }));
}

/** What survives a reload for the locked workspace: order, roles and
 * methods -- never a CCCD or email. */
export type StoredSigner = Pick<ComposeSigner, 'id' | 'roleKey' | 'method'>;

export function toStoredSigners(draft: ComposeDraft): StoredSigner[] {
  return draft.signers.map(({ id, roleKey, method }) => ({ id, roleKey, method }));
}

export function parseStoredSigners(raw: string | null): StoredSigner[] | null {
  if (!raw) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (!Array.isArray(value)) return null;
    const signers = value.filter(
      (s): s is StoredSigner =>
        !!s &&
        typeof s === 'object' &&
        typeof (s as StoredSigner).id === 'string' &&
        typeof (s as StoredSigner).roleKey === 'string' &&
        (s as StoredSigner).roleKey in ROLE_COLORS &&
        WORKFLOW_STEP_METHODS.includes((s as StoredSigner).method)
    );
    return signers.length > 0 ? signers : null;
  } catch {
    return null;
  }
}
