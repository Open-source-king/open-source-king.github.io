/* Cordial Web browser host bridge.
 * Message protocol is deliberately transport-neutral: a Cordial HostRequest
 * enters from the runtime worker and a HostEvent response leaves this bridge.
 * File pickers, folder pickers, fullscreen and popup actions are surfaced to
 * the main thread because browsers require a fresh user activation for them.
 */

export function normalizeRelativePath(path) {
  if (typeof path !== 'string' || path.length === 0 || path.includes('\0') ||
      path.startsWith('/') || path.startsWith('\\') || /^[a-zA-Z]:/.test(path)) {
    throw new TypeError('Invalid relative storage path');
  }
  const parts = path.split(/[\\/]/);
  if (parts.some(part => !part || part === '.' || part === '..' || part.includes(':'))) {
    throw new TypeError('Invalid relative storage path');
  }
  return parts;
}

export function validateExternalUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new TypeError('Invalid external URL'); }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new TypeError('Only HTTP(S) external links are allowed');
  }
  if (!url.hostname || url.username || url.password) {
    throw new TypeError('Invalid external URL authority');
  }
  return url.href;
}

export function validateWebSocketUrl(value, { allowInsecureLocalhost = true } = {}) {
  let url;
  try { url = new URL(value); } catch { throw new TypeError('Invalid WebSocket relay URL'); }
  if (!url.hostname || url.username || url.password) {
    throw new TypeError('Invalid WebSocket relay authority');
  }
  const localHosts = new Set(['localhost', '127.0.0.1', '[::1]']);
  if (url.protocol !== 'wss:' && !(allowInsecureLocalhost && url.protocol === 'ws:' && localHosts.has(url.hostname))) {
    throw new TypeError('TCP relay must use wss: (ws: is allowed only for localhost development)');
  }
  return url.href;
}

export function validateWebTransportUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new TypeError('Invalid WebTransport relay URL'); }
  if (url.protocol !== 'https:' || !url.hostname || url.username || url.password) {
    throw new TypeError('WebTransport relay must be an HTTPS URL without credentials');
  }
  return url.href;
}

function bytesFrom(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  if (Array.isArray(value) && value.every(n => Number.isInteger(n) && n >= 0 && n <= 255)) return Uint8Array.from(value);
  throw new TypeError('Expected binary bytes');
}

function tagged(type, data) { return data === undefined ? { type } : { type, data }; }


export class SharedHostResponseRing {
  constructor({ buffer, address, capacity, frameMax }) {
    if (!(buffer instanceof SharedArrayBuffer)) throw new TypeError('Host response ring requires SharedArrayBuffer memory');
    if (!Number.isInteger(address) || address < 0 || address % 4 !== 0 ||
        !Number.isInteger(capacity) || capacity < 2 ||
        !Number.isInteger(frameMax) || frameMax < 1) {
      throw new TypeError('Invalid host response ring layout');
    }
    this.buffer = buffer;
    this.address = address;
    this.capacity = capacity;
    this.frameMax = frameMax;
    this.header = new Int32Array(buffer, address, 2);
    this.view = new DataView(buffer);
    this.bytes = new Uint8Array(buffer);
    this.headerBytes = 8;
    this.frameStride = 4 + frameMax;
    const required = address + this.headerBytes + capacity * this.frameStride;
    if (required > buffer.byteLength) throw new RangeError('Host response ring is outside shared WebAssembly memory');
  }

  enqueue(event) {
    const payload = new TextEncoder().encode(JSON.stringify(event));
    if (!payload.length || payload.length > this.frameMax) return false;
    const head = Atomics.load(this.header, 0) >>> 0;
    const tail = Atomics.load(this.header, 1) >>> 0;
    if (head >= this.capacity || tail >= this.capacity) throw new Error('Host response ring indices are corrupt');
    const next = (head + 1) % this.capacity;
    if (next === tail) return false;
    const frame = this.address + this.headerBytes + head * this.frameStride;
    this.view.setUint32(frame, payload.length, true);
    this.bytes.set(payload, frame + 4);
    Atomics.store(this.header, 0, next);
    Atomics.notify(this.header, 0, 1);
    return true;
  }
}

export class CordialBrowserHostBridge {
  constructor({ worker, scope = globalThis, onActionRequired = null, onLog = () => {} }) {
    if (!worker || typeof worker.postMessage !== 'function') throw new TypeError('A runtime worker is required');
    this.worker = worker;
    this.scope = scope;
    this.hasActionHandler = typeof onActionRequired === 'function';
    this.onActionRequired = this.hasActionHandler ? onActionRequired : () => {};
    this.onLog = onLog;
    this.offscreenCanvas = null;
    // Transfer the rendering canvas before Emscripten is instantiated.  The
    // worker owns the WebGL context; the main thread retains DOM/layout/input
    // ownership and never attempts to acquire a second context.
    const canvas = scope.document?.getElementById?.('cordial-canvas');
    if (canvas && typeof canvas.transferControlToOffscreen === 'function') {
      try {
        this.offscreenCanvas = canvas.transferControlToOffscreen();
        worker.postMessage({ type: 'cordial-offscreen-canvas', canvas: this.offscreenCanvas }, [this.offscreenCanvas]);
      } catch (error) {
        this.onLog?.(`OffscreenCanvas transfer unavailable; GLES3/WebGL2 worker rendering disabled: ${error?.message || error}`);
      }
    }
    this.pendingGesture = null;
    this.audioSharedMemory = null;
    this.audioRingLayout = null;
    this.audioContext = null;
    this.audioNode = null;
    this.audioGraphPromise = null;
    this.audioSource = null;
    this.audioMicStream = null;
    this.audioMicPromise = null;
    this.audioMicOwners = new Set();
    this.audioMicStartingOwners = new Set();
    this.audioOpenStreams = new Map();
    this.visibleDirectory = null;
    this.tcpSockets = new Map();
    this.udpSockets = new Map();
    this.selectedFiles = new Map();
    this.nextFileToken = 1;
    this.opfsPromise = null;
    this.sharedResponseRing = null;
    this.surface = null;
    this.surfaceResizeObserver = null;
    this.surfaceListeners = [];
    this.pendingHostEvents = [];
    this.responseRetryTimer = null;
    this.closed = false;
    this._message = event => { void this._handle(event.data).catch(error => this.onLog(`Host bridge: ${error?.stack || error}`)); };
    worker.addEventListener?.('message', this._message);
    if (!worker.addEventListener) worker.onmessage = this._message;
  }

