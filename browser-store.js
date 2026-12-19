import { Sha256Stream } from './sha256-stream.js';
/* Persistent browser-side mirror of Cordial's XDG data/config roots.
 * OPFS is the backing store; Blink gets a staged copy in its virtual FS at launch.
 */
const HOME = 'home/cordial';
export const XDG_DATA = `${HOME}/.local/share`;
export const XDG_CONFIG = `${HOME}/.config`;
export const CORDIAL_DATA = `${XDG_DATA}/cordial`;
export const PROFILE_ROOT = `${CORDIAL_DATA}/profiles`;
export const SHELL_CONFIG = `${XDG_CONFIG}/cordial/shell.json`;
export const BUILD_ROOT = `${CORDIAL_DATA}/builds`;
// Native Cordial installs user plugins globally under XDG_DATA_HOME; their
// enablement preferences remain profile-owned in plugin-enabled.json.
export const PLUGIN_ROOT = `${CORDIAL_DATA}/plugins`;

export function validProfileName(name) {
  return typeof name === 'string' && name.length > 0 && name.length <= 64 && /^[A-Za-z0-9_-]+$/.test(name);
}

function pathParts(path) {
  if (typeof path !== 'string' || !path || path.startsWith('/') || path.includes('\\') || path.includes('\0')) {
    throw new TypeError('Invalid OPFS relative path');
  }
  const parts = path.split('/');
  if (parts.some(part => !part || part === '.' || part === '..' || part.includes(':'))) {
    throw new TypeError('Invalid OPFS relative path');
  }
  return parts;
}

async function getDir(root, parts, create = false) {
  let dir = root;
  for (const part of parts) dir = await dir.getDirectoryHandle(part, { create });
  return dir;
}

export class BrowserStore {
  constructor(scope = globalThis) { this.scope = scope; this.rootPromise = null; }

  async root() {
    if (!this.scope.navigator?.storage?.getDirectory) throw new Error('Origin Private File System is unavailable; use a secure context and a supported browser.');
    if (!this.rootPromise) this.rootPromise = this.scope.navigator.storage.getDirectory();
    return this.rootPromise;
  }

  async ensureDir(path) { return getDir(await this.root(), pathParts(path), true); }

  async readBytes(path) {
    const parts = pathParts(path); const name = parts.pop();
    const dir = await getDir(await this.root(), parts);
    const file = await (await dir.getFileHandle(name)).getFile();
    return new Uint8Array(await file.arrayBuffer());
  }

  async readText(path) { return new TextDecoder().decode(await this.readBytes(path)); }

  async writeBytes(path, bytes) {
    const parts = pathParts(path); const name = parts.pop();
    const dir = await getDir(await this.root(), parts, true);
    const handle = await dir.getFileHandle(name, { create: true });
    const writable = await handle.createWritable({ keepExistingData: false });
    try { await writable.write(bytes instanceof Blob ? bytes : bytes); await writable.close(); }
    catch (error) { try { await writable.abort(); } catch {} throw error; }
  }

  async writeText(path, text) { return this.writeBytes(path, new TextEncoder().encode(String(text))); }
  async readJson(path, fallback) { try { return JSON.parse(await this.readText(path)); } catch (error) { if (error?.name === 'NotFoundError') return structuredClone(fallback); throw error; } }
  async writeJson(path, value) { return this.writeText(path, `${JSON.stringify(value, null, 2)}\n`); }

  async list(path) {
    const dir = await getDir(await this.root(), path ? pathParts(path) : []);
    const entries = [];
    for await (const [name, handle] of dir.entries()) entries.push({ name, kind: handle.kind });
    return entries.sort((a, b) => a.name.localeCompare(b.name));
  }

  async remove(path, recursive = false) {
    const parts = pathParts(path); const name = parts.pop();
    const dir = await getDir(await this.root(), parts);
    await dir.removeEntry(name, { recursive });
  }

  async fileHandle(path, create = false) {
    const parts = pathParts(path); const name = parts.pop();
    return (await getDir(await this.root(), parts, create)).getFileHandle(name, { create });
  }

  async ensureProfile(name) {
    if (!validProfileName(name)) throw new TypeError('Profile names may contain only ASCII letters, digits, hyphens and underscores (1–64 characters).');
    const dir = `${PROFILE_ROOT}/${name}`;
    await this.ensureDir(`${dir}/appData`);
    await this.ensureDir(PLUGIN_ROOT);
    try { await this.readText(`${dir}/flags.json`); }
    catch (error) { if (error?.name !== 'NotFoundError') throw error; await this.writeText(`${dir}/flags.json`, '{}\n'); }
    try { await this.readText(`${dir}/plugin-enabled.json`); }
    catch (error) { if (error?.name !== 'NotFoundError') throw error; await this.writeJson(`${dir}/plugin-enabled.json`, {}); }
    return dir;
  }

  async listProfiles() {
    try { return (await this.list(PROFILE_ROOT)).filter(entry => entry.kind === 'directory' && validProfileName(entry.name)).map(entry => entry.name); }
    catch (error) { if (error?.name === 'NotFoundError') return []; throw error; }
  }

