/* APK / XAPK structural validation and x86-64 library extraction.
 *
 * Runs in the page (or a worker) against a Blob-like object, reading with
 * bounded Blob.slice() calls so a multi-hundred-MB package is never held in
 * memory. What it does:
 *   - parses the ZIP central directory (incl. ZIP64) and verifies per-entry
 *     sizes and CRC-32 of everything it extracts or parses;
 *   - parses AndroidManifest.xml (binary XML) for package/version;
 *   - checks that the package is Roblox and that it carries an APK signature
 *     (v1 META-INF or v2+ signing block);
 *   - extracts lib/x86_64/*.so into the build directory, and for XAPK also the
 *     base APK.
 * What it does NOT do: cryptographically verify the APK signature. The result
 * records `signature: 'present-unverified'` so nothing downstream overstates it.
 */
import { BUILD_ROOT } from './browser-store.js';

export const EXPECTED_PACKAGE = 'com.roblox.client';
export const VALIDATOR_VERSION = 1;
const MAX_ENTRIES = 200000;
const MAX_MANIFEST_BYTES = 16 * 1024 * 1024;
const MAX_LIB_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_NESTED_APK_BYTES = 4 * 1024 * 1024 * 1024;
const LIB_NAME = /^[A-Za-z0-9_.+-]{1,128}\.so$/;

export class ValidationError extends Error {
  constructor(message) { super(message); this.name = 'ValidationError'; }
}
const fail = message => { throw new ValidationError(message); };

// ---------------------------------------------------------------- CRC-32 ---
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();
export function crc32Update(crc, bytes) {
  let c = ~crc >>> 0;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return ~c >>> 0;
}

// ------------------------------------------------------------------- ZIP ---
async function readBytes(blob, start, length) {
  if (start < 0 || length < 0 || start + length > blob.size) fail('ZIP structure points outside the file (truncated or corrupt package).');
  return new Uint8Array(await blob.slice(start, start + length).arrayBuffer());
}
const u64 = (view, offset) => {
  const value = view.getBigUint64(offset, true);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) fail('ZIP64 value is too large.');
  return Number(value);
};

export async function openZip(blob) {
  if (!blob || typeof blob.slice !== 'function' || !Number.isFinite(blob.size)) fail('Not a readable file.');
  if (blob.size < 22) fail('File is too small to be a ZIP/APK archive.');
  const tailLength = Math.min(blob.size, 22 + 0xffff);
  const tailStart = blob.size - tailLength;
  const tail = await readBytes(blob, tailStart, tailLength);
  const tailView = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);
  let eocd = -1;
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tailView.getUint32(i, true) === 0x06054b50 && i + 22 + tailView.getUint16(i + 20, true) === tail.length) { eocd = i; break; }
  }
  if (eocd < 0) fail('Not a ZIP/APK archive (end-of-central-directory record not found).');
  let entryCount = tailView.getUint16(eocd + 10, true);
  let cdSize = tailView.getUint32(eocd + 12, true);
  let cdOffset = tailView.getUint32(eocd + 16, true);
  if (entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    const locatorAt = tailStart + eocd - 20;
    if (locatorAt < 0) fail('ZIP64 locator is missing.');
    const locator = await readBytes(blob, locatorAt, 20);
    const lv = new DataView(locator.buffer);
    if (lv.getUint32(0, true) !== 0x07064b50) fail('ZIP64 locator is missing.');
    const z64 = await readBytes(blob, u64(lv, 8), 56);
    const zv = new DataView(z64.buffer);
    if (zv.getUint32(0, true) !== 0x06064b50) fail('ZIP64 end record is corrupt.');
    entryCount = u64(zv, 32); cdSize = u64(zv, 40); cdOffset = u64(zv, 48);
  }
  if (entryCount > MAX_ENTRIES) fail('Archive has an implausible number of entries.');
  if (cdOffset + cdSize > blob.size) fail('Central directory points outside the file.');
  const cd = await readBytes(blob, cdOffset, cdSize);
  const view = new DataView(cd.buffer, cd.byteOffset, cd.byteLength);
  const decoder = new TextDecoder('utf-8');
  const entries = new Map();
  let p = 0;
  for (let n = 0; n < entryCount; n++) {
    if (p + 46 > cd.length || view.getUint32(p, true) !== 0x02014b50) fail('Central directory is corrupt.');
    const flags = view.getUint16(p + 8, true);
    const method = view.getUint16(p + 10, true);
    const crc = view.getUint32(p + 16, true);
    let compressedSize = view.getUint32(p + 20, true);
    let size = view.getUint32(p + 24, true);
    const nameLength = view.getUint16(p + 28, true);
    const extraLength = view.getUint16(p + 30, true);
    const commentLength = view.getUint16(p + 32, true);
    let localOffset = view.getUint32(p + 42, true);
    if (p + 46 + nameLength + extraLength + commentLength > cd.length) fail('Central directory entry is truncated.');
    const name = decoder.decode(cd.subarray(p + 46, p + 46 + nameLength));
    // ZIP64 extended information extra field.
    let e = p + 46 + nameLength; const extraEnd = e + extraLength;
    while (e + 4 <= extraEnd) {
      const id = view.getUint16(e, true), len = view.getUint16(e + 2, true);
      if (id === 0x0001) {
        let q = e + 4;
        if (size === 0xffffffff) { size = u64(view, q); q += 8; }
        if (compressedSize === 0xffffffff) { compressedSize = u64(view, q); q += 8; }
        if (localOffset === 0xffffffff) { localOffset = u64(view, q); q += 8; }
      }
      e += 4 + len;
    }
    if (!entries.has(name)) entries.set(name, { name, flags, method, crc, compressedSize, size, localOffset, directory: name.endsWith('/') });
    p += 46 + nameLength + extraLength + commentLength;
  }
  return { blob, entries, cdOffset };
}

