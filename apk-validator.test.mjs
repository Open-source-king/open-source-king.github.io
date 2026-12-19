import test from 'node:test';
import assert from 'node:assert/strict';
import { deflateRawSync } from 'node:zlib';
import { setupMemoryStore } from './memory-opfs.mjs';
import { BUILD_ROOT, copyOpfsTreeToEmscripten, copyEmscriptenTreeToOpfs } from './browser-store.js';
import { crc32Update, openZip, parseBinaryManifest, validateStoredBuild } from './apk-validator.js';

// ---- tiny ZIP writer -------------------------------------------------------
function zip(files, { prefix = new Uint8Array(), signingBlock = false } = {}) {
  const parts = [prefix]; let offset = prefix.length; const central = [];
  const u16 = n => Uint8Array.of(n & 255, n >> 8 & 255), u32 = n => Uint8Array.of(n & 255, n >> 8 & 255, n >> 16 & 255, n >>> 24);
  const cat = list => { const out = new Uint8Array(list.reduce((s, a) => s + a.length, 0)); let o = 0; for (const a of list) { out.set(a, o); o += a.length; } return out; };
  for (const { name, data, store = false, crc } of files) {
    const nameBytes = new TextEncoder().encode(name);
    const raw = data instanceof Uint8Array ? data : new TextEncoder().encode(data);
    const body = store ? raw : deflateRawSync(raw);
    const c = crc ?? crc32Update(0, raw);
    const local = cat([u32(0x04034b50), u16(20), u16(0), u16(store ? 0 : 8), u16(0), u16(0), u32(c), u32(body.length), u32(raw.length), u16(nameBytes.length), u16(0), nameBytes, body]);
    central.push(cat([u32(0x02014b50), u16(20), u16(20), u16(0), u16(store ? 0 : 8), u16(0), u16(0), u32(c), u32(body.length), u32(raw.length), u16(nameBytes.length), u16(0), u16(0), u16(0), u16(0), u32(0), u32(offset), nameBytes]));
    parts.push(local); offset += local.length;
  }
  if (signingBlock) { const block = new Uint8Array(32); block.set(new TextEncoder().encode('APK Sig Block 42'), 16); parts.push(block); offset += 32; }
  const cd = cat(central);
  parts.push(cd, cat([u32(0x06054b50), u16(0), u16(0), u16(files.length), u16(files.length), u32(cd.length), u32(offset), u16(0)]));
  return cat(parts);
}

// ---- tiny binary AndroidManifest writer (UTF-16 string pool) --------------
function manifest({ pkg = 'com.roblox.client', versionName = '2.749.1427', versionCode = 1427, split = null }) {
  const strings = ['manifest', 'package', 'versionCode', 'versionName', 'split', pkg, versionName, ...(split ? [split] : [])];
  const u16 = n => [n & 255, n >> 8 & 255], u32 = n => [n & 255, n >> 8 & 255, n >> 16 & 255, n >>> 24 & 255];
  const pool = []; const offsets = [];
  for (const s of strings) { offsets.push(pool.length); pool.push(...u16(s.length)); for (const ch of s) pool.push(...u16(ch.charCodeAt(0))); pool.push(0, 0); }
  while (pool.length % 4) pool.push(0);
  const poolChunk = [...u16(1), ...u16(28), ...u32(28 + offsets.length * 4 + pool.length), ...u32(strings.length), ...u32(0), ...u32(0), ...u32(28 + offsets.length * 4), ...u32(0), ...offsets.flatMap(u32), ...pool];
  const attr = (nameIdx, rawIdx, type, data) => [...u32(0xffffffff), ...u32(nameIdx), ...u32(rawIdx), ...u16(8), 0, type, ...u32(data)];
  const attrs = [...attr(1, 5, 3, 5), ...attr(2, 0xffffffff, 0x10, versionCode), ...attr(3, 6, 3, 6), ...(split ? attr(4, 7, 3, 7) : [])];
  const count = split ? 4 : 3;
  // element header is 16 bytes, then ns,name (8), attrStart/size/count/idx (12) => attrs at +36
  const fixed = [...u16(0x0102), ...u16(16), ...u32(36 + attrs.length), ...u32(1), ...u32(0xffffffff), ...u32(0xffffffff), ...u32(0), ...u16(20), ...u16(20), ...u16(count), ...u16(0), ...u16(0), ...u16(0), ...attrs];
  const body = [...poolChunk, ...fixed];
  return Uint8Array.from([...u16(3), ...u16(8), ...u32(8 + body.length), ...body]);
}
const FAKE_SO = new Uint8Array(5000).map((_, i) => i * 7 % 251);

