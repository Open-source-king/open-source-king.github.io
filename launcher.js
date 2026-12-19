import { CordialBrowserHostBridge } from './host-bridge.js';
import { BrowserStore, BUILD_ROOT, PLUGIN_ROOT, PROFILE_ROOT, SHELL_CONFIG, validProfileName } from './browser-store.js';
import { validateStoredBuild, VALIDATOR_VERSION } from './apk-validator.js';
import { SessionVault, cordialCookieStoreText, normalizeRobloxCookie } from './session-vault.js';
import { escapeHtml as safeText, highlightJson, validateFastFlags } from './fastflags-editor.js';
import { enterGameFocus, leaveGameFocus } from './keyboard-focus.js';

const $ = selector => document.querySelector(selector);
const $$ = selector => [...document.querySelectorAll(selector)];
const DEFAULTS = Object.freeze({
  appearance: 'system', profile: 'default', gamemode: true, throttle: 'visible',
  pointer_acceleration: 'always', graphics: 'automatic',
  graphics_optimization_mode: 'balanced', present_mode: 'mailbox',
  frame_rate_limit: 'display', gamepad: true, audio_output: '', audio_input: '',
  mangohud: false, vkbasalt: false, unpacked_plugins: [],
  title_bar: 'always', fullscreen_accel: 'F11', record_session: false,
  record_audio: false, close_on_leave: false, carry_launch_ticket: false
});

const store = new BrowserStore();
const vault = new SessionVault({ store });
let config = structuredClone(DEFAULTS);
let activeProfile = 'default';
let importedBuild = null;
let buildMeta = null;
let validating = null;
let guestRunning = false;
let guestExitWaiters = [];
let worker = null;
let host = null;
let runtimeReady = false;
let runtimeLaunchRequested = false;
let pendingGestureAction = null;
let toastTimer = null;
let doctorReport = '';
let diagnosticsEnabled = false;

function toast(message, timeout = 4200) {
  const node = $('#toast'); node.textContent = message; node.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { node.hidden = true; }, timeout);
}
function appendLog(message) {
  const line = String(message ?? '').replace(/\r/g, '');
  if (line.includes('[AAudio]') && line.includes('opened at')) {
    const rate = line.match(/(\d+) Hz/); if (rate) $('#audio-rate').textContent = `${Number(rate[1]).toLocaleString()} Hz (host negotiated)`;
    if (line.includes('Stereo output')) $('#audio-output-status').textContent = 'Browser AudioWorklet output active';
  }
  if (line.includes('[AAudio] Microphone permission granted')) $('#microphone-state').textContent = 'Active';
  if (line.includes('[AAudio] Microphone capture stopped')) $('#microphone-state').textContent = 'Not active';
  if (line.includes('[AAudio] Microphone unavailable')) $('#microphone-state').textContent = 'Unavailable / denied';
  const pre = $('#runtime-log');
  pre.textContent += `${pre.textContent ? '\n' : ''}${line}`;
  if (pre.textContent.length > 160000) pre.textContent = pre.textContent.slice(-120000);
  pre.scrollTop = pre.scrollHeight;
  if (diagnosticsEnabled) $('#runtime-metrics').textContent = `Last host message: ${new Date().toLocaleTimeString()}`;
}
function setLaunchStatus(text, error = false) {
  const node = $('#launch-status'); node.textContent = text; node.classList.toggle('error-text', error);
  $('#runtime-state').textContent = text;
}
function applyTheme() { document.documentElement.dataset.theme = ['light','dark','system'].includes(config.appearance) ? config.appearance : 'system'; }
function profileDir(name = activeProfile) { return `${PROFILE_ROOT}/${name}`; }

async function saveConfig() {
  config.profile = activeProfile;
  await store.saveShellConfig(config);
}
async function ensureProfile(name) {
  await store.ensureProfile(name);
  return name;
}
async function refreshProfiles() {
  const profiles = await store.listProfiles();
  const container = $('#profile-list'); container.replaceChildren();
  for (const name of profiles) {
    const button = document.createElement('button');
    button.type = 'button'; button.className = `menu-item${name === activeProfile ? ' selected' : ''}`;
    button.innerHTML = `<span class="profile-dot" aria-hidden="true">${name === activeProfile ? '●' : '○'}</span><span></span>`;
    button.lastElementChild.textContent = name;
    button.addEventListener('click', () => void switchProfile(name));
    container.append(button);
  }
  $('#profile-label').textContent = activeProfile;
  // The native launcher only shows a caption when the selected profile has
  // something actionable to say (e.g. a pinned build); do not add a generic
  // profile label to the otherwise empty centre of the window.
  $('#profile-note').hidden = true;
  $('#profile-note').textContent = '';
  $('#settings-profile-caption').textContent = `Profile: ${activeProfile}`;
  $('#flags-path').textContent = `~/.local/share/cordial/profiles/${activeProfile}/flags.json`;
  $('#profile-popover').hidden = true;
  $('#profile-trigger').setAttribute('aria-expanded', 'false');
}

