/**
 * Minimal, read-only parser for PDF objects (ISO 32000-1 §7.2-7.3), used to
 * compare two revisions of a signed file. It is stricter than a viewer on
 * purpose: whatever it cannot read without guessing throws
 * `PdfStructureError`, and the caller then refuses to vouch for the file.
 */

/** The file's structure can't be read reliably. `message` is a short code for
 * the server log, never shown to the user. */
export class PdfStructureError extends Error {
  constructor(code: string) {
    super(code);
    this.name = 'PdfStructureError';
  }
}

export interface PdfDict {
  kind: 'dict';
  entries: Map<string, PdfValue>;
  /** Values hidden by a repeated key. Viewers disagree on which one wins, so
   * a dictionary that has any can't be compared, only scanned for references. */
  shadowed: PdfValue[];
}

export interface PdfRef {
  kind: 'ref';
  num: number;
  gen: number;
}

export type PdfValue =
  | { kind: 'null' }
  | { kind: 'bool'; value: boolean }
  | { kind: 'number'; value: number; raw: string }
  | { kind: 'name'; value: string }
  /** Decoded bytes, one character per byte. */
  | { kind: 'string'; value: string }
  | { kind: 'array'; items: PdfValue[] }
  | PdfDict
  | PdfRef;

export const PDF_NULL: PdfValue = { kind: 'null' };

const MAX_DEPTH = 100;
const LF = 0x0a;
const CR = 0x0d;

const isWhitespace = (byte: number): boolean =>
  byte === 0x20 || byte === LF || byte === CR || byte === 0x09 || byte === 0x0c || byte === 0x00;

/** `( ) < > [ ] { } / %` */
const DELIMITERS = new Set([0x28, 0x29, 0x3c, 0x3e, 0x5b, 0x5d, 0x7b, 0x7d, 0x2f, 0x25]);

const isRegular = (byte: number): boolean => !isWhitespace(byte) && !DELIMITERS.has(byte);

const NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)$/;
/** Broken numbers real writers emit (`--5`, `0.00-3`): kept as raw text. */
const NUMBER_LIKE = /^[+\-.\d][+\-.\deE]*$/;
const UNSIGNED_INTEGER = /^\d{1,10}$/;

const STRING_ESCAPES: Record<string, string> = {
  n: '\n',
  r: '\r',
  t: '\t',
  b: '\b',
  f: '\f',
};

/** Reads objects out of `bytes[pos, end)`. */
export class PdfReader {
  constructor(
    readonly bytes: Buffer,
    public pos = 0,
    readonly end = bytes.length
  ) {}

  /** Skips whitespace and comments. `onComment` gets each comment's text. */
  skipSpace(onComment?: (text: string) => void): void {
    while (this.pos < this.end) {
      const byte = this.bytes[this.pos]!;
      if (isWhitespace(byte)) {
        this.pos += 1;
      } else if (byte === 0x25) {
        const start = this.pos;
        while (this.pos < this.end && this.bytes[this.pos] !== LF && this.bytes[this.pos] !== CR) {
          this.pos += 1;
        }
        onComment?.(this.bytes.toString('latin1', start, this.pos));
      } else {
        return;
      }
    }
  }

  /** The next run of regular characters, without consuming it. */
  peekWord(): string {
    let stop = this.pos;
    while (stop < this.end && isRegular(this.bytes[stop]!)) stop += 1;
    return this.bytes.toString('latin1', this.pos, stop);
  }

  /** Consumes `word` if it is next (after whitespace). */
  takeWord(word: string): boolean {
    this.skipSpace();
    if (this.peekWord() !== word) return false;
    this.pos += word.length;
    return true;
  }

  expectWord(word: string): void {
    if (!this.takeWord(word)) throw new PdfStructureError(`EXPECTED_${word.toUpperCase()}`);
  }

  /** Consumes a non-negative integer, or returns null and stays put. */
  takeInteger(): number | null {
    this.skipSpace();
    const word = this.peekWord();
    if (!UNSIGNED_INTEGER.test(word)) return null;
    this.pos += word.length;
    return Number(word);
  }

