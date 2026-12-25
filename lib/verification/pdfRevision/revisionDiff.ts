import type { SignatureFieldProps } from '../../domain/SignatureField';
import {
  changedKeys,
  forEachRef,
  type PdfDict,
  PdfReader,
  PdfStructureError,
  type PdfValue,
  sameValue,
} from './pdfObjects';
import {
  expectStandardXrefTable,
  type ObjectHeader,
  scanObjectHeaders,
  scanTrailerKeywords,
  skipSpaceForward,
} from './physicalScan';
import {
  dictGet,
  integerOf,
  nameOf,
  PdfFile,
  type PdfObject,
  type Revision,
  sameEntry,
  type XrefEntry,
  type XrefSection,
} from './pdfXref';

/**
 * Decides whether what was added to a PDF after one signature only adds the
 * next signature, or also changes what the earlier signer signed.
 *
 * A signature protects the bytes up to its own revision; anything after that
 * is an incremental update that can redefine every object of the document. So
 * the update is checked against an allow-list -- each object it touches must
 * be explained by signing. Everything else counts as a change of content, and
 * a file that can't be read reliably is never vouched for.
 *
 * Known limit: the picture inside an added signature box is not judged, only
 * its size. The boxes are returned so the reader can be told where to look.
 */

/** One signature of the file, oldest first. */
export interface SignedRevision {
  /** Where the revision this signature covers ends. */
  end: number;
  /** Offset of this signature's own /Contents string. */
  contentsStart: number;
}

export type RevisionStep =
  | { kind: 'signatures-only'; boxes: SignatureFieldProps[] }
  | { kind: 'content-changed'; reason: string }
  | { kind: 'undetermined'; reason: string };

class ContentChanged extends Error {}

/** Runs `check`; returns the `PdfStructureError` it threw, if any. */
function structureError(check: () => void): PdfStructureError | null {
  try {
    check();
    return null;
  } catch (error) {
    if (error instanceof PdfStructureError) return error;
    throw error;
  }
}

const MAX_PAGES = 20_000;
/** Largest box a later signer may add, as a share of the page: a larger one can
 * cover what was signed. Wider than what we place today
 * (domain/SignatureField.ts) on purpose: files signed with boxes up to this
 * size exist, and lowering it would report them as changed. */
const MAX_LATER_BOX_WIDTH_RATIO = 0.6;
const MAX_LATER_BOX_HEIGHT_RATIO = 0.22;
/** Rounding slack: a box drawn at exactly the maximum size stays allowed. */
const RATIO_TOLERANCE = 0.005;

/** Everything a signature widget/field may carry. Deliberately without /A and
 * /AA (actions) and /OC (conditional visibility). */
const SIGNATURE_WIDGET_KEYS = new Set([
  'Type',
  'Subtype',
  'FT',
  'T',
  'TU',
  'TM',
  'Ff',
  'V',
  'Rect',
  'F',
  'P',
  'AP',
  'AS',
  'MK',
  'M',
  'NM',
  'H',
  'BS',
  'Border',
  'C',
  'DA',
  'DR',
  'Q',
  'Lock',
  'SV',
  'Parent',
  'Kids',
  'StructParent',
  'Lang',
]);
/** What signing may change on a signature field that was already there, empty. */
const SIGNED_FIELD_KEYS = new Set(['V', 'AP', 'AS', 'M', 'F', 'MK', 'Lock']);

/** ISO 32000-1 Annex C: the highest object number a file may use. */
const MAX_OBJECT_NUMBER = 8_388_607;

/** An integer written as plain digits: `12`, not `12.0` or `+12`, which some
 * viewers read as a number and others ignore. */
function plainInteger(value: PdfValue | undefined): number | null {
  return value?.kind === 'number' && /^\d{1,10}$/.test(value.raw) ? value.value : null;
}

const FLAG_HIDDEN = 2;
/** Invisible, Hidden, Print, NoView, ReadOnly, Locked, LockedContents. The
 * others (NoZoom, NoRotate, ToggleNoView) detach the box from its /Rect. */
const ALLOWED_FLAGS = 1 | FLAG_HIDDEN | 4 | 32 | 64 | 128 | 512;

interface PageInfo {
  /** 1-based. */
  number: number;
  box: [number, number, number, number];
  rotate: number;
}

/** What refers to what in one revision, by object number. */
interface References {
  /** How many times each object is referenced. */
  counts: Map<number, number>;
  /** The references inside each object: all of them, and those a viewer draws from. */
  from: Map<number, { all: number[]; drawn: number[] }>;
}

/** What the older revision's objects are for, by object number. */
interface OlderModel {
  catalogNum: number;
  catalog: PdfDict;
  acroForm: PdfDict | null;
  acroFormNum: number | null;
  pages: Map<number, PageInfo>;
  /** Signature fields still waiting for a signature, with their widgets. */
  emptySignatureFields: Set<number>;
  hasOtherFields: boolean;
  /** The AcroForm's /Fields list, when it is an object of its own. */
  fieldsArrayNum: number | null;
  /** XMP metadata and long-term-validation data: never shown on a page. */
  offPage: Set<number>;
}