async function switchProfile(name) {
  if (!validProfileName(name)) return;
  if (worker && !$('#runtime-view').hidden) {
    toast('Stop the running game before switching profiles.'); return;
  }
  await ensureProfile(name);
  activeProfile = name;
  config.profile = name;
  await saveConfig();
  await refreshProfiles();
  await loadProfileUi();
  $('#profile-popover').hidden = true;
  toast(`Profile changed to ${name}`);
}

async function createProfile(name) {
  if (!validProfileName(name)) throw new TypeError('Profile name must use letters, numbers, hyphens, or underscores (1–64 characters).');
  const profiles = await store.listProfiles();
  if (profiles.includes(name)) throw new Error(`A profile named “${name}” already exists.`);
  await ensureProfile(name);
  await switchProfile(name);
}

async function deleteProfile() {
  if (worker && !$('#runtime-view').hidden) { toast('Stop the running game before deleting its profile.'); return; }
  const name = activeProfile;
  if (!confirm(`Delete profile “${name}” and its local app data, flags, plugins and encrypted session? This cannot be undone.`)) return;
  await store.remove(profileDir(name), true);
  const remaining = await store.listProfiles();
  activeProfile = remaining[0] || 'default';
  // Native Cordial falls back to the default profile when the last profile is
  // removed. Recreate its empty browser mirror immediately so the editor and
  // the next guest staging pass have a valid XDG profile directory.
  await ensureProfile(activeProfile);
  config.profile = activeProfile;
  await saveConfig();
  await refreshProfiles();
  await loadProfileUi();
  toast(`Deleted profile ${name}`);
}

function syncFlagHighlight() {
  const textarea = $('#flags-editor'); const pre = $('#flags-highlight');
  pre.querySelector('code').innerHTML = `${highlightJson(textarea.value)}\n`;
  pre.scrollTop = textarea.scrollTop; pre.scrollLeft = textarea.scrollLeft;
}
async function loadProfileUi() {
  const flags = await store.readText(`${profileDir()}/flags.json`).catch(error => error?.name === 'NotFoundError' ? '{}\n' : Promise.reject(error));
  $('#flags-editor').value = flags;
  syncFlagHighlight();
  $('#flags-status').textContent = 'Loaded from profile';
  await refreshSessionStatus();
  await refreshPluginsStatus();
}

async function refreshSessionStatus() {
  try {
    const record = await store.readJson(`${profileDir()}/session-cookie.enc`, null);
    $('#session-status').textContent = record ? `Encrypted session imported ${new Date(record.updated_at).toLocaleDateString()}` : 'No imported session';
  } catch { $('#session-status').textContent = 'Session status unavailable'; }
  $('#session-cookie').value = '';
}

function pluginDefaultEnabled(id) { return id !== 'fps-flex'; }
async function refreshPluginsStatus() {
  let enabled = {};
  try { enabled = await store.readJson(`${profileDir()}/plugin-enabled.json`, {}); } catch {}
  const allAllowed = enabled['*'] !== false;
  $('#plugins-enabled').checked = allAllowed;
  const list = $('#plugins-list'); list.replaceChildren();
  try {
    const entries = await store.list(PLUGIN_ROOT);
    const installed = entries.filter(entry => entry.kind === 'directory' && /^[A-Za-z0-9_-]{1,128}$/.test(entry.name));
    $('#plugins-empty').hidden = installed.length > 0;
    for (const entry of installed) {
      const row = document.createElement('label'); row.className = 'preference-row plugin-row';
      const description = document.createElement('span'); description.innerHTML = '<strong></strong><small>User-installed plugin · profile-local enablement</small>';
      description.querySelector('strong').textContent = entry.name;
      const toggle = document.createElement('input'); toggle.type = 'checkbox'; toggle.className = 'adw-switch';
      toggle.checked = allAllowed && (enabled[entry.name] ?? pluginDefaultEnabled(entry.name));
      toggle.disabled = !allAllowed;
      toggle.addEventListener('change', async () => {
        const current = await store.readJson(`${profileDir()}/plugin-enabled.json`, {});
        const defaultEnabled = pluginDefaultEnabled(entry.name);
        if (toggle.checked === defaultEnabled) delete current[entry.name];
        else current[entry.name] = toggle.checked;
        await store.writeJson(`${profileDir()}/plugin-enabled.json`, current);
        toast(`${entry.name} ${toggle.checked ? 'enabled' : 'disabled'} for ${activeProfile}.`);
      });
      row.append(description, toggle); list.append(row);
    }
  } catch {
    $('#plugins-empty').hidden = false;
    $('#plugins-empty').textContent = 'The persistent plugin store is unavailable.';
  }
}

