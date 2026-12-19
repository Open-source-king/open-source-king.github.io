// Dedicated worker for the Cordial-specific Blink WebAssembly module.
import { InterruptBatcher } from './interrupt-batcher.js';
import { BrowserStore, XDG_CONFIG, XDG_DATA, CORDIAL_DATA, PROFILE_ROOT, BUILD_ROOT, PLUGIN_ROOT, copyOpfsTreeToEmscripten, copyEmscriptenTreeToOpfs } from './browser-store.js';
import { SessionVault, cordialCookieStoreText } from './session-vault.js';
import { browserRuntimeEnvironment } from './browser-config.js';
// Host operations are always requested asynchronously through postMessage;
// DOM/file pickers remain in the main thread where user activation is valid.
let blinkModule = null;
let offscreenCanvas = null;
let started = false;
let launchInProgress = false;
const earlyHostEvents = [];
const interruptBatcher = new InterruptBatcher(data => {
  postMessage({ type: 'interrupt-batch', data });
});

const send = (type, message, extra = {}) => postMessage({ type, message, ...extra });

function sendHostRequest(request) {
  postMessage({ type: 'cordial-host-request', request });
}

function receiveHostEvent(event) {
  if (blinkModule && typeof blinkModule._CordialWebHostQueueResponse === 'function') {
    const json = JSON.stringify(event);
    const length = blinkModule.lengthBytesUTF8(json);
    const pointer = blinkModule._malloc(length + 1);
    if (!pointer) { send('log', 'Host response dropped: Wasm allocation failed'); return; }
    try {
      blinkModule.stringToUTF8(json, pointer, length + 1);
      const accepted = blinkModule._CordialWebHostQueueResponse(pointer, length);
      if (accepted !== 0) send('log', 'Host response queue is full or frame is too large');
    } finally {
      blinkModule._free(pointer);
    }
  } else {
    earlyHostEvents.push(event);
  }
}

