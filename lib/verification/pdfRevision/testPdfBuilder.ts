import { deflateSync, inflateSync } from 'node:zlib';
import forge from 'node-forge';

/**
 * Test-only builder of structurally real signed PDFs: every revision has its
 * own objects, cross-reference section and trailer, like a signing tool
 * writes them. Never imported by production code.
 */

const CONTENTS_HEX_LENGTH = 8192;
const RANGE_PLACEHOLDER = '[0000000000 0000000000 0000000000 0000000000]';

export interface TestSigner {
  cert: forge.pki.Certificate;
  privateKey: forge.pki.rsa.PrivateKey;
}

export function buildSelfSignedSigner(commonName: string): TestSigner {
  const keys = forge.pki.rsa.generateKeyPair(2048);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = '01';
  cert.validity.notBefore = new Date('2024-01-01T00:00:00Z');
  cert.validity.notAfter = new Date('2030-01-01T00:00:00Z');
  const attrs = [{ name: 'commonName', value: commonName }];
  cert.setSubject(attrs);
  cert.setIssuer(attrs);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  return { cert, privateKey: keys.privateKey };
}

/** Object number -> body (everything between `N 0 obj` and `endobj`). */
export type TestObjects = Record<number, string>;

export interface ReviseOptions {
  /** `stream` writes a cross-reference stream and packs every object that is
   * not a stream or a signature into an object stream. */
  xref?: 'table' | 'stream';
  /** Extra trailer entries, e.g. `/Encrypt 9 0 R`. */
  trailer?: string;
  /** Object number of the catalog. */
  root?: number;
  /** Objects written to the file but left out of the xref section. */
  unlisted?: TestObjects;
  /** Overrides `/Prev`; `null` leaves it out. */
  prev?: number | null;
  /** Object numbers marked free in the xref section. */
  free?: number[];
  /** Extra xref table entries pointing at any offset of the file. */
  entriesAt?: Record<number, number>;
  /** Raw text written before the xref section. */
  raw?: string;
  /** Rewrites the xref table, from `xref` up to `trailer`. */
  rewriteTable?: (table: string) => string;
  /** Rewrites the trailer's entries (`/Size 9 /Root 1 0 R /Prev 123`). */
  rewriteTrailer?: (entries: string) => string;
}

const latin1 = (text: string): Buffer => Buffer.from(text, 'latin1');

export function lastStartXref(pdf: Buffer): number {
  const match = /startxref\s+(\d+)\s+%%EOF\s*$/.exec(pdf.toString('latin1'));
  if (!match) throw new Error('test PDF has no startxref');
  return Number(match[1]);
}

/** Appends one revision (or writes the first one when `pdf` is null). */
export function revise(
  pdf: Buffer | null,
  objects: TestObjects,
  options: ReviseOptions = {}
): Buffer {
  const chunks: Buffer[] = [pdf ?? latin1('%PDF-1.7\n')];
  let length = chunks[0]!.length;
  const push = (chunk: Buffer) => {
    chunks.push(chunk);
    length += chunk.length;
  };
  const prev = options.prev === undefined ? (pdf ? lastStartXref(pdf) : null) : options.prev;
  const earlierSizes = [...(pdf?.toString('latin1') ?? '').matchAll(/\/Size (\d+)/g)];
  const size = [
    ...Object.keys(objects).map((num) => Number(num) + 1),
    ...earlierSizes.map((match) => Number(match[1])),
  ].reduce((max, value) => Math.max(max, value), 0);
  const rewriteTrailer = options.rewriteTrailer ?? ((entries: string) => entries);
  const trailerEntries = rewriteTrailer(
    `/Size ${size} /Root ${options.root ?? 1} 0 R` +
      (prev === null ? '' : ` /Prev ${prev}`) +
      (options.trailer ? ` ${options.trailer}` : '')
  );

  for (const [num, body] of Object.entries(options.unlisted ?? {})) {
    push(latin1(`${num} 0 obj\n${body}\nendobj\n`));
  }

  if (options.raw) push(latin1(options.raw));

  const useStream = options.xref === 'stream';
  const offsets = new Map<number, number>();
  const packed: [number, string][] = [];
  for (const [key, body] of Object.entries(objects)) {
    const num = Number(key);
    if (useStream && !body.includes('stream') && !body.includes('/ByteRange')) {
      packed.push([num, body]);
      continue;
    }
    offsets.set(num, length);
    push(latin1(`${num} 0 obj\n${body}\nendobj\n`));
  }

  if (!useStream) {
    const start = length;
    let table = 'xref\n';
    if (!pdf) table += '0 1\n0000000000 65535 f \n';
    for (const num of options.free ?? []) table += `${num} 1\n0000000000 00001 f \n`;
    const listed = [...offsets, ...Object.entries(options.entriesAt ?? {})];
    for (const [num, offset] of listed) {
      table += `${num} 1\n${String(offset).padStart(10, '0')} 00000 n \n`;
    }
    if (options.rewriteTable) table = options.rewriteTable(table);
    push(latin1(`${table}trailer\n<< ${trailerEntries} >>\nstartxref\n${start}\n%%EOF\n`));
    return Buffer.concat(chunks);
  }

  // Two unused object numbers for the containers.
  const containerNum = Math.max(1000, size);
  const xrefNum = containerNum + 1;
  const rows: [number, number, number, number][] = [];
  if (packed.length > 0) {
    let header = '';
    let bodies = '';
    packed.forEach(([num, body], index) => {
      header += `${num} ${bodies.length} `;
      bodies += `${body} `;
      rows.push([num, 2, containerNum, index]);
    });
    const data = deflateSync(latin1(header + bodies));
    rows.push([containerNum, 1, length, 0]);
    push(
      latin1(
        `${containerNum} 0 obj\n<< /Type /ObjStm /N ${packed.length} /First ${header.length} /Filter /FlateDecode /Length ${data.length} >>\nstream\n`
      )
    );
    push(data);
    push(latin1('\nendstream\nendobj\n'));
  }
  for (const [num, offset] of offsets) rows.push([num, 1, offset, 0]);
  const start = length;
  rows.push([xrefNum, 1, start, 0]);
  rows.sort(([a], [b]) => a - b);
  // PNG "Up" predictor over 1+4+2 byte rows, the way most writers do it.
  const columns = 7;
  let previous = Buffer.alloc(columns);
  const encoded: Buffer[] = [];
  for (const [, type, field2, field3] of rows) {
    const row = Buffer.alloc(columns);
    row.writeUInt8(type, 0);
    row.writeUInt32BE(field2, 1);
    row.writeUInt16BE(field3, 5);
    encoded.push(Buffer.from([2, ...row.map((byte, i) => (byte - previous[i]!) & 0xff)]));
    previous = row;
  }
  const data = deflateSync(Buffer.concat(encoded));
  const index = rows.map(([num]) => `${num} 1`).join(' ');
  push(
    latin1(
      `${xrefNum} 0 obj\n<< /Type /XRef ${trailerEntries.replace(/\/Size \d+/, `/Size ${xrefNum + 1}`)} /W [1 4 2] /Index [${index}] /Filter /FlateDecode /DecodeParms << /Predictor 12 /Columns ${columns} >> /Length ${data.length} >>\nstream\n`
    )
  );
  push(data);
  push(latin1(`\nendstream\nendobj\nstartxref\n${start}\n%%EOF\n`));
  return Buffer.concat(chunks);
}