function syncSettingsControls() {
  $$('[data-config]').forEach(control => {
    const key = control.dataset.config;
    if (control.type === 'checkbox') control.checked = !!config[key];
    else if (typeof config[key] === 'string') control.value = config[key];
  });
  $('#diagnostics-toggle').checked = diagnosticsEnabled;
  $('#vkbasalt-toggle').checked = !!config.vkbasalt;
  $('#audio-output-status').textContent = config.audio_output || 'Browser default output';
  $('#audio-input-status').textContent = config.audio_input || 'Browser default microphone';
}

async function loadSelectedBuild() {
  buildMeta = null;
  try {
    const selected = await store.readJson(`${BUILD_ROOT}/selected-build.json`, null);
    if (!selected?.sha256 || !/^[0-9a-f]{64}$/.test(selected.sha256)) { importedBuild = null; }
    else importedBuild = selected;
  } catch { importedBuild = null; }
  if (importedBuild) {
    buildMeta = await store.readJson(`${BUILD_ROOT}/.incoming/${importedBuild.sha256}/metadata.json`, null).catch(() => null);
    if (buildMeta && !importedBuild.extension) importedBuild.extension = buildMeta.extension || 'apk';
    // A package imported before validation existed (or interrupted mid-way)
    // is validated now, so it never stays "awaiting validation" forever.
    const needsValidation = buildMeta && (buildMeta.status === 'pending-validation' ||
      (buildMeta.status === 'validated-x86_64' && buildMeta.validator !== VALIDATOR_VERSION));
    if (needsValidation) { updateBuildStatus(); await runValidation(); return; }
  }
  updateBuildStatus();
}

function buildLaunchable() {
  return !!(importedBuild && buildMeta?.status === 'validated-x86_64' && buildMeta.launchable === true);
}

function updateBuildStatus(progress = null) {
  const el = $('#build-status');
  if (!importedBuild) { el.textContent = 'No browser build imported'; return; }
  const name = importedBuild.original_name || importedBuild.extension?.toUpperCase() || 'APK';
  if (progress) { el.textContent = `${name} · validating: ${progress.step}${progress.fraction > 0 ? ` (${Math.round(progress.fraction * 100)}%)` : '…'}`; return; }
  if (!buildMeta) el.textContent = `${name} · package data missing, re-import it`;
  else if (buildMeta.status === 'validated-x86_64') el.textContent = `${name} · ${buildMeta.package || 'Roblox'} ${buildMeta.version_name || ''} · ready (x86-64)`.replace(/\s+·/, ' ·');
  else if (buildMeta.status === 'rejected') el.textContent = `${name} · rejected: ${buildMeta.reason || 'validation failed'}`;
  else el.textContent = `${name} · imported, validation pending`;
}

function runValidation() {
  if (!importedBuild) return Promise.resolve();
  if (validating) return validating;
  const sha = importedBuild.sha256;
  validating = (async () => {
    try {
      setLaunchStatus('Validating the imported package…');
      buildMeta = await validateStoredBuild(store, sha, {
        onProgress: (step, fraction) => updateBuildStatus({ step, fraction }),
      });
      if (importedBuild?.sha256 === sha) {
        importedBuild.extension = buildMeta.extension;
        await store.writeJson(`${BUILD_ROOT}/selected-build.json`, importedBuild);
      }
      setLaunchStatus(buildLaunchable() ? 'Build validated. Ready to launch Roblox.' : `Package rejected: ${buildMeta.reason}`, !buildLaunchable());
    } catch (error) {
      setLaunchStatus(`Validation failed: ${error.message}`, true);
      toast(`Validation failed: ${error.message}`, 8000);
    } finally {
      validating = null;
      updateBuildStatus();
    }
  })();
  return validating;
}

async function importBuild(file) {
  const metadata = await store.importBuild(file);
  importedBuild = { sha256: metadata.sha256, extension: metadata.extension, original_name: metadata.original_name };
  buildMeta = metadata;
  await store.writeJson(`${BUILD_ROOT}/selected-build.json`, importedBuild);
  updateBuildStatus();
  toast(`Imported ${file.name}; validating…`);
  await runValidation();
}