  async loadShellConfig(defaults) {
    const config = await this.readJson(SHELL_CONFIG, {});
    return { ...structuredClone(defaults), ...config };
  }
  async saveShellConfig(config) {
    await this.ensureDir(`${XDG_CONFIG}/cordial`);
    return this.writeJson(SHELL_CONFIG, config);
  }

  async importBuild(file) {
    if (!(file instanceof Blob) || !file.name) throw new TypeError('Choose an APK or XAPK file.');
    const extension = file.name.toLowerCase().split('.').pop();
    if (!['apk', 'xapk'].includes(extension)) throw new TypeError('Only .apk and .xapk packages are accepted.');
    // Hash in bounded chunks rather than materialising a complete APK/XAPK in
    // memory. Then stream a second pass into OPFS; large Roblox packages do not
    // require one archive-sized ArrayBuffer in either pass.
    const chunkSize = 4 * 1024 * 1024;
    const hash = new Sha256Stream();
    for (let offset = 0; offset < file.size; offset += chunkSize) {
      hash.update(new Uint8Array(await file.slice(offset, Math.min(file.size, offset + chunkSize)).arrayBuffer()));
    }
    const key = hash.digestHex();
    const destination = `${BUILD_ROOT}/.incoming/${key}`;
    await this.ensureDir(destination);
    const fileHandle = await this.fileHandle(`${destination}/original.${extension}`, true);
    const writable = await fileHandle.createWritable({ keepExistingData: false });
    try {
      for (let offset = 0; offset < file.size; offset += chunkSize) {
        await writable.write(new Uint8Array(await file.slice(offset, Math.min(file.size, offset + chunkSize)).arrayBuffer()));
      }
      await writable.close();
    } catch (error) {
      try { await writable.abort(); } catch {}
      throw error;
    }
    const metadata = {
      schema: 1, sha256: key, original_name: file.name, extension,
      media_type: file.type || (extension === 'apk' ? 'application/vnd.android.package-archive' : 'application/zip'),
      size_bytes: file.size, imported_at: new Date().toISOString(),
      status: 'pending-validation', launchable: false,
      note: 'Raw package received. ABI/signature/version validation and XAPK split extraction have not run in the browser frontend.'
    };
    await this.writeJson(`${destination}/metadata.json`, metadata);
    return metadata;
  }
}

const COPY_CHUNK = 4 * 1024 * 1024;
const alreadyExists = error => /exist/i.test(String(error?.message ?? error)) || error?.errno === 20;

/* Copy an OPFS tree into the Emscripten VFS. Files are streamed in bounded
 * chunks (FS.open/FS.write) so a large APK is never materialised as one extra
 * ArrayBuffer on top of its VFS copy. `skip(sourcePath)` omits entries. */
export async function copyOpfsTreeToEmscripten(store, fs, sourcePath, targetPath, { skip = () => false } = {}) {
  const entries = await store.list(sourcePath);
  try { fs.mkdirTree(targetPath); } catch (error) { if (!alreadyExists(error)) throw error; }
  for (const entry of entries) {
    const from = `${sourcePath}/${entry.name}`;
    const to = `${targetPath}/${entry.name}`;
    if (skip(from, to)) continue;
    if (entry.kind === 'directory') { await copyOpfsTreeToEmscripten(store, fs, from, to, { skip }); continue; }
    const file = await (await store.fileHandle(from)).getFile();
    const stream = fs.open(to, 'w');
    try {
      for (let offset = 0; offset < file.size; offset += COPY_CHUNK) {
        const chunk = new Uint8Array(await file.slice(offset, Math.min(file.size, offset + COPY_CHUNK)).arrayBuffer());
        fs.write(stream, chunk, 0, chunk.length, offset);
      }
    } finally { fs.close(stream); }
  }
}

/* Copy an Emscripten VFS tree back to OPFS. With `prune`, OPFS entries that no
 * longer exist in the VFS are removed (so guest-side deletions persist), except
 * those `skip` names. */
export async function copyEmscriptenTreeToOpfs(store, fs, sourcePath, targetPath, { skip = () => false, prune = false } = {}) {
  const stat = fs.stat(sourcePath);
  if (fs.isDir(stat.mode)) {
    await store.ensureDir(targetPath);
    const names = fs.readdir(sourcePath).filter(name => name !== '.' && name !== '..');
    for (const name of names) {
      const source = `${sourcePath.replace(/\/$/, '')}/${name}`;
      const target = `${targetPath.replace(/\/$/, '')}/${name}`;
      if (!skip(source, target)) await copyEmscriptenTreeToOpfs(store, fs, source, target, { skip, prune });
    }
    if (prune) {
      const present = new Set(names);
      for (const entry of await store.list(targetPath)) {
        const target = `${targetPath.replace(/\/$/, '')}/${entry.name}`;
        if (!present.has(entry.name) && !skip(`${sourcePath.replace(/\/$/, '')}/${entry.name}`, target)) {
          await store.remove(target, entry.kind === 'directory');
        }
      }
    }
  } else {
    const parent = targetPath.slice(0, targetPath.lastIndexOf('/'));
    if (parent) await store.ensureDir(parent);
    await store.writeBytes(targetPath, fs.readFile(sourcePath));
  }
}
