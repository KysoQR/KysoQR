import { describe, expect, it } from 'vitest';
import {
  MAX_SIGNATURE_FIELDS,
  MIN_BOX_ASPECT,
  SignatureField,
  SignatureFieldValidationError,
  fitField,
  fromCasConvention,
  makeAvailableField,
  restoreFields,
  type SignatureFieldProps,
} from './SignatureField';

const overlaps = (a: SignatureFieldProps, b: SignatureFieldProps) =>
  a.xRatio < b.xRatio + b.widthRatio &&
  a.xRatio + a.widthRatio > b.xRatio &&
  a.yRatio < b.yRatio + b.heightRatio &&
  a.yRatio + a.heightRatio > b.yRatio;

describe('makeAvailableField', () => {
  it('without a visible band keeps the old default slot near the page bottom', () => {
    expect(makeAvailableField(2, [])).toEqual({
      page: 2,
      xRatio: 0.52,
      yRatio: 0.78,
      widthRatio: 0.34,
      heightRatio: 0.1,
    });
  });

  it('centres the box in the part of the page on screen', () => {
    const field = makeAvailableField(1, [], { top: 0, bottom: 0.5 });
    expect(field.page).toBe(1);
    expect(field.yRatio + field.heightRatio / 2).toBeCloseTo(0.25);
    expect(field.yRatio).toBeGreaterThanOrEqual(0);
    expect(field.yRatio + field.heightRatio).toBeLessThanOrEqual(0.5);
  });

  it('avoids an existing box while staying inside the visible band', () => {
    const band = { top: 0.2, bottom: 0.6 };
    const first = makeAvailableField(1, [], band);
    const second = makeAvailableField(1, [first], band);
    expect(overlaps(first, second)).toBe(false);
    expect(second.yRatio).toBeGreaterThanOrEqual(band.top);
    expect(second.yRatio + second.heightRatio).toBeLessThanOrEqual(band.bottom);
  });

  it('keeps the box on the page when the band is at the very bottom', () => {
    const field = makeAvailableField(1, [], { top: 0.95, bottom: 1 });
    expect(field.yRatio).toBeLessThanOrEqual(1 - field.heightRatio + 1e-9);
    expect(field.yRatio).toBeGreaterThanOrEqual(0);
  });

  it('still lands in view (overlapping) when every slot in view is taken', () => {
    const band = { top: 0.4, bottom: 0.5 };
    const first = makeAvailableField(1, [], band);
    const second = makeAvailableField(1, [first], band);
    const third = makeAvailableField(1, [first, second], band);
    expect(third.yRatio + third.heightRatio / 2).toBeCloseTo(0.45);
  });
});

const valid = { page: 1, xRatio: 0.5, yRatio: 0.7, widthRatio: 0.3, heightRatio: 0.1 };