async function saveSession() {
  const field = $('#session-cookie');
  const value = normalizeRobloxCookie(field.value);
  await vault.save(activeProfile, value);
  field.value = '';
  await refreshSessionStatus();
  toast(`Encrypted Roblox session saved to profile ${activeProfile}.`);
}
async function clearSession() {
  if (!confirm(`Clear the saved Roblox session for profile “${activeProfile}”?`)) return;
  try { await vault.clear(activeProfile); } catch (error) { if (error?.name !== 'NotFoundError') throw error; }
  await refreshSessionStatus();
  toast('Saved session cleared.');
}

function openSettings(page = 'graphics') {
  $$('.settings-nav-item').forEach(button => button.classList.toggle('active', button.dataset.settingsPage === page));
  $$('.settings-page').forEach(section => section.classList.toggle('active', section.dataset.page === page));
  $('#settings-dialog').showModal();
}
function selectSettingsPage(page) {
  $$('.settings-nav-item').forEach(button => button.classList.toggle('active', button.dataset.settingsPage === page));
  $$('.settings-page').forEach(section => section.classList.toggle('active', section.dataset.page === page));
}

async function runDiagnostics() {
  const checks = [];
  const add = (level, what, detail) => checks.push({ level, what, detail });
  add(isSecureContext ? 'ok' : 'fail', 'Secure context', isSecureContext ? 'HTTPS or localhost context.' : 'Use HTTPS or localhost for OPFS, microphone and secure APIs.');
  add(self.crossOriginIsolated && typeof SharedArrayBuffer !== 'undefined' ? 'ok' : 'fail', 'Cross-origin isolation / SharedArrayBuffer', self.crossOriginIsolated ? 'COOP/COEP isolation is active.' : 'COOP: same-origin and COEP: require-corp are required.');
  try { await navigator.storage.getDirectory(); add('ok','Origin Private File System','Persistent profile storage is available.'); }
  catch (error) { add('fail','Origin Private File System',error?.message || 'OPFS unavailable.'); }
  add(indexedDB ? 'ok' : 'fail','IndexedDB',indexedDB ? 'Available for the encrypted session-key vault.' : 'Unavailable; session encryption cannot persist.');
  add(typeof WebAssembly !== 'undefined' ? 'ok' : 'fail','WebAssembly',typeof WebAssembly !== 'undefined' ? 'Wasm runtime API exists.' : 'WebAssembly is unavailable.');
  const offscreen = typeof OffscreenCanvas !== 'undefined' && typeof HTMLCanvasElement.prototype.transferControlToOffscreen === 'function';
  add(offscreen ? 'ok' : 'fail','OffscreenCanvas',offscreen ? 'The game canvas can be transferred to the Blink worker.' : 'OffscreenCanvas transfer is unavailable; worker-owned WebGL2 rendering cannot start.');
  add(typeof AudioWorkletNode !== 'undefined' && 'AudioWorkletNode' in self ? 'ok' : 'warn','AudioWorklet',typeof AudioWorkletNode !== 'undefined' ? 'Available for browser AAudio.' : 'AudioWorklet is unavailable in this context.');
  add(typeof navigator.keyboard?.lock === 'function' ? 'ok' : 'warn','Keyboard Lock API',typeof navigator.keyboard?.lock === 'function' ? 'Available; requested after fullscreen from the Play/Focus user gesture.' : 'Unavailable in this browser; canvas focus still works, but browser-reserved shortcuts cannot be locked.');
  add(!!navigator.mediaDevices?.getUserMedia ? 'ok' : 'warn','Microphone capture API',navigator.mediaDevices?.getUserMedia ? 'Available; permission is requested only on game capture start.' : 'getUserMedia is unavailable.');
  let webgl2 = false;
  try { const c = document.createElement('canvas'); const gl = c.getContext('webgl2'); webgl2 = !!gl; gl?.getExtension('WEBGL_lose_context')?.loseContext(); } catch {}
  add(webgl2 ? 'ok' : 'fail','WebGL2',webgl2 ? 'WebGL2 context creation succeeded.' : 'WebGL2 is unavailable or blocked by the browser/GPU.');
  const blink = await assetExists('./build/cordial-blink.mjs');
  const wasm = await assetExists('./build/cordial-blink.wasm');
  add(blink && wasm ? 'ok' : 'fail','Blink browser build',blink && wasm ? 'Generated Blink Emscripten loader and Wasm file found.' : 'Missing generated web/build/cordial-blink.mjs and/or .wasm.');
  const runner = await assetExists('./build/cordial-run');
  add(runner ? 'ok' : 'fail','Guest cordial-run ELF',runner ? 'Guest loader artifact found.' : 'Missing web/build/cordial-run; build the x86-64 guest executable and stage it.');
  if (importedBuild) {
    const meta = await store.readJson(`${BUILD_ROOT}/.incoming/${importedBuild.sha256}/metadata.json`, null).catch(() => null);
    if (!meta) add('warn','Imported Roblox package','Selected build metadata is missing.');
    else if (meta.status === 'validated-x86_64') add('ok','Imported Roblox package',`${meta.original_name}: ${meta.package} ${meta.version_name || ''} validated; x86-64 libraries extracted. APK signature is present but not cryptographically verified.`);
    else if (meta.status === 'rejected') add('fail','Imported Roblox package',`${meta.original_name} was rejected: ${meta.reason}`);
    else add('warn','Imported Roblox package',`${meta.original_name} is stored but validation has not completed.`);
  } else add('warn','Roblox build store','No imported package selected.');
  add('info','Host system checks','Wayland/X11, Vulkan driver, desktop keyring, Deno, and disk-level checks require the native host and are not observable from this webpage.');
  const fails = checks.filter(c => c.level === 'fail').length;
  const warns = checks.filter(c => c.level === 'warn').length;
  $('#doctor-summary').textContent = fails ? `${fails} problem${fails === 1 ? '' : 's'} block browser runtime startup; ${warns} warning${warns === 1 ? '' : 's'}.` : warns ? `${warns} browser warning${warns === 1 ? '' : 's'}; check the details below.` : 'No browser-host problems found.';
  $('#doctor-checks').innerHTML = checks.map(item => {
    const icon = item.level === 'ok' ? '✓' : item.level === 'fail' ? '!' : item.level === 'warn' ? '!' : 'i';
    return `<div class="doctor-check"><span class="check-icon check-${item.level}">${icon}</span><div><strong>${safeText(item.what)}</strong><small>${safeText(item.detail)}</small></div><span class="check-result">${item.level.toUpperCase()}</span></div>`;
  }).join('');
  doctorReport = `Cordial Browser Diagnostics\n${new Date().toISOString()}\n\n${checks.map(c => `${c.level.toUpperCase()}  ${c.what}\n      ${c.detail}`).join('\n')}\n\nThis is not the native cordial --doctor report.`;
}
async function assetExists(url) {
  try { const response = await fetch(url, { method: 'HEAD', cache: 'no-store' }); return response.ok; }
  catch { return false; }
}