async function dataStart(zip, entry) {
  const header = await readBytes(zip.blob, entry.localOffset, 30);
  const view = new DataView(header.buffer);
  if (view.getUint32(0, true) !== 0x04034b50) fail(`Local header for ${entry.name} is corrupt.`);
  const start = entry.localOffset + 30 + view.getUint16(26, true) + view.getUint16(28, true);
  if (start + entry.compressedSize > zip.blob.size) fail(`Entry ${entry.name} extends past the end of the file.`);
  return start;
}

/* Uncompressed contents of an entry as a ReadableStream, with size and CRC-32
 * enforced: the stream errors if the data is larger/smaller or the CRC differs. */
export async function openEntry(zip, entry, { maxBytes = Infinity } = {}) {
  if (entry.flags & 1) fail(`Entry ${entry.name} is encrypted.`);
  if (entry.method !== 0 && entry.method !== 8) fail(`Entry ${entry.name} uses unsupported compression method ${entry.method}.`);
  if (entry.size > maxBytes) fail(`Entry ${entry.name} is larger than the allowed ${maxBytes} bytes.`);
  const start = await dataStart(zip, entry);
  let source = zip.blob.slice(start, start + entry.compressedSize).stream();
  if (entry.method === 8) {
    if (typeof DecompressionStream === 'undefined') fail('This browser lacks DecompressionStream; cannot unpack APK contents.');
    source = source.pipeThrough(new DecompressionStream('deflate-raw'));
  }
  let seen = 0, crc = 0;
  return source.pipeThrough(new TransformStream({
    transform(chunk, controller) {
      seen += chunk.length;
      if (seen > entry.size) throw new ValidationError(`Entry ${entry.name} is larger than its declared size.`);
      crc = crc32Update(crc, chunk);
      controller.enqueue(chunk);
    },
    flush() {
      if (seen !== entry.size) throw new ValidationError(`Entry ${entry.name} is shorter than its declared size.`);
      if (crc !== entry.crc) throw new ValidationError(`Entry ${entry.name} failed its CRC-32 check (corrupt package).`);
    },
  }));
}

export async function readEntryBytes(zip, entry, maxBytes = MAX_MANIFEST_BYTES) {
  const reader = (await openEntry(zip, entry, { maxBytes })).getReader();
  const chunks = []; let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value); total += value.length;
  }
  const out = new Uint8Array(total); let offset = 0;
  for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.length; }
  return out;
}

async function hasV2SigningBlock(zip) {
  if (zip.cdOffset < 32) return false;
  const magic = await readBytes(zip.blob, zip.cdOffset - 16, 16);
  return new TextDecoder().decode(magic) === 'APK Sig Block 42';
}
const hasV1Signature = zip => [...zip.entries.keys()].some(name => /^META-INF\/[^/]+\.(RSA|DSA|EC)$/i.test(name)) &&
  [...zip.entries.keys()].some(name => /^META-INF\/[^/]+\.SF$/i.test(name));

