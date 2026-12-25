import { inflateSync } from 'node:zlib';
import { type PdfDict, PdfReader, PdfStructureError, type PdfValue } from './pdfObjects';

/**
 * Finds objects in one revision of a PDF by following its cross-reference
 * chain (tables, streams, hybrids and object streams; ISO 32000-1 §7.5).
 *
 * A signed revision is simply the file cut at the end of the signature's
 * /ByteRange, so every revision of a file shares the same bytes and the same
 * older sections -- they are read once per `PdfFile`.
 */

export type XrefEntry =
  | { kind: 'free' }
  | { kind: 'offset'; offset: number; gen: number }
  | { kind: 'compressed'; container: number; index: number };

export interface XrefSection {
  offset: number;
  entries: Map<number, XrefEntry>;
  trailer: PdfDict;
  prev: number | null;
  /** Has a /XRefStm: viewers without support for it see other objects. */
  hybrid: boolean;
  /** Offset of the `trailer` keyword; null for a cross-reference stream. */
  trailerAt: number | null;
  /** Offset of the /XRefStm stream of a hybrid section. */
  hybridAt: number | null;
}

export interface PdfObject {
  value: PdfValue;
  /** Raw (still encoded) data, for a stream object. */
  stream?: Buffer;
  /** Bytes `[start, end)` of the whole object; absent inside an object stream. */
  span?: { start: number; end: number };
}

/** One signed state of the file: its sections, newest first. */
export interface Revision {
  end: number;
  startxref: number;
  sections: XrefSection[];
}

/** Object number -> its place and value inside one object stream. */
type ObjectContainer = Map<number, { index: number; value: PdfValue }>;

const MAX_SECTIONS = 300;
const MAX_XREF_ENTRIES = 500_000;
const MAX_INFLATED_BYTES = 32 * 1024 * 1024;
const MAX_TOTAL_INFLATED_BYTES = 128 * 1024 * 1024;
/** Objects read while checking one file, all revisions together. */
const MAX_OBJECT_READS = 400_000;
const CONTAINER_CACHE_SIZE = 4;

export function dictGet(value: PdfValue | undefined, key: string): PdfValue | undefined {
  return value?.kind === 'dict' ? value.entries.get(key) : undefined;
}

export function nameOf(value: PdfValue | undefined): string | undefined {
  return value?.kind === 'name' ? value.value : undefined;
}

/** A non-negative integer, or null. */
export function integerOf(value: PdfValue | undefined): number | null {
  return value?.kind === 'number' && Number.isInteger(value.value) && value.value >= 0
    ? value.value
    : null;
}

export function sameEntry(left: XrefEntry, right: XrefEntry): boolean {
  if (left.kind === 'offset' && right.kind === 'offset') {
    return left.offset === right.offset && left.gen === right.gen;
  }
  if (left.kind === 'compressed' && right.kind === 'compressed') {
    return left.container === right.container && left.index === right.index;
  }
  return left.kind === right.kind;
}

/** Undoes the PNG row predictors writers apply to cross-reference streams. */
function undoPredictor(data: Buffer, params: PdfValue | undefined): Buffer {
  const predictor = integerOf(dictGet(params, 'Predictor')) ?? 1;
  if (predictor === 1) return data;
  const colors = integerOf(dictGet(params, 'Colors')) ?? 1;
  const bits = integerOf(dictGet(params, 'BitsPerComponent')) ?? 8;
  const columns = integerOf(dictGet(params, 'Columns')) ?? 1;
  if (predictor < 10 || colors !== 1 || bits !== 8 || columns < 1) {
    throw new PdfStructureError('UNSUPPORTED_PREDICTOR');
  }
  const rows = Math.floor(data.length / (columns + 1));
  const out = Buffer.alloc(rows * columns);
  for (let row = 0; row < rows; row += 1) {
    const from = row * (columns + 1);
    const to = row * columns;
    const filter = data[from]!;
    for (let i = 0; i < columns; i += 1) {
      const left = i > 0 ? out[to + i - 1]! : 0;
      const up = row > 0 ? out[to + i - columns]! : 0;
      const upLeft = row > 0 && i > 0 ? out[to + i - columns - 1]! : 0;
      let base: number;
      if (filter === 0) base = 0;
      else if (filter === 1) base = left;
      else if (filter === 2) base = up;
      else if (filter === 3) base = (left + up) >> 1;
      else if (filter === 4) base = paeth(left, up, upLeft);
      else throw new PdfStructureError('UNSUPPORTED_PREDICTOR');
      out[to + i] = (data[from + 1 + i]! + base) & 0xff;
    }
  }
  return out;
}

