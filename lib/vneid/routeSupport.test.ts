import { describe, expect, it } from 'vitest';
import { MAX_JSON_BODY_BYTES, readJsonObject } from './routeSupport';

const post = (body: BodyInit, headers: Record<string, string> = {}) =>
  new Request('http://localhost/api/x', { method: 'POST', body, headers, duplex: 'half' } as RequestInit);

describe('readJsonObject', () => {
  it('reads a JSON object body', async () => {
    await expect(readJsonObject(post('{"a":1}'))).resolves.toEqual({ a: 1 });
  });

  it('null for malformed JSON or a non-object', async () => {
    await expect(readJsonObject(post('{oops'))).resolves.toBeNull();
    await expect(readJsonObject(post('[1,2]'))).resolves.toBeNull();
  });

  it('null for a body over the cap, by its declared length or by what is read', async () => {
    const big = `{"a":"${'x'.repeat(MAX_JSON_BODY_BYTES)}"}`;
    await expect(readJsonObject(post(big))).resolves.toBeNull();
    // Streamed without a usable Content-Length: still stopped at the cap.
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(big));
        controller.close();
      },
    });
    await expect(readJsonObject(post(stream))).resolves.toBeNull();
  });
});
