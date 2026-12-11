import {
  SignatureField,
  SignatureFieldValidationError,
  type SignatureFieldProps,
} from '../domain/SignatureField';
import {
  WORKFLOW_STEP_METHODS,
  methodTakesCccd,
  type WorkflowStepMethod,
} from '../cas/CasProvider';

/**
 * The rules of a business workflow ("trình ký doanh nghiệp") `steps` list,
 * as CAS documents them -- checked on the server before calling CAS (so a
 * bad list costs no CAS call) and reused by the compose UI for its inline
 * errors.
 */

export const MAX_WORKFLOW_STEPS = 10;
export const MAX_ROLE_LENGTH = 100;
export const MAX_EMAIL_LENGTH = 255;
export const MAX_TEMPLATE_KEY_LENGTH = 64;

/** Deliberately plain: one "@", a dot in the domain, no spaces. */
export const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const CCCD_PATTERN = /^\d{12}$/;
export const TEMPLATE_KEY_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export function isValidEmail(value: string): boolean {
  return value.length <= MAX_EMAIL_LENGTH && EMAIL_PATTERN.test(value);
}

export interface ParsedWorkflowStep {
  method: WorkflowStepMethod;
  role: string | null;
  identificationNumber: string | null;
  email: string | null;
  signatureFields: SignatureField[];
}

export type ParseWorkflowStepsResult =
  { ok: true; steps: ParsedWorkflowStep[] } | { ok: false; message: string };

const fail = (message: string): ParseWorkflowStepsResult => ({ ok: false, message });

/** Validates the raw (already JSON-parsed) `steps` field. */
export function parseWorkflowSteps(raw: unknown): ParseWorkflowStepsResult {
  if (!Array.isArray(raw)) return fail('steps must be a JSON array');
  if (raw.length < 1 || raw.length > MAX_WORKFLOW_STEPS) {
    return fail(`steps must have 1..${MAX_WORKFLOW_STEPS} items`);
  }
  const seenCccd = new Map<string, number>();
  const steps: ParsedWorkflowStep[] = [];
  for (const [index, item] of raw.entries()) {
    const at = `steps[${index}]`;
    if (!item || typeof item !== 'object' || Array.isArray(item))
      return fail(`${at} must be an object`);
    const step = item as Record<string, unknown>;

    if (!WORKFLOW_STEP_METHODS.includes(step.method as WorkflowStepMethod)) {
      return fail(`${at}.method must be one of ${WORKFLOW_STEP_METHODS.join(', ')}`);
    }
    const method = step.method as WorkflowStepMethod;

    let role: string | null = null;
    if (step.role !== undefined && step.role !== null) {
      if (typeof step.role !== 'string') return fail(`${at}.role must be a string`);
      role = step.role.trim() || null;
      if (role && role.length > MAX_ROLE_LENGTH)
        return fail(`${at}.role is longer than ${MAX_ROLE_LENGTH}`);
    }

    let identificationNumber: string | null = null;
    let email: string | null = null;
    const given = (value: unknown) => value !== undefined && value !== null && value !== '';
    if (methodTakesCccd(method)) {
      // VNEID and CAS_ID name a person; CCCDs are unique across steps.
      const cccd =
        typeof step.identificationNumber === 'string'
          ? step.identificationNumber.replace(/\s+/g, '')
          : '';
      if (!CCCD_PATTERN.test(cccd)) return fail(`${at}.identificationNumber must be 12 digits`);
      const earlier = seenCccd.get(cccd);
      if (earlier !== undefined) {
        return fail(
          `${at}.identificationNumber repeats steps[${earlier}] (each step needs its own CCCD)`
        );
      }
      seenCccd.set(cccd, index);
      identificationNumber = cccd;
    } else if (given(step.identificationNumber)) {
      return fail(`${at}: a ${method} step takes no identificationNumber`);
    }
    if (method === 'VNEID') {
      const mail = typeof step.email === 'string' ? step.email.trim() : '';
      if (!isValidEmail(mail))
        return fail(`${at}.email must be a valid email (≤${MAX_EMAIL_LENGTH} chars)`);
      email = mail;
    } else if (given(step.email)) {
      return fail(`${at}: a ${method} step takes no email`);
    }

    if (!Array.isArray(step.signatureFields)) return fail(`${at}.signatureFields must be an array`);
    let signatureFields: SignatureField[];
    try {
      signatureFields = SignatureField.createMany(step.signatureFields as SignatureFieldProps[]);
    } catch (error) {
      if (error instanceof SignatureFieldValidationError)
        return fail(`${at}.signatureFields: ${error.message}`);
      throw error;
    }
    steps.push({ method, role, identificationNumber, email, signatureFields });
  }
  return { ok: true, steps };
}