  capabilities() {
    let webgl2 = false;
    try {
      const probe = this.scope.document?.createElement?.('canvas');
      const context = probe?.getContext?.('webgl2', { failIfMajorPerformanceCaveat: false });
      webgl2 = !!context;
      context?.getExtension?.('WEBGL_lose_context')?.loseContext?.();
    } catch { webgl2 = false; }
    return {
      apkPicker: !!this.scope.document,
      opfs: !!this.scope.navigator?.storage?.getDirectory,
      visibleDirectoryMirror: typeof this.scope.showDirectoryPicker === 'function',
      externalLinks: !!this.scope.window?.open || !!this.scope.open,
      fullscreen: !!this.scope.document?.documentElement?.requestFullscreen,
      clipboard: !!this.scope.navigator?.clipboard,
      websocketTcp: typeof this.scope.WebSocket === 'function',
      webtransportUdp: typeof this.scope.WebTransport === 'function',
      gpuWebgpu: !!this.scope.navigator?.gpu,
      gpuWebgl2: webgl2,
      browserSurface: !!this.scope.document?.getElementById,
    };
  }

  attachSharedResponseRing(layout) {
    this.sharedResponseRing = new SharedHostResponseRing(layout);
    this.onLog('Browser host response ring attached to shared WebAssembly memory');
    this.postEvent({ type: 'capabilities', data: { capabilities: this.capabilities() } });
  }

  attachAudioSharedMemory(layout) {
    const buffer = layout?.buffer;
    const capacity = Number(layout?.capacity);
    const playbackAddress = Number(layout?.playbackAddress);
    const captureAddress = Number(layout?.captureAddress);
    const headerBytes = 16;
    if (typeof SharedArrayBuffer === 'undefined' || !(buffer instanceof SharedArrayBuffer) ||
        !Number.isInteger(capacity) || capacity < 2 || (capacity & (capacity - 1)) !== 0 ||
        !Number.isInteger(playbackAddress) || !Number.isInteger(captureAddress) ||
        playbackAddress < 0 || captureAddress < 0 || playbackAddress % 4 || captureAddress % 4 ||
        playbackAddress + headerBytes + capacity * 2 * 4 > buffer.byteLength ||
        captureAddress + headerBytes + capacity * 4 > buffer.byteLength) {
      throw new TypeError('Invalid shared WebAudio ring layout');
    }
    this.audioSharedMemory = buffer;
    this.audioRingLayout = { playbackAddress, captureAddress, capacity };
    this.onLog('Bidirectional AAudio rings attached to Blink shared WebAssembly memory');
  }

  // Called synchronously by the Start button while the page still has user
  // activation. The context is reused when the guest later opens AAudio.
  prepareAudioFromUserGesture() {
    const AudioContextCtor = this.scope.AudioContext || this.scope.webkitAudioContext;
    if (!AudioContextCtor) return false;
    try {
      if (!this.audioContext || this.audioContext.state === 'closed') {
        this.audioContext = new AudioContextCtor({ latencyHint: 'interactive' });
      }
      const resumed = this.audioContext.resume?.();
      if (resumed && typeof resumed.catch === 'function') {
        resumed.catch(error => this.onLog(`AudioContext resume deferred: ${error?.message || error}`));
      }
      return true;
    } catch (error) {
      this.onLog(`AudioContext could not be prepared: ${error?.message || error}`);
      return false;
    }
  }

  async _ensureAudioGraph() {
    if (!this.audioSharedMemory || !this.audioRingLayout) {
      throw new Error('Blink shared audio memory is unavailable; rebuild Blink with pthread/shared-memory support');
    }
    if (this.scope.crossOriginIsolated === false || typeof SharedArrayBuffer === 'undefined') {
      throw new Error('Browser audio requires cross-origin isolation and SharedArrayBuffer (COOP/COEP)');
    }
    if (!this.audioGraphPromise) {
      this.audioGraphPromise = (async () => {
        const AudioContextCtor = this.scope.AudioContext || this.scope.webkitAudioContext;
        if (!AudioContextCtor) throw new Error('Web Audio is unavailable');
        if (!this.audioContext || this.audioContext.state === 'closed') {
          this.audioContext = new AudioContextCtor({ latencyHint: 'interactive' });
        }
        if (!this.audioNode) {
          if (!this.audioContext.audioWorklet?.addModule) throw new Error('AudioWorklet is unavailable');
          await this.audioContext.audioWorklet.addModule(new URL('./audio-worklet.js', import.meta.url).href);
          const NodeCtor = this.scope.AudioWorkletNode || globalThis.AudioWorkletNode;
          if (typeof NodeCtor !== 'function') throw new Error('AudioWorkletNode is unavailable');
          const layout = this.audioRingLayout;
          this.audioNode = new NodeCtor(this.audioContext, 'cordial-audio', {
            numberOfInputs: 1,
            numberOfOutputs: 1,
            outputChannelCount: [2],
            channelCount: 1,
            channelCountMode: 'explicit',
            channelInterpretation: 'speakers',
            processorOptions: {
              buffer: this.audioSharedMemory,
              playbackAddress: layout.playbackAddress,
              captureAddress: layout.captureAddress,
              capacity: layout.capacity,
            },
          });
          this.audioNode.connect(this.audioContext.destination);
        }
        if (this.audioContext.state === 'suspended') {
          try { await this.audioContext.resume(); } catch { /* autoplay may require another user gesture */ }
        }
        const sampleRate = Number(this.audioContext.sampleRate);
        if (!Number.isInteger(sampleRate) || sampleRate < 8000 || sampleRate > 384000) {
          throw new Error(`Invalid AudioContext sample rate: ${this.audioContext.sampleRate}`);
        }
        return { sample_rate: sampleRate, frames_per_burst: 128 };
      })();
    }
    try {
      return await this.audioGraphPromise;
    } catch (error) {
      this.audioGraphPromise = null;
      throw error;
    }
  }

  async _audioOpen(requestId, data) {
    const streamId = Number(data.stream_id);
    const direction = Number(data.direction);
    const channels = Number(data.channel_count);
    if (!Number.isInteger(streamId) || streamId <= 0 || this.audioOpenStreams.has(streamId) ||
        !((direction === 0 && channels === 2) || (direction === 1 && channels === 1))) {
      throw new TypeError('Invalid browser AAudio stream parameters');
    }
    const negotiated = await this._ensureAudioGraph();
    this.audioOpenStreams.set(streamId, direction);
    this.onLog?.(`[AAudio] ${direction === 0 ? 'Stereo output' : 'Mono input'} stream opened at ${negotiated.sample_rate} Hz`);
    this.respond(requestId, tagged('audio', negotiated));
  }