/** Body of an unsigned signature dictionary; `signRevision` fills it in. */
export function signatureBody(subFilter = 'adbe.pkcs7.detached'): string {
  return (
    `<< /Type /Sig /Filter /Adobe.PPKLite /SubFilter /${subFilter} ` +
    `/ByteRange ${RANGE_PLACEHOLDER} /Contents <${'0'.repeat(CONTENTS_HEX_LENGTH)}> >>`
  );
}

export function signDetached(signedBytes: Buffer, signer: TestSigner): Buffer {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const p7 = forge.pkcs7.createSignedData() as any;
  p7.content = forge.util.createBuffer(signedBytes.toString('binary'));
  p7.addCertificate(signer.cert);
  p7.addSigner({
    key: signer.privateKey,
    certificate: signer.cert,
    digestAlgorithm: forge.pki.oids.sha256,
    authenticatedAttributes: [
      { type: forge.pki.oids.contentType, value: forge.pki.oids.data },
      { type: forge.pki.oids.messageDigest },
      { type: forge.pki.oids.signingTime, value: new Date() },
    ],
  });
  p7.sign({ detached: true });
  return Buffer.from(forge.asn1.toDer(p7.toAsn1()).getBytes(), 'binary');
}

/** Signs the one unfilled signature dictionary in `pdf`, covering the whole file. */
export function signRevision(pdf: Buffer, signer: TestSigner): Buffer {
  const signed = Buffer.from(pdf);
  const rangeAt = signed.indexOf(RANGE_PLACEHOLDER);
  if (rangeAt === -1) throw new Error('no unfilled signature dictionary');
  const open = signed.indexOf('<', signed.indexOf('/Contents', rangeAt));
  const close = signed.indexOf('>', open) + 1;
  const range = [0, open, close, signed.length - close];
  signed.write(`[${range.map((n) => String(n).padStart(10, '0')).join(' ')}]`, rangeAt, 'latin1');
  const der = signDetached(
    Buffer.concat([signed.subarray(0, open), signed.subarray(close)]),
    signer
  );
  signed.write(der.toString('hex'), open + 1, 'latin1');
  return signed;
}

export function streamBody(content: string, dict = ''): string {
  return `<< ${dict} /Length ${content.length} >>\nstream\n${content}\nendstream`;
}

/**
 * A two-page contract. Object numbers: 1 catalog, 2 page tree, 3 and 13 pages,
 * 4 and 14 their content, 5 font, 6 AcroForm, 7 resources of both pages,
 * 8 a link annotation on page 1, 20+2i the widget and 21+2i the signature
 * dictionary of signature i (0-based).
 */
