import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { BrowserStore, BUILD_ROOT, PLUGIN_ROOT, PROFILE_ROOT, SHELL_CONFIG, validProfileName } from './browser-store.js';
import { SessionVault, normalizeRobloxCookie, cordialCookieStoreText } from './session-vault.js';

class MemoryFileHandle {
  constructor(name, parent) { this.name = name; this.parent = parent; this.bytes = new Uint8Array(); this.kind = 'file'; }
  async getFile() {
    const copy = this.bytes.slice();
    return { size: copy.byteLength, lastModified: 1, async arrayBuffer() { return copy.buffer.slice(copy.byteOffset, copy.byteOffset + copy.byteLength); } };
  }
  async createWritable() {
    const handle = this; let chunks = [];
    return {
      async write(value) {
        if (value instanceof Blob) chunks.push(new Uint8Array(await value.arrayBuffer()));
        else if (value instanceof Uint8Array) chunks.push(value.slice());
        else if (ArrayBuffer.isView(value)) chunks.push(new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice());
        else throw new TypeError('unsupported write type');
      },
      async close() { const size = chunks.reduce((sum, item) => sum + item.length, 0); const merged = new Uint8Array(size); let offset = 0; for (const item of chunks) { merged.set(item, offset); offset += item.length; } handle.bytes = merged; },
      async abort() { chunks = []; }
    };
  }
}
class MemoryDirectoryHandle {
  constructor(name = '') { this.name = name; this.kind = 'directory'; this.directories = new Map(); this.files = new Map(); }
  async getDirectoryHandle(name, options = {}) {
    if (this.files.has(name)) throw new DOMException('Type mismatch', 'TypeMismatchError');
    if (!this.directories.has(name)) { if (!options.create) throw new DOMException('Missing', 'NotFoundError'); this.directories.set(name, new MemoryDirectoryHandle(name)); }
    return this.directories.get(name);
  }
  async getFileHandle(name, options = {}) {
    if (this.directories.has(name)) throw new DOMException('Type mismatch', 'TypeMismatchError');
    if (!this.files.has(name)) { if (!options.create) throw new DOMException('Missing', 'NotFoundError'); this.files.set(name, new MemoryFileHandle(name, this)); }
    return this.files.get(name);
  }
  async removeEntry(name, { recursive = false } = {}) {
    if (this.files.delete(name)) return;
    if (this.directories.has(name)) { const child = this.directories.get(name); if (!recursive && (child.files.size || child.directories.size)) throw new DOMException('Not empty', 'InvalidModificationError'); this.directories.delete(name); return; }
    throw new DOMException('Missing', 'NotFoundError');
  }
  async *entries() {
    for (const [name, value] of this.directories) yield [name, value];
    for (const [name, value] of this.files) yield [name, value];
  }
}
class MemoryIndexedDB {
  constructor() { this.values = new Map(); }
  open() {
    const request = {};
    queueMicrotask(() => {
      const db = {
        objectStoreNames: { contains: name => name === 'vault' },
        createObjectStore() {},
        transaction: () => {
          const tx = {};
          tx.objectStore = () => ({
            get: key => { const req = {}; queueMicrotask(() => { req.result = this.values.get(key); req.onsuccess?.(); }); return req; },
            put: (value, key) => { this.values.set(key, value); queueMicrotask(() => tx.oncomplete?.()); },
            delete: key => { this.values.delete(key); queueMicrotask(() => tx.oncomplete?.()); }
          });
          return tx;
        }
      };
      request.result = db;
      request.onupgradeneeded?.();
      request.onsuccess?.();
    });
    return request;
  }
}

function setup() {
  const root = new MemoryDirectoryHandle();
  const scope = { navigator: { storage: { getDirectory: async () => root } }, crypto: webcrypto, indexedDB: new MemoryIndexedDB() };
  const store = new BrowserStore(scope);
  return { root, scope, store };
}

 test('profile names match Cordial profile validation', () => {
  assert.equal(validProfileName('default'), true);
  assert.equal(validProfileName('Alpha_2-test'), true);
  assert.equal(validProfileName('../outside'), false);
  assert.equal(validProfileName('with space'), false);
  assert.equal(validProfileName(''), false);
  assert.equal(validProfileName('x'.repeat(65)), false);
});