function showRuntime() {
  $('#launcher-window').hidden = true;
  $('#runtime-view').hidden = false;
  $('#runtime-view').focus?.();
  $('#cordial-canvas').focus();
}
async function activateGameFocus() {
  const result = await enterGameFocus({
    target: $('#runtime-view'),
    onStatus: status => {
      if (status.keyboardLocked) appendLog('Keyboard Lock active; game owns all lockable keys. Escape/system-reserved shortcuts remain browser-controlled.');
      else if (status.reason === 'keyboard-lock-unavailable') appendLog('Keyboard Lock API unavailable; game canvas remains focused, but browser shortcuts are not captured.');
      else if (status.reason === 'keyboard-lock-denied') appendLog(`Keyboard Lock was denied: ${status.error?.message || 'unknown browser restriction'}`);
      else if (status.reason === 'fullscreen-denied') appendLog(`Fullscreen focus request was denied: ${status.error?.message || 'unknown browser restriction'}`);
      else if (status.reason === 'fullscreen-unavailable') appendLog('Fullscreen API unavailable; game canvas remains focused without Keyboard Lock.');
    }
  });
  return result;
}
function showLauncher() {
  $('#runtime-view').hidden = true;
  $('#launcher-window').hidden = false;
}
function requestGesture(action) {
  pendingGestureAction = action;
  const message = action?.url ? 'Cordial needs to open an external website.' : 'Cordial needs a browser permission or user action.';
  toast(message, 8000);
}