/**
 * Checks each step from one signature's revision to the next one's.
 * `steps[i]` is what happened between `signed[i]` and `signed[i + 1]`.
 */
export function diffSignedRevisions(bytes: Buffer, signed: SignedRevision[]): RevisionStep[] {
  const differ = new RevisionDiffer(new PdfFile(bytes));
  return signed.slice(1).map((newer, i) => differ.step(signed[i]!, newer));
}

class RevisionDiffer {
  /** The references of `refsAt`'s revision. */
  private refs: References | null = null;
  private refsAt = -1;
  /** The page tree, while every step so far left it alone. */
  private pages: Map<number, PageInfo> | null = null;
  /** The file was found to scan the same as its tables read, up to here. */
  private scannedTo = -1;

  constructor(private readonly file: PdfFile) {}

  step(from: SignedRevision, to: SignedRevision): RevisionStep {
    try {
      return { kind: 'signatures-only', boxes: this.compare(from, to) };
    } catch (error) {
      if (error instanceof ContentChanged)
        return { kind: 'content-changed', reason: error.message };
      if (error instanceof PdfStructureError)
        return { kind: 'undetermined', reason: error.message };
      // Fail closed: whatever went wrong, the update was not shown to be harmless.
      const message = error instanceof Error ? error.message : String(error);
      return { kind: 'undetermined', reason: `UNEXPECTED_ERROR: ${message}` };
    }
  }

  private compare(from: SignedRevision, to: SignedRevision): SignatureFieldProps[] {
    if (to.end <= from.end) throw new PdfStructureError('REVISIONS_OVERLAP');
    const older = this.file.revision(from.end);
    const newer = this.file.revision(to.end);
    const { entries: appended, added, listed } = this.appendedEntries(older, newer);
    this.checkTrailers(older, newer);

    const refs = this.references(older);
    // A file that scans differently from how its tables read is not vouched
    // for. The comparison below still runs: a change it finds is a fact
    // whichever way the file is read, and the clearer thing to report.
    const unreliable = structureError(() => {
      this.checkAppendedBytes(older, newer, added, listed);
      this.checkSignedBytes(older, refs);
      this.scannedTo = newer.end;
    });
    const redefined = new Map(
      [...appended].filter(([num, entry]) => {
        const before = this.file.lookup(older, num) ?? { kind: 'free' };
        return !sameEntry(before, entry);
      })
    );
    const changed = [...redefined, ...this.repackedEntries(older, newer, redefined)];
    const step = new StepChecker(this.file, older, newer, refs, to, this.pages);
    this.pages = null;
    // Kept in step with the file even when this step turns out to be bad: the
    // next one is compared with this revision, not with the older one.
    let failure: unknown;
    let boxes: SignatureFieldProps[] = [];
    try {
      boxes = step.run(changed);
      // Signing never touches the page tree, so the next step has the same one.
      this.pages = step.model.pages;
    } catch (error) {
      failure = error;
    }
    try {
      this.advanceReferences(newer, changed);
    } catch (error) {
      // Counted from scratch next time; a verdict already reached stands.
      failure ??= error;
    }
    if (unreliable && !(failure instanceof ContentChanged)) throw unreliable;
    if (failure) throw failure;
    return boxes;
  }

  /** Objects whose own entry stayed the same but whose object stream was
   * replaced: their content may differ although the table does not say so. */
  private repackedEntries(
    older: Revision,
    newer: Revision,
    redefined: Map<number, XrefEntry>
  ): [number, XrefEntry][] {
    const repacked = new Map<number, XrefEntry>();
    for (const section of older.sections) {
      for (const [num, entry] of section.entries) {
        if (entry.kind !== 'compressed' || !redefined.has(entry.container)) continue;
        if (redefined.has(num) || repacked.has(num)) continue;
        const current = this.file.lookup(newer, num);
        if (current && sameEntry(current, entry)) repacked.set(num, entry);
      }
    }
    return [...repacked];
  }

  /** The newest entry of every object the update (re)defines, after checking
   * that it is a plain incremental update of `older`. */
  private appendedEntries(
    older: Revision,
    newer: Revision
  ): {
    entries: Map<number, XrefEntry>;
    added: XrefSection[];
    /** Offset in the update -> the objects listed there, with their generation. */
    listed: Map<number, Map<number, number>>;
  } {
    const base = newer.sections.findIndex((section) => section.offset === older.startxref);
    if (base < 1) throw new PdfStructureError('NOT_AN_INCREMENTAL_UPDATE');
    const added = newer.sections.slice(0, base);
    if (added.some((s) => s.hybrid)) throw new PdfStructureError('HYBRID_UPDATE');
    if (added.some((s) => s.offset < older.end)) throw new PdfStructureError('XREF_BEFORE_UPDATE');

    const listed = new Map<number, Map<number, number>>();
    const entries = new Map<number, XrefEntry>();
    for (const section of added) {
      this.checkAddedTrailer(older, section);
      for (const [num, entry] of section.entries) {
        if (!entries.has(num)) entries.set(num, entry);
        if (entry.kind !== 'offset') continue;
        if (entry.offset < older.end) {
          const before = this.file.lookup(older, num);
          if (!(before && sameEntry(before, entry))) {
            throw new PdfStructureError('ENTRY_POINTS_BEFORE_UPDATE');
          }
          continue;
        }
        const nums = listed.get(entry.offset) ?? new Map<number, number>();
        listed.set(entry.offset, nums.set(num, entry.gen));
      }
    }
    return { entries, added, listed };
  }