test('OPFS profile and shell config use XDG-compatible Cordial paths', async () => {
  const { store } = setup();
  await store.ensureProfile('default');
  await store.writeText(`${PROFILE_ROOT}/default/flags.json`, '{"FFlagExample":true}\n');
  await store.saveShellConfig({ profile: 'default', appearance: 'dark' });
  assert.equal(await store.readText(`${PROFILE_ROOT}/default/flags.json`), '{"FFlagExample":true}\n');
  assert.deepEqual(await store.readJson(SHELL_CONFIG, {}), { profile: 'default', appearance: 'dark' });
  assert.deepEqual(await store.listProfiles(), ['default']);
  assert.deepEqual(await store.readJson(`${PROFILE_ROOT}/default/plugin-enabled.json`, null), {}, 'absence of a wildcard false entry means plugins remain enabled by default');
  assert.deepEqual(await store.list(PLUGIN_ROOT), [], 'installed plugin files live in the shared XDG data directory');
  await store.writeText(`${PLUGIN_ROOT}/fps-flex/manifest.json`, '{}');
  assert.deepEqual(await store.list(PLUGIN_ROOT), [{ name: 'fps-flex', kind: 'directory' }]);
  assert.equal((await store.list(`${PROFILE_ROOT}/default`)).some(entry => entry.name === 'plugins'), false, 'plugin installation is not profile-local');
});

test('OPFS rejects traversal and absolute paths', async () => {
  const { store } = setup();
  await assert.rejects(() => store.writeText('../outside', 'x'), /Invalid OPFS relative path/);
  await assert.rejects(() => store.writeText('/etc/passwd', 'x'), /Invalid OPFS relative path/);
});

test('APK/XAPK import is content-addressed and remains explicitly pending validation', async () => {
  const { store } = setup();
  const file = new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'application/vnd.android.package-archive' });
  Object.defineProperty(file, 'name', { value: 'roblox.apk' });
  const metadata = await store.importBuild(file);
  assert.match(metadata.sha256, /^[0-9a-f]{64}$/);
  assert.equal(metadata.status, 'pending-validation');
  assert.equal(metadata.launchable, false);
  assert.equal((await store.readBytes(`${BUILD_ROOT}/.incoming/${metadata.sha256}/original.apk`)).length, 4);
  assert.equal((await store.readJson(`${BUILD_ROOT}/.incoming/${metadata.sha256}/metadata.json`)).original_name, 'roblox.apk');
});

test('session cookie import validates input and writes the native Cordial cookie-store shape', () => {
  assert.equal(normalizeRobloxCookie('.ROBLOSECURITY=abc%123'), 'abc%123');
  assert.throws(() => normalizeRobloxCookie('bad;cookie'), /valid cookie string/);
  assert.throws(() => normalizeRobloxCookie(''), /valid cookie string/);
  const text = cordialCookieStoreText('abc%123');
  assert.match(text, /^# cordial cookie store v1/m);
  assert.match(text, /roblox\.com\t\.ROBLOSECURITY=abc%123/);
  assert.match(text, /auth\.roblox\.com\t\.ROBLOSECURITY=abc%123/);
});

test('session vault encrypts cookie at rest and decrypts only through the vault', async () => {
  const { store, scope } = setup();
  await store.ensureProfile('account');
  const vault = new SessionVault({ store, scope });
  await vault.save('account', 'secure-cookie-value');
  const record = await store.readJson(`${PROFILE_ROOT}/account/session-cookie.enc`, null);
  assert.equal(record.type, 'cookie-value');
  assert.equal(JSON.stringify(record).includes('secure-cookie-value'), false);
  assert.equal(await vault.load('account'), 'secure-cookie-value');
  await vault.saveCookieStore('account', cordialCookieStoreText('replacement-cookie'));
  assert.match(await vault.loadCookieStore('account'), /replacement-cookie/);
  await vault.clear('account');
  assert.equal(await vault.loadCookieStore('account'), null);
});