async function seed(store, sha, name, bytes) {
  const ext = name.endsWith('xapk') ? 'xapk' : 'apk';
  const dir = `${BUILD_ROOT}/.incoming/${sha}`;
  await store.writeBytes(`${dir}/original.${ext}`, bytes);
  await store.writeJson(`${dir}/metadata.json`, { schema: 1, sha256: sha, original_name: name, status: 'pending-validation', launchable: false });
  return dir;
}
const SHA = 'a'.repeat(64);

test('manifest parser reads package/version', () => {
  const info = parseBinaryManifest(manifest({ split: 'config.x86_64' }));
  assert.deepEqual(info, { package: 'com.roblox.client', versionCode: 1427, versionName: '2.749.1427', split: 'config.x86_64' });
});

test('universal APK is validated and x86-64 libs are extracted', async () => {
  const { store } = setupMemoryStore();
  const apk = zip([
    { name: 'AndroidManifest.xml', data: manifest({}) },
    { name: 'lib/arm64-v8a/libroblox.so', data: 'arm' },
    { name: 'lib/x86_64/libroblox.so', data: FAKE_SO },
    { name: 'lib/x86_64/libc++_shared.so', data: FAKE_SO.subarray(0, 100), store: true },
  ], { signingBlock: true });
  const dir = await seed(store, SHA, 'roblox.apk', apk);
  const steps = [];
  const meta = await validateStoredBuild(store, SHA, { onProgress: (s, f) => steps.push([s, f]) });
  assert.equal(meta.status, 'validated-x86_64');
  assert.equal(meta.launchable, true);
  assert.equal(meta.package, 'com.roblox.client');
  assert.equal(meta.apk_file, 'original.apk');
  assert.equal(meta.signature, 'present-unverified');
  assert.deepEqual(await store.readBytes(`${dir}/lib/x86_64/libroblox.so`), FAKE_SO);
  assert.equal((await store.readBytes(`${dir}/lib/x86_64/libc++_shared.so`)).length, 100);
  assert.equal((await store.list(`${dir}/lib/x86_64`)).length, 2, 'arm libs are not extracted');
  assert.equal((await store.readJson(`${dir}/metadata.json`)).status, 'validated-x86_64');
  assert.ok(steps.length > 0);
});

test('rejections: garbage, wrong package, no x86_64 lib, unsigned, corrupt CRC', async () => {
  const cases = [
    ['garbage.apk', new Uint8Array([1, 2, 3, 4]), /too small|Not a ZIP/],
    ['pkg.apk', zip([{ name: 'AndroidManifest.xml', data: manifest({ pkg: 'com.evil.app' }) }, { name: 'lib/x86_64/libroblox.so', data: FAKE_SO }], { signingBlock: true }), /expected com\.roblox\.client/],
    ['arm.apk', zip([{ name: 'AndroidManifest.xml', data: manifest({}) }, { name: 'lib/arm64-v8a/libroblox.so', data: FAKE_SO }], { signingBlock: true }), /no lib\/x86_64\/libroblox\.so/],
    ['unsigned.apk', zip([{ name: 'AndroidManifest.xml', data: manifest({}) }, { name: 'lib/x86_64/libroblox.so', data: FAKE_SO }]), /no APK signature/],
    ['crc.apk', zip([{ name: 'AndroidManifest.xml', data: manifest({}) }, { name: 'lib/x86_64/libroblox.so', data: FAKE_SO, crc: 123 }], { signingBlock: true }), /CRC-32/],
  ];
  for (const [name, bytes, pattern] of cases) {
    const { store } = setupMemoryStore();
    const dir = await seed(store, SHA, name, bytes);
    const meta = await validateStoredBuild(store, SHA);
    assert.equal(meta.status, 'rejected', name);
    assert.equal(meta.launchable, false, name);
    assert.match(meta.reason, pattern, name);
    await assert.rejects(() => store.list(`${dir}/lib`), { name: 'NotFoundError' }, `${name}: partial extraction is cleaned up`);
  }
});