  async _requestMicrophone(streamId, requestedSampleRate = 48000) {
    if (this.audioMicStream) {
      this.audioMicOwners.add(streamId);
      return;
    }
    if (!this.audioMicPromise) {
      this.audioMicPromise = (async () => {
        const mediaDevices = this.scope.navigator?.mediaDevices;
        if (!mediaDevices?.getUserMedia) throw new Error('Microphone capture is unavailable in this browser context');
        const stream = await mediaDevices.getUserMedia({ audio: { channelCount: 1, sampleRate: requestedSampleRate } });
        if (this.audioMicStartingOwners.size === 0) {
          for (const track of stream.getTracks()) track.stop();
          const error = new Error('Microphone activation was cancelled because the input stream stopped');
          error.name = 'AbortError';
          throw error;
        }
        try {
          const source = this.audioContext.createMediaStreamSource(stream);
          source.connect(this.audioNode);
          this.audioMicStream = stream;
          this.audioSource = source;
        } catch (error) {
          for (const track of stream.getTracks()) track.stop();
          throw error;
        }
      })().finally(() => { this.audioMicPromise = null; });
    }
    await this.audioMicPromise;
    if (!this.audioMicStartingOwners.has(streamId)) {
      if (this.audioMicStartingOwners.size === 0 && this.audioMicOwners.size === 0) this._stopMicrophone();
      const error = new Error('Input stream stopped before microphone activation completed');
      error.name = 'AbortError';
      throw error;
    }
    this.audioMicOwners.add(streamId);
  }

  async _audioStartInput(requestId, data) {
    const streamId = Number(data.stream_id);
    if (this.audioOpenStreams.get(streamId) !== 1) throw new TypeError('Input AAudio stream is not open');
    await this._ensureAudioGraph();
    // getUserMedia is requested only when AAudio transitions to STARTED. A
    // denied/unavailable permission rejects this HostCommand immediately and
    // Rust maps it to AAUDIO_ERROR_UNAVAILABLE. The pending-owner marker lets
    // stop/close cancel a still-prompting browser request without leaking a
    // late microphone track into a stopped stream.
    this.audioMicStartingOwners.add(streamId);
    try {
      await this._requestMicrophone(streamId, Number(data.requested_sample_rate) || 48000);
      this.onLog?.('[AAudio] Microphone permission granted; mono capture active');
      this.respond(requestId, tagged('unit'));
    } catch (error) {
      this.onLog?.(`[AAudio] Microphone unavailable: ${error?.message || error}`);
      throw error;
    } finally {
      this.audioMicStartingOwners.delete(streamId);
    }
  }

  _stopMicrophone() {
    try { this.audioSource?.disconnect?.(); } catch { /* already disconnected */ }
    this.audioSource = null;
    if (this.audioMicStream) {
      for (const track of this.audioMicStream.getTracks()) track.stop();
    }
    this.audioMicStream = null;
    this.audioMicOwners.clear();
  }

  async _audioStopInput(requestId, data) {
    const streamId = Number(data.stream_id);
    this.audioMicStartingOwners.delete(streamId);
    this.audioMicOwners.delete(streamId);
    if (this.audioMicStream && this.audioMicOwners.size === 0 && this.audioMicStartingOwners.size === 0) this._stopMicrophone();
    this.onLog?.('[AAudio] Microphone capture stopped');
    this.respond(requestId, tagged('unit'));
  }

  async _audioClose(requestId, data) {
    const streamId = Number(data.stream_id);
    this.audioMicStartingOwners.delete(streamId);
    this.audioMicOwners.delete(streamId);
    if (this.audioMicStream && this.audioMicOwners.size === 0 && this.audioMicStartingOwners.size === 0) this._stopMicrophone();
    this.audioOpenStreams.delete(streamId);
    if (this.audioOpenStreams.size === 0) {
      this._stopMicrophone();
      try { this.audioNode?.disconnect?.(); } catch { /* ignore */ }
      this.audioNode = null;
      if (this.audioContext && this.audioContext.state !== 'closed') {
        try { await this.audioContext.close(); } catch { /* best effort */ }
      }
      this.audioContext = null;
      this.audioGraphPromise = null;
    }
    this.respond(requestId, tagged('unit'));
  }

  postEvent(event, transfer = []) {
    if (this.closed) return;
    if (this.sharedResponseRing) {
      if (!this.pendingHostEvents.length && this.sharedResponseRing.enqueue(event)) return;
      if (this.pendingHostEvents.length >= 32) {
        this.onLog('Host response backlog is full; closing the affected transport is recommended');
        return;
      }
      this.pendingHostEvents.push(event);
      this._scheduleResponseFlush();
      return;
    }
    this.worker.postMessage({ type: 'cordial-host-event', event }, transfer);
  }

  _scheduleResponseFlush() {
    if (this.responseRetryTimer !== null || !this.pendingHostEvents.length) return;
    const schedule = this.scope.setTimeout || globalThis.setTimeout;
    this.responseRetryTimer = schedule(() => {
      this.responseRetryTimer = null;
      while (this.pendingHostEvents.length) {
        if (!this.sharedResponseRing?.enqueue(this.pendingHostEvents[0])) break;
        this.pendingHostEvents.shift();
      }
      if (this.pendingHostEvents.length) this._scheduleResponseFlush();
    }, 8);
  }

  // Scheduler notifications enter the runtime worker as small messages; the
  // worker aggregates them before one batch returns to this main-thread bridge.
  enqueueTimerTicks(count = 1) {
    if (!Number.isSafeInteger(count) || count < 1 || count > 0xffffffff) {
      throw new TypeError('Timer tick count must be a positive uint32');
    }
    this.worker.postMessage({ type: 'queue-timer-ticks', count });
  }