  /** A trailer some viewers would reject makes them rebuild the table by
   * scanning the file, while others carry on reading it. */
  private checkAddedTrailer(older: Revision, section: XrefSection): void {
    const size = plainInteger(section.trailer.entries.get('Size'));
    const olderSize = integerOf(older.sections[0]!.trailer.entries.get('Size')) ?? 0;
    if (size === null || size < olderSize || size > MAX_OBJECT_NUMBER + 1) {
      throw new PdfStructureError('INVALID_TRAILER_SIZE');
    }
    for (const num of section.entries.keys()) {
      if (num >= size) throw new PdfStructureError('ENTRY_BEYOND_TRAILER_SIZE');
    }
    const prev = section.trailer.entries.get('Prev');
    if (prev && plainInteger(prev) === null) throw new PdfStructureError('INVALID_XREF_OFFSET');
  }

  /**
   * Walks the added bytes from end to end: they must be the listed objects
   * and cross-reference sections, written in the standard way, and nothing
   * else. Then scans them like a viewer that rebuilds a damaged table, which
   * finds `N G obj` wherever it stands -- loose, in a comment, or inside
   * another object's string or stream.
   */
  private checkAppendedBytes(
    older: Revision,
    newer: Revision,
    added: XrefSection[],
    listed: Map<number, Map<number, number>>
  ): void {
    const { bytes } = this.file;
    const sectionOffsets = new Set(added.map((section) => section.offset));
    const topLevel = new Set<number>();
    const reader = new PdfReader(bytes, older.end, newer.end);
    const checkComment = (text: string) => {
      if (text.includes('obj')) throw new PdfStructureError('OBJECT_IN_COMMENT');
    };
    for (;;) {
      reader.skipSpace(checkComment);
      if (reader.pos >= newer.end) break;
      const start = reader.pos;
      if (reader.takeWord('startxref')) {
        reader.expectInteger();
      } else if (reader.peekWord() === 'xref') {
        if (!sectionOffsets.has(start)) throw new PdfStructureError('UNLISTED_XREF_SECTION');
        reader.pos = expectStandardXrefTable(bytes, start, newer.end) + 'trailer'.length;
        reader.readValue();
      } else {
        const header = reader.takeObjectHeader();
        if (!header) throw new PdfStructureError('UNEXPECTED_BYTES_IN_UPDATE');
        const nums = listed.get(start);
        if (!sectionOffsets.has(start) && !nums) throw new PdfStructureError('UNLISTED_OBJECT');
        for (const [num, gen] of nums ?? []) {
          if (num !== header.num || gen !== header.gen) {
            throw new PdfStructureError('OBJECT_HEADER_MISMATCH');
          }
        }
        topLevel.add(start);
        reader.pos = this.file.readObjectAt(start, newer.end, newer).span!.end;
      }
    }
    for (const offset of listed.keys()) {
      if (!topLevel.has(offset)) throw new PdfStructureError('ENTRY_POINTS_AT_NO_OBJECT');
    }

    const headers = scanObjectHeaders(bytes, older.end, newer.end);
    for (const header of headers) {
      if (!topLevel.has(header.start)) throw new PdfStructureError('OBJECT_INSIDE_OBJECT');
    }
    const trailers = new Set(added.map((section) => section.trailerAt));
    for (const at of scanTrailerKeywords(bytes, older.end, newer.end)) {
      if (!trailers.has(at)) throw new PdfStructureError('TRAILER_OUTSIDE_XREF_SECTION');
    }
    this.checkScanAgrees(
      newer,
      headers.filter((header) => !sectionOffsets.has(header.start)),
      null
    );
  }

  /**
   * The same scan over what the older signer signed. That part can't be
   * changed any more, but a file prepared for the attack can hold a second
   * version of an object there, out of the tables' sight, waiting for an
   * update that makes viewers rebuild the table.
   */
  private checkSignedBytes(older: Revision, refs: References): void {
    if (this.scannedTo === older.end) return;
    const { bytes } = this.file;
    const listed = new Set<string>();
    const sectionStarts = new Set<number>();
    for (const section of older.sections) {
      sectionStarts.add(skipSpaceForward(bytes, section.offset));
      if (section.hybridAt !== null) sectionStarts.add(skipSpaceForward(bytes, section.hybridAt));
      for (const [num, entry] of section.entries) {
        if (entry.kind === 'offset') listed.add(`${num}@${skipSpaceForward(bytes, entry.offset)}`);
      }
    }
    const headers = scanObjectHeaders(bytes, 0, older.end).filter(
      (header) => !sectionStarts.has(header.start)
    );
    for (const header of headers) {
      if (!listed.has(`${header.num}@${header.start}`)) {
        throw new PdfStructureError('OBJECT_NOT_IN_XREF');
      }
    }
    const trailers = new Set(older.sections.map((section) => section.trailerAt));
    for (const at of scanTrailerKeywords(bytes, 0, older.end)) {
      if (!trailers.has(at)) throw new PdfStructureError('TRAILER_OUTSIDE_XREF_SECTION');
    }
    this.checkScanAgrees(older, headers, refs);
  }

