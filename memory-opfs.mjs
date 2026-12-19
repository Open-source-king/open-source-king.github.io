// In-memory stand-in for OPFS + IndexedDB, shared by the storage/validator tests.
import { webcrypto } from 'node:crypto';
import { BrowserStore } from './browser-store.js';

class MemoryFileHandle {
  constructor(name, parent) { this.name = name; this.parent = parent; this.bytes = new Uint8Array(); this.kind = 'file'; }
  async getFile() {
    const file = new Blob([this.bytes.slice()]);
    file.lastModified = 1;
    return file;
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

export function setupMemoryStore() {
  const root = new MemoryDirectoryHandle();
  const scope = { navigator: { storage: { getDirectory: async () => root } }, crypto: webcrypto, indexedDB: new MemoryIndexedDB() };
  const store = new BrowserStore(scope);
  return { root, scope, store };
}