async function startWorkerAndLaunch() {
  if (!importedBuild) { setLaunchStatus('No Roblox build selected. Import an APK or XAPK first.', true); return; }
  if (validating) { setLaunchStatus('Still validating the package; try again in a moment.'); return; }
  if (!buildLaunchable()) {
    if (buildMeta?.status === 'pending-validation') await runValidation();
    if (!buildLaunchable()) {
      setLaunchStatus(buildMeta?.status === 'rejected' ? `Package rejected: ${buildMeta.reason}` : 'The imported package is not launchable; re-import it.', true);
      return;
    }
  }
  if (typeof HTMLCanvasElement === 'undefined' || typeof HTMLCanvasElement.prototype.transferControlToOffscreen !== 'function') {
    setLaunchStatus('OffscreenCanvas transfer is required for browser rendering.', true);
    appendLog('Cannot launch: this browser does not support transferring the game canvas to the Blink worker.');
    return;
  }
  if (worker) {
    showRuntime();
    void activateGameFocus();
    if (runtimeReady) launchGuest();
    else runtimeLaunchRequested = true;
    return;
  }
  showRuntime();
  void activateGameFocus();
  $('#runtime-log').textContent = 'Starting Blink…';
  setLaunchStatus('Loading Blink WebAssembly…');
  try {
    worker = new Worker('./worker.js', { type: 'module' });
    $('#runtime-profile').textContent = activeProfile;
    // The host bridge transfers #cordial-canvas to the worker (a canvas can be
    // transferred only once, so the launcher must not do it as well).
    host = new CordialBrowserHostBridge({ worker, onActionRequired: requestGesture, onLog: appendLog });
    appendLog(host.offscreenCanvas ? 'OffscreenCanvas transferred to Blink worker.' : 'OffscreenCanvas transfer is unavailable; browser GLES3 rendering cannot be started.');
    const audioPrepared = host.prepareAudioFromUserGesture();
    appendLog(`AudioContext preparation: ${audioPrepared ? 'requested' : 'unavailable'}`);
    if (host.audioContext?.sampleRate) $('#audio-rate').textContent = `${host.audioContext.sampleRate.toLocaleString()} Hz (host AudioContext)`;
    appendLog(`Browser capabilities: ${JSON.stringify(host.capabilities())}`);
    worker.onmessage = ({ data }) => {
      if (data.type === 'log') { appendLog(data.message); return; }
      if (data.type === 'status') { $('#runtime-state').textContent = data.message || 'Running'; setLaunchStatus(data.message || 'Runtime active'); return; }
      if (data.type === 'ready') {
        runtimeReady = true;
        appendLog('Blink initialized; requested guest launch follows.');
        if (runtimeLaunchRequested) launchGuest();
        return;
      }
      if (data.type === 'game-started') {
        guestRunning = true;
        $('#runtime-state').textContent = 'Guest started';
        setLaunchStatus('Cordial guest process started.');
        return;
      }
      if (data.type === 'game-exit') {
        guestRunning = false;
        for (const resolve of guestExitWaiters.splice(0)) resolve();
        $('#runtime-state').textContent = 'Guest exited';
        setLaunchStatus(`Guest exited (${data.code ?? 'unknown status'}).`, data.code !== 0);
        if (config.close_on_leave === true) void stopRuntime(true);
        return;
      }
      if (data.type === 'error') {
        guestRunning = false;
        for (const resolve of guestExitWaiters.splice(0)) resolve();
        appendLog(`ERROR: ${data.message}`);
        $('#runtime-state').textContent = 'Startup failed';
        setLaunchStatus('Browser runtime startup failed. Open Logs or Browser Diagnostics for details.', true);
        runtimeLaunchRequested = false;
        return;
      }
      if (data.type === 'interrupt-batch') { try { host?.acceptWorkerInterruptBatch(data.data); } catch (error) { appendLog(`Rejected interrupt batch: ${error.message}`); } return; }
      if (data.type === 'host-response-ring') { try { host?.attachSharedResponseRing(data); } catch (error) { appendLog(`Host ring attachment failed: ${error.message}`); } return; }
      if (data.type === 'audio-shared-memory') { try { host?.attachAudioSharedMemory(data); } catch (error) { appendLog(`Audio ring attachment failed: ${error.message}`); } return; }
      if (data.type === 'cordial-host-request') appendLog('Guest requested a browser host operation.');
    };
    worker.onerror = event => {
      appendLog(`Worker error: ${event.message || 'unknown error'}`);
      setLaunchStatus('Blink worker failed.', true);
    };
    runtimeLaunchRequested = true;
    worker.postMessage({ type: 'start' });
  } catch (error) {
    appendLog(error?.stack || String(error));
    setLaunchStatus('Unable to start Blink.', true);
  }
}

function launchGuest() {
  if (!worker || !runtimeReady) return;
  if (!importedBuild) {
    appendLog('No Roblox package has been imported. Use Install / Import Roblox Build… first.');
    setLaunchStatus('No Roblox build selected. Import an APK or XAPK first.', true);
    return;
  }
  runtimeLaunchRequested = false;
  setLaunchStatus('Staging profile, config and imported package into Blink…');
  worker.postMessage({
    type: 'launch-game',
    profile: activeProfile,
    build: importedBuild,
    config: structuredClone(config),
    xdgDataHome: '/home/cordial/.local/share',
    xdgConfigHome: '/home/cordial/.config'
  });
}

