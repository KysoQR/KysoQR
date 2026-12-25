import type { CasSignatureField } from '../cas/CasProvider';

const clamp01 = (value: number): number => Math.max(0, Math.min(1, value));
const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), max);

/** Size of a box we place, as a share of the page: settled on 2026-12-25 after
 * two rounds of test signing on CAS, which refuses anything outside it. In a
 * smaller box the signer's name, date and ID no longer fit. The verifier has
 * its own, wider limit (pdfRevision/revisionDiff.ts): files signed under the
 * earlier limits must keep verifying. */
export const MIN_WIDTH_RATIO = 0.25;
export const MAX_WIDTH_RATIO = 0.4;
export const MIN_HEIGHT_RATIO = 0.07;
export const MAX_HEIGHT_RATIO = 0.14;
/** A box is at least this many times wider than it is high, on paper (not in
 * ratios). It takes the page size to tell, so only the placement UI holds
 * boxes to it (`fitField`). */
export const MIN_BOX_ASPECT = 2;
/** `1 - width + width` can land just above 1: not a box outside the page. */
const RATIO_TOLERANCE = 1e-6;
/** Most boxes in one request (or one workflow step): far above any real
 * document, low enough that a request can't forward tens of thousands to CAS. */
export const MAX_SIGNATURE_FIELDS = 50;

export interface SignatureFieldProps {
  /** 1-based page index. */
  page: number;
  xRatio: number;
  /** TOP edge, fraction of page height, measured from the page top (DOM convention). */
  yRatio: number;
  widthRatio: number;
  heightRatio: number;
}

export class SignatureFieldValidationError extends Error {}

const RATIO_KEYS = ['xRatio', 'yRatio', 'widthRatio', 'heightRatio'] as const;

/** Strings quoted, so `"abc"` and a missing value (`undefined`) read differently in the error. */
const describeValue = (value: unknown): string =>
  typeof value === 'string' ? JSON.stringify(value) : String(value);

/**
 * A signature box, expressed as a fraction (0..1) of the page box, in the
 * convention the UI displays (DOM: yRatio = top edge from the page top).
 */
export class SignatureField {
  private constructor(private readonly props: SignatureFieldProps) {}

  /** `props` comes straight from client-supplied JSON on the server, so its
   * shape is checked at runtime too, not just trusted from the type -- a
   * `null` item used to throw a plain TypeError (an unhandled 500) and a
   * non-numeric ratio went through `clamp01` as NaN. */
  static create(props: SignatureFieldProps): SignatureField {
    if (typeof props !== 'object' || props === null) {
      throw new SignatureFieldValidationError(
        `each signatureField must be an object, got ${describeValue(props)}`
      );
    }
    if (!Number.isInteger(props.page) || props.page < 1) {
      throw new SignatureFieldValidationError(
        `page must be a 1-based integer, got ${describeValue(props.page)}`
      );
    }
    for (const key of RATIO_KEYS) {
      if (!Number.isFinite(props[key])) {
        throw new SignatureFieldValidationError(
          `${key} must be a finite number, got ${describeValue(props[key])}`
        );
      }
    }
    const widthRatio = clamp01(props.widthRatio);
    const heightRatio = clamp01(props.heightRatio);
    if (widthRatio < MIN_WIDTH_RATIO || widthRatio > MAX_WIDTH_RATIO) {
      throw new SignatureFieldValidationError(
        `widthRatio must be between ${MIN_WIDTH_RATIO} and ${MAX_WIDTH_RATIO}, got ${widthRatio}`
      );
    }
    if (heightRatio < MIN_HEIGHT_RATIO || heightRatio > MAX_HEIGHT_RATIO) {
      throw new SignatureFieldValidationError(
        `heightRatio must be between ${MIN_HEIGHT_RATIO} and ${MAX_HEIGHT_RATIO}, got ${heightRatio}`
      );
    }
    const xRatio = clamp01(props.xRatio);
    const yRatio = clamp01(props.yRatio);
    if (xRatio + widthRatio > 1 + RATIO_TOLERANCE || yRatio + heightRatio > 1 + RATIO_TOLERANCE) {
      throw new SignatureFieldValidationError(
        'the box must be inside the page: xRatio + widthRatio and yRatio + heightRatio must be at most 1'
      );
    }
    return new SignatureField({
      page: props.page,
      xRatio,
      yRatio,
      widthRatio,
      heightRatio,
    });
  }

