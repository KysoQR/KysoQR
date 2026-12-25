import { PdfStructureError } from './pdfObjects';

/**
 * Reads a PDF the way a viewer does once it stops trusting the
 * cross-reference table: by scanning the bytes for `N G obj`. Viewers fall
 * back to that whenever something in the file looks damaged, each for its own
 * reasons, and some read tables by column where others read them by word. So
 * a file is only safe to vouch for when a scan finds the same objects as the
 * table, and when the table an update adds has one possible reading.
 */

/** `N G obj`, wherever it stands: in a string, a stream or a comment too. */
export interface ObjectHeader {
  num: number;
  gen: number;
  /** Offset of the object number. */
  start: number;
  /** Offset just past `obj`. */
  end: number;
}

const LF = 0x0a;
const CR = 0x0d;
const PERCENT = 0x25;
const SPACE = 0x20;

const isSpace = (byte: number | undefined): boolean =>
  byte === SPACE || byte === LF || byte === CR || byte === 0x09 || byte === 0x0c || byte === 0x00;
const isDigit = (byte: number | undefined): boolean =>
  byte !== undefined && byte >= 0x30 && byte <= 0x39;
const isEol = (byte: number | undefined): boolean => byte === LF || byte === CR;

/** Where the object header at or after `offset` starts: tables often point
 * at the whitespace before it. */
export function skipSpaceForward(bytes: Buffer, offset: number): number {
  let at = offset;
  while (at < bytes.length && isSpace(bytes[at])) at += 1;
  return at;
}

/** Skips whitespace backwards from `pos`. Throws when that crosses the end of
 * a line holding a `%`: a reader that honours comments drops the rest of that
 * line and one that doesn't (inside a string, say) keeps it, so they would
 * disagree on what stands before `pos`. */
function skipSpaceBack(bytes: Buffer, pos: number): number {
  let at = pos;
  let crossedLine = false;
  while (at > 0 && isSpace(bytes[at - 1])) {
    at -= 1;
    if (isEol(bytes[at])) crossedLine = true;
  }
  if (crossedLine) {
    for (let i = at - 1; i >= 0 && !isEol(bytes[i]); i -= 1) {
      if (bytes[i] === PERCENT) throw new PdfStructureError('AMBIGUOUS_OBJECT_HEADER');
    }
  }
  return at;
}

function digitsBack(bytes: Buffer, pos: number, max: number): number {
  let at = pos;
  while (at > 0 && isDigit(bytes[at - 1])) at -= 1;
  if (pos - at > max) throw new PdfStructureError('AMBIGUOUS_OBJECT_HEADER');
  return at;
}

/**
 * Every `N G obj` that starts in `bytes[from, to)`, in file order. Looser
 * than the PDF grammar on purpose, so that it finds whatever any viewer's
 * recovery scan could: `obj` may touch the generation number, and nothing has
 * to separate the header from what stands before it.
 */
export function scanObjectHeaders(bytes: Buffer, from: number, to: number): ObjectHeader[] {
  const headers: ObjectHeader[] = [];
  for (
    let at = bytes.indexOf('obj', from, 'latin1');
    at !== -1 && at < to;
    at = bytes.indexOf('obj', at + 1, 'latin1')
  ) {
    const before = bytes[at - 1];
    if (!isSpace(before) && !isDigit(before)) continue; // `endobj`, `/Subobj`, ...
    const genEnd = skipSpaceBack(bytes, at);
    const genStart = digitsBack(bytes, genEnd, 5);
    if (genStart === genEnd) continue;
    const numEnd = skipSpaceBack(bytes, genStart);
    if (numEnd === genStart) continue;
    const numStart = digitsBack(bytes, numEnd, 10);
    if (numStart === numEnd || numStart < from) continue;
    headers.push({
      num: Number(bytes.toString('latin1', numStart, numEnd)),
      gen: Number(bytes.toString('latin1', genStart, genEnd)),
      start: numStart,
      end: at + 3,
    });
  }
  return headers;
}

/** Offsets in `bytes[from, to)` of each `trailer` keyword that a dictionary
 * follows, wherever it stands. A viewer that rebuilds the table takes the
 * document's root from the last one it finds. */
export function scanTrailerKeywords(bytes: Buffer, from: number, to: number): number[] {
  const found: number[] = [];
  for (
    let at = bytes.indexOf('trailer', from, 'latin1');
    at !== -1 && at < to;
    at = bytes.indexOf('trailer', at + 1, 'latin1')
  ) {
    let next = at + 7;
    while (next < to && isSpace(bytes[next])) next += 1;
    if (bytes[next] === 0x3c && bytes[next + 1] === 0x3c) found.push(at);
  }
  return found;
}

/** `\r\n`, `\n` or `\r` at `pos`: its length, or 0. */
function eolLength(bytes: Buffer, pos: number): number {
  if (bytes[pos] === CR) return bytes[pos + 1] === LF ? 2 : 1;
  return bytes[pos] === LF ? 1 : 0;
}

/**
 * Checks that the cross-reference table at `start` is written exactly as
 * ISO 32000-1 §7.5.4 says -- every entry 20 bytes long, nothing between the
 * lines -- and returns the offset of its `trailer` keyword. Only then do a viewer reading entries by
 * column and one reading them word by word see the same table.
 */
export function expectStandardXrefTable(bytes: Buffer, start: number, end: number): number {
  const fail = (): never => {
    throw new PdfStructureError('NON_STANDARD_XREF_TABLE');
  };
  const text = (from: number, to: number) => bytes.toString('latin1', from, Math.min(to, end));
  const line = (from: number, pattern: RegExp): number => {
    let stop = from;
    while (stop < end && !isEol(bytes[stop])) stop += 1;
    const eol = stop < end ? eolLength(bytes, stop) : 0;
    if (eol === 0 || stop - from > 32 || !pattern.test(text(from, stop))) fail();
    return stop + eol;
  };

  let pos = line(start, /^xref$/);
  let subsections = 0;
  for (;;) {
    // Blank lines before `trailer` are common and read the same either way.
    let next = pos;
    while (next < end && isEol(bytes[next])) next += 1;
    if (text(next, next + 7) === 'trailer') {
      pos = next;
      break;
    }
    const headerEnd = line(pos, /^\d{1,10} \d{1,10}$/);
    const count = Number(/ (\d+)$/.exec(text(pos, headerEnd).trimEnd())![1]);
    pos = headerEnd;
    if (pos + count * 20 > end) fail();
    for (let i = 0; i < count; i += 1, pos += 20) {
      if (!/^\d{10} \d{5} [nf](?: \r| \n|\r\n)$/.test(text(pos, pos + 20))) fail();
    }
    subsections += 1;
  }
  if (subsections === 0) fail();
  return pos;
}