  /**
   * A viewer that scans takes, for each object, the definition that comes
   * last in the file -- as an object of its own or packed in an object
   * stream. That must be the one `revision`'s table uses. An object the table
   * calls removed may still be in the file when nothing refers to it
   * (`olderRefs`); in an update, not at all.
   */
  private checkScanAgrees(
    revision: Revision,
    headers: ObjectHeader[],
    olderRefs: References | null
  ): void {
    const { bytes } = this.file;
    const last = new Map<number, { at: number; packed: boolean; index: number }>();
    for (const header of headers)
      last.set(header.num, { at: header.start, packed: false, index: 0 });
    for (const header of headers) {
      if (!this.isObjectStream(header, revision.end)) continue;
      for (const [num, index] of this.file.packedNumbers(header.start, revision)) {
        const known = last.get(num);
        if (!known || known.at < header.start) {
          last.set(num, { at: header.start, packed: true, index });
        }
      }
    }
    for (const [num, definition] of last) {
      const entry = this.file.lookup(revision, num);
      if (!entry || entry.kind === 'free') {
        if (!olderRefs || (olderRefs.counts.get(num) ?? 0) > 0) {
          throw new PdfStructureError('REMOVED_OBJECT_STILL_IN_FILE');
        }
        continue;
      }
      let current = entry;
      if (entry.kind === 'compressed') {
        const container = this.file.lookup(revision, entry.container);
        if (container?.kind !== 'offset') throw new PdfStructureError('INVALID_OBJECT_STREAM');
        current = container;
      }
      if (
        definition.packed !== (entry.kind === 'compressed') ||
        (entry.kind === 'compressed' && definition.index !== entry.index) ||
        skipSpaceForward(bytes, (current as { offset: number }).offset) !== definition.at
      ) {
        throw new PdfStructureError('OLDER_DEFINITION_COMES_LAST');
      }
    }
  }

  private isObjectStream(header: ObjectHeader, end: number): boolean {
    try {
      const value = new PdfReader(this.file.bytes, header.end, end).readValue();
      return nameOf(dictGet(value, 'Type')) === 'ObjStm';
    } catch (error) {
      if (error instanceof PdfStructureError) return false;
      throw error;
    }
  }

  private checkTrailers(older: Revision, newer: Revision): void {
    for (const section of newer.sections) {
      if (section.trailer.entries.has('Encrypt')) throw new PdfStructureError('ENCRYPTED');
    }
    const before = older.sections[0]!.trailer.entries.get('Root');
    const after = newer.sections[0]!.trailer.entries.get('Root');
    if (before?.kind !== 'ref' || !after) throw new PdfStructureError('NO_CATALOG');
    if (!sameValue(before, after)) throw new ContentChanged('CATALOG_REPLACED');
  }

  private references(revision: Revision): References {
    if (this.refs && this.refsAt === revision.end) return this.refs;
    const refs: References = { counts: new Map(), from: new Map() };
    this.refs = null;
    const nums = new Map<number, XrefEntry>();
    for (const section of revision.sections) {
      for (const [num, entry] of section.entries) if (!nums.has(num)) nums.set(num, entry);
    }
    // One object stream at a time, so each is only unpacked once.
    const containerOf = (entry: XrefEntry) => (entry.kind === 'compressed' ? entry.container : -1);
    const ordered = [...nums]
      .filter(([, entry]) => entry.kind !== 'free')
      .sort(([, a], [, b]) => containerOf(a) - containerOf(b));
    this.readReferences(
      refs,
      revision,
      ordered.map(([num]) => num)
    );
    this.refs = refs;
    this.refsAt = revision.end;
    return refs;
  }

  private advanceReferences(newer: Revision, changed: [number, XrefEntry][]): void {
    const refs = this.refs;
    this.refs = null;
    if (!refs) return;
    this.readReferences(
      refs,
      newer,
      changed.map(([num]) => num)
    );
    this.refs = refs;
    this.refsAt = newer.end;
  }

  /** (Re)reads what each of `nums` refers to in `revision`. */
  private readReferences(refs: References, revision: Revision, nums: number[]): void {
    const { counts, from } = refs;
    const count = (num: number, by: number) => counts.set(num, (counts.get(num) ?? 0) + by);
    const sections = new Set(revision.sections.map((section) => section.offset));
    for (const num of nums) {
      from.get(num)?.all.forEach((target) => count(target, -1));
      from.delete(num);
      const object = this.file.object(revision, num);
      // A cross-reference stream's dictionary is a trailer, not document
      // content. Its /Type proves nothing: any dictionary can claim to be one.
      if (!object || (object.span && sections.has(object.span.start))) continue;
      const found = { all: [] as number[], drawn: [] as number[] };
      forEachRef(object.value, (ref) => found.all.push(ref.num));
      if (found.all.length === 0) continue;
      collectDrawn(object.value, found.drawn);
      found.all.forEach((target) => count(target, 1));
      from.set(num, found);
    }
  }
}