function paeth(left: number, up: number, upLeft: number): number {
  const estimate = left + up - upLeft;
  const dLeft = Math.abs(estimate - left);
  const dUp = Math.abs(estimate - up);
  const dUpLeft = Math.abs(estimate - upLeft);
  if (dLeft <= dUp && dLeft <= dUpLeft) return left;
  return dUp <= dUpLeft ? up : upLeft;
}

export class PdfFile {
  private readonly sections = new Map<number, XrefSection>();
  private readonly containers = new Map<number, ObjectContainer>();
  private entryCount = 0;
  private inflatedBytes = 0;
  private readonly inflatedAt = new Set<number>();
  private objectReads = 0;

  constructor(readonly bytes: Buffer) {}

  /** The state of the file when it ended at `end`. */
  revision(end: number): Revision {
    const at = this.bytes.lastIndexOf('startxref', end - 1);
    const tail =
      at === -1
        ? null
        : /^startxref\s+(\d{1,10})\s+%%EOF\s*$/.exec(this.bytes.toString('latin1', at, end));
    if (!tail) throw new PdfStructureError('NO_STARTXREF_AT_REVISION_END');
    const startxref = Number(tail[1]);

    const sections: XrefSection[] = [];
    const visited = new Set<number>();
    for (let offset: number | null = startxref; offset !== null;) {
      if (visited.has(offset)) throw new PdfStructureError('XREF_LOOP');
      if (visited.size >= MAX_SECTIONS) throw new PdfStructureError('TOO_MANY_XREF_SECTIONS');
      if (offset >= end) throw new PdfStructureError('XREF_OUT_OF_BOUNDS');
      visited.add(offset);
      const section = this.section(offset, end);
      sections.push(section);
      offset = section.prev;
    }
    return { end, startxref, sections };
  }

  private section(offset: number, end: number): XrefSection {
    let section = this.sections.get(offset);
    if (!section) {
      section = this.readSection(offset, end);
      this.sections.set(offset, section);
    }
    return section;
  }

  /** Reads no byte at or past `end`: a later revision must not be able to
   * complete a section of an earlier one. */
  private readSection(offset: number, end: number): XrefSection {
    const reader = new PdfReader(this.bytes, offset, end);
    if (!reader.takeWord('xref')) return this.readXrefStream(offset, end);

    const entries = new Map<number, XrefEntry>();
    while (!reader.takeWord('trailer')) {
      const first = reader.expectInteger();
      const count = reader.expectInteger();
      this.countEntries(count);
      for (let i = 0; i < count; i += 1) {
        const entryOffset = reader.expectInteger();
        const gen = reader.expectInteger();
        const inUse = reader.takeWord('n');
        if (!inUse) reader.expectWord('f');
        // Some writers mark unused objects as "in use" at offset 0, where only
        // the file header can be.
        const entry: XrefEntry =
          inUse && entryOffset > 0
            ? { kind: 'offset', offset: entryOffset, gen }
            : { kind: 'free' };
        this.addEntry(entries, first + i, entry);
      }
    }
    const trailerAt = reader.pos - 'trailer'.length;
    const trailer = reader.readValue();
    if (trailer.kind !== 'dict') throw new PdfStructureError('INVALID_TRAILER');

    const hybridValue = trailer.entries.get('XRefStm');
    const hybridAt = hybridValue ? this.requireOffset(hybridValue) : null;
    if (hybridAt !== null) {
      const extra = this.readXrefStream(hybridAt, end);
      for (const [num, entry] of extra.entries) {
        const own = entries.get(num);
        if (!own || own.kind === 'free') entries.set(num, entry);
      }
    }
    return {
      offset,
      entries,
      trailer,
      prev: this.prevOf(trailer),
      hybrid: hybridAt !== null,
      trailerAt,
      hybridAt,
    };
  }