async function stageAndLaunch(data) {
  if (!blinkModule || !started || launchInProgress) return;
  launchInProgress = true;
  const profile = String(data.profile || 'default');
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(profile)) throw new Error('Invalid Cordial profile name.');
  send('status', `Staging profile ${profile} into Blink…`);
  const fs = blinkModule.FS;
  if (!fs || typeof fs.writeFile !== 'function' || typeof fs.mkdirTree !== 'function') {
    throw new Error('Blink was built without an exposed virtual filesystem (FS.writeFile/FS.mkdirTree).');
  }
  const store = new BrowserStore(self);
  const vault = new SessionVault({ scope: self, store });
  const home = '/home/cordial';
  fs.mkdirTree(home);
  fs.mkdirTree(`${home}/.local/share`);
  fs.mkdirTree(`${home}/.config`);
  const guestProfile = `${PROFILE_ROOT}/${profile}`.replace(/^home\/cordial/, home);
  fs.mkdirTree(guestProfile);
  const sourceProfile = `${PROFILE_ROOT}/${profile}`;
  // The encrypted vault record has no use inside the guest; keeping it out of
  // the VFS also means the copy-back below cannot overwrite a newer vault write.
  const vaultFile = `${sourceProfile}/session-cookie.enc`;
  await copyOpfsTreeToEmscripten(store, fs, sourceProfile, guestProfile, { skip: source => source === vaultFile });
  await copyOpfsTreeToEmscripten(store, fs, XDG_CONFIG, `${home}/.config`);
  await copyOpfsTreeToEmscripten(store, fs, PLUGIN_ROOT, `${home}/.local/share/cordial/plugins`);

  const build = data.build;
  if (!build?.sha256 || !/^[0-9a-f]{64}$/.test(build.sha256) || !['apk','xapk'].includes(build.extension)) {
    throw new Error('No valid imported Roblox package is selected.');
  }
  const relativeBuild = `${BUILD_ROOT}/.incoming/${build.sha256}`;
  const meta = await store.readJson(`${relativeBuild}/metadata.json`, null);
  if (!meta || meta.sha256 !== build.sha256) throw new Error('The selected build package is missing from persistent browser storage.');

  // Fail fast, before copying hundreds of MB, if the package has not passed
  // validation/extraction. Importing alone never makes a build launchable.
  if (meta.status !== 'validated-x86_64' || meta.launchable !== true) {
    throw new Error(meta.status === 'rejected'
      ? `The selected package was rejected: ${meta.reason || 'validation failed'}.`
      : `The selected package (${meta.original_name || build.extension}) has not been validated yet. Reopen the launcher so it can finish validating, or re-import it.`);
  }
  const apkRelative = String(meta.apk_file || '');
  if (!/^(?:original\.(?:apk|xapk)|xapk\/[A-Za-z0-9._-]+\.apk)$/.test(apkRelative)) throw new Error('Validated build metadata names an unexpected APK path.');
  const sourceBuild = `${BUILD_ROOT}/.incoming/${build.sha256}`;
  const guestBuild = `${home}/.local/share/cordial/builds/.incoming/${build.sha256}`;
  // Only the files the guest needs: the selected APK and the extracted
  // x86-64 libraries (not the original XAPK wrapper or split APKs).
  const originalPath = `${sourceBuild}/original.${build.extension}`;
  await copyOpfsTreeToEmscripten(store, fs, sourceBuild, guestBuild, {
    skip: source => source === originalPath && apkRelative !== `original.${build.extension}`,
  });
  const apkPath = `${guestBuild}/${apkRelative}`;
  const libDir = `${guestBuild}/lib/x86_64`;
  const libraryPath = `${libDir}/libroblox.so`;
  try { fs.stat(apkPath); } catch { throw new Error('The validated APK is missing from the staged virtual filesystem.'); }
  // Integrity sanity check against what the validator recorded (not a
  // security boundary: the metadata lives in the same origin storage).
  for (const lib of Array.isArray(meta.libs) ? meta.libs : []) {
    if (!/^[A-Za-z0-9_.+-]+\.so$/.test(lib.name)) throw new Error('Validated build metadata lists an invalid library name.');
    let size = -1; try { size = fs.stat(`${libDir}/${lib.name}`).size; } catch {}
    if (size !== lib.size) throw new Error(`Staged ${lib.name} does not match the validated size; re-import the package.`);
  }
  try { fs.stat(libraryPath); } catch { throw new Error('Validated build metadata says launchable, but lib/x86_64/libroblox.so is missing from the staged virtual filesystem.'); }

  // Decrypt the profile's session only after the selected package has passed
  // the launchability gate. Plaintext exists only in this guest VFS copy.
  let cookieText = null;
  try { cookieText = await vault.loadCookieStore(profile); } catch (error) {
    if (error?.name !== 'NotFoundError') throw error;
  }
  if (!cookieText) {
    let cookieValue = null;
    try { cookieValue = await vault.load(profile); } catch (error) {
      if (error?.name !== 'NotFoundError') throw error;
    }
    if (cookieValue) cookieText = cordialCookieStoreText(cookieValue);
  }
  if (cookieText) fs.writeFile(`${guestProfile}/cookies`, new TextEncoder().encode(cookieText));

  const runnerResponse = await fetch(new URL('./build/cordial-run', import.meta.url), { cache: 'no-store' });
  if (!runnerResponse.ok) throw new Error('Missing web/build/cordial-run. Build the x86-64 guest binary and run web/stage-runtime.sh.');
  const runnerBytes = new Uint8Array(await runnerResponse.arrayBuffer());
  const runnerPath = `${home}/.local/bin/cordial-run`;
  fs.mkdirTree(`${home}/.local/bin`);
  fs.writeFile(runnerPath, runnerBytes);
  try { fs.chmod(runnerPath, 0o755); } catch {}

  const env = blinkModule.ENV || (blinkModule.ENV = {});
  Object.assign(env, browserRuntimeEnvironment(data.config || {}, {
    HOME: home,
    XDG_DATA_HOME: `${home}/.local/share`,
    XDG_CONFIG_HOME: `${home}/.config`,
    CORDIAL_PROFILE_ROOT: `${home}/.local/share/cordial/profiles`,
    CORDIAL_SHELL_CONFIG: `${home}/.config/cordial/shell.json`,
  }));
  if (typeof fs.chdir === 'function') fs.chdir(home);
  if (typeof blinkModule.callMain !== 'function') throw new Error('The generated Blink module does not export callMain; guest process launch is unavailable.');

  send('status', `Launching cordial-run with profile ${profile}…`);
  send('game-started', `Guest launch requested for ${profile}`);
  let exitCode = 0;
  try {
    // Emscripten callMain arguments follow argv[0], so the guest ELF path is
    // first. Blink interprets this x86-64 guest program inside its worker.
    blinkModule.callMain([
      runnerPath,
      '--profile', profile,
      '--lib-dir', libDir,
      '--apk', apkPath,
      '--app-bridge',
      '--run', '0'
    ]);
  } catch (error) {
    if (error?.name === 'ExitStatus') exitCode = Number(error.status) || 0;
    else throw error;
  } finally {
    // Flush guest profile/config changes back to OPFS. The plaintext cookie
    // file is encrypted before the remaining filesystem is synchronized.
    try {
      const cookiePath = `${guestProfile}/cookies`;
      let guestCookies = null;
      try { guestCookies = new TextDecoder().decode(fs.readFile(cookiePath)); } catch {}
      if (guestCookies?.startsWith('# cordial cookie store v1')) {
        await vault.saveCookieStore(profile, guestCookies);
        try { fs.unlink(cookiePath); } catch {}
      }
      // The vault record was written above; never overwrite it with a copy of
      // the VFS (it is not staged there), and never persist plaintext cookies.
      await copyEmscriptenTreeToOpfs(store, fs, guestProfile, `${sourceProfile}`, {
        skip: source => source === cookiePath || source === `${guestProfile}/session-cookie.enc`,
        prune: true,
      });
      await copyEmscriptenTreeToOpfs(store, fs, `${home}/.config/cordial`, `${XDG_CONFIG}/cordial`, { prune: true });
      await copyEmscriptenTreeToOpfs(store, fs, `${home}/.local/share/cordial/plugins`, PLUGIN_ROOT, { prune: true });
    } catch (error) { send('log', `Could not persist guest profile/config changes: ${error?.message || error}`); }
    launchInProgress = false;
    send('game-exit', `cordial-run exited with ${exitCode}`, { code: exitCode });
  }
}

