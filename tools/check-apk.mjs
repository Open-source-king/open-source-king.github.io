#!/usr/bin/env node
// Usage: node tools/check-apk.mjs /path/to/roblox.apk|xapk
// Runs the web host's APK/XAPK validator on a local file (read in chunks; nothing is uploaded).
import { openAsBlob } from 'node:fs';
import { openZip, openEntry, inspectApk, ValidationError } from '../apk-validator.js';

const path = process.argv[2];
if (!path) { console.error('usage: node tools/check-apk.mjs <file.apk|file.xapk>'); process.exit(2); }
const blob = await openAsBlob(path);
console.log(`file: ${path}  (${(blob.size / 1048576).toFixed(1)} MiB)`);
const describe = (label, r) => {
  console.log(`\n[${label}]`);
  console.log(`  package:       ${r.manifest.package}  version ${r.manifest.versionName} (${r.manifest.versionCode})${r.manifest.split ? `  split=${r.manifest.split}` : ''}`);
  console.log(`  signature:     ${r.signed ? 'present (not cryptographically verified)' : 'MISSING'}`);
  console.log(`  x86_64 libs:   ${r.libs.length ? r.libs.map(l => `${l.name.slice(11)} (${(l.size / 1048576).toFixed(1)} MiB)`).join(', ') : 'none'}`);
};
try {
  const zip = await openZip(blob);
  const abis = new Set([...zip.entries.keys()].map(n => /^lib\/([^/]+)\//.exec(n)?.[1]).filter(Boolean));
  console.log(`entries: ${zip.entries.size}   ABIs in lib/: ${[...abis].join(', ') || 'none'}`);
  const nested = [...zip.entries.values()].filter(e => !e.directory && /\.apk$/i.test(e.name));
  if (zip.entries.has('AndroidManifest.xml')) {
    describe('APK', await inspectApk(blob, 'APK'));
  } else if (nested.length) {
    console.log(`XAPK with ${nested.length} nested APK(s)`);
    for (const e of nested) {
      const chunks = []; const reader = (await openEntry(zip, e)).getReader();
      for (;;) { const { done, value } = await reader.read(); if (done) break; chunks.push(value); }
      describe(e.name, await inspectApk(new Blob(chunks), e.name));
    }
  } else throw new ValidationError('No AndroidManifest.xml and no nested .apk files: not an APK/XAPK.');
  console.log('\nresult: structure OK');
} catch (error) {
  console.error(`\nresult: ${error instanceof ValidationError ? 'REJECTED' : 'ERROR'}: ${error.message}`);
  if (!(error instanceof ValidationError)) console.error(error.stack);
  process.exit(1);
}