  enqueueFutexWakeup(guestAddress, count = 1, bitset = 0xffffffff) {
    let address;
    try {
      if (typeof guestAddress === 'bigint') address = guestAddress;
      else if (typeof guestAddress === 'number' && Number.isSafeInteger(guestAddress)) address = BigInt(guestAddress);
      else if (typeof guestAddress === 'string' && /^(?:0x[0-9a-f]+|[0-9]+)$/i.test(guestAddress)) address = BigInt(guestAddress);
      else throw new Error();
    } catch { throw new TypeError('Futex guest address must be an integer'); }
    if (address < 0n || address > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new RangeError('Futex guest address is outside the supported user range');
    }
    if (!Number.isInteger(count) || count < 1 || count > 0xffffffff ||
        !Number.isInteger(bitset) || bitset < 0 || bitset > 0xffffffff) {
      throw new TypeError('Futex wake count and bitset must be uint32 values');
    }
    this.worker.postMessage({
      type: 'queue-futex-wakeup', guest_address: Number(address), count, bitset,
    });
  }

  // Called by the page's worker message handler after the worker has coalesced
  // its notifications. This remains the sole JS producer of the C shared ring.
  acceptWorkerInterruptBatch(data) {
    if (!data || !Number.isInteger(data.timer_ticks) || data.timer_ticks < 0 ||
        data.timer_ticks > 0xffffffff || !Array.isArray(data.futex_wakeups) ||
        data.futex_wakeups.length > 128) {
      throw new TypeError('Invalid worker interrupt batch');
    }
    for (const wakeup of data.futex_wakeups) {
      if (!wakeup || !Number.isSafeInteger(wakeup.guest_address) || wakeup.guest_address < 0 ||
          !Number.isInteger(wakeup.count) || wakeup.count < 1 || wakeup.count > 0xffffffff ||
          !Number.isInteger(wakeup.bitset) || wakeup.bitset < 0 || wakeup.bitset > 0xffffffff) {
        throw new TypeError('Invalid worker futex wakeup');
      }
    }
    this.postEvent({ type: 'interrupt-batch', data });
  }

  respond(requestId, result) {
    this.postEvent({ type: 'response', data: { request_id: requestId, result } });
  }

  fail(requestId, code, message) {
    this.respond(requestId, tagged('error', { code, message: String(message).slice(0, 2048) }));
  }

  async _handle(message) {
    if (!message || message.type !== 'cordial-host-request') return;
    const request = message.request || message;
    const requestId = Number(request.request_id ?? request.requestId);
    if (!Number.isSafeInteger(requestId) || requestId < 0) return;
    const command = request.command;
    if (!command || typeof command.type !== 'string') {
      this.fail(requestId, 'invalid-request', 'Missing command type');
      return;
    }
    const data = command.data || {};
    try {
      switch (command.type) {
        case 'log':
          this.onLog(`[${data.level || 'info'}] ${data.message || ''}`);
          this.respond(requestId, tagged('unit'));
          break;
        case 'read-file': await this._readFile(requestId, data.path, data.offset || 0, data.max_bytes); break;
        case 'read-file-chunk': await this._readFile(requestId, data.path, data.offset || 0, data.max_bytes); break;
        case 'read-selected-file': await this._readSelectedFile(requestId, data.token, data.offset || 0, data.max_bytes); break;
        case 'write-file': await this._writeFile(requestId, data.path, data.bytes); break;
        case 'write-file-chunk': await this._writeFileChunk(requestId, data.path, data.offset || 0, data.bytes, !!data.truncate); break;
        case 'read-clipboard':
          this.pendingGesture = { kind: 'read-clipboard', requestId };
          this.onActionRequired({ kind: 'read-clipboard', run: () => this.readClipboardFromUserGesture() });
          break;
        case 'write-clipboard':
          this.pendingGesture = { kind: 'write-clipboard', requestId, text: String(data.text ?? '') };
          this.onActionRequired({ kind: 'write-clipboard', run: () => this.writeClipboardFromUserGesture() });
          break;
        case 'make-directory': await this._makeDirectory(requestId, data.path); break;
        case 'read-directory': await this._readDirectory(requestId, data.path || ''); break;
        case 'remove-entry': await this._removeEntry(requestId, data.path, !!data.recursive); break;
        case 'stat': await this._stat(requestId, data.path); break;
        case 'select-apk':
          this.pendingGesture = { kind: 'select-apk', requestId };
          this.onActionRequired({ kind: 'select-apk', run: () => this.selectApkFromUserGesture() });
          break;
        case 'choose-visible-directory':
          this.pendingGesture = { kind: 'choose-directory', requestId, suggestedName: data.suggested_name || 'Roblox-Web' };
          this.onActionRequired({ kind: 'choose-visible-directory', run: () => this.chooseDirectoryFromUserGesture() });
          break;
        case 'flush-visible-mirror': await this._flushMirror(requestId, data.files || []); break;
        case 'open-external': {
          const url = validateExternalUrl(data.url);
          this.pendingGesture = { kind: 'open-external', requestId, url };
          this.onActionRequired({ kind: 'open-external', url, run: () => this.openExternalFromUserGesture() });
          break;
        }
        case 'set-fullscreen':
          this.pendingGesture = { kind: 'fullscreen', requestId, enabled: !!data.enabled };
          this.onActionRequired({ kind: 'fullscreen', enabled: !!data.enabled, run: () => this.setFullscreenFromUserGesture() });
          break;
        case 'create-surface': this._createSurface(requestId, data); break;
        case 'audio-open': await this._audioOpen(requestId, data); break;
        case 'audio-start-input': await this._audioStartInput(requestId, data); break;
        case 'audio-stop-input': await this._audioStopInput(requestId, data); break;
        case 'audio-close': await this._audioClose(requestId, data); break;
        case 'destroy-surface': this._destroySurface(requestId, data); break;
        case 'tcp-connect': await this._tcpConnect(requestId, data); break;
        case 'tcp-send': this._tcpSend(requestId, data); break;
        case 'tcp-close': this._tcpClose(requestId, data.socket_id); break;
        case 'udp-connect': await this._udpConnect(requestId, data); break;
        case 'udp-send': this._udpSend(requestId, data); break;
        case 'udp-close': this._udpClose(requestId, data.socket_id); break;
        default: this.fail(requestId, 'not-supported', `Unknown host command: ${command.type}`);
      }
    } catch (error) {
      const code = error?.name === 'NotAllowedError' || error?.name === 'SecurityError' ? 'permission-denied' :
        error?.name === 'QuotaExceededError' ? 'quota-exceeded' :
        error?.name === 'NotFoundError' ? 'not-found' :
        error?.name === 'AbortError' ? 'cancelled' :
        error?.name === 'NotSupportedError' ? 'not-supported' :
        error?.name === 'NetworkError' ? 'network-unavailable' :
        error?.name === 'TypeError' || error?.name === 'RangeError' ? 'invalid-request' : 'internal';
      this.fail(requestId, code, error?.message || error);
    }
  }