export const CONTRACT = {
  catalog: (extra = '') => `<< /Type /Catalog /Pages 2 0 R /AcroForm 6 0 R ${extra} >>`,
  pages: (kids = '3 0 R 13 0 R', count = 2) =>
    `<< /Type /Pages /Kids [${kids}] /Count ${count} /MediaBox [0 0 600 800] >>`,
  page: (annots: string, options: { contents?: string; extra?: string; resources?: string } = {}) =>
    `<< /Type /Page /Parent 2 0 R /Contents ${options.contents ?? '4 0 R'} ` +
    `/Resources ${options.resources ?? '7 0 R'} /Annots [${annots}] ${options.extra ?? ''} >>`,
  text: (amount: string) =>
    streamBody(`BT /F1 20 Tf 60 700 Td (Contract value: ${amount} VND) Tj ET`),
  font: (base = 'Helvetica') => `<< /Type /Font /Subtype /Type1 /BaseFont /${base} >>`,
  resources: (extra = '') => `<< /Font << /F1 5 0 R >> ${extra} >>`,
  acroForm: (fields: string, extra = '') => `<< /Fields [${fields}] /SigFlags 3 ${extra} >>`,
  link: '<< /Type /Annot /Subtype /Link /Rect [10 10 50 20] /Border [0 0 0] >>',
};

export const widgetNum = (index: number): number => 20 + 2 * index;
export const signatureNum = (index: number): number => 21 + 2 * index;
const refs = (count: number): string =>
  Array.from({ length: count }, (_, i) => `${widgetNum(i)} 0 R`).join(' ');

export function widgetBody(
  index: number,
  options: { rect?: string; page?: number; extra?: string; value?: string | null } = {}
): string {
  const value = options.value === undefined ? `${signatureNum(index)} 0 R` : options.value;
  return (
    `<< /Type /Annot /Subtype /Widget /FT /Sig /T (Signature${index + 1}) /F 4 ` +
    `/Rect [${options.rect ?? `${60 + index * 5} 100 ${240 + index * 5} 180`}] /P ${options.page ?? 3} 0 R ` +
    `${value === null ? '' : `/V ${value}`} ${options.extra ?? ''} >>`
  );
}

/** Objects a signing tool writes to add signature `index` on page 1. */
export function signatureObjects(index: number): TestObjects {
  return {
    1: CONTRACT.catalog(),
    3: CONTRACT.page(`8 0 R ${refs(index + 1)}`),
    6: CONTRACT.acroForm(refs(index + 1)),
    [widgetNum(index)]: widgetBody(index),
    [signatureNum(index)]: signatureBody(),
  };
}

/** Everything the first revision holds, signature 0 included. */
export function contractObjects(overrides: TestObjects = {}): TestObjects {
  return {
    2: CONTRACT.pages(),
    4: CONTRACT.text('100.000.000'),
    5: CONTRACT.font(),
    7: CONTRACT.resources(),
    8: CONTRACT.link,
    13: CONTRACT.page('', { contents: '14 0 R' }),
    14: CONTRACT.text('see page 1'),
    ...signatureObjects(0),
    ...overrides,
  };
}

/** Revision 1: the contract signed by `signer`. */
export function buildSignedContract(
  signer: TestSigner,
  overrides: TestObjects = {},
  options: ReviseOptions = {}
): Buffer {
  return signRevision(revise(null, contractObjects(overrides), options), signer);
}

/** Adds signature `index`; `overrides` is what else that revision writes. */
export function cosign(
  pdf: Buffer,
  index: number,
  signer: TestSigner,
  overrides: TestObjects = {},
  options: ReviseOptions = {}
): Buffer {
  return signRevision(revise(pdf, { ...signatureObjects(index), ...overrides }, options), signer);
}

/** Where `revise` packs the objects of a first revision written with `xref: 'stream'`. */
export const OBJECT_STREAM_NUM = 1000;

/** The first revision's object stream written anew, `edits` replacing some of
 * its objects. Every object keeps its place, so no xref entry has to change. */
export function repackObjectStream(pdf: Buffer, edits: TestObjects = {}): string {
  const at = pdf.indexOf(`${OBJECT_STREAM_NUM} 0 obj`);
  const dataAt = pdf.indexOf('stream\n', at) + 'stream\n'.length;
  const dict = pdf.toString('latin1', at, dataAt);
  const entry = (key: string) => Number(new RegExp(`/${key} (\\d+)`).exec(dict)![1]);
  const data = inflateSync(pdf.subarray(dataAt, dataAt + entry('Length'))).toString('latin1');
  const first = entry('First');
  const pairs = data.slice(0, first).trim().split(' ').map(Number);
  let header = '';
  let bodies = '';
  for (let i = 0; i < pairs.length; i += 2) {
    const num = pairs[i]!;
    const next = pairs[i + 3];
    const body = data.slice(first + pairs[i + 1]!, next === undefined ? undefined : first + next);
    header += `${num} ${bodies.length} `;
    bodies += `${edits[num] ?? body.trim()} `;
  }
  return streamBody(
    deflateSync(latin1(header + bodies)).toString('latin1'),
    `/Type /ObjStm /N ${pairs.length / 2} /First ${header.length} /Filter /FlateDecode`
  );
}