  private readXrefStream(offset: number, end: number): XrefSection {
    const object = this.readObjectAt(offset, end, null);
    const { value: dict, stream } = object;
    if (dict.kind !== 'dict' || !stream || nameOf(dict.entries.get('Type')) !== 'XRef') {
      throw new PdfStructureError('INVALID_XREF_SECTION');
    }
    const widths = this.integers(dict.entries.get('W'));
    const size = integerOf(dict.entries.get('Size'));
    if (widths.length !== 3 || widths.some((w) => w > 6) || size === null) {
      throw new PdfStructureError('INVALID_XREF_STREAM');
    }
    const index = dict.entries.has('Index') ? this.integers(dict.entries.get('Index')) : [0, size];
    const [typeWidth, width2, width3] = widths as [number, number, number];
    const rowLength = typeWidth + width2 + width3;
    if (rowLength === 0 || index.length % 2 !== 0)
      throw new PdfStructureError('INVALID_XREF_STREAM');

    const data = this.decodeStream(dict, stream);
    const entries = new Map<number, XrefEntry>();
    let at = 0;
    const field = (width: number, fallback: number): number => {
      const value = width === 0 ? fallback : data.readUIntBE(at, width);
      at += width;
      return value;
    };
    for (let i = 0; i < index.length; i += 2) {
      const first = index[i]!;
      const count = index[i + 1]!;
      this.countEntries(count);
      if (at + count * rowLength > data.length)
        throw new PdfStructureError('TRUNCATED_XREF_STREAM');
      for (let n = 0; n < count; n += 1) {
        const type = field(typeWidth, 1);
        const second = field(width2, 0);
        const third = field(width3, 0);
        if (type === 0) this.addEntry(entries, first + n, { kind: 'free' });
        else if (type === 1)
          this.addEntry(entries, first + n, { kind: 'offset', offset: second, gen: third });
        else if (type === 2)
          this.addEntry(entries, first + n, {
            kind: 'compressed',
            container: second,
            index: third,
          });
        else throw new PdfStructureError('INVALID_XREF_STREAM');
      }
    }
    return {
      offset,
      entries,
      trailer: dict,
      prev: this.prevOf(dict),
      hybrid: false,
      trailerAt: null,
      hybridAt: null,
    };
  }

  /** Two entries for one object in a single section: viewers disagree. */
  private addEntry(entries: Map<number, XrefEntry>, num: number, entry: XrefEntry): void {
    const existing = entries.get(num);
    if (existing && !sameEntry(existing, entry)) throw new PdfStructureError('REPEATED_XREF_ENTRY');
    entries.set(num, entry);
  }

  private countEntries(count: number): void {
    this.entryCount += count;
    if (this.entryCount > MAX_XREF_ENTRIES) throw new PdfStructureError('TOO_MANY_XREF_ENTRIES');
  }

  private prevOf(trailer: PdfDict): number | null {
    if (trailer.shadowed.length > 0) throw new PdfStructureError('REPEATED_DICT_KEY');
    const prev = trailer.entries.get('Prev');
    return prev ? this.requireOffset(prev) : null;
  }

  private requireOffset(value: PdfValue): number {
    const offset = integerOf(value);
    if (offset === null) throw new PdfStructureError('INVALID_XREF_OFFSET');
    return offset;
  }

  private integers(value: PdfValue | undefined): number[] {
    if (value?.kind !== 'array') throw new PdfStructureError('INVALID_XREF_STREAM');
    return value.items.map((item) => {
      const integer = integerOf(item);
      if (integer === null) throw new PdfStructureError('INVALID_XREF_STREAM');
      return integer;
    });
  }

  /** `countOnceAt`: the stream's offset, for one that may be decoded again --
   * its size then counts towards the file's total only the first time. */
  private decodeStream(dict: PdfDict, data: Buffer, countOnceAt?: number): Buffer {
    const single = (value: PdfValue | undefined): PdfValue | undefined => {
      if (value?.kind !== 'array') return value;
      if (value.items.length > 1) throw new PdfStructureError('UNSUPPORTED_FILTER');
      return value.items[0];
    };
    const filter = single(dict.entries.get('Filter'));
    if (!filter) return data;
    if (nameOf(filter) !== 'FlateDecode') throw new PdfStructureError('UNSUPPORTED_FILTER');
    let inflated: Buffer;
    try {
      inflated = inflateSync(data, { maxOutputLength: MAX_INFLATED_BYTES });
    } catch {
      throw new PdfStructureError('INFLATE_FAILED');
    }
    if (countOnceAt === undefined || !this.inflatedAt.has(countOnceAt)) {
      if (countOnceAt !== undefined) this.inflatedAt.add(countOnceAt);
      this.inflatedBytes += inflated.length;
      if (this.inflatedBytes > MAX_TOTAL_INFLATED_BYTES)
        throw new PdfStructureError('INFLATED_TOO_LARGE');
    }
    return undoPredictor(inflated, single(dict.entries.get('DecodeParms')));
  }

  lookup(revision: Revision, num: number): XrefEntry | undefined {
    for (const section of revision.sections) {
      const entry = section.entries.get(num);
      if (entry) return entry;
    }
    return undefined;
  }