  _createSurface(id, data) {
    const document = this.scope.document;
    if (!document?.getElementById) throw new Error('Browser document surface is unavailable');
    const canvas = document.getElementById('cordial-canvas');
    const stage = document.getElementById('cordial-runtime-stage');
    if (!canvas || !stage) throw new Error('Cordial browser canvas elements are missing');
    const surfaceId = Number(data.surface_id);
    const width = Number(data.width);
    const height = Number(data.height);
    if (!Number.isInteger(surfaceId) || surfaceId <= 0 || surfaceId > 0xffffffff ||
        !Number.isInteger(width) || width < 1 || width > 16384 ||
        !Number.isInteger(height) || height < 1 || height > 16384) {
      throw new TypeError('Invalid browser surface dimensions or id');
    }
    if (this.surface && this.surface.surfaceId !== surfaceId) {
      throw new Error('A different Cordial browser surface is already active');
    }
    canvas.width = width;
    canvas.height = height;
    canvas.hidden = false;
    canvas.tabIndex = 0;
    canvas.dataset.rendererPreference = data.software_fallback ? 'software' : 'gles3-webgl2';
    canvas.style.width = '100%';
    canvas.style.height = '100%';
    stage.hidden = false;
    if (typeof this.scope.document.title === 'string' && typeof data.title === 'string') {
      this.scope.document.title = data.title;
    }
    this.surface = { surfaceId, canvas, stage, softwareFallback: !!data.software_fallback };

    const rect = canvas.getBoundingClientRect?.();
    const scale = Number(this.scope.devicePixelRatio || 1);
    const responseWidth = Math.max(1, rect?.width > 0 ? Math.round(rect.width * scale) : width);
    const responseHeight = Math.max(1, rect?.height > 0 ? Math.round(rect.height * scale) : height);
    // Keep the canvas backing store in device pixels. CSS controls presentation
    // size; the WebGL2 renderer will use this backing resolution for its viewport.
    canvas.width = responseWidth;
    canvas.height = responseHeight;
    this.respond(id, tagged('surface-created', {
      surface_id: surfaceId,
      width: Math.max(1, responseWidth),
      height: Math.max(1, responseHeight),
      scale_milli: Math.max(1, Math.round(scale * 1000)),
    }));

    const publishViewport = () => {
      if (!this.surface || this.surface.surfaceId !== surfaceId) return;
      const bounds = canvas.getBoundingClientRect?.();
      const ratio = Number(this.scope.devicePixelRatio || 1);
      const w = bounds?.width > 0 ? Math.max(1, Math.round(bounds.width * ratio)) : canvas.width;
      const h = bounds?.height > 0 ? Math.max(1, Math.round(bounds.height * ratio)) : canvas.height;
      if (canvas.width !== w) canvas.width = w;
      if (canvas.height !== h) canvas.height = h;
      this.postEvent({ type: 'viewport-changed', data: { width: w, height: h, scale_milli: Math.max(1, Math.round(ratio * 1000)) } });
    };
    if (typeof this.scope.ResizeObserver === 'function') {
      this.surfaceResizeObserver = new this.scope.ResizeObserver(publishViewport);
      this.surfaceResizeObserver.observe(canvas);
    }
    const pointerCoords = event => {
      const bounds = canvas.getBoundingClientRect();
      const sx = bounds.width > 0 ? canvas.width / bounds.width : 1;
      const sy = bounds.height > 0 ? canvas.height / bounds.height : 1;
      return {
        x_milli: Math.round((event.clientX - bounds.left) * sx * 1000),
        y_milli: Math.round((event.clientY - bounds.top) * sy * 1000),
      };
    };
    const pointerType = event => event.pointerType === 'mouse' ? 0 : 1;
    const pointer = (event, action, extra = {}) => {
      const position = pointerCoords(event);
      this.postEvent({ type: 'surface-pointer', data: {
        pointer_id: Number(event.pointerId || 0), pointer_type: pointerType(event), action,
        ...position, button: Number(event.button ?? 0), delta_x_milli: 0, delta_y_milli: 0,
        time_ms: Math.max(0, Math.round(event.timeStamp || 0)), ...extra,
      }});
    };
    const pointerMove = event => pointer(event, 0);
    const pointerDown = event => {
      canvas.focus?.({ preventScroll: true });
      try { canvas.setPointerCapture?.(event.pointerId); } catch {}
      pointer(event, 1);
    };
    const pointerUp = event => pointer(event, 2);
    const pointerCancel = event => pointer(event, 3);
    const wheel = event => {
      const position = pointerCoords(event);
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? canvas.height : 1;
      this.postEvent({ type: 'surface-pointer', data: {
        pointer_id: 0, pointer_type: 0, action: 4, ...position, button: 0,
        delta_x_milli: Math.round(event.deltaX * unit / 100 * 1000),
        delta_y_milli: Math.round(-event.deltaY * unit / 100 * 1000),
        time_ms: Math.max(0, Math.round(event.timeStamp || 0)),
      }});
      event.preventDefault?.();
    };
    const evdev = code => {
      if (/^Key[A-Z]$/.test(code)) {
        const map = { KeyA:30,KeyB:48,KeyC:46,KeyD:32,KeyE:18,KeyF:33,KeyG:34,KeyH:35,KeyI:23,KeyJ:36,KeyK:37,KeyL:38,KeyM:50,KeyN:49,KeyO:24,KeyP:25,KeyQ:16,KeyR:19,KeyS:31,KeyT:20,KeyU:22,KeyV:47,KeyW:17,KeyX:45,KeyY:21,KeyZ:44 };
        return map[code] || 0;
      }
      if (/^Digit[0-9]$/.test(code)) return ({Digit1:2,Digit2:3,Digit3:4,Digit4:5,Digit5:6,Digit6:7,Digit7:8,Digit8:9,Digit9:10,Digit0:11})[code] || 0;
      if (/^Numpad[0-9]$/.test(code)) return ({Numpad0:82,Numpad1:79,Numpad2:80,Numpad3:81,Numpad4:75,Numpad5:76,Numpad6:77,Numpad7:71,Numpad8:72,Numpad9:73})[code] || 0;
      return ({Escape:1,Backspace:14,Tab:15,Enter:28,Space:57,Minus:12,Equal:13,BracketLeft:26,BracketRight:27,Backslash:43,Semicolon:39,Quote:40,Backquote:41,Comma:51,Period:52,Slash:53,CapsLock:58,F1:59,F2:60,F3:61,F4:62,F5:63,F6:64,F7:65,F8:66,F9:67,F10:68,F11:87,F12:88,PrintScreen:99,ScrollLock:70,Pause:119,Insert:110,Home:102,PageUp:104,Delete:111,End:107,PageDown:109,ArrowRight:106,ArrowLeft:105,ArrowDown:108,ArrowUp:103,ShiftLeft:42,ShiftRight:54,ControlLeft:29,ControlRight:97,AltLeft:56,AltRight:100,MetaLeft:125,MetaRight:126})[code] || 0;
    };
    const key = (event, down) => {
      const code = evdev(event.code);
      if (!code) return;
      const modifiers = (event.shiftKey ? 1 : 0) | (event.altKey ? 2 : 0) |
        (event.ctrlKey ? 0x1000 : 0) | (event.getModifierState?.('CapsLock') ? 0x100000 : 0);
      this.postEvent({ type: 'surface-key', data: {
        down, evdev_code: code, modifiers,
        time_ms: Math.max(0, Math.round(event.timeStamp || 0)),
      }});
      if (['Space','ArrowUp','ArrowDown','ArrowLeft','ArrowRight','Tab'].includes(event.code)) event.preventDefault?.();
    };
    const keyDown = event => key(event, true);
    const keyUp = event => key(event, false);
    canvas.addEventListener?.('pointermove', pointerMove);
    canvas.addEventListener?.('pointerdown', pointerDown);
    canvas.addEventListener?.('pointerup', pointerUp);
    canvas.addEventListener?.('pointercancel', pointerCancel);
    canvas.addEventListener?.('wheel', wheel, { passive: false });
    canvas.addEventListener?.('keydown', keyDown);
    canvas.addEventListener?.('keyup', keyUp);
    canvas.addEventListener?.('contextmenu', event => event.preventDefault());
    this.surfaceListeners.push(
      ['pointermove', pointerMove, canvas], ['pointerdown', pointerDown, canvas],
      ['pointerup', pointerUp, canvas], ['pointercancel', pointerCancel, canvas],
      ['wheel', wheel, canvas], ['keydown', keyDown, canvas], ['keyup', keyUp, canvas],
    );

    const visibility = () => this.postEvent({ type: 'visibility-changed', data: { visible: !document.hidden } });
    const fullscreen = () => this.postEvent({ type: 'fullscreen-changed', data: { enabled: document.fullscreenElement === canvas || document.fullscreenElement === stage } });
    const pagehide = () => this.postEvent({ type: 'runtime-shutdown' });
    document.addEventListener?.('visibilitychange', visibility);
    document.addEventListener?.('fullscreenchange', fullscreen);
    this.scope.addEventListener?.('pagehide', pagehide);
    this.surfaceListeners.push(['visibilitychange', visibility], ['fullscreenchange', fullscreen]);
    if (this.scope.addEventListener) this.surfaceListeners.push(['pagehide', pagehide, this.scope]);
    publishViewport();
    this.onLog(`Browser surface ${surfaceId} created (${width}x${height}; renderer preference: ${canvas.dataset.rendererPreference})`);
  }