/** Entries a viewer draws from, in whatever dictionary: page and form content
 * with the resources it uses, and the look of an annotation. */
const DRAWN_KEYS = ['Resources', 'Contents', 'AP'];

function collectDrawn(value: PdfValue, drawn: number[]): void {
  if (value.kind === 'array') {
    for (const item of value.items) collectDrawn(item, drawn);
  } else if (value.kind === 'dict') {
    for (const [key, item] of value.entries) {
      if (DRAWN_KEYS.includes(key)) forEachRef(item, ({ num }) => drawn.push(num));
      else collectDrawn(item, drawn);
    }
    for (const item of value.shadowed) forEachRef(item, ({ num }) => drawn.push(num));
  }
}

class StepChecker {
  readonly model: OlderModel;
  private readonly boxes: SignatureFieldProps[] = [];
  private readonly addedWidgets = new Set<number>();

  constructor(
    private readonly file: PdfFile,
    private readonly older: Revision,
    private readonly newer: Revision,
    private readonly refs: References,
    private readonly signature: SignedRevision,
    private readonly knownPages: Map<number, PageInfo> | null
  ) {
    this.model = this.readOlderModel();
  }

  run(changed: [number, XrefEntry][]): SignatureFieldProps[] {
    for (const [num, entry] of changed) this.checkObject(num, entry);
    return this.boxes;
  }

  private checkObject(num: number, entry: XrefEntry): void {
    const before = this.file.object(this.older, num);
    const referenced = (this.refs.counts.get(num) ?? 0) > 0 || num === this.model.catalogNum;
    if (!before) {
      // The signed document already pointed at this missing object: defining
      // it now makes something appear that the signer could not see.
      if (entry.kind !== 'free' && referenced)
        throw new ContentChanged('DANGLING_REFERENCE_FILLED');
      return;
    }
    // Nothing in the signed document uses it (e.g. an old xref stream, /Info).
    if (!referenced) return;
    const after = this.file.object(this.newer, num);
    if (!after) throw new ContentChanged('OBJECT_REMOVED');
    if (!sameGeneration(this.file.lookup(this.older, num), entry)) {
      throw new ContentChanged('OBJECT_GENERATION_CHANGED');
    }
    if (this.model.offPage.has(num)) return;
    if (sameObject(before, after)) return;

    if (num === this.model.fieldsArrayNum) return this.checkFields(before.value, after.value);
    if (before.value.kind === 'array' && this.refs.counts.get(num) === 1) {
      const [page] = this.pagesWhere((annots) => annots?.kind === 'ref' && annots.num === num);
      if (page !== undefined) return this.checkAnnots(page, before.value, after.value);
    }
    if (
      before.value.kind !== 'dict' ||
      after.value.kind !== 'dict' ||
      before.stream ||
      after.stream
    ) {
      throw new ContentChanged('OBJECT_CHANGED');
    }
    const older = before.value;
    const newer = after.value;
    if (num === this.model.catalogNum) return this.checkCatalog(older, newer);
    if (this.model.pages.has(num)) return this.checkPage(num, older, newer);
    if (num === this.model.acroFormNum) return this.checkAcroForm(older, newer);
    if (this.model.emptySignatureFields.has(num)) return this.checkFilledField(num, older, newer);
    throw new ContentChanged('OBJECT_CHANGED');
  }

  private checkCatalog(older: PdfDict, newer: PdfDict): void {
    for (const key of changedKeys(older, newer)) {
      if (key === 'AcroForm') {
        const form = this.file.resolve(this.newer, newer.entries.get(key));
        if (form?.kind !== 'dict') throw new ContentChanged('ACROFORM_CHANGED');
        this.checkAcroForm(this.model.acroForm, form);
      } else if (!['DSS', 'Extensions', 'Metadata', 'Version'].includes(key)) {
        throw new ContentChanged(`CATALOG_CHANGED:${key}`);
      }
    }
  }

  private checkAcroForm(older: PdfDict | null, newer: PdfDict): void {
    const before: PdfDict = older ?? { kind: 'dict', entries: new Map(), shadowed: [] };
    for (const key of changedKeys(before, newer)) {
      if (key === 'Fields') {
        this.checkFields(
          this.file.resolve(this.older, before.entries.get(key)),
          this.file.resolve(this.newer, newer.entries.get(key))
        );
      } else if ((key === 'DR' || key === 'DA') && !before.entries.has(key)) {
        // Defaults for drawing form fields: only harmless when there is no
        // field yet that would start showing its value because of them.
        if (this.model.hasOtherFields) throw new ContentChanged(`ACROFORM_CHANGED:${key}`);
      } else if (key !== 'SigFlags') {
        throw new ContentChanged(`ACROFORM_CHANGED:${key}`);
      }
    }
  }