// ------------------------------------------------- binary AndroidManifest ---
function readStringPool(view, off) {
  const count = view.getUint32(off + 8, true);
  const flags = view.getUint32(off + 16, true);
  const stringsStart = view.getUint32(off + 20, true);
  const utf8 = (flags & 0x100) !== 0;
  const strings = new Array(count);
  const size = view.getUint32(off + 4, true);
  for (let i = 0; i < count; i++) {
    let p = off + stringsStart + view.getUint32(off + 28 + i * 4, true);
    if (p >= off + size) fail('Manifest string pool is corrupt.');
    if (utf8) {
      let chars = view.getUint8(p++); if (chars & 0x80) chars = ((chars & 0x7f) << 8) | view.getUint8(p++);
      let bytes = view.getUint8(p++); if (bytes & 0x80) bytes = ((bytes & 0x7f) << 8) | view.getUint8(p++);
      if (p + bytes > off + size) fail('Manifest string pool is corrupt.');
      strings[i] = new TextDecoder().decode(new Uint8Array(view.buffer, view.byteOffset + p, bytes));
    } else {
      let chars = view.getUint16(p, true); p += 2;
      if (chars & 0x8000) { chars = ((chars & 0x7fff) << 16) | view.getUint16(p, true); p += 2; }
      if (p + chars * 2 > off + size) fail('Manifest string pool is corrupt.');
      strings[i] = new TextDecoder('utf-16le').decode(new Uint8Array(view.buffer, view.byteOffset + p, chars * 2));
    }
  }
  return strings;
}

export function parseBinaryManifest(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 8 || view.getUint16(0, true) !== 0x0003) fail('AndroidManifest.xml is not binary Android XML.');
  let strings = [];
  let off = view.getUint16(2, true);
  while (off + 8 <= bytes.length) {
    const type = view.getUint16(off, true);
    const size = view.getUint32(off + 4, true);
    if (size < 8 || off + size > bytes.length) fail('AndroidManifest.xml is truncated.');
    if (type === 0x0001) strings = readStringPool(view, off);
    else if (type === 0x0102) {
      const name = strings[view.getInt32(off + 20, true)];
      if (name !== 'manifest') fail('AndroidManifest.xml root element is not <manifest>.');
      const attrStart = view.getUint16(off + 24, true);
      const attrSize = view.getUint16(off + 26, true);
      const attrCount = view.getUint16(off + 28, true);
      const info = { package: null, versionCode: null, versionName: null, split: null };
      for (let i = 0; i < attrCount; i++) {
        const a = off + 16 + attrStart + i * attrSize;
        if (a + 20 > bytes.length) fail('AndroidManifest.xml attribute is truncated.');
        const attr = strings[view.getInt32(a + 4, true)];
        const raw = view.getInt32(a + 8, true);
        const dataType = view.getUint8(a + 15);
        const data = view.getUint32(a + 16, true);
        const value = dataType === 0x03 ? strings[raw !== -1 ? raw : data] : (dataType >= 0x10 && dataType <= 0x1f ? data : (raw !== -1 ? strings[raw] : data));
        if (attr in info) info[attr] = value;
      }
      return info;
    }
    off += size;
  }
  return fail('AndroidManifest.xml has no <manifest> element.');
}

// -------------------------------------------------------- one APK check ---
export async function inspectApk(blob, label) {
  let zip;
  try { zip = await openZip(blob); } catch (error) {
    if (error instanceof ValidationError) throw new ValidationError(`${label}: ${error.message}`);
    throw error;
  }
  const manifestEntry = zip.entries.get('AndroidManifest.xml');
  if (!manifestEntry) fail(`${label}: no AndroidManifest.xml — this is not an Android package.`);
  const manifest = parseBinaryManifest(await readEntryBytes(zip, manifestEntry));
  if (manifest.package !== EXPECTED_PACKAGE) fail(`${label}: package is "${manifest.package}", expected ${EXPECTED_PACKAGE}.`);
  const signed = (await hasV2SigningBlock(zip)) || hasV1Signature(zip);
  const libs = [...zip.entries.values()].filter(entry => !entry.directory && /^lib\/x86_64\/[^/]+$/.test(entry.name) && LIB_NAME.test(entry.name.slice(11)));
  return { zip, manifest, signed, libs };
}

async function extractLibs(store, zip, libs, destination, onProgress) {
  const written = [];
  try { await store.remove(destination, true); } catch (error) { if (error?.name !== 'NotFoundError') throw error; }
  await store.ensureDir(destination);
  let done = 0;
  const total = libs.reduce((sum, entry) => sum + entry.size, 0) || 1;
  for (const entry of libs) {
    const name = entry.name.slice('lib/x86_64/'.length);
    const handle = await store.fileHandle(`${destination}/${name}`, true);
    const writable = await handle.createWritable({ keepExistingData: false });
    const reader = (await openEntry(zip, entry, { maxBytes: MAX_LIB_BYTES })).getReader();
    try {
      for (;;) {
        const { done: finished, value } = await reader.read();
        if (finished) break;
        await writable.write(value);
        done += value.length;
        onProgress?.(`Extracting ${name}`, Math.min(1, done / total));
      }
      await writable.close();
    } catch (error) { try { await writable.abort(); } catch {} throw error; }
    written.push({ name, size: entry.size, crc32: entry.crc });
  }
  return written;
}