  _destroySurface(id, data) {
    if (this.surface && Number(data.surface_id) === this.surface.surfaceId) {
      this.surfaceResizeObserver?.disconnect?.();
      this.surfaceResizeObserver = null;
      for (const [type, listener, target = this.scope.document] of this.surfaceListeners) target?.removeEventListener?.(type, listener);
      this.surfaceListeners = [];
      this.surface.canvas.hidden = true;
      this.surface.stage.hidden = true;
      this.surface = null;
    }
    this.respond(id, tagged('unit'));
  }

  requestRuntimeShutdown() {
    this.postEvent({ type: 'runtime-shutdown' });
  }

  async _opfsRoot() {
    if (!this.scope.navigator?.storage?.getDirectory) throw new Error('OPFS is unavailable');
    this.opfsPromise ||= this.scope.navigator.storage.getDirectory();
    return this.opfsPromise;
  }

  async _resolve(path, { parent = false, create = false } = {}) {
    const parts = path ? normalizeRelativePath(path) : [];
    const leaf = parent ? parts.pop() : null;
    let dir = await this._opfsRoot();
    for (const part of (parent ? parts : parts.slice(0, -1))) {
      dir = await dir.getDirectoryHandle(part, { create });
    }
    if (parent) return { dir, leaf };
    if (!parts.length) return { dir, name: null };
    return { dir, name: parts.at(-1), isDirectory: false };
  }

  async _readFile(id, path, offset = 0, maxBytes = 65536) {
    const parts = normalizeRelativePath(path);
    const leaf = parts.pop();
    let dir = await this._opfsRoot();
    for (const part of parts) dir = await dir.getDirectoryHandle(part);
    const handle = await dir.getFileHandle(leaf);
    const file = await handle.getFile();
    const start = Math.max(0, Math.min(file.size, Number(offset) || 0));
    const length = Math.max(1, Math.min(12288, Number(maxBytes) || 12288));
    const bytes = new Uint8Array(await file.slice(start, start + length).arrayBuffer());
    this.respond(id, tagged('bytes', { bytes: Array.from(bytes) }));
  }

  async _readSelectedFile(id, token, offset = 0, maxBytes = 65536) {
    const file = this.selectedFiles.get(String(token));
    if (!file) throw new DOMException('Selected file token is no longer valid', 'NotFoundError');
    const start = Math.max(0, Math.min(file.size, Number(offset) || 0));
    const length = Math.max(1, Math.min(12288, Number(maxBytes) || 12288));
    const bytes = new Uint8Array(await file.slice(start, start + length).arrayBuffer());
    this.respond(id, tagged('bytes', { bytes: Array.from(bytes) }));
  }

  async _writeFile(id, path, input) {
    const parts = normalizeRelativePath(path);
    const leaf = parts.pop();
    let dir = await this._opfsRoot();
    for (const part of parts) dir = await dir.getDirectoryHandle(part, { create: true });
    const handle = await dir.getFileHandle(leaf, { create: true });
    const writer = await handle.createWritable();
    await writer.write(bytesFrom(input));
    await writer.close();
    this.respond(id, tagged('unit'));
  }