  /** Validates the whole-document rule: at least 1 field -- ALWAYS enforced
   * (fixes the old bug where this only ran when the array happened to be
   * sent). There is deliberately no per-page cap any more (the old app's
   * limit of 3 was dropped on request); each field is still validated. */
  static createMany(items: unknown[]): SignatureField[] {
    if (items.length === 0) {
      throw new SignatureFieldValidationError('at least 1 signatureField is required');
    }
    if (items.length > MAX_SIGNATURE_FIELDS) {
      throw new SignatureFieldValidationError(
        `at most ${MAX_SIGNATURE_FIELDS} signatureFields are allowed, got ${items.length}`
      );
    }
    return items.map((item) => SignatureField.create(item as SignatureFieldProps));
  }

  get page(): number {
    return this.props.page;
  }

  /**
   * Convert to CAS convention (yRatio = bottom edge from the page bottom).
   * This is the ONLY place the Y axis is flipped.
   */
  toCasConvention(): CasSignatureField {
    return {
      page: this.props.page,
      xRatio: this.props.xRatio,
      yRatio: clamp01(1 - this.props.yRatio - this.props.heightRatio),
      widthRatio: this.props.widthRatio,
      heightRatio: this.props.heightRatio,
      fieldType: 'SIGNATURE',
    };
  }
}

/**
 * The reverse of `toCasConvention`, for boxes CAS sends back (a signing-link
 * step's `signatureFields`): yRatio = bottom edge from the page bottom → top
 * edge from the page top. Lenient on purpose -- these come from CAS, not a
 * client, so a malformed item is dropped (null) rather than thrown on, and
 * sizes are only clamped to the page, not held to our placement limits.
 */
export function fromCasConvention(raw: unknown): SignatureFieldProps | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const page = r.page;
  if (typeof page !== 'number' || !Number.isInteger(page) || page < 1) return null;
  const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);
  const { xRatio: x, yRatio: y, widthRatio: w, heightRatio: h } = r;
  if (!finite(x) || !finite(y) || !finite(w) || !finite(h)) return null;
  const widthRatio = clamp01(w);
  const heightRatio = clamp01(h);
  if (widthRatio === 0 || heightRatio === 0) return null;
  return {
    page,
    xRatio: clamp(x, 0, 1 - widthRatio),
    yRatio: clamp(1 - y - heightRatio, 0, 1 - heightRatio),
    widthRatio,
    heightRatio,
  };
}

// ---------------------------------------------------------------------------
// Client-side placement helpers — ported from x-sign-web/src/utils/signatureFields.ts
// ---------------------------------------------------------------------------

/**
 * The nearest box we may place: size within the limits, then moved so it is
 * inside the page. With `pageAspect` (page width / height, as displayed) it is
 * also at least MIN_BOX_ASPECT times wider than high: the height gives way
 * first, and on a page so narrow that even the lowest box is too high, the
 * width grows up to its maximum. Anything else on `field` is kept.
 */
export function fitField<T extends SignatureFieldProps>(field: T, pageAspect?: number): T {
  let widthRatio = clamp(field.widthRatio, MIN_WIDTH_RATIO, MAX_WIDTH_RATIO);
  let heightRatio = clamp(field.heightRatio, MIN_HEIGHT_RATIO, MAX_HEIGHT_RATIO);
  if (pageAspect) {
    const highest = (widthRatio * pageAspect) / MIN_BOX_ASPECT;
    heightRatio = clamp(heightRatio, MIN_HEIGHT_RATIO, Math.max(highest, MIN_HEIGHT_RATIO));
    const narrowest = (heightRatio * MIN_BOX_ASPECT) / pageAspect;
    widthRatio = clamp(narrowest, widthRatio, MAX_WIDTH_RATIO);
  }
  return {
    ...field,
    xRatio: clamp(field.xRatio, 0, 1 - widthRatio),
    yRatio: clamp(field.yRatio, 0, 1 - heightRatio),
    widthRatio,
    heightRatio,
  };
}