  private checkFields(older: PdfValue | null, newer: PdfValue | null): void {
    for (const num of addedRefs(older, newer, 'FIELDS_CHANGED')) {
      const field = this.newObject(num, 'FIELD_ADDED');
      this.checkSignatureField(field);
      const kids = this.file.resolve(this.newer, field.entries.get('Kids'));
      if (!kids) continue;
      if (kids.kind !== 'array') throw new ContentChanged('FIELD_ADDED');
      for (const kid of kids.items) {
        if (kid.kind !== 'ref') throw new ContentChanged('FIELD_ADDED');
        const widget = this.newObject(kid.num, 'FIELD_ADDED');
        const parent = widget.entries.get('Parent');
        if (parent?.kind !== 'ref' || parent.num !== num) throw new ContentChanged('FIELD_ADDED');
      }
    }
  }

  private checkPage(num: number, older: PdfDict, newer: PdfDict): void {
    for (const key of changedKeys(older, newer)) {
      if (key !== 'Annots') throw new ContentChanged(`PAGE_CHANGED:${key}`);
      this.checkAnnots(
        num,
        this.file.resolve(this.older, older.entries.get(key)),
        this.file.resolve(this.newer, newer.entries.get(key))
      );
    }
  }

  private checkAnnots(pageNum: number, older: PdfValue | null, newer: PdfValue | null): void {
    for (const num of addedRefs(older, newer, 'ANNOTATIONS_CHANGED')) {
      const widget = this.newObject(num, 'ANNOTATION_ADDED');
      if (nameOf(widget.entries.get('Subtype')) !== 'Widget')
        throw new ContentChanged('ANNOTATION_ADDED');
      const parent = widget.entries.get('Parent');
      if (parent) {
        if (parent.kind !== 'ref') throw new ContentChanged('ANNOTATION_ADDED');
        this.checkSignatureField(this.newObject(parent.num, 'ANNOTATION_ADDED'));
        this.checkWidgetKeys(widget);
      } else {
        this.checkSignatureField(widget);
      }
      if (this.addedWidgets.has(num)) throw new ContentChanged('ANNOTATION_REPEATED');
      this.addedWidgets.add(num);
      this.addBox(pageNum, widget);
    }
  }

  /** A signature field that was there, empty, when the older signer signed. */
  private checkFilledField(num: number, older: PdfDict, newer: PdfDict): void {
    for (const key of changedKeys(older, newer)) {
      if (!SIGNED_FIELD_KEYS.has(key)) throw new ContentChanged(`SIGNATURE_FIELD_CHANGED:${key}`);
    }
    // A picture may only appear in the box together with the signature. A
    // field split from its widget holds /V on the parent.
    const parent = this.file.resolve(this.newer, newer.entries.get('Parent'));
    this.checkSignatureValue(newer.entries.has('V') || parent?.kind !== 'dict' ? newer : parent);

    if (!newer.entries.has('Rect')) return;
    // Usually one page, but a prepared file can list the field on several, and
    // the signature then shows on each of them.
    const pages = this.pagesWhere((value) => {
      const annots = this.file.resolve(this.older, value);
      return (
        annots?.kind === 'array' && annots.items.some((a) => a.kind === 'ref' && a.num === num)
      );
    });
    for (const page of pages) this.addBox(page, newer);
  }

  /** The pages (object numbers) whose /Annots entry matches, in the older revision. */
  private pagesWhere(matches: (annots: PdfValue | undefined) => boolean): number[] {
    return [...this.model.pages.keys()].filter((page) =>
      matches(dictGet(this.file.object(this.older, page)?.value, 'Annots'))
    );
  }

  /** An added object must be new: re-listing an existing one could, say, move
   * an annotation from one page to another. */
  private newObject(num: number, reason: string): PdfDict {
    if (this.file.object(this.older, num)) throw new ContentChanged(reason);
    const value = this.file.object(this.newer, num)?.value;
    if (value?.kind !== 'dict') throw new ContentChanged(reason);
    return value;
  }

  private checkSignatureField(field: PdfDict): void {
    if (nameOf(field.entries.get('FT')) !== 'Sig')
      throw new ContentChanged('NOT_A_SIGNATURE_FIELD');
    this.checkWidgetKeys(field);
    this.checkSignatureValue(field);
  }

  private checkWidgetKeys(widget: PdfDict): void {
    if (widget.shadowed.length > 0) throw new PdfStructureError('REPEATED_DICT_KEY');
    for (const key of widget.entries.keys()) {
      if (!SIGNATURE_WIDGET_KEYS.has(key)) throw new ContentChanged(`SIGNATURE_FIELD_HAS:${key}`);
    }
  }

  /** /V must be the very signature that covers this update, not another one
   * and not something that merely looks like a signature. */
  private checkSignatureValue(field: PdfDict): void {
    const value = field.entries.get('V');
    const span = value?.kind === 'ref' ? this.file.object(this.newer, value.num)?.span : undefined;
    const { contentsStart } = this.signature;
    if (!span || contentsStart < span.start || contentsStart >= span.end) {
      throw new ContentChanged('SIGNATURE_FIELD_WITHOUT_ITS_SIGNATURE');
    }
  }