  async _writeFileChunk(id, path, offset = 0, input, truncate = false) {
    const bytes = bytesFrom(input);
    if (bytes.byteLength > 12288) throw new RangeError('File writes are limited to 12 KiB per host request');
    const parts = normalizeRelativePath(path);
    const leaf = parts.pop();
    let dir = await this._opfsRoot();
    for (const part of parts) dir = await dir.getDirectoryHandle(part, { create: true });
    const handle = await dir.getFileHandle(leaf, { create: true });
    const position = Number(offset);
    if (!Number.isSafeInteger(position) || position < 0) throw new RangeError('File offset must be a non-negative safe integer');
    const writer = await handle.createWritable({ keepExistingData: !truncate });
    await writer.seek(position);
    await writer.write(bytes);
    await writer.close();
    this.respond(id, tagged('unit'));
  }

  async _makeDirectory(id, path) {
    const parts = normalizeRelativePath(path);
    let dir = await this._opfsRoot();
    for (const part of parts) dir = await dir.getDirectoryHandle(part, { create: true });
    this.respond(id, tagged('unit'));
  }

  async _readDirectory(id, path) {
    let dir = await this._opfsRoot();
    if (path) for (const part of normalizeRelativePath(path)) dir = await dir.getDirectoryHandle(part);
    const entries = [];
    for await (const [name, handle] of dir.entries()) {
      let size;
      if (handle.kind === 'file') size = (await handle.getFile()).size;
      entries.push({ name, is_directory: handle.kind === 'directory', size });
    }
    this.respond(id, tagged('entries', { entries }));
  }

  async _removeEntry(id, path, recursive) {
    const { dir, leaf } = await this._resolve(path, { parent: true });
    await dir.removeEntry(leaf, { recursive });
    this.respond(id, tagged('unit'));
  }

  async _stat(id, path) {
    if (!path) {
      this.respond(id, tagged('metadata', { metadata: { is_directory: true, size: null, modified_unix_ms: null } }));
      return;
    }
    const parts = normalizeRelativePath(path);
    const leaf = parts.pop();
    let dir = await this._opfsRoot();
    for (const part of parts) dir = await dir.getDirectoryHandle(part);
    try {
      await dir.getDirectoryHandle(leaf);
      this.respond(id, tagged('metadata', { metadata: { is_directory: true, size: null, modified_unix_ms: null } }));
    } catch (error) {
      if (error?.name !== 'TypeMismatchError' && error?.name !== 'NotFoundError') throw error;
      const file = await (await dir.getFileHandle(leaf)).getFile();
      this.respond(id, tagged('metadata', { metadata: { is_directory: false, size: file.size, modified_unix_ms: file.lastModified } }));
    }
  }

  selectApkFromUserGesture() {
    const pending = this.pendingGesture;
    if (!pending || pending.kind !== 'select-apk') return false;
    const doc = this.scope.document;
    const input = doc.createElement('input');
    input.type = 'file'; input.accept = '.apk,application/vnd.android.package-archive'; input.hidden = true;
    input.addEventListener('change', async () => {
      input.remove();
      if (!input.files?.length) { this.fail(pending.requestId, 'cancelled', 'APK selection cancelled'); this.pendingGesture = null; return; }
      const file = input.files[0];
      try {
        const token = `apk-${this.nextFileToken++}`;
        this.selectedFiles.set(token, file);
        this.respond(pending.requestId, tagged('apk', { token, name: file.name, mime: file.type || 'application/vnd.android.package-archive', size: file.size }));
      } catch (error) { this.fail(pending.requestId, 'internal', error.message); }
      this.pendingGesture = null;
    }, { once: true });
    doc.body.append(input);
    input.click();
    return true;
  }

  async chooseDirectoryFromUserGesture() {
    const pending = this.pendingGesture;
    if (!pending || pending.kind !== 'choose-directory') return false;
    try {
      this.visibleDirectory = await this.scope.showDirectoryPicker({ id: 'cordial-visible-mirror', mode: 'readwrite' });
      this.respond(pending.requestId, tagged('directory-selected', { display_name: this.visibleDirectory.name || pending.suggestedName }));
    } catch (error) { this.fail(pending.requestId, error?.name === 'AbortError' ? 'cancelled' : 'permission-denied', error.message); }
    this.pendingGesture = null;
    return true;
  }

  async _flushMirror(id, files) {
    if (!this.visibleDirectory) {
      this.pendingGesture = { kind: 'choose-directory-for-mirror', requestId: id };
      this.onActionRequired({ kind: 'choose-visible-directory', run: async () => {
        const p = this.pendingGesture;
        if (!p || p.kind !== 'choose-directory-for-mirror') return;
        try {
          this.visibleDirectory = await this.scope.showDirectoryPicker({ id: 'cordial-visible-mirror', mode: 'readwrite' });
          await this._writeMirrorFiles(files);
          this.respond(id, tagged('unit'));
        } catch (error) { this.fail(id, error?.name === 'AbortError' ? 'cancelled' : 'permission-denied', error.message); }
        this.pendingGesture = null;
      } });
      return;
    }
    await this._writeMirrorFiles(files);
    this.respond(id, tagged('unit'));
  }

  async _writeMirrorFiles(files) {
    const root = this.visibleDirectory;
    for (const item of files) {
      const parts = normalizeRelativePath(item.path);
      const leaf = parts.pop();
      let dir = root;
      for (const part of parts) dir = await dir.getDirectoryHandle(part, { create: true });
      const handle = await dir.getFileHandle(leaf, { create: true });
      const writer = await handle.createWritable();
      await writer.write(bytesFrom(item.bytes));
      await writer.close();
    }
  }

  openExternalFromUserGesture() {
    const p = this.pendingGesture;
    if (!p || p.kind !== 'open-external') return false;
    const doc = this.scope.document;
    if (!doc?.createElement || !doc.body) {
      this.fail(p.requestId, 'not-supported', 'External-link navigation is unavailable');
      this.pendingGesture = null;
      return false;
    }
    // An anchor with rel=noopener avoids handing Cordial a reference to the
    // opened browsing context. `window.open(..., 'noopener')` returns null by
    // design in some browsers, making a false popup-blocked error impossible
    // to distinguish from success.
    const link = doc.createElement('a');
    link.href = p.url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.hidden = true;
    doc.body.append(link);
    link.click();
    link.remove();
    this.respond(p.requestId, tagged('unit'));
    this.pendingGesture = null;
    return true;
  }