async function stopRuntime(returnToLauncher = true) {
  await leaveGameFocus();
  if (host) {
    try { host.requestRuntimeShutdown(); } catch {}
  }
  // The worker persists the profile (including a refreshed session cookie)
  // after the guest exits. Terminating it immediately would lose that, so give
  // it time to finish and announce game-exit.
  if (worker && guestRunning) {
    setLaunchStatus('Waiting for the game to exit and save your profile…');
    await new Promise(resolve => { guestExitWaiters.push(resolve); setTimeout(resolve, 20000); });
  }
  guestRunning = false;
  if (host) { try { host.close(); } catch {} }
  worker?.terminate(); worker = null; host = null;
  const oldCanvas = $('#cordial-canvas');
  if (oldCanvas?.parentNode) { const freshCanvas = oldCanvas.cloneNode(false); oldCanvas.replaceWith(freshCanvas); }
  runtimeReady = false; runtimeLaunchRequested = false;
  if (returnToLauncher) showLauncher();
  setLaunchStatus('Runtime stopped.');
}

// Event wiring
$('#profile-trigger').addEventListener('click', () => {
  const popover = $('#profile-popover'); popover.hidden = !popover.hidden;
  $('#profile-trigger').setAttribute('aria-expanded', String(!popover.hidden));
});
document.addEventListener('click', event => {
  if (!event.target.closest('.profile-menu-wrap')) { $('#profile-popover').hidden = true; $('#profile-trigger').setAttribute('aria-expanded', 'false'); }
  if (!event.target.closest('.app-menu-wrap')) { $('#app-menu-popover').hidden = true; $('#app-menu-trigger').setAttribute('aria-expanded', 'false'); }
});
$('#new-profile').addEventListener('click', () => {
  $('#profile-name').value = ''; $('#profile-error').hidden = true;
  $('#profile-dialog-title').textContent = 'New Profile'; $('#profile-save').textContent = 'Create';
  $('#profile-dialog').showModal(); $('#profile-name').focus();
});
$('#profile-form').addEventListener('submit', async event => {
  event.preventDefault();
  try { await createProfile($('#profile-name').value.trim()); $('#profile-dialog').close(); }
  catch (error) { $('#profile-error').textContent = error.message; $('#profile-error').hidden = false; }
});
$('#delete-profile').addEventListener('click', () => void deleteProfile().catch(error => toast(error.message)));
$('#app-menu-trigger').addEventListener('click', () => {
  const popover = $('#app-menu-popover'); popover.hidden = !popover.hidden;
  $('#app-menu-trigger').setAttribute('aria-expanded', String(!popover.hidden));
});
$('#settings-open').addEventListener('click', () => { $('#app-menu-popover').hidden = true; openSettings(); });
$('#doctor-open').addEventListener('click', async () => { $('#app-menu-popover').hidden = true; await runDiagnostics(); $('#doctor-dialog').showModal(); });
$('#about-open').addEventListener('click', () => { $('#app-menu-popover').hidden = true; $('#about-dialog').showModal(); });
$('#about-close').addEventListener('click', () => $('#about-dialog').close());
$('#settings-close').addEventListener('click', () => $('#settings-dialog').close());
$$('.settings-nav-item').forEach(button => button.addEventListener('click', () => selectSettingsPage(button.dataset.settingsPage)));
$$('[data-config]').forEach(control => control.addEventListener('change', async () => {
  const key = control.dataset.config;
  config[key] = control.type === 'checkbox' ? control.checked : control.value;
  if (key === 'appearance') applyTheme();
  try { await saveConfig(); toast(`${key.replaceAll('_',' ')} saved`); }
  catch (error) { toast(`Could not save settings: ${error.message}`); }
}));
$('#plugins-enabled').addEventListener('change', async event => {
  const current = await store.readJson(`${profileDir()}/plugin-enabled.json`, {});
  if (event.target.checked) delete current['*']; // absence means enabled in Cordial
  else current['*'] = false;
  await store.writeJson(`${profileDir()}/plugin-enabled.json`, current);
  await refreshPluginsStatus();
  toast(event.target.checked ? 'Plugins enabled for this profile.' : 'Plugins disabled for this profile.');
});
$('#diagnostics-toggle').addEventListener('change', event => { diagnosticsEnabled = event.target.checked; });
$('#open-doctor-from-settings').addEventListener('click', async () => { await runDiagnostics(); $('#doctor-dialog').showModal(); });
$('#flags-editor').addEventListener('input', syncFlagHighlight);
$('#flags-editor').addEventListener('scroll', syncFlagHighlight);
$('#flags-apply').addEventListener('click', async () => {
  try {
    const parsed = validateFastFlags($('#flags-editor').value);
    await store.writeText(`${profileDir()}/flags.json`, `${JSON.stringify(parsed, null, 2)}\n`);
    $('#flags-status').textContent = 'Saved'; toast('FastFlags saved; they apply on the next launch.');
  } catch (error) { $('#flags-status').textContent = 'Invalid JSON'; toast(`FastFlags not saved: ${error.message}`); }
});
$('#flags-clear').addEventListener('click', () => { $('#flags-editor').value = '{}\n'; syncFlagHighlight(); $('#flags-status').textContent = 'Not saved'; });
$('#flags-import').addEventListener('click', () => $('#flags-picker').click());
$('#flags-picker').addEventListener('change', async event => {
  const file = event.target.files?.[0]; event.target.value = ''; if (!file) return;
  try { const text = await file.text(); JSON.parse(text); $('#flags-editor').value = text; syncFlagHighlight(); $('#flags-status').textContent = 'Imported; press Apply'; }
  catch (error) { toast(`Could not import JSON: ${error.message}`); }
});
$('#session-save').addEventListener('click', () => void saveSession().catch(error => toast(error.message)));
$('#session-clear').addEventListener('click', () => void clearSession().catch(error => toast(error.message)));
$('#import-build').addEventListener('click', () => $('#build-picker').click());
$('#build-picker').addEventListener('change', async event => {
  const file = event.target.files?.[0]; event.target.value = ''; if (!file) return;
  try { await importBuild(file); } catch (error) { toast(`Import failed: ${error.message}`); }
});
$('#play-button').addEventListener('click', () => void startWorkerAndLaunch());
$('#doctor-close').addEventListener('click', () => $('#doctor-dialog').close());
$('#doctor-refresh').addEventListener('click', () => void runDiagnostics());
$('#doctor-copy').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText(doctorReport); toast('Browser diagnostics copied.'); }
  catch { toast('Clipboard permission unavailable; select and copy the report is not supported in this view.'); }
});
$('#runtime-focus').addEventListener('click', () => { void activateGameFocus(); });
$('#runtime-logs-toggle').addEventListener('click', () => { $('#runtime-drawer').hidden = !$('#runtime-drawer').hidden; });
$('#runtime-drawer-close').addEventListener('click', () => { $('#runtime-drawer').hidden = true; });
$('#runtime-settings-toggle').addEventListener('click', () => openSettings('graphics'));
$('#runtime-return').addEventListener('click', () => void stopRuntime(true));
document.addEventListener('fullscreenchange', () => {
  if (!document.fullscreenElement) {
    try { navigator.keyboard?.unlock?.(); } catch {}
  }
});