self.addEventListener('message', async ({ data }) => {
  if (data?.type === 'cordial-offscreen-canvas') {
    if (started || offscreenCanvas) { send('log', 'Ignored duplicate/late OffscreenCanvas transfer'); return; }
    if (typeof OffscreenCanvas === 'undefined' || !(data.canvas instanceof OffscreenCanvas)) {
      send('log', 'Rejected invalid OffscreenCanvas transfer'); return;
    }
    offscreenCanvas = data.canvas;
    send('status', 'Browser canvas transferred to the graphics worker');
    return;
  }
  if (data?.type === 'queue-timer-ticks') {
    interruptBatcher.enqueueTimerTicks(data.count);
    return;
  }
  if (data?.type === 'queue-futex-wakeup') {
    interruptBatcher.enqueueFutexWakeup(data.guest_address, data.count, data.bitset);
    return;
  }
  if (data?.type === 'cordial-host-event') {
    receiveHostEvent(data.event);
    return;
  }
  if (data?.type === 'launch-game') {
    try { await stageAndLaunch(data); }
    catch (error) {
      launchInProgress = false;
      send('error', error?.stack || String(error));
      send('game-exit', 'Guest launch was not completed', { code: 1 });
    }
    return;
  }
  if (data?.type !== 'start' || started) return;
  started = true;
  try {
    send('status', 'Loading Blink WebAssembly module…');
    const moduleUrl = new URL('./build/cordial-blink.mjs', import.meta.url);
    const { default: createBlinkModule } = await import(moduleUrl.href);
    blinkModule = await createBlinkModule({
      noInitialRun: true,
      ...(offscreenCanvas ? { canvas: offscreenCanvas } : {}),
      print: line => send('log', String(line)),
      printErr: line => send('log', `[stderr] ${String(line)}`),
      // The Emscripten loader requests its link-time name (blink.wasm); stage-runtime.sh
      // installs it as cordial-blink.wasm.
      locateFile: file => new URL(`./build/${file === 'blink.wasm' ? 'cordial-blink.wasm' : file}`, import.meta.url).href,
      // The C-side EM_JS integration added in the Cordial fork calls this hook.
      // It emits a typed request; no DOM API is reachable from Blink itself.
      cordialHostSend: json => {
        if (typeof json !== 'string') return -1;
        let request;
        try { request = JSON.parse(json); }
        catch (error) { send('log', `Rejected malformed host request: ${error}`); return -1; }
        sendHostRequest(request);
        // Blink syscall 4094 requires the number of UTF-8 request bytes. The
        // JSON text is passed unchanged, so this is the exact wire length.
        return new TextEncoder().encode(json).byteLength;
      },
      cordialHostResponse: receiveHostEvent,
    });
    for (const event of earlyHostEvents.splice(0)) receiveHostEvent(event);
    const memory = blinkModule.wasmMemory || blinkModule.asm?.memory;
    // Emscripten builds vary in whether they expose WebAssembly.Memory itself;
    // HEAPU8 is the supported runtime view and has the same shared backing
    // buffer when pthreads are enabled.
    const memoryBuffer = memory?.buffer || blinkModule.HEAPU8?.buffer;
    if (memoryBuffer && typeof SharedArrayBuffer !== 'undefined' && memoryBuffer instanceof SharedArrayBuffer &&
        typeof blinkModule._CordialWebHostSharedRingAddress === 'function') {
      postMessage({
        type: 'host-response-ring',
        buffer: memoryBuffer,
        address: blinkModule._CordialWebHostSharedRingAddress(),
        capacity: blinkModule._CordialWebHostSharedRingCapacity(),
        frameMax: blinkModule._CordialWebHostSharedRingFrameMax(),
      });
    } else {
      send('log', 'Shared response ring unavailable; browser host responses will use the worker message fallback.');
    }
    if (memoryBuffer && typeof SharedArrayBuffer !== 'undefined' && memoryBuffer instanceof SharedArrayBuffer &&
        typeof blinkModule._CordialWebAudioPlaybackRingAddress === 'function' &&
        typeof blinkModule._CordialWebAudioCaptureRingAddress === 'function' &&
        typeof blinkModule._CordialWebAudioRingCapacity === 'function') {
      postMessage({
        type: 'audio-shared-memory',
        buffer: memoryBuffer,
        playbackAddress: blinkModule._CordialWebAudioPlaybackRingAddress(),
        captureAddress: blinkModule._CordialWebAudioCaptureRingAddress(),
        capacity: blinkModule._CordialWebAudioRingCapacity(),
      });
    } else {
      send('log', 'Shared WebAudio rings unavailable; browser AAudio will report AAUDIO_ERROR_UNAVAILABLE.');
    }
    send('status', offscreenCanvas
      ? 'Blink ready: Android EGL/GLES3 commands use the worker-owned WebGL2 canvas.'
      : 'Blink initialized without OffscreenCanvas; browser GLES3 rendering is unavailable.');
    send('ready', 'Blink initialized');
  } catch (error) {
    send('error', error?.stack || String(error));
    started = false;
  }
});