  expectInteger(): number {
    const value = this.takeInteger();
    if (value === null) throw new PdfStructureError('EXPECTED_INTEGER');
    return value;
  }

  /** Consumes `N G obj`, or returns null and stays put. */
  takeObjectHeader(): { num: number; gen: number } | null {
    const start = this.pos;
    const num = this.takeInteger();
    const gen = num === null ? null : this.takeInteger();
    if (num !== null && gen !== null) {
      this.skipSpace();
      // `obj` may touch what follows it (`obj<<`), which peekWord stops at.
      if (this.peekWord() === 'obj') {
        this.pos += 3;
        return { num, gen };
      }
    }
    this.pos = start;
    return null;
  }

  readValue(depth = 0): PdfValue {
    if (depth > MAX_DEPTH) throw new PdfStructureError('NESTED_TOO_DEEP');
    this.skipSpace();
    if (this.pos >= this.end) throw new PdfStructureError('UNEXPECTED_END');
    const byte = this.bytes[this.pos]!;
    if (byte === 0x2f) return { kind: 'name', value: this.readName() };
    if (byte === 0x28) return { kind: 'string', value: this.readLiteralString() };
    if (byte === 0x5b) return this.readArray(depth);
    if (byte === 0x3c) {
      return this.bytes[this.pos + 1] === 0x3c
        ? this.readDict(depth)
        : { kind: 'string', value: this.readHexString() };
    }
    const word = this.peekWord();
    if (UNSIGNED_INTEGER.test(word)) {
      const ref = this.takeReference();
      if (ref) return ref;
    }
    this.pos += word.length;
    if (word === 'true' || word === 'false') return { kind: 'bool', value: word === 'true' };
    if (word === 'null') return PDF_NULL;
    if (NUMBER.test(word)) return { kind: 'number', value: Number(word), raw: word };
    if (NUMBER_LIKE.test(word)) return { kind: 'number', value: NaN, raw: word };
    throw new PdfStructureError('UNEXPECTED_TOKEN');
  }

  private takeReference(): PdfRef | null {
    const start = this.pos;
    const num = this.takeInteger();
    const gen = num === null ? null : this.takeInteger();
    if (num !== null && gen !== null && this.takeWord('R')) return { kind: 'ref', num, gen };
    this.pos = start;
    return null;
  }

  /** `#xx` escapes are decoded: `/An#6eots` and `/Annots` are the same key. */
  private readName(): string {
    this.pos += 1;
    const word = this.peekWord();
    this.pos += word.length;
    return word.replace(/#([0-9A-Fa-f]{2})/g, (_, hex: string) =>
      String.fromCharCode(Number.parseInt(hex, 16))
    );
  }

  private readLiteralString(): string {
    this.pos += 1;
    let text = '';
    let nesting = 1;
    while (this.pos < this.end) {
      const char = String.fromCharCode(this.bytes[this.pos]!);
      this.pos += 1;
      if (char === '(') {
        nesting += 1;
      } else if (char === ')') {
        nesting -= 1;
        if (nesting === 0) return text;
      } else if (char === '\\') {
        text += this.readStringEscape();
        continue;
      }
      text += char;
    }
    throw new PdfStructureError('UNTERMINATED_STRING');
  }

  private readStringEscape(): string {
    const octal = /^[0-7]{1,3}/.exec(this.bytes.toString('latin1', this.pos, this.pos + 3));
    if (octal) {
      this.pos += octal[0].length;
      return String.fromCharCode(Number.parseInt(octal[0], 8) & 0xff);
    }
    const char = String.fromCharCode(this.bytes[this.pos] ?? 0);
    this.pos += 1;
    // A backslash at the end of a line continues the string.
    if (char === '\r') {
      if (this.bytes[this.pos] === LF) this.pos += 1;
      return '';
    }
    if (char === '\n') return '';
    return STRING_ESCAPES[char] ?? char;
  }