async function boot() {
  try {
    config = await store.loadShellConfig(DEFAULTS);
    const names = await store.listProfiles();
    if (!names.length) await ensureProfile('default');
    activeProfile = validProfileName(config.profile) ? config.profile : 'default';
    await ensureProfile(activeProfile);
    config.profile = activeProfile;
    applyTheme();
    applyBranding();
    await saveConfig();
    await refreshProfiles();
    await loadProfileUi();
    await loadSelectedBuild();
    syncSettingsControls();
    $('#audio-rate').textContent = 'Not negotiated until the AudioContext opens';
    $('#microphone-state').textContent = 'Not active';
    $('#launch-status').textContent = 'Choose a profile, then launch Roblox.';
  } catch (error) {
    setLaunchStatus(`Browser storage initialization failed: ${error.message}`, true);
    toast('Persistent browser storage is not available. Open Browser Diagnostics for details.', 8000);
  }
}
void boot();

function applyBranding() {
  const today = new Date();
  const override = new URL(location.href).searchParams.get('brand')?.trim().toLowerCase();
  const frostbite = override === 'frostbite' || (override !== 'cordial' &&
    ((today.getMonth() === 11 && today.getDate() === 21) || (today.getMonth() === 3 && today.getDate() === 1)));
  const name = frostbite ? 'Frostbite' : 'Cordial';
  document.documentElement.dataset.brand = frostbite ? 'frostbite' : 'cordial';
  document.querySelectorAll('.brand-icon').forEach(icon => { icon.src = frostbite ? './assets/frostbite.svg' : './assets/cordial.svg'; });
  document.title = name;
  $$('.about-brand-name, .runtime-brand-name, .shell-brand-name').forEach(node => { node.textContent = name; });
}