test('XAPK: base APK kept, x86_64 split libs extracted, other splits dropped', async () => {
  const { store } = setupMemoryStore();
  const base = zip([{ name: 'AndroidManifest.xml', data: manifest({}) }], { signingBlock: true });
  const split = zip([{ name: 'AndroidManifest.xml', data: manifest({ split: 'config.x86_64' }) }, { name: 'lib/x86_64/libroblox.so', data: FAKE_SO }], { signingBlock: true });
  const dpi = zip([{ name: 'AndroidManifest.xml', data: manifest({ split: 'config.xxhdpi' }) }], { signingBlock: true });
  const xapk = zip([
    { name: 'manifest.json', data: '{}' },
    { name: 'com.roblox.client.apk', data: base, store: true },
    { name: 'config.x86_64.apk', data: split },
    { name: 'config.xxhdpi.apk', data: dpi },
  ]);
  const dir = await seed(store, SHA, 'roblox.xapk', xapk);
  const meta = await validateStoredBuild(store, SHA);
  assert.equal(meta.status, 'validated-x86_64', meta.reason);
  assert.equal(meta.apk_file, 'xapk/com.roblox.client.apk');
  assert.deepEqual((await store.list(`${dir}/xapk`)).map(e => e.name), ['com.roblox.client.apk']);
  assert.deepEqual(await store.readBytes(`${dir}/lib/x86_64/libroblox.so`), FAKE_SO);
});

test('zip reader rejects entries that lie about their size', async () => {
  const bad = zip([{ name: 'a.bin', data: new Uint8Array(100), store: true }]);
  // Inflate the declared uncompressed size in the central directory.
  const view = new DataView(bad.buffer);
  for (let i = 0; i < bad.length - 4; i++) if (view.getUint32(i, true) === 0x02014b50) view.setUint32(i + 24, 5, true);
  const z = await openZip(new Blob([bad]));
  const { openEntry } = await import('./apk-validator.js');
  const reader = (await openEntry(z, z.entries.get('a.bin'))).getReader();
  await assert.rejects(async () => { for (;;) { const r = await reader.read(); if (r.done) break; } }, /larger than its declared size/);
});

// ---- VFS copy helpers ------------------------------------------------------
class FakeFs {
  constructor() { this.files = new Map(); this.dirs = new Set(['/']); this.writes = []; }
  mkdirTree(p) { const parts = p.split('/').filter(Boolean); let cur = ''; for (const part of parts) { cur += `/${part}`; this.dirs.add(cur); } }
  open(path) { this.files.set(path, new Uint8Array()); return { path }; }
  write(stream, buf, off, len, pos) { const cur = this.files.get(stream.path); const next = new Uint8Array(Math.max(cur.length, pos + len)); next.set(cur); next.set(buf.subarray(off, off + len), pos); this.files.set(stream.path, next); this.writes.push(len); }
  close() {}
  stat(p) { if (this.dirs.has(p)) return { mode: 'dir' }; if (this.files.has(p)) return { mode: 'file', size: this.files.get(p).length }; throw new Error('ENOENT'); }
  isDir(mode) { return mode === 'dir'; }
  readdir(p) { const prefix = p.endsWith('/') ? p : `${p}/`; const names = new Set(['.', '..']); for (const f of [...this.files.keys(), ...this.dirs]) if (f.startsWith(prefix) && f !== p) names.add(f.slice(prefix.length).split('/')[0]); return [...names]; }
  readFile(p) { return this.files.get(p); }
  writeFile(p, b) { this.files.set(p, b); }
}

test('OPFS→VFS copy honours skip and streams file contents', async () => {
  const { store } = setupMemoryStore();
  await store.writeBytes('p/flags.json', new TextEncoder().encode('{}'));
  await store.writeBytes('p/session-cookie.enc', new Uint8Array([9]));
  await store.writeBytes('p/appData/blob', new Uint8Array(10).fill(3));
  const fs = new FakeFs();
  await copyOpfsTreeToEmscripten(store, fs, 'p', '/g', { skip: s => s === 'p/session-cookie.enc' });
  assert.deepEqual([...fs.files.keys()].sort(), ['/g/appData/blob', '/g/flags.json']);
  assert.equal(fs.files.get('/g/appData/blob').length, 10);
});

test('VFS→OPFS copy-back keeps the vault record and prunes guest deletions', async () => {
  const { store } = setupMemoryStore();
  await store.writeBytes('p/session-cookie.enc', new TextEncoder().encode('FRESH'));
  await store.writeBytes('p/old-file', new Uint8Array([1]));
  await store.writeBytes('p/dir/gone', new Uint8Array([1]));
  const fs = new FakeFs();
  fs.mkdirTree('/g'); fs.writeFile('/g/new', new Uint8Array([2])); fs.writeFile('/g/session-cookie.enc', new TextEncoder().encode('STALE'));
  await copyEmscriptenTreeToOpfs(store, fs, '/g', 'p', { skip: s => s === '/g/session-cookie.enc', prune: true });
  assert.equal(await store.readText('p/session-cookie.enc'), 'FRESH');
  assert.deepEqual((await store.list('p')).map(e => e.name).sort(), ['new', 'session-cookie.enc']);
});