  private addBox(pageNum: number, widget: PdfDict): void {
    const flags = widget.entries.has('F') ? integerOf(widget.entries.get('F')) : 0;
    if (flags === null || (flags & ~ALLOWED_FLAGS) !== 0)
      throw new ContentChanged('SIGNATURE_BOX_FLAGS');
    const rect = this.rectangle(this.newer, widget.entries.get('Rect'));
    if (!rect) throw new ContentChanged('SIGNATURE_BOX_INVALID');
    const box = toPageRatios(rect, this.model.pages.get(pageNum)!);
    if (!box || (flags & FLAG_HIDDEN) !== 0) return;
    if (
      box.widthRatio > MAX_LATER_BOX_WIDTH_RATIO + RATIO_TOLERANCE ||
      box.heightRatio > MAX_LATER_BOX_HEIGHT_RATIO + RATIO_TOLERANCE
    ) {
      throw new ContentChanged('SIGNATURE_BOX_TOO_LARGE');
    }
    this.boxes.push(box);
  }

  private rectangle(
    revision: Revision,
    value: PdfValue | undefined
  ): [number, number, number, number] | null {
    const array = this.file.resolve(revision, value);
    if (array?.kind !== 'array' || array.items.length !== 4) return null;
    const n = array.items.map((item) => {
      const number = this.file.resolve(revision, item);
      return number?.kind === 'number' ? number.value : NaN;
    }) as [number, number, number, number];
    if (n.some((v) => !Number.isFinite(v))) return null;
    return [Math.min(n[0], n[2]), Math.min(n[1], n[3]), Math.max(n[0], n[2]), Math.max(n[1], n[3])];
  }

  private readOlderModel(): OlderModel {
    const { older, file } = this;
    const root = older.sections[0]!.trailer.entries.get('Root');
    const catalog = file.resolve(older, root);
    if (root?.kind !== 'ref' || catalog?.kind !== 'dict') throw new PdfStructureError('NO_CATALOG');
    const formRef = catalog.entries.get('AcroForm');
    const formValue = file.resolve(older, formRef);
    const model: OlderModel = {
      catalogNum: root.num,
      catalog,
      acroForm: formValue?.kind === 'dict' ? formValue : null,
      acroFormNum: formRef?.kind === 'ref' ? formRef.num : null,
      pages: this.knownPages ?? new Map(),
      emptySignatureFields: new Set(),
      hasOtherFields: false,
      fieldsArrayNum: null,
      offPage: new Set(),
    };
    if (!this.knownPages) this.readPages(model);
    this.readFields(model);

    // Only an object used in exactly one place: a prepared file could use the
    // same one as page content, where a change would show.
    const usedOnce = (value: PdfValue | undefined): number | null =>
      value?.kind === 'ref' && this.refs.counts.get(value.num) === 1 ? value.num : null;
    model.fieldsArrayNum = usedOnce(model.acroForm?.entries.get('Fields'));
    const metadata = usedOnce(catalog.entries.get('Metadata'));
    if (metadata !== null) model.offPage.add(metadata);
    const dss = usedOnce(catalog.entries.get('DSS'));
    if (dss !== null) model.offPage.add(dss);
    const dssDict = file.resolve(older, catalog.entries.get('DSS'));
    if (dssDict?.kind === 'dict') {
      for (const value of dssDict.entries.values()) {
        const num = usedOnce(value);
        if (num !== null) model.offPage.add(num);
      }
    }
    this.checkRoles(model);
    return model;
  }

  /** The allow-list judges the catalog, the form, empty signature fields and
   * off-page data by their role. A prepared file could also draw one of them
   * (say, as a page's /XObject list), and then a harmless-looking key shows. */
  private checkRoles(model: OlderModel): void {
    const roles = new Set([model.catalogNum, ...model.offPage, ...model.emptySignatureFields]);
    for (const num of [model.acroFormNum, model.fieldsArrayNum]) if (num !== null) roles.add(num);
    const { from } = this.refs;
    const reached = new Set<number>();
    for (const { drawn } of from.values()) for (const num of drawn) reached.add(num);
    // A set visits what is added to it while it is being walked.
    for (const num of reached) {
      if (roles.has(num)) throw new PdfStructureError('STRUCTURE_USED_AS_CONTENT');
      for (const target of from.get(num)?.all ?? []) reached.add(target);
    }
  }

  private readPages(model: OlderModel): void {
    const { older, file } = this;
    type Inherited = Partial<Record<'MediaBox' | 'CropBox' | 'Rotate', PdfValue | undefined>>;
    const stack: { ref: PdfValue; inherited: Inherited }[] = [];
    const visited = new Set<number>();
    const rootNode = model.catalog.entries.get('Pages');
    if (rootNode) stack.push({ ref: rootNode, inherited: {} });
    while (stack.length > 0) {
      const { ref, inherited } = stack.pop()!;
      if (ref.kind !== 'ref' || visited.has(ref.num))
        throw new PdfStructureError('INVALID_PAGE_TREE');
      visited.add(ref.num);
      if (visited.size > MAX_PAGES) throw new PdfStructureError('TOO_MANY_PAGES');
      const node = file.object(older, ref.num)?.value;
      if (node?.kind !== 'dict') throw new PdfStructureError('INVALID_PAGE_TREE');
      const own: Inherited = {
        MediaBox: node.entries.get('MediaBox') ?? inherited.MediaBox,
        CropBox: node.entries.get('CropBox') ?? inherited.CropBox,
        Rotate: node.entries.get('Rotate') ?? inherited.Rotate,
      };
      const kids = file.resolve(older, node.entries.get('Kids'));
      if (kids?.kind === 'array') {
        for (const kid of [...kids.items].reverse()) stack.push({ ref: kid, inherited: own });
        continue;
      }
      // Letter size is what viewers fall back to.
      const media = this.rectangle(older, own.MediaBox) ?? [0, 0, 612, 792];
      const crop = this.rectangle(older, own.CropBox) ?? media;
      const degrees = file.resolve(older, own.Rotate);
      model.pages.set(ref.num, {
        number: model.pages.size + 1,
        // Only the part inside the media box is shown, whatever /CropBox claims.
        box: [
          Math.max(media[0], crop[0]),
          Math.max(media[1], crop[1]),
          Math.min(media[2], crop[2]),
          Math.min(media[3], crop[3]),
        ],
        rotate: degrees?.kind === 'number' ? ((degrees.value % 360) + 360) % 360 : 0,
      });
    }
  }