  async readClipboardFromUserGesture() {
    const pending = this.pendingGesture;
    if (!pending || pending.kind !== 'read-clipboard') return false;
    try {
      if (!this.scope.navigator?.clipboard?.readText) throw new Error('Clipboard read is unavailable');
      const text = await this.scope.navigator.clipboard.readText();
      this.respond(pending.requestId, tagged('text', { text }));
    } catch (error) {
      this.fail(pending.requestId, error?.name === 'NotAllowedError' ? 'permission-denied' : 'not-supported', error.message);
    }
    this.pendingGesture = null;
    return true;
  }

  async writeClipboardFromUserGesture() {
    const pending = this.pendingGesture;
    if (!pending || pending.kind !== 'write-clipboard') return false;
    try {
      if (!this.scope.navigator?.clipboard?.writeText) throw new Error('Clipboard write is unavailable');
      await this.scope.navigator.clipboard.writeText(pending.text);
      this.respond(pending.requestId, tagged('unit'));
    } catch (error) {
      this.fail(pending.requestId, error?.name === 'NotAllowedError' ? 'permission-denied' : 'not-supported', error.message);
    }
    this.pendingGesture = null;
    return true;
  }

  async setFullscreenFromUserGesture() {
    const p = this.pendingGesture;
    if (!p || p.kind !== 'fullscreen') return false;
    try {
      if (p.enabled) await this.scope.document.documentElement.requestFullscreen();
      else if (this.scope.document.fullscreenElement) await this.scope.document.exitFullscreen();
      this.respond(p.requestId, tagged('unit'));
    } catch (error) { this.fail(p.requestId, 'permission-denied', error.message); }
    this.pendingGesture = null;
    return true;
  }

  async _tcpConnect(id, data) {
    if (typeof this.scope.WebSocket !== 'function') throw new Error('WebSocket is unavailable');
    const url = validateWebSocketUrl(data.url);
    const socketId = Number(data.socket_id);
    if (!Number.isInteger(socketId) || socketId < 0 || this.tcpSockets.has(socketId)) throw new TypeError('Invalid or duplicate TCP socket id');
    const socket = new this.scope.WebSocket(url, 'cordial-tcp-v1');
    socket.binaryType = 'arraybuffer';
    this.tcpSockets.set(socketId, socket);
    socket.onmessage = event => {
      const bytes = bytesFrom(event.data);
      const chunkSize = 48 * 1024;
      for (let offset = 0; offset < bytes.length; offset += chunkSize) {
        this.postEvent({ type: 'tcp-data', data: { socket_id: socketId, bytes: Array.from(bytes.subarray(offset, offset + chunkSize)) } });
      }
    };
    socket.onclose = event => { this.tcpSockets.delete(socketId); this.postEvent({ type: 'tcp-closed', data: { socket_id: socketId, reason: event.reason || `code ${event.code}` } }); };
    socket.onerror = () => this.onLog(`TCP socket ${socketId}: transport error`);
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, { once: true });
      socket.addEventListener('error', () => reject(new Error('WebSocket connection failed')), { once: true });
    });
    this.respond(id, tagged('unit'));
  }

  _tcpSend(id, data) {
    const socket = this.tcpSockets.get(Number(data.socket_id));
    if (!socket || socket.readyState !== this.scope.WebSocket.OPEN) throw new Error('TCP socket is not open');
    socket.send(bytesFrom(data.bytes));
    this.respond(id, tagged('unit'));
  }
  _tcpClose(id, socketId) {
    const socket = this.tcpSockets.get(Number(socketId));
    if (socket) socket.close(1000, 'guest close');
    this.tcpSockets.delete(Number(socketId));
    this.respond(id, tagged('unit'));
  }

  async _udpConnect(id, data) {
    if (typeof this.scope.WebTransport !== 'function') throw new Error('WebTransport is unavailable');
    const url = validateWebTransportUrl(data.url);
    const socketId = Number(data.socket_id);
    if (!Number.isInteger(socketId) || socketId < 0 || this.udpSockets.has(socketId)) throw new TypeError('Invalid or duplicate UDP socket id');
    const transport = new this.scope.WebTransport(url);
    await transport.ready;
    const writer = transport.datagrams.writable.getWriter();
    const record = { transport, writer };
    this.udpSockets.set(socketId, record);
    void (async () => {
      const reader = transport.datagrams.readable.getReader();
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          this.postEvent({ type: 'udp-data', data: { socket_id: socketId, bytes: Array.from(bytesFrom(value)) } });
        }
      } catch (error) { this.onLog(`UDP socket ${socketId}: ${error.message}`); }
      finally { this.udpSockets.delete(socketId); this.postEvent({ type: 'udp-closed', data: { socket_id: socketId, reason: 'datagram stream closed' } }); }
    })();
    this.respond(id, tagged('unit'));
  }

  async _udpSend(id, data) {
    const socket = this.udpSockets.get(Number(data.socket_id));
    if (!socket) throw new Error('UDP socket is not open');
    await socket.writer.write(bytesFrom(data.bytes));
    this.respond(id, tagged('unit'));
  }
  async _udpClose(id, socketId) {
    const socket = this.udpSockets.get(Number(socketId));
    if (socket) {
      try { await socket.writer.close(); } finally { socket.transport.close(); }
    }
    this.udpSockets.delete(Number(socketId));
    this.respond(id, tagged('unit'));
  }

  close() {
    this.closed = true;
    this.surfaceResizeObserver?.disconnect?.();
    this.surfaceResizeObserver = null;
    for (const [type, listener, target = this.scope.document] of this.surfaceListeners) target?.removeEventListener?.(type, listener);
    this.surfaceListeners = [];
    this._stopMicrophone();
    try { this.audioNode?.disconnect?.(); } catch { /* ignore */ }
    this.audioNode = null;
    if (this.audioContext && this.audioContext.state !== 'closed') {
      void this.audioContext.close().catch(() => {});
    }
    this.audioContext = null;
    this.audioOpenStreams.clear();
    if (this.surface) {
      this.surface.canvas.hidden = true;
      this.surface.stage.hidden = true;
      this.surface = null;
    }
    if (this.responseRetryTimer !== null) {
      (this.scope.clearTimeout || globalThis.clearTimeout)(this.responseRetryTimer);
      this.responseRetryTimer = null;
    }
    this.pendingHostEvents.length = 0;
    this.worker.removeEventListener?.('message', this._message);
    for (const socket of this.tcpSockets.values()) socket.close();
    for (const socket of this.udpSockets.values()) socket.transport.close();
    this.tcpSockets.clear(); this.udpSockets.clear();
  }
}