  private readHexString(): string {
    const close = this.bytes.indexOf(0x3e, this.pos);
    if (close === -1 || close >= this.end) throw new PdfStructureError('UNTERMINATED_STRING');
    const hex = this.bytes.toString('latin1', this.pos + 1, close).replace(/[\s\0]/g, '');
    if (!/^[0-9A-Fa-f]*$/.test(hex)) throw new PdfStructureError('INVALID_HEX_STRING');
    this.pos = close + 1;
    return Buffer.from(hex.length % 2 ? `${hex}0` : hex, 'hex').toString('latin1');
  }

  private readArray(depth: number): PdfValue {
    this.pos += 1;
    const items: PdfValue[] = [];
    for (;;) {
      this.skipSpace();
      if (this.pos >= this.end) throw new PdfStructureError('UNTERMINATED_ARRAY');
      if (this.bytes[this.pos] === 0x5d) {
        this.pos += 1;
        return { kind: 'array', items };
      }
      items.push(this.readValue(depth + 1));
    }
  }

  private readDict(depth: number): PdfDict {
    this.pos += 2;
    const dict: PdfDict = { kind: 'dict', entries: new Map(), shadowed: [] };
    for (;;) {
      this.skipSpace();
      if (this.pos >= this.end) throw new PdfStructureError('UNTERMINATED_DICT');
      const byte = this.bytes[this.pos]!;
      if (byte === 0x3e && this.bytes[this.pos + 1] === 0x3e) {
        this.pos += 2;
        return dict;
      }
      if (byte !== 0x2f) throw new PdfStructureError('EXPECTED_DICT_KEY');
      const key = this.readName();
      const value = this.readValue(depth + 1);
      if (dict.entries.has(key)) dict.shadowed.push(value);
      else dict.entries.set(key, value);
    }
  }

  /** After a dictionary: consumes the `stream` keyword and its line break,
   * leaving `pos` on the first data byte. */
  takeStreamKeyword(): boolean {
    this.skipSpace();
    if (this.bytes.toString('latin1', this.pos, this.pos + 6) !== 'stream') return false;
    this.pos += 6;
    if (this.bytes[this.pos] === CR && this.bytes[this.pos + 1] === LF) this.pos += 2;
    else if (this.bytes[this.pos] === LF) this.pos += 1;
    else throw new PdfStructureError('INVALID_STREAM_START');
    return true;
  }
}

/** Calls `visit` for every reference inside `value`, repeated keys included. */
export function forEachRef(value: PdfValue, visit: (ref: PdfRef) => void): void {
  if (value.kind === 'ref') {
    visit(value);
  } else if (value.kind === 'array') {
    for (const item of value.items) forEachRef(item, visit);
  } else if (value.kind === 'dict') {
    for (const item of value.entries.values()) forEachRef(item, visit);
    for (const item of value.shadowed) forEachRef(item, visit);
  }
}

/** Same value, whatever the notation (key order, `#xx` names, hex strings).
 * References are equal when they name the same object. */
export function sameValue(left: PdfValue, right: PdfValue): boolean {
  switch (left.kind) {
    case 'null':
      return right.kind === 'null';
    case 'number':
      if (right.kind !== 'number') return false;
      return left.value === right.value || left.raw === right.raw;
    case 'bool':
    case 'name':
    case 'string':
      return right.kind === left.kind && right.value === left.value;
    case 'ref':
      return right.kind === 'ref' && right.num === left.num && right.gen === left.gen;
    case 'array':
      return (
        right.kind === 'array' &&
        right.items.length === left.items.length &&
        left.items.every((item, i) => sameValue(item, right.items[i]!))
      );
    case 'dict':
      return right.kind === 'dict' && changedKeys(left, right).length === 0;
  }
}

/** Keys added, removed or given another value between two dictionaries. */
export function changedKeys(older: PdfDict, newer: PdfDict): string[] {
  if (older.shadowed.length > 0 || newer.shadowed.length > 0) {
    throw new PdfStructureError('REPEATED_DICT_KEY');
  }
  const keys = new Set([...older.entries.keys(), ...newer.entries.keys()]);
  return [...keys].filter((key) => {
    const before = older.entries.get(key);
    const after = newer.entries.get(key);
    return !before || !after || !sameValue(before, after);
  });
}