describe('SignatureField.createMany', () => {
  it('accepts a valid field', () => {
    const [field] = SignatureField.createMany([valid]);
    expect(field!.page).toBe(1);
  });

  it('rejects an empty list', () => {
    expect(() => SignatureField.createMany([])).toThrow(/at least 1 signatureField/);
  });

  it(`accepts ${MAX_SIGNATURE_FIELDS} fields, rejects one more`, () => {
    expect(SignatureField.createMany(Array(MAX_SIGNATURE_FIELDS).fill(valid))).toHaveLength(
      MAX_SIGNATURE_FIELDS
    );
    expect(() => SignatureField.createMany(Array(MAX_SIGNATURE_FIELDS + 1).fill(valid))).toThrow(
      SignatureFieldValidationError
    );
  });

  it.each([
    ['null item', null, /must be an object/],
    ['string item', 'abc', /must be an object/],
    ['non-integer page', { ...valid, page: 1.5 }, /page must be a 1-based integer/],
    ['missing xRatio', { ...valid, xRatio: undefined }, /xRatio must be a finite number, got undefined/],
    ['NaN widthRatio', { ...valid, widthRatio: NaN }, /widthRatio must be a finite number/],
    ['string yRatio', { ...valid, yRatio: '0.5' }, /yRatio must be a finite number, got "0.5"/],
    ['widthRatio out of range', { ...valid, widthRatio: 0.9 }, /widthRatio must be between/],
    ['heightRatio out of range', { ...valid, heightRatio: 0.01 }, /heightRatio must be between/],
    ['a box just too narrow', { ...valid, widthRatio: 0.249 }, /between 0.25 and 0.4, got 0.249/],
    ['a box just too wide', { ...valid, widthRatio: 0.401 }, /between 0.25 and 0.4, got 0.401/],
    ['a box just too low', { ...valid, heightRatio: 0.069 }, /between 0.07 and 0.14, got 0.069/],
    ['a box just too high', { ...valid, heightRatio: 0.141 }, /between 0.07 and 0.14, got 0.141/],
    ['a box past the right edge', { ...valid, xRatio: 0.71 }, /must be inside the page/],
    ['a box past the bottom edge', { ...valid, yRatio: 0.91 }, /must be inside the page/],
  ])('rejects %s with a SignatureFieldValidationError', (_label, item, message) => {
    expect(() => SignatureField.createMany([item])).toThrow(SignatureFieldValidationError);
    expect(() => SignatureField.createMany([item])).toThrow(message);
  });

  it.each([
    ['smallest', { widthRatio: 0.25, heightRatio: 0.07 }],
    ['largest', { widthRatio: 0.4, heightRatio: 0.14 }],
  ])('accepts the %s box, up against the page corner', (_label, size) => {
    const props = { page: 1, xRatio: 1 - size.widthRatio, yRatio: 1 - size.heightRatio, ...size };
    expect(SignatureField.create(props).toCasConvention()).toMatchObject(size);
  });

  it('does not take rounding for a box outside the page', () => {
    const rounded = { ...valid, xRatio: 0.7 + 1e-12, yRatio: 0.9 + 1e-12 };
    expect(() => SignatureField.create(rounded)).not.toThrow();
  });

  it('accepts any number of fields on one page (no per-page cap)', () => {
    expect(SignatureField.createMany(Array.from({ length: 8 }, () => valid))).toHaveLength(8);
  });
});

describe('SignatureField.toCasConvention', () => {
  it('flips the Y axis to bottom-edge-from-page-bottom', () => {
    const [field] = SignatureField.createMany([valid]);
    const cas = field!.toCasConvention();
    expect(cas.yRatio).toBeCloseTo(1 - 0.7 - 0.1);
    expect(cas).toMatchObject({ page: 1, xRatio: 0.5, widthRatio: 0.3, heightRatio: 0.1, fieldType: 'SIGNATURE' });
  });
});

describe('fromCasConvention', () => {
  it('is the inverse of toCasConvention', () => {
    const props = { page: 2, xRatio: 0.3, yRatio: 0.7, widthRatio: 0.4, heightRatio: 0.08 };
    const back = fromCasConvention(SignatureField.create(props).toCasConvention());
    expect(back).toMatchObject({ page: 2, xRatio: 0.3, widthRatio: 0.4, heightRatio: 0.08 });
    expect(back!.yRatio).toBeCloseTo(0.7);
  });

  it('drops malformed items and keeps boxes on the page', () => {
    expect(fromCasConvention(null)).toBeNull();
    expect(fromCasConvention({ page: 1.5, xRatio: 0, yRatio: 0, widthRatio: 0.2, heightRatio: 0.1 })).toBeNull();
    expect(fromCasConvention({ page: 1, xRatio: 0, yRatio: 0, widthRatio: 0, heightRatio: 0.1 })).toBeNull();
    expect(fromCasConvention({ page: 1, yRatio: 0, widthRatio: 0.2, heightRatio: 0.1 })).toBeNull();
    // Overhanging the top-right corner: pulled back inside.
    const field = fromCasConvention({ page: 1, xRatio: 0.9, yRatio: 0.95, widthRatio: 0.2, heightRatio: 0.1 });
    expect(field).toMatchObject({ page: 1, yRatio: 0, widthRatio: 0.2, heightRatio: 0.1 });
    expect(field!.xRatio).toBeCloseTo(0.8);
  });
});

const A4 = 210 / 297;
/** Width / height on paper. */
const shape = (field: { widthRatio: number; heightRatio: number }, pageAspect: number) =>
  (field.widthRatio * pageAspect) / field.heightRatio;

