import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Sha256Stream } from './sha256-stream.js';

const expected = bytes => createHash('sha256').update(bytes).digest('hex');

test('incremental SHA-256 matches standard digest for empty and short vectors', () => {
  assert.equal(new Sha256Stream().digestHex(), expected(Buffer.alloc(0)));
  const bytes = Uint8Array.from([1, 2, 3, 4]);
  assert.equal(new Sha256Stream().update(bytes).digestHex(), '9f64a747e1b97f131fabb6b447296c9b6f0201e79fb3c5356e6c77e89b6a806a');
});

test('incremental SHA-256 matches one-shot digest across arbitrary chunk boundaries', () => {
  const bytes = Uint8Array.from({ length: 150003 }, (_, index) => (index * 31 + 7) & 0xff);
  const hash = new Sha256Stream();
  for (let offset = 0; offset < bytes.length;) {
    const size = Math.min((offset % 113) + 1, bytes.length - offset);
    hash.update(bytes.subarray(offset, offset + size));
    offset += size;
  }
  assert.equal(hash.digestHex(), expected(Buffer.from(bytes)));
  assert.throws(() => hash.update(new Uint8Array([1])), /already finalized/);
});