/**
 * Boxes read back from browser storage, never trusted as-is: a malformed one
 * is dropped, one saved under earlier size limits is brought within today's.
 * Dropping that one too would silently lose a box the user placed.
 */
export function restoreFields(raw: unknown): SignatureFieldProps[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item: SignatureFieldProps) => {
    try {
      const field = fitField(item);
      SignatureField.create(field);
      return [field];
    } catch {
      return [];
    }
  });
}

const DEFAULT_SLOTS = [
  { xRatio: 0.52, yRatio: 0.78 },
  { xRatio: 0.52, yRatio: 0.66 },
  { xRatio: 0.52, yRatio: 0.54 },
  { xRatio: 0.08, yRatio: 0.78 },
  { xRatio: 0.08, yRatio: 0.66 },
  { xRatio: 0.08, yRatio: 0.54 },
] as const;

export const makeField = (page: number, indexOnPage: number): SignatureFieldProps => {
  const slot = DEFAULT_SLOTS[indexOnPage % DEFAULT_SLOTS.length]!;
  return { page, xRatio: slot.xRatio, yRatio: slot.yRatio, widthRatio: 0.34, heightRatio: 0.1 };
};

const overlaps = (a: SignatureFieldProps, b: SignatureFieldProps): boolean =>
  a.xRatio < b.xRatio + b.widthRatio &&
  a.xRatio + a.widthRatio > b.xRatio &&
  a.yRatio < b.yRatio + b.heightRatio &&
  a.yRatio + a.heightRatio > b.yRatio;

/** The part of a page currently on screen, as fractions (0..1) of its height. */
export interface VisibleBand {
  top: number;
  bottom: number;
}

const DEFAULT_WIDTH_RATIO = 0.34;
const DEFAULT_HEIGHT_RATIO = 0.1;
/** Right column first, then left -- same order as DEFAULT_SLOTS. */
const BAND_X_SLOTS = [0.52, 0.08] as const;
const BAND_Y_GAP = 0.02;

/**
 * Pick a non-overlapping default slot for a new box.
 *
 * With `visibleBand` (what the user is looking at on that page), the box
 * goes right there: centred in the band, then stepping down/up one box
 * height at a time while staying inside the band, right column before left.
 * If every slot in view is taken it still lands centred in view (overlap
 * accepted -- seeing the new box beats avoiding one). Without a band: the
 * fixed DEFAULT_SLOTS near the bottom of the page, as before.
 */
export const makeAvailableField = (
  page: number,
  existingOnPage: SignatureFieldProps[],
  visibleBand?: VisibleBand
): SignatureFieldProps => {
  const fits = (candidate: SignatureFieldProps) =>
    existingOnPage.every((field) => !overlaps(candidate, field));

  const top = visibleBand ? clamp01(visibleBand.top) : 0;
  const bottom = visibleBand ? clamp01(visibleBand.bottom) : 0;
  if (visibleBand && bottom > top) {
    const h = DEFAULT_HEIGHT_RATIO;
    const maxY = 1 - h;
    const centreY = clamp((top + bottom) / 2 - h / 2, 0, maxY);
    const step = h + BAND_Y_GAP;
    const ys = [centreY];
    for (let k = 1; k <= Math.ceil(1 / step); k += 1) {
      for (const y of [centreY + k * step, centreY - k * step]) {
        // Whole box inside the band (and the page); a tiny epsilon keeps
        // float rounding from rejecting a slot that exactly touches an edge.
        if (y >= top - 1e-9 && y + h <= bottom + 1e-9 && y >= 0 && y <= maxY) ys.push(y);
      }
    }
    const make = (xRatio: number, yRatio: number): SignatureFieldProps => ({
      page,
      xRatio,
      yRatio,
      widthRatio: DEFAULT_WIDTH_RATIO,
      heightRatio: h,
    });
    for (const y of ys) {
      for (const x of BAND_X_SLOTS) {
        const candidate = make(x, y);
        if (fits(candidate)) return candidate;
      }
    }
    return make(BAND_X_SLOTS[0], centreY);
  }

  for (let index = 0; index < DEFAULT_SLOTS.length; index += 1) {
    const candidate = makeField(page, index);
    if (fits(candidate)) return candidate;
  }
  return makeField(page, existingOnPage.length);
};

export { clamp };