describe('fitField', () => {
  it('leaves a box within the limits alone, and keeps what else is on it', () => {
    const field = { ...valid, signer: 'a' };
    expect(fitField(field, A4)).toEqual(field);
  });

  it('holds a box to the smallest and largest size', () => {
    expect(fitField({ ...valid, xRatio: 0, yRatio: 0, widthRatio: 0.01, heightRatio: -1 })).toMatchObject({
      widthRatio: 0.25,
      heightRatio: 0.07,
    });
    expect(fitField({ ...valid, xRatio: 0, yRatio: 0, widthRatio: 1, heightRatio: 1 }, A4)).toMatchObject({
      widthRatio: 0.4,
      heightRatio: 0.14,
    });
  });

  it('moves a box that grew past the edge back inside the page', () => {
    const field = fitField({ page: 1, xRatio: 0.84, yRatio: 0.945, widthRatio: 0.16, heightRatio: 0.055 });
    expect(field).toEqual({ page: 1, xRatio: 0.75, yRatio: 0.9299999999999999, widthRatio: 0.25, heightRatio: 0.07 });
    expect(() => SignatureField.create(field)).not.toThrow();
  });

  it('lowers a box that is too high for its width', () => {
    const field = fitField({ ...valid, widthRatio: 0.25, heightRatio: 0.14 }, A4);
    expect(field.widthRatio).toBe(0.25);
    expect(shape(field, A4)).toBeCloseTo(MIN_BOX_ASPECT);
  });

  it('does not touch the shape on a landscape page, where every size is wide enough', () => {
    const field = { ...valid, widthRatio: 0.25, heightRatio: 0.12 };
    expect(fitField(field, 297 / 210)).toEqual(field);
  });

  it('widens the box on a narrow page, where even the lowest is too high', () => {
    const field = fitField({ ...valid, widthRatio: 0.25, heightRatio: 0.1 }, 0.4);
    expect(field.heightRatio).toBe(0.07);
    expect(shape(field, 0.4)).toBeCloseTo(MIN_BOX_ASPECT);
  });

  it('gives the widest, lowest box on a page too narrow for the shape', () => {
    expect(fitField(valid, 0.2)).toMatchObject({ widthRatio: 0.4, heightRatio: 0.07 });
  });

  it.each([0.2, 0.4, A4, 1, 1 / A4, 3])('always gives a box the server accepts (page aspect %d)', (aspect) => {
    for (const widthRatio of [0, 0.25, 0.33, 0.4, 0.9]) {
      for (const heightRatio of [0, 0.07, 0.11, 0.14, 0.9]) {
        for (const at of [-0.2, 0, 0.7, 1.3]) {
          const field = fitField({ page: 1, xRatio: at, yRatio: at, widthRatio, heightRatio }, aspect);
          expect(() => SignatureField.create(field)).not.toThrow();
          if (aspect >= 0.4) expect(shape(field, aspect)).toBeGreaterThanOrEqual(MIN_BOX_ASPECT - 1e-9);
        }
      }
    }
  });
});

describe('restoreFields', () => {
  it('keeps every box saved under the earlier size limits, within the new ones', () => {
    const small = { page: 1, xRatio: 0.84, yRatio: 0.9, widthRatio: 0.16, heightRatio: 0.055 };
    const large = { page: 2, xRatio: 0.1, yRatio: 0.1, widthRatio: 0.6, heightRatio: 0.22 };
    const restored = restoreFields([small, valid, large]);
    expect(restored.map(({ page, widthRatio, heightRatio }) => [page, widthRatio, heightRatio])).toEqual([
      [1, 0.25, 0.07],
      [1, 0.3, 0.1],
      [2, 0.4, 0.14],
    ]);
    expect(() => SignatureField.createMany(restored)).not.toThrow();
  });

  it('drops malformed boxes and anything that is not a list', () => {
    const malformed = [null, 'abc', {}, { ...valid, page: 0 }, { ...valid, widthRatio: 'x' }];
    expect(restoreFields([...malformed, valid])).toEqual([valid]);
    expect(restoreFields(undefined)).toEqual([]);
    expect(restoreFields({ 0: valid })).toEqual([]);
  });
});
