import { describe, expect, it } from 'vitest';
import { expectStandardXrefTable, scanObjectHeaders, scanTrailerKeywords } from './physicalScan';

const bytes = (text: string) => Buffer.from(text, 'latin1');
const headers = (text: string) =>
  scanObjectHeaders(bytes(text), 0, text.length).map(({ num, gen, start }) => [num, gen, start]);

describe('scanObjectHeaders', () => {
  it('finds headers wherever they stand', () => {
    expect(headers('1 0 obj\n<< >>\nendobj\n(x 12 3 obj) %7 0 obj\n')).toEqual([
      [1, 0, 0],
      [12, 3, 24],
      [7, 0, 35],
    ]);
  });

  it.each([
    ['a NUL', '4 0\0obj'],
    ['a form feed', '4 0\fobj'],
    ['line breaks', '4\r\n0\nobj'],
    ['nothing before obj', '4 0obj'],
  ])('takes %s as the space in a header', (_, text) => {
    expect(headers(text)).toEqual([[4, 0, 0]]);
  });

  it('skips what no reader takes for a header', () => {
    expect(headers('endobj 4 0 endobj /Subobj 0obj 5 obj x obj 4 0 objx')).toEqual([[4, 0, 43]]);
  });

  it('only reports headers that start inside the range', () => {
    const text = '1 0 obj 2 0 obj 3 0 obj';
    const found = scanObjectHeaders(bytes(text), 8, 16).map(({ num }) => num);
    expect(found).toEqual([2]);
  });

  it.each([
    ['between the numbers and obj', '4 0 %x\nobj'],
    ['between the two numbers', '4 %x\n0 obj'],
    ['with other numbers in it', '4 0 %x 5 0\nobj'],
  ])('refuses a comment %s', (_, text) => {
    expect(() => headers(text)).toThrow('AMBIGUOUS_OBJECT_HEADER');
  });

  it('accepts a comment on the line before a header', () => {
    expect(headers('%PDF-1.7\n%\xe2\xe3\xcf\xd3\n1 0 obj')).toEqual([[1, 0, 15]]);
  });

  it('stays fast on many lines that could each start a header', () => {
    const text = `${'1 '.repeat(200_000)}\n${'%'.repeat(200_000)}\n${'obj\n'.repeat(100_000)}`;
    const started = Date.now();
    expect(() => headers(text)).toThrow('AMBIGUOUS_OBJECT_HEADER');
    expect(headers(text.replaceAll('%', 'x'))).toEqual([]);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe('scanTrailerKeywords', () => {
  it('finds each trailer keyword that a dictionary follows', () => {
    const text = 'trailer\n<< >> (movie trailer) trailer\0<</Root 1 0 R>> trailers';
    expect(scanTrailerKeywords(bytes(text), 0, text.length)).toEqual([0, 30]);
  });
});

describe('expectStandardXrefTable', () => {
  const end = (table: string) => expectStandardXrefTable(bytes(table), 0, table.length);
  const entry = '0000000123 00000 n \n';

  it.each([
    ['one subsection', `xref\n5 2\n${entry}${entry}trailer`],
    ['several subsections', `xref\n0 1\n0000000000 65535 f \n5 1\n${entry}trailer`],
    ['CR LF line ends', `xref\r\n5 1\r\n0000000123 00000 n\r\ntrailer`],
    ['blank lines before the trailer', `xref\n5 1\n${entry}\n\ntrailer`],
  ])('accepts %s', (_, table) => {
    expect(end(table)).toBe(table.length - 'trailer'.length);
  });

  it.each([
    ['an entry of 19 bytes', `xref\n5 1\n0000000123 00000 n\ntrailer`],
    ['an entry of 21 bytes', `xref\n5 1\n0000000123 00000 n  \ntrailer`],
    [
      'a comment as the 20th byte',
      `xref\n5 1\n0000000123 00000 n %4 1 0000000456 00000 n  \ntrailer`,
    ],
    ['fewer entries than announced', `xref\n5 2\n${entry}trailer`],
    ['more entries than announced', `xref\n5 1\n${entry}${entry}trailer`],
    ['an offset without leading zeros', `xref\n5 1\n123 0 n \ntrailer`],
    ['text after xref', `xref %x\n5 1\n${entry}trailer`],
    ['everything on one line', `xref 5 1 0000000123 00000 n trailer`],
    ['a blank line inside the table', `xref\n5 1\n\n${entry}trailer`],
    ['no subsection', `xref\ntrailer`],
    ['no trailer', `xref\n5 1\n${entry}`],
  ])('refuses %s', (_, table) => {
    expect(() => end(table)).toThrow('NON_STANDARD_XREF_TABLE');
  });
});