const safeLeaf = name => name.split('/').pop().replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120) || 'split.apk';

// ------------------------------------------------------------ top level ---
/* Validate the package stored under builds/.incoming/<sha256>, extract its
 * x86-64 libraries, and rewrite metadata.json with the outcome. Never throws
 * for a bad package: it records status 'rejected' with a reason instead. */
export async function validateStoredBuild(store, sha256, { onProgress } = {}) {
  const dir = `${BUILD_ROOT}/.incoming/${sha256}`;
  const meta = await store.readJson(`${dir}/metadata.json`, null);
  if (!meta || meta.sha256 !== sha256) throw new Error('Package metadata is missing from browser storage.');
  const entries = await store.list(dir);
  const original = entries.find(entry => entry.kind === 'file' && /^original\.(apk|xapk)$/.test(entry.name));
  if (!original) throw new Error('The stored package file is missing from browser storage.');
  const extension = original.name.endsWith('.xapk') ? 'xapk' : 'apk';
  const libDestination = `${dir}/lib/x86_64`;
  const result = { ...meta, extension, validator: VALIDATOR_VERSION, validated_at: new Date().toISOString() };
  delete result.reason;
  try {
    onProgress?.('Reading package', 0);
    const file = await (await store.fileHandle(`${dir}/${original.name}`)).getFile();
    let base, libSource, apkFile = original.name;
    if (extension === 'apk') {
      base = await inspectApk(file, 'APK');
      libSource = base;
    } else {
      const outer = await openZip(file);
      const nested = [...outer.entries.values()].filter(entry => !entry.directory && /\.apk$/i.test(entry.name));
      if (!nested.length) fail('XAPK contains no .apk files.');
      await store.remove(`${dir}/xapk`, true).catch(() => {});
      await store.ensureDir(`${dir}/xapk`);
      const inspected = [];
      const used = new Set();
      for (const entry of nested) {
        let leaf = safeLeaf(entry.name); while (used.has(leaf)) leaf = `_${leaf}`; used.add(leaf);
        onProgress?.(`Unpacking ${leaf}`, 0);
        const handle = await store.fileHandle(`${dir}/xapk/${leaf}`, true);
        const writable = await handle.createWritable({ keepExistingData: false });
        const reader = (await openEntry(outer, entry, { maxBytes: MAX_NESTED_APK_BYTES })).getReader();
        try {
          for (;;) { const { done, value } = await reader.read(); if (done) break; await writable.write(value); }
          await writable.close();
        } catch (error) { try { await writable.abort(); } catch {} throw error; }
        const blob = await (await store.fileHandle(`${dir}/xapk/${leaf}`)).getFile();
        inspected.push({ leaf, ...(await inspectApk(blob, entry.name)) });
      }
      base = inspected.find(item => !item.manifest.split) || fail('XAPK has no base APK (every APK is a split).');
      libSource = inspected.find(item => item.libs.some(lib => lib.name === 'lib/x86_64/libroblox.so')) || base;
      apkFile = `xapk/${base.leaf}`;
      // Keep only the base APK; the x86-64 libraries are extracted separately.
      for (const item of inspected) if (item !== base) await store.remove(`${dir}/xapk/${item.leaf}`).catch(() => {});
    }
    if (!base.signed) fail('The package carries no APK signature (neither a v1 META-INF signature nor a v2+ signing block).');
    if (!libSource.libs.some(lib => lib.name === 'lib/x86_64/libroblox.so')) {
      fail('This package has no lib/x86_64/libroblox.so. Cordial needs an x86-64 build (a universal APK, or an XAPK with the x86_64 split).');
    }
    const libs = await extractLibs(store, libSource.zip, libSource.libs, libDestination, onProgress);
    Object.assign(result, {
      status: 'validated-x86_64', launchable: true,
      package: base.manifest.package, version_code: base.manifest.versionCode, version_name: base.manifest.versionName,
      apk_file: apkFile, libs, signature: 'present-unverified',
      note: `Structure, manifest and CRC-32 checks passed; x86-64 libraries extracted. The APK signature is present but its cryptographic validity is not checked.`,
    });
  } catch (error) {
    if (!(error instanceof ValidationError)) throw error;
    await store.remove(`${dir}/lib`, true).catch(() => {});
    await store.remove(`${dir}/xapk`, true).catch(() => {});
    Object.assign(result, { status: 'rejected', launchable: false, reason: error.message, note: `Rejected: ${error.message}` });
    delete result.libs; delete result.apk_file;
  }
  await store.writeJson(`${dir}/metadata.json`, result);
  onProgress?.(result.status === 'validated-x86_64' ? 'Ready' : 'Rejected', 1);
  return result;
}
