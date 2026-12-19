/* Per-profile .ROBLOSECURITY vault. AES-GCM data lives beside the profile in
 * OPFS; a non-extractable AES key is stored by IndexedDB in the same origin.
 * This is browser at-rest protection, not an OS keyring or XSS boundary.
 */
const DB_NAME = 'cordial-session-vault-v1';
const STORE_NAME = 'vault';
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function requestResult(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('IndexedDB request failed'));
  });
}

async function openDb(scope = globalThis) {
  if (!scope.indexedDB) throw new Error('IndexedDB is unavailable; session cookies cannot be persisted securely in this browser.');
  const request = scope.indexedDB.open(DB_NAME, 1);
  request.onupgradeneeded = () => {
    if (!request.result.objectStoreNames.contains(STORE_NAME)) request.result.createObjectStore(STORE_NAME);
  };
  return requestResult(request);
}

async function getValue(db, key) {
  const tx = db.transaction(STORE_NAME, 'readonly');
  return requestResult(tx.objectStore(STORE_NAME).get(key));
}
async function putValue(db, key, value) {
  const tx = db.transaction(STORE_NAME, 'readwrite');
  tx.objectStore(STORE_NAME).put(value, key);
  return new Promise((resolve, reject) => {
    tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); tx.onabort = () => reject(tx.error || new Error('Vault transaction aborted'));
  });
}
async function deleteValue(db, key) {
  const tx = db.transaction(STORE_NAME, 'readwrite'); tx.objectStore(STORE_NAME).delete(key);
  return new Promise((resolve, reject) => { tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); });
}

export function normalizeRobloxCookie(input) {
  let value = String(input ?? '').trim();
  if (value.startsWith('.ROBLOSECURITY=')) value = value.slice('.ROBLOSECURITY='.length);
  if (value.startsWith('ROBLOSECURITY=')) value = value.slice('ROBLOSECURITY='.length);
  // RFC 6265 cookie-octet; semicolon, quote, comma, slash-space and controls
  // cannot appear unescaped in a cookie value.
  if (!value || value.length > 4096 || !/^[\x21\x23-\x2B\x2D-\x3A\x3C-\x5B\x5D-\x7E]+$/.test(value)) {
    throw new TypeError('Enter the cookie value only (or .ROBLOSECURITY=value). The value must be a valid cookie string no longer than 4096 bytes.');
  }
  return value;
}

export class SessionVault {
  constructor({ scope = globalThis, store } = {}) { this.scope = scope; this.store = store; this.dbPromise = null; }
  async db() { if (!this.dbPromise) this.dbPromise = openDb(this.scope); return this.dbPromise; }

  async key() {
    const db = await this.db();
    let key = await getValue(db, 'aes-gcm-key');
    if (!key) {
      key = await this.scope.crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
      await putValue(db, 'aes-gcm-key', key);
    }
    return key;
  }

  async save(profile, rawCookie) {
    const value = normalizeRobloxCookie(rawCookie);
    const iv = this.scope.crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = await this.scope.crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await this.key(), encoder.encode(value));
    const record = {
      schema: 1, type: 'cookie-value',
      algorithm: 'AES-GCM-256',
      iv: [...iv].map(v => v.toString(16).padStart(2, '0')).join(''),
      ciphertext: [...new Uint8Array(ciphertext)].map(v => v.toString(16).padStart(2, '0')).join(''),
      updated_at: new Date().toISOString()
    };
    await this.store.writeJson(`home/cordial/.local/share/cordial/profiles/${profile}/session-cookie.enc`, record);
    return true;
  }

  async encryptText(profile, value, type) {
    const iv = this.scope.crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = await this.scope.crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await this.key(), encoder.encode(String(value)));
    const record = {
      schema: 1, type, algorithm: 'AES-GCM-256',
      iv: [...iv].map(v => v.toString(16).padStart(2, '0')).join(''),
      ciphertext: [...new Uint8Array(ciphertext)].map(v => v.toString(16).padStart(2, '0')).join(''),
      updated_at: new Date().toISOString()
    };
    await this.store.writeJson(`home/cordial/.local/share/cordial/profiles/${profile}/session-cookie.enc`, record);
  }

  async decryptText(profile, expectedType) {
    const record = await this.store.readJson(`home/cordial/.local/share/cordial/profiles/${profile}/session-cookie.enc`, null);
    if (!record) return null;
    if (record.schema === 1 && record.type !== expectedType) return null;
    if (record.schema !== 1 || record.algorithm !== 'AES-GCM-256' || !/^(?:[0-9a-f]{2})+$/.test(record.iv) || !/^(?:[0-9a-f]{2})+$/.test(record.ciphertext)) {
      throw new Error('Stored session cookie record is malformed.');
    }
    const hexBytes = text => Uint8Array.from(text.match(/../g), pair => Number.parseInt(pair, 16));
    const plain = await this.scope.crypto.subtle.decrypt({ name: 'AES-GCM', iv: hexBytes(record.iv) }, await this.key(), hexBytes(record.ciphertext));
    return decoder.decode(plain);
  }

  async load(profile) {
    const text = await this.decryptText(profile, 'cookie-value');
    return text === null ? null : normalizeRobloxCookie(text);
  }

  async saveCookieStore(profile, cookieStoreText) {
    if (typeof cookieStoreText !== 'string' || !cookieStoreText.startsWith('# cordial cookie store v1')) {
      throw new TypeError('Refusing to persist an unrecognised Cordial cookie store.');
    }
    await this.encryptText(profile, cookieStoreText, 'cookie-store');
  }

  async loadCookieStore(profile) {
    return this.decryptText(profile, 'cookie-store');
  }

  async clear(profile) {
    await this.store.remove(`home/cordial/.local/share/cordial/profiles/${profile}/session-cookie.enc`);
  }
}

export function cordialCookieStoreText(cookie) {
  const value = normalizeRobloxCookie(cookie);
  const header = '# cordial cookie store v1 -- a live Roblox session. Treat it as a password.';
  // Cordial's native cookie store uses one host<TAB>name=value record per
  // observed host. The four seeded hosts are preserved for first-launch restore.
  return `${header}\nroblox.com\t.ROBLOSECURITY=${value}\n.roblox.com\t.ROBLOSECURITY=${value}\napis.roblox.com\t.ROBLOSECURITY=${value}\nauth.roblox.com\t.ROBLOSECURITY=${value}\n`;
}