  /** The object `num`, or null when it is free or was never defined. */
  object(revision: Revision, num: number): PdfObject | null {
    const entry = this.lookup(revision, num);
    if (!entry || entry.kind === 'free') return null;
    if (entry.kind === 'compressed') {
      const packed = this.container(revision, entry.container).get(num);
      if (packed?.index !== entry.index) throw new PdfStructureError('OBJECT_NOT_IN_CONTAINER');
      return { value: packed.value };
    }
    return this.readObjectAt(entry.offset, revision.end, revision, num, entry.gen);
  }

  /** Follows references until a direct value (null for a missing object). */
  resolve(revision: Revision, value: PdfValue | undefined): PdfValue | null {
    let current = value;
    for (let hops = 0; current?.kind === 'ref'; hops += 1) {
      if (hops > 10) throw new PdfStructureError('REFERENCE_LOOP');
      current = this.object(revision, current.num)?.value;
    }
    return !current || current.kind === 'null' ? null : current;
  }

  /** Reads the object at `offset`, which must finish before `end`. `revision`
   * resolves an indirect /Length; without one (cross-reference streams) it
   * must be direct. */
  readObjectAt(
    offset: number,
    end: number,
    revision: Revision | null,
    num?: number,
    gen?: number
  ): PdfObject {
    this.objectReads += 1;
    if (this.objectReads > MAX_OBJECT_READS) throw new PdfStructureError('TOO_MANY_OBJECTS');
    if (offset >= end) throw new PdfStructureError('OBJECT_OUT_OF_BOUNDS');
    const reader = new PdfReader(this.bytes, offset, end);
    reader.skipSpace();
    const start = reader.pos;
    const header = reader.takeObjectHeader();
    if (!header || (num !== undefined && (header.num !== num || header.gen !== gen))) {
      throw new PdfStructureError('OBJECT_HEADER_MISMATCH');
    }
    const value = reader.readValue();
    let stream: Buffer | undefined;
    if (value.kind === 'dict' && reader.takeStreamKeyword()) {
      const declared = value.entries.get('Length');
      const length = integerOf(
        revision ? (this.resolve(revision, declared) ?? undefined) : declared
      );
      if (length === null || reader.pos + length > end) {
        throw new PdfStructureError('INVALID_STREAM_LENGTH');
      }
      stream = this.bytes.subarray(reader.pos, reader.pos + length);
      reader.pos += length;
      reader.expectWord('endstream');
    }
    reader.expectWord('endobj');
    return { value, ...(stream ? { stream } : {}), span: { start, end: reader.pos } };
  }

  private container(revision: Revision, num: number): ObjectContainer {
    const entry = this.lookup(revision, num);
    if (entry?.kind !== 'offset') throw new PdfStructureError('INVALID_OBJECT_STREAM');
    return this.containerAt(entry.offset, revision, num, entry.gen);
  }

  /** What the object stream at `offset` holds (object number -> index),
   * whether or not the cross-reference table still uses it. */
  packedNumbers(offset: number, revision: Revision): Map<number, number> {
    const packed = new Map<number, number>();
    for (const [num, { index }] of this.containerAt(offset, revision)) packed.set(num, index);
    return packed;
  }

  private containerAt(
    offset: number,
    revision: Revision,
    num?: number,
    gen?: number
  ): ObjectContainer {
    const cached = this.containers.get(offset);
    if (cached) return cached;

    const { value: dict, stream } = this.readObjectAt(offset, revision.end, revision, num, gen);
    const count = integerOf(this.resolve(revision, dictGet(dict, 'N')) ?? undefined);
    const first = integerOf(this.resolve(revision, dictGet(dict, 'First')) ?? undefined);
    if (
      dict.kind !== 'dict' ||
      !stream ||
      nameOf(dict.entries.get('Type')) !== 'ObjStm' ||
      count === null ||
      first === null
    ) {
      throw new PdfStructureError('INVALID_OBJECT_STREAM');
    }
    const data = this.decodeStream(dict, stream, offset);
    this.objectReads += count;
    if (this.objectReads > MAX_OBJECT_READS) throw new PdfStructureError('TOO_MANY_OBJECTS');

    const header = new PdfReader(data, 0, Math.min(first, data.length));
    const objects: ObjectContainer = new Map();
    for (let i = 0; i < count; i += 1) {
      const objectNum = header.expectInteger();
      const offset = first + header.expectInteger();
      if (objects.has(objectNum)) throw new PdfStructureError('REPEATED_OBJECT_IN_CONTAINER');
      objects.set(objectNum, { index: i, value: new PdfReader(data, offset).readValue() });
    }

    if (this.containers.size >= CONTAINER_CACHE_SIZE) {
      this.containers.delete(this.containers.keys().next().value!);
    }
    this.containers.set(offset, objects);
    return objects;
  }
}
