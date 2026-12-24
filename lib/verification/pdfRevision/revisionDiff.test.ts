import { deflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { extractAllCmsFromSignedPdf } from '../pdfSignatureExtractor';
import { diffSignedRevisions, type RevisionStep } from './revisionDiff';
import {
  buildSelfSignedSigner,
  buildSignedContract,
  CONTRACT,
  cosign,
  lastStartXref,
  OBJECT_STREAM_NUM,
  repackObjectStream,
  type ReviseOptions,
  revise,
  signatureBody,
  signatureObjects,
  signRevision,
  streamBody,
  type TestObjects,
  widgetBody,
} from './testPdfBuilder';

const signer = buildSelfSignedSigner('Signer');

function steps(pdf: Buffer): RevisionStep[] {
  const extraction = extractAllCmsFromSignedPdf(pdf);
  if (!extraction.ok) throw new Error(extraction.error.kind);
  return diffSignedRevisions(
    pdf,
    extraction.values.map(({ byteRange, contentsRange }) => ({
      end: byteRange[2] + byteRange[3],
      contentsStart: contentsRange.start,
    }))
  );
}

/** The contract signed once (with `base` in it), then signed again by someone
 * who also writes `update`. */
function step(
  update: TestObjects,
  base: TestObjects = {},
  options: ReviseOptions = {}
): RevisionStep {
  return steps(cosign(buildSignedContract(signer, base), 1, signer, update, options))[0]!;
}

const ANNOTS = '8 0 R 20 0 R 22 0 R';
const FIELDS = '20 0 R 22 0 R';
const APPEARANCE = streamBody('1 g 0 0 9 9 re f', '/Type /XObject /Subtype /Form /BBox [0 0 9 9]');
const TEXT_FIELD =
  '<< /Type /Annot /Subtype /Widget /FT /Tx /T (Amount) /V (100) /Rect [60 600 200 620] >>';

describe('diffSignedRevisions — updates that change the signed document', () => {
  const attacks: Record<string, [string, TestObjects, TestObjects?, ReviseOptions?]> = {
    'the page content stream is replaced': ['OBJECT_CHANGED', { 4: CONTRACT.text('900') }],
    'the page points at another content stream': [
      'PAGE_CHANGED:Contents',
      { 3: CONTRACT.page(ANNOTS, { contents: '40 0 R' }), 40: CONTRACT.text('900') },
    ],
    'content is appended to the page': [
      'PAGE_CHANGED:Contents',
      { 3: CONTRACT.page(ANNOTS, { contents: '[4 0 R 40 0 R]' }), 40: CONTRACT.text('900') },
    ],
    'the page gets other resources': [
      'PAGE_CHANGED:Resources',
      {
        3: CONTRACT.page(ANNOTS, { resources: '<< /Font << /F1 40 0 R >> >>' }),
        40: CONTRACT.font('Symbol'),
      },
    ],
    'the resources are redefined': [
      'OBJECT_CHANGED',
      { 7: CONTRACT.resources('/XObject << /X 40 0 R >>') },
    ],
    'a font is swapped': ['OBJECT_CHANGED', { 5: CONTRACT.font('Symbol') }],
    'the page is cropped': [
      'PAGE_CHANGED:CropBox',
      { 3: CONTRACT.page(ANNOTS, { extra: '/CropBox [0 0 600 400]' }) },
    ],
    'the page is resized': [
      'PAGE_CHANGED:MediaBox',
      { 3: CONTRACT.page(ANNOTS, { extra: '/MediaBox [0 0 600 400]' }) },
    ],
    'an additional action is put on the page': [
      'PAGE_CHANGED:AA',
      { 3: CONTRACT.page(ANNOTS, { extra: '/AA << /O << /S /JavaScript /JS (x) >> >>' }) },
    ],
    'a page is added': [
      'OBJECT_CHANGED',
      {
        2: CONTRACT.pages('3 0 R 40 0 R 13 0 R', 3),
        40: CONTRACT.page('', { contents: '41 0 R' }),
        41: CONTRACT.text('900'),
      },
    ],
    'a page is removed': ['OBJECT_CHANGED', { 2: CONTRACT.pages('3 0 R', 1) }],
    'the pages are reordered': ['OBJECT_CHANGED', { 2: CONTRACT.pages('13 0 R 3 0 R') }],
    'the catalog points at another page tree': [
      'CATALOG_CHANGED:Pages',
      { 1: '<< /Type /Catalog /Pages 40 0 R /AcroForm 6 0 R >>', 40: CONTRACT.pages('3 0 R', 1) },
    ],
    'an open action is added': [
      'CATALOG_CHANGED:OpenAction',
      { 1: CONTRACT.catalog('/OpenAction << /S /JavaScript /JS (x) >>') },
    ],
    'document scripts are added': [
      'CATALOG_CHANGED:Names',
      { 1: CONTRACT.catalog('/Names << >>') },
    ],
    'layers are configured': [
      'CATALOG_CHANGED:OCProperties',
      { 1: CONTRACT.catalog('/OCProperties << >>') },
    ],
    'the trailer points at another catalog': [
      'CATALOG_REPLACED',
      { 40: CONTRACT.catalog() },
      {},
      { root: 40 },
    ],
    'an existing annotation is edited': [
      'OBJECT_CHANGED',
      { 8: '<< /Type /Annot /Subtype /Link /Rect [0 0 600 800] /Border [0 0 0] >>' },
    ],
    'an existing annotation is removed': [
      'ANNOTATIONS_CHANGED',
      { 3: CONTRACT.page('20 0 R 22 0 R') },
    ],
    'an existing annotation is drawn on another page': [
      'ANNOTATION_ADDED',
      { 13: CONTRACT.page('8 0 R', { contents: '14 0 R' }) },
    ],
    'a stamp is added': [
      'ANNOTATION_ADDED',
      {
        3: CONTRACT.page(`${ANNOTS} 40 0 R`),
        40: '<< /Type /Annot /Subtype /Stamp /Rect [50 690 560 725] /AP << /N 41 0 R >> >>',
        41: APPEARANCE,
      },
    ],
    'a stamp is written inside the annotation list': [
      'ANNOTATIONS_CHANGED',
      {
        3: CONTRACT.page(
          `${ANNOTS} << /Type /Annot /Subtype /FreeText /Rect [50 690 560 725] /Contents (900) >>`
        ),
      },
    ],
    'a text field is added': [
      'NOT_A_SIGNATURE_FIELD',
      {
        3: CONTRACT.page(`${ANNOTS} 40 0 R`),
        6: CONTRACT.acroForm(`${FIELDS} 40 0 R`),
        40: TEXT_FIELD,
      },
    ],
    'a form value is edited': [
      'OBJECT_CHANGED',
      { 6: CONTRACT.acroForm('40 0 R 20 0 R 22 0 R'), 40: TEXT_FIELD.replace('(100)', '(900)') },
      { 6: CONTRACT.acroForm('40 0 R 20 0 R'), 40: TEXT_FIELD },
    ],
    'form defaults make a hidden value show': [
      'ACROFORM_CHANGED:DA',
      { 6: CONTRACT.acroForm('40 0 R 20 0 R 22 0 R', '/DA (/Helv 12 Tf)') },
      { 6: CONTRACT.acroForm('40 0 R 20 0 R'), 40: TEXT_FIELD },
    ],
    'viewers are told to redraw the form': [
      'ACROFORM_CHANGED:NeedAppearances',
      { 6: CONTRACT.acroForm(FIELDS, '/NeedAppearances true') },
    ],
    'the first signature field is dropped': ['FIELDS_CHANGED', { 6: CONTRACT.acroForm('22 0 R') }],
    "the first signer's box is redrawn": [
      'OBJECT_CHANGED',
      { 20: widgetBody(0, { extra: '/AP << /N 40 0 R >>' }), 40: APPEARANCE },
    ],
    'an object is deleted': ['OBJECT_REMOVED', {}, {}, { free: [8] }],
    'a reference left dangling by the prepared file is filled': [
      'DANGLING_REFERENCE_FILLED',
      { 40: APPEARANCE },
      { 7: CONTRACT.resources('/XObject << /X 40 0 R >>') },
    ],
    'metadata doubling as page content is edited': [
      'OBJECT_CHANGED',
      { 1: CONTRACT.catalog('/Metadata 4 0 R'), 4: CONTRACT.text('900') },
      { 1: CONTRACT.catalog('/Metadata 4 0 R') },
    ],
    'a font is swapped behind resources posing as an xref stream': [
      'OBJECT_CHANGED',
      { 5: CONTRACT.font('Symbol') },
      { 7: '<< /Type /XRef /Font << /F1 5 0 R >> >>' },
    ],
    'a key is spelled with an escape': [
      'PAGE_CHANGED:Rotate',
      { 3: CONTRACT.page(ANNOTS, { extra: '/Rot#61te 180' }) },
    ],
    'the signature box covers the page': [
      'SIGNATURE_BOX_TOO_LARGE',
      { 22: widgetBody(1, { rect: '0 0 600 800' }) },
    ],
    'the signature box is a full-width strip': [
      'SIGNATURE_BOX_TOO_LARGE',
      { 22: widgetBody(1, { rect: '0 690 600 730' }) },
    ],
    'the signature box ignores zoom': [
      'SIGNATURE_BOX_FLAGS',
      { 22: widgetBody(1).replace('/F 4', '/F 12') },
    ],
    'the signature box carries an action': [
      'SIGNATURE_FIELD_HAS:AA',
      { 22: widgetBody(1, { extra: '/AA << /E << /S /JavaScript /JS (x) >> >>' }) },
    ],
    'the added box has no signature': [
      'SIGNATURE_FIELD_WITHOUT_ITS_SIGNATURE',
      { 3: CONTRACT.page(`${ANNOTS} 40 0 R`), 40: widgetBody(5, { value: null }) },
    ],
    "the added box borrows the first signer's signature": [
      'SIGNATURE_FIELD_WITHOUT_ITS_SIGNATURE',
      { 3: CONTRACT.page(`${ANNOTS} 40 0 R`), 40: widgetBody(5, { value: '21 0 R' }) },
    ],
  };

  for (const [name, [reason, update, base, options]] of Object.entries(attacks)) {
    it(`flags it when ${name}`, () => {
      expect(step(update, base, options)).toEqual({ kind: 'content-changed', reason });
    });
  }

  it('flags a change written in its own revision just before the signature', () => {
    const tampered = revise(buildSignedContract(signer), { 4: CONTRACT.text('900') });
    expect(steps(cosign(tampered, 1, signer))).toEqual([
      { kind: 'content-changed', reason: 'OBJECT_CHANGED' },
    ]);
  });

  it('flags the same changes in files with xref and object streams', () => {
    const base = buildSignedContract(signer, {}, { xref: 'stream' });
    const update = { 5: CONTRACT.font('Symbol') };
    expect(steps(cosign(base, 1, signer, update, { xref: 'stream' }))).toEqual([
      { kind: 'content-changed', reason: 'OBJECT_CHANGED' },
    ]);
  });

  it('flags an object changed by replacing the object stream it is packed in', () => {
    // The xref entry of page 2 stays the same: only its container is redefined.
    const base = buildSignedContract(signer, {}, { xref: 'stream' });
    const update = {
      [OBJECT_STREAM_NUM]: repackObjectStream(base, {
        13: CONTRACT.page('', { contents: '40 0 R' }),
      }),
      40: CONTRACT.text('900'),
    };
    expect(steps(cosign(base, 1, signer, update))).toEqual([
      { kind: 'content-changed', reason: 'PAGE_CHANGED:Contents' },
    ]);
  });

  it('judges a crop box larger than the page by the page', () => {
    const extra = '/CropBox [-6000 -8000 6000 8000]';
    const base = { 3: CONTRACT.page('8 0 R 20 0 R', { extra }) };
    const update = {
      3: CONTRACT.page(ANNOTS, { extra }),
      22: widgetBody(1, { rect: '0 0 600 800' }),
    };
    expect(step(update, base)).toEqual({
      kind: 'content-changed',
      reason: 'SIGNATURE_BOX_TOO_LARGE',
    });
  });
});

describe('diffSignedRevisions — updates that only sign', () => {
  const clean = (result: RevisionStep, boxes = 1) => {
    expect(result).toMatchObject({ kind: 'signatures-only' });
    expect(result.kind === 'signatures-only' && result.boxes).toHaveLength(boxes);
  };

  it('accepts many signatures in a row', () => {
    let pdf = buildSignedContract(signer);
    for (let i = 1; i <= 4; i += 1) pdf = cosign(pdf, i, signer);
    const results = steps(pdf);
    expect(results).toHaveLength(4);
    results.forEach((result) => clean(result));
  });

  it('accepts xref streams, object streams, and mixing them with tables', () => {
    let pdf = buildSignedContract(signer, {}, { xref: 'stream' });
    pdf = cosign(pdf, 1, signer, {}, { xref: 'stream' });
    pdf = cosign(pdf, 2, signer);
    pdf = cosign(pdf, 3, signer, {}, { xref: 'stream' });
    steps(pdf).forEach((result) => clean(result));
  });

  it('accepts an object stream written again with the same objects', () => {
    const base = buildSignedContract(signer, {}, { xref: 'stream' });
    const update = { [OBJECT_STREAM_NUM]: repackObjectStream(base) };
    steps(cosign(base, 1, signer, update)).forEach((result) => clean(result));
  });

  it('accepts many signatures on a long document', () => {
    // Reading every page again for each signature would exceed the read limit.
    const count = 5000;
    const base: TestObjects = {};
    const kids = ['3 0 R', '13 0 R'];
    for (let num = 1000; num < 1000 + 3 * count; num += 3) {
      kids.push(`${num} 0 R`);
      base[num] =
        `<< /Type /Page /Parent 2 0 R /Contents ${num + 1} 0 R /Resources ${num + 2} 0 R >>`;
      base[num + 1] = streamBody('q Q');
      base[num + 2] = CONTRACT.resources();
    }
    base[2] = CONTRACT.pages(kids.join(' '), kids.length);
    let pdf = buildSignedContract(signer, base);
    for (let i = 1; i < 29; i += 1) pdf = cosign(pdf, i, signer);
    const results = steps(pdf);
    expect(results).toHaveLength(28);
    results.forEach((result) => clean(result));
  }, 30_000);

  it('accepts new metadata when a signature refers to the catalog', () => {
    // FieldMDP/DocMDP signatures name the catalog in /Data: not a drawing of it.
    const reference = '/Reference [<< /Type /SigRef /TransformMethod /FieldMDP /Data 1 0 R >>]';
    const xmp = (text: string) => streamBody(text, '/Type /Metadata /Subtype /XML');
    const catalog = CONTRACT.catalog('/Metadata 50 0 R');
    clean(
      step(
        { 1: catalog, 50: xmp('two') },
        {
          1: catalog,
          21: signatureBody().replace('/ByteRange', `${reference} /ByteRange`),
          50: xmp('one'),
        }
      )
    );
  });

  it('accepts objects written again with the same meaning', () => {
    clean(
      step({
        2: '<</Count 2/MediaBox[0 0 600.0 800]/Kids[3 0 R 13 0 R]/Type/P#61ges>>',
        8: '<< /Subtype /Link /Type /Annot /Border [0 0 0] /Rect [10 10 50 20] >>',
      })
    );
  });

  it('accepts unused leftovers, as CAS writes them', () => {
    clean(step({ 40: APPEARANCE }));
  });

  it('accepts an invisible signature', () => {
    clean(step({ 22: widgetBody(1, { rect: '0 0 0 0' }) }), 0);
    clean(step({ 22: widgetBody(1).replace('/F 4', '/F 2') }), 0);
  });

  it('accepts several boxes for one signature and reports each', () => {
    const second = widgetBody(5, { value: '23 0 R', rect: '60 300 200 350' });
    clean(
      step({
        3: CONTRACT.page(`${ANNOTS} 40 0 R`),
        6: CONTRACT.acroForm(`${FIELDS} 40 0 R`),
        40: second,
      }),
      2
    );
  });

  it('accepts a signature field split from its widget', () => {
    clean(
      step({
        3: CONTRACT.page('8 0 R 20 0 R 40 0 R'),
        22: '<< /FT /Sig /T (Signature2) /V 23 0 R /Kids [40 0 R] >>',
        40: '<< /Type /Annot /Subtype /Widget /Parent 22 0 R /Rect [60 100 240 180] /F 4 /P 3 0 R >>',
      })
    );
  });

  describe('with an empty signature field prepared for the second signer', () => {
    const base = {
      3: CONTRACT.page(ANNOTS),
      6: CONTRACT.acroForm(FIELDS),
      22: widgetBody(1, { value: null }),
    };

    it('accepts signing it', () => {
      clean(step({ 22: widgetBody(1, { extra: '/AP << /N 40 0 R >>' }), 40: APPEARANCE }, base));
    });

    it('flags moving it', () => {
      expect(step({ 22: widgetBody(1, { rect: '60 690 240 730' }) }, base)).toEqual({
        kind: 'content-changed',
        reason: 'SIGNATURE_FIELD_CHANGED:Rect',
      });
    });

    it('flags drawing in it without signing it', () => {
      const update = {
        3: CONTRACT.page(`${ANNOTS} 24 0 R`),
        6: CONTRACT.acroForm(`${FIELDS} 24 0 R`),
        22: widgetBody(1, { value: null, extra: '/AP << /N 40 0 R >>' }),
        24: widgetBody(2),
        25: signatureBody(),
        40: APPEARANCE,
      };
      const signed = signRevision(revise(buildSignedContract(signer, base), update), signer);
      expect(steps(signed)).toEqual([
        { kind: 'content-changed', reason: 'SIGNATURE_FIELD_WITHOUT_ITS_SIGNATURE' },
      ]);
    });

    describe('listed on two pages by the prepared file', () => {
      const onBoth = (mediaBox: string) => ({
        ...base,
        13: CONTRACT.page('22 0 R', { contents: '14 0 R', extra: `/MediaBox [${mediaBox}]` }),
      });

      it('reports the box on both', () => {
        const result = step({}, onBoth('0 0 1200 1600'));
        clean(result, 2);
        expect(result.kind === 'signatures-only' && result.boxes.map((box) => box.page)).toEqual([
          1, 2,
        ]);
      });

      it('flags a box that covers the second page only', () => {
        expect(step({}, onBoth('60 90 250 190'))).toEqual({
          kind: 'content-changed',
          reason: 'SIGNATURE_BOX_TOO_LARGE',
        });
      });
    });

    it('flags signing one that covers the page', () => {
      const rect = '0 0 600 800';
      const huge = { ...base, 22: widgetBody(1, { value: null, rect }) };
      expect(step({ 22: widgetBody(1, { rect }) }, huge)).toEqual({
        kind: 'content-changed',
        reason: 'SIGNATURE_BOX_TOO_LARGE',
      });
    });
  });

  it('accepts annotation and field lists kept in their own objects', () => {
    const base = {
      3: CONTRACT.page('').replace('/Annots []', '/Annots 50 0 R'),
      6: '<< /Fields 51 0 R /SigFlags 3 >>',
      50: '[8 0 R 20 0 R]',
      51: '[20 0 R]',
    };
    clean(step({ 3: base[3], 6: base[6], 50: `[${ANNOTS}]`, 51: `[${FIELDS}]` }, base));
  });

  it('accepts validation data and metadata written before the next signature', () => {
    const dss = (certs: string) => ({
      1: CONTRACT.catalog('/DSS 50 0 R /Metadata 52 0 R'),
      50: `<< /Certs [${certs}] >>`,
    });
    const xmp = (text: string) => streamBody(text, '/Type /Metadata /Subtype /XML');
    let pdf = buildSignedContract(signer);
    pdf = revise(pdf, { ...dss('51 0 R'), 51: streamBody('cert'), 52: xmp('one') });
    pdf = cosign(pdf, 1, signer, dss('51 0 R'));
    pdf = cosign(pdf, 2, signer, {
      ...dss('51 0 R 53 0 R'),
      52: xmp('two'),
      53: streamBody('cert'),
    });
    steps(pdf).forEach((result) => clean(result));
  });

  it('accepts form defaults added to a form that only has signatures', () => {
    clean(step({ 6: CONTRACT.acroForm(FIELDS, '/DA (/Helv 0 Tf) /DR << >>') }));
  });

  it('accepts new document information', () => {
    clean(
      step(
        { 60: '<< /Producer (Signer) >>' },
        { 60: '<< /Producer (Word) >>' },
        { trailer: '/Info 60 0 R' }
      )
    );
  });

  it('places boxes as they are seen on a rotated page', () => {
    const extra = '/Rotate 90';
    const result = step(
      { 3: CONTRACT.page(ANNOTS, { extra }), 22: widgetBody(1, { rect: '60 80 180 240' }) },
      { 3: CONTRACT.page('8 0 R 20 0 R', { extra }) }
    );
    if (result.kind !== 'signatures-only') throw new Error(result.reason);
    const [box] = result.boxes;
    // A quarter turn clockwise: the page's bottom left corner is now top left.
    expect(box).toMatchObject({ page: 1 });
    expect(box!.xRatio).toBeCloseTo(0.1);
    expect(box!.yRatio).toBeCloseTo(0.1);
    expect(box!.widthRatio).toBeCloseTo(0.2);
    expect(box!.heightRatio).toBeCloseTo(0.2);
  });
});

describe('diffSignedRevisions — files that cannot be read reliably', () => {
  const undetermined = (reason: string) => ({ kind: 'undetermined', reason });
  const hidden = `4 0 obj\n${CONTRACT.text('900')}\nendobj`;

  it.each<[string, string, ReviseOptions]>([
    [
      'an object missing from the xref section',
      'UNLISTED_OBJECT',
      { unlisted: { 4: CONTRACT.text('900') } },
    ],
    ['an object inside a comment', 'OBJECT_IN_COMMENT', { raw: '% 4 0 obj << >> endobj\n' }],
    ['an object inside another object', 'OBJECT_INSIDE_OBJECT', { unlisted: {}, raw: '' }],
    ['stray bytes', 'UNEXPECTED_BYTES_IN_UPDATE', { raw: 'hello\n' }],
    ['an encrypted file', 'ENCRYPTED', { trailer: '/Encrypt << /Filter /Standard >>' }],
    ['an xref chain that skips the signed revision', 'NOT_AN_INCREMENTAL_UPDATE', { prev: null }],
    ['an xref section with a repeated key', 'REPEATED_DICT_KEY', { trailer: '/Prev 9' }],
    ['an xref chain that leaves the file', 'XREF_OUT_OF_BOUNDS', { prev: 99_999_999 }],
  ])('does not vouch for %s', (_, reason, options) => {
    const update: TestObjects = reason === 'OBJECT_INSIDE_OBJECT' ? { 40: streamBody(hidden) } : {};
    expect(step(update, {}, options)).toEqual(undetermined(reason));
  });

  it('does not vouch for an entry pointing back into the signed bytes', () => {
    const draft = `4 0 obj\n${CONTRACT.text('900')}\nendobj`;
    const base = buildSignedContract(signer, { 60: streamBody(draft) });
    const at = base.indexOf(draft);
    expect(steps(cosign(base, 1, signer, {}, { entriesAt: { 4: at } }))).toEqual([
      undetermined('ENTRY_POINTS_BEFORE_UPDATE'),
    ]);
  });

  /** Dictionaries the allow-list judges by their role, which the prepared file
   * also draws: their keys would then name pictures and fonts. */
  const FORM_DRAWN = { 7: CONTRACT.resources('/XObject 6 0 R'), 4: streamBody('/SigFlags Do') };
  it.each<[string, TestObjects, TestObjects]>([
    [
      'the catalog, to swap the metadata',
      { 1: CONTRACT.catalog('/Metadata 50 0 R'), 50: CONTRACT.text('900') },
      {
        1: CONTRACT.catalog('/Metadata 50 0 R'),
        4: streamBody('/Metadata Do'),
        7: CONTRACT.resources('/XObject 1 0 R'),
        50: CONTRACT.text('100'),
      },
    ],
    [
      'the validation data',
      { 1: CONTRACT.catalog('/DSS 50 0 R'), 51: CONTRACT.text('900') },
      {
        1: CONTRACT.catalog('/DSS 50 0 R'),
        4: streamBody('/Certs Do'),
        7: CONTRACT.resources('/XObject 50 0 R'),
        50: '<< /Certs 51 0 R >>',
        51: CONTRACT.text('100'),
      },
    ],
    [
      'the form',
      { 6: `<< /Fields [${FIELDS}] /SigFlags 50 0 R >>`, 50: CONTRACT.text('900') },
      FORM_DRAWN,
    ],
    [
      'the form, through resources inherited from the page tree',
      { 6: `<< /Fields [${FIELDS}] /SigFlags 50 0 R >>`, 50: CONTRACT.text('900') },
      {
        2: CONTRACT.pages().replace('/Kids', '/Resources 7 0 R /Kids'),
        3: CONTRACT.page('8 0 R 20 0 R').replace('/Resources 7 0 R', ''),
        13: CONTRACT.page('', { contents: '14 0 R' }).replace('/Resources 7 0 R', ''),
        ...FORM_DRAWN,
      },
    ],
    [
      'the form, inside the picture of an annotation',
      { 6: `<< /Fields [${FIELDS}] /SigFlags 50 0 R >>`, 50: CONTRACT.text('900') },
      {
        8: '<< /Type /Annot /Subtype /Stamp /F 4 /Rect [60 600 400 700] /AP << /N 41 0 R >> >>',
        41: streamBody(
          '/SigFlags Do',
          '/Subtype /Form /BBox [0 0 9 9] /Resources << /XObject 6 0 R >>'
        ),
      },
    ],
    [
      'an empty signature field',
      { 22: widgetBody(1, { extra: '/MK 50 0 R' }), 50: CONTRACT.text('900') },
      {
        3: CONTRACT.page(ANNOTS),
        4: streamBody('/MK Do'),
        6: CONTRACT.acroForm(FIELDS),
        7: CONTRACT.resources('/XObject 22 0 R'),
        22: widgetBody(1, { value: null }),
      },
    ],
  ])('does not vouch for a file that also draws %s', (_, update, base) => {
    expect(step(update, base)).toEqual(undetermined('STRUCTURE_USED_AS_CONTENT'));
  });

  it('does not vouch for objects whose object stream was removed', () => {
    const base = buildSignedContract(signer, {}, { xref: 'stream' });
    expect(steps(cosign(base, 1, signer, {}, { free: [OBJECT_STREAM_NUM] }))).toEqual([
      undetermined('INVALID_OBJECT_STREAM'),
    ]);
  });

  it('does not vouch for a dictionary with a repeated key', () => {
    const update = {
      3: CONTRACT.page(ANNOTS, { extra: '/Con#74ents 40 0 R' }),
      40: CONTRACT.text('900'),
    };
    expect(step(update)).toEqual(undetermined('REPEATED_DICT_KEY'));
  });

  it('stops on an xref loop', () => {
    const base = buildSignedContract(signer);
    const startOfNext = revise(base, signatureObjects(1)).lastIndexOf('xref\n', -20);
    // /Prev has a fixed width here, so the section stays where it was measured.
    const pdf = revise(base, signatureObjects(1), { prev: startOfNext });
    expect(steps(signRevision(pdf, signer))[0]).toMatchObject({ kind: 'undetermined' });
  });

  it('stops on a compressed object stream that unpacks to a huge size', () => {
    const bomb = deflateSync(Buffer.alloc(64 * 1024 * 1024, 0x20)).toString('latin1');
    const container = streamBody(bomb, '/Type /ObjStm /N 1 /First 5 /Filter /FlateDecode');
    let pdf = buildSignedContract(signer);
    const at = pdf.length;
    // Object 90 lives in container 40 according to a small xref stream.
    const body = `40 0 obj\n${container}\nendobj\n`;
    const row = (type: number, second: number, third: number) => {
      const bytes = Buffer.alloc(7);
      bytes.writeUInt8(type, 0);
      bytes.writeUInt32BE(second, 1);
      bytes.writeUInt16BE(third, 5);
      return bytes.toString('latin1');
    };
    const xrefAt = at + body.length;
    const rows = row(1, at, 0) + row(1, xrefAt, 0) + row(2, 40, 0);
    const xref = streamBody(
      rows,
      `/Type /XRef /Size 91 /Root 1 0 R /Prev ${lastStartXref(pdf)} /W [1 4 2] /Index [40 2 90 1]`
    );
    pdf = Buffer.concat([
      pdf,
      Buffer.from(`${body}41 0 obj\n${xref}\nendobj\nstartxref\n${xrefAt}\n%%EOF\n`, 'latin1'),
    ]);
    const started = Date.now();
    expect(steps(cosign(pdf, 1, signer))).toEqual([undetermined('INFLATE_FAILED')]);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('recovers for later signatures after a step it could not read', () => {
    let pdf = cosign(buildSignedContract(signer), 1, signer, {}, { raw: 'hello\n' });
    pdf = cosign(pdf, 2, signer);
    expect(steps(pdf).map((s) => s.kind)).toEqual(['undetermined', 'signatures-only']);
  });

  it('does not vouch for a file cut short', () => {
    const pdf = cosign(buildSignedContract(signer), 1, signer);
    const [older, newer] = [600, pdf.length - 40];
    const [result] = diffSignedRevisions(pdf, [
      { end: older, contentsStart: 0 },
      { end: newer, contentsStart: 0 },
    ]);
    expect(result!.kind).toBe('undetermined');
  });
});