  private readFields(model: OlderModel): void {
    const { older, file } = this;
    const fields = file.resolve(older, model.acroForm?.entries.get('Fields'));
    if (fields?.kind !== 'array') return;
    const stack = fields.items.map((ref) => ({
      ref,
      type: undefined as string | undefined,
      signed: false,
    }));
    const visited = new Set<number>();
    while (stack.length > 0) {
      const { ref, type: inheritedType, signed: inheritedSigned } = stack.pop()!;
      if (ref.kind !== 'ref' || visited.has(ref.num))
        throw new PdfStructureError('INVALID_FIELD_TREE');
      visited.add(ref.num);
      const field = file.object(older, ref.num)?.value;
      if (field?.kind !== 'dict') continue;
      const type = nameOf(field.entries.get('FT')) ?? inheritedType;
      const signed = inheritedSigned || field.entries.has('V');
      const kids = file.resolve(older, field.entries.get('Kids'));
      if (kids?.kind === 'array') {
        for (const kid of kids.items) stack.push({ ref: kid, type, signed });
      } else if (type !== 'Sig') {
        model.hasOtherFields = true;
      }
      if (type === 'Sig' && !signed) model.emptySignatureFields.add(ref.num);
    }
  }
}

function sameGeneration(before: XrefEntry | undefined, after: XrefEntry): boolean {
  const generation = (entry: XrefEntry | undefined) => (entry?.kind === 'offset' ? entry.gen : 0);
  return generation(before) === generation(after);
}

function sameObject(older: PdfObject, newer: PdfObject): boolean {
  if (!older.stream && !newer.stream) return sameValue(older.value, newer.value);
  if (!older.stream || !newer.stream || !older.stream.equals(newer.stream)) return false;
  if (older.value.kind !== 'dict' || newer.value.kind !== 'dict') return false;
  // /Length may move between a direct number and a reference.
  return changedKeys(older.value, newer.value).every((key) => key === 'Length');
}

/** References added to a list whose existing items all stay, in order. */
function addedRefs(older: PdfValue | null, newer: PdfValue | null, reason: string): number[] {
  const before = older?.kind === 'array' ? older.items : [];
  if ((older && older.kind !== 'array') || newer?.kind !== 'array')
    throw new ContentChanged(reason);
  const added: number[] = [];
  let kept = 0;
  for (const item of newer.items) {
    if (kept < before.length && sameValue(before[kept]!, item)) kept += 1;
    else if (item.kind === 'ref') added.push(item.num);
    else throw new ContentChanged(reason);
  }
  if (kept !== before.length) throw new ContentChanged(reason);
  return added;
}

/** The part of `rect` on the page, as fractions of the page as displayed
 * (origin top left, after /Rotate); null when none of it is on the page. */
function toPageRatios(
  rect: [number, number, number, number],
  page: PageInfo
): SignatureFieldProps | null {
  const [left, bottom, right, top] = page.box;
  const width = right - left;
  const height = top - bottom;
  if (width <= 0 || height <= 0) throw new PdfStructureError('INVALID_PAGE_BOX');
  const x0 = (Math.max(rect[0], left) - left) / width;
  const x1 = (Math.min(rect[2], right) - left) / width;
  const y0 = (Math.max(rect[1], bottom) - bottom) / height;
  const y1 = (Math.min(rect[3], top) - bottom) / height;
  if (x1 <= x0 || y1 <= y0) return null;
  const w = x1 - x0;
  const h = y1 - y0;
  switch (page.rotate) {
    case 0:
      return { page: page.number, xRatio: x0, yRatio: 1 - y1, widthRatio: w, heightRatio: h };
    case 90:
      return { page: page.number, xRatio: y0, yRatio: x0, widthRatio: h, heightRatio: w };
    case 180:
      return { page: page.number, xRatio: 1 - x1, yRatio: y0, widthRatio: w, heightRatio: h };
    case 270:
      return { page: page.number, xRatio: 1 - y1, yRatio: 1 - x1, widthRatio: h, heightRatio: w };
    default:
      throw new PdfStructureError('INVALID_PAGE_ROTATION');
  }
}
