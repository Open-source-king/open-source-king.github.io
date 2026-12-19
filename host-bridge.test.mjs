import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeRelativePath, validateExternalUrl, validateWebSocketUrl, validateWebTransportUrl, CordialBrowserHostBridge, SharedHostResponseRing } from './host-bridge.js';
import { InterruptBatcher } from './interrupt-batcher.js';

 test('OPFS path validator permits nested relative paths', () => {
  assert.deepEqual(normalizeRelativePath('Roblox-Web/logs/session.log'), ['Roblox-Web', 'logs', 'session.log']);
});

test('OPFS path validator rejects traversal and absolute paths', () => {
  for (const path of ['', '/etc/passwd', '../secret', 'a/../secret', 'C:\\secret', 'a//b', 'a/./b', '\\server\\file']) {
    assert.throws(() => normalizeRelativePath(path), TypeError, path);
  }
});

test('external links allow HTTP(S) and reject active or local schemes', () => {
  assert.equal(validateExternalUrl('https://www.roblox.com/'), 'https://www.roblox.com/');
  assert.equal(validateExternalUrl('http://example.test/'), 'http://example.test/');
  for (const url of ['javascript:alert(1)', 'file:///etc/passwd', 'data:text/html,x', 'https://user:pass@example.test']) {
    assert.throws(() => validateExternalUrl(url), TypeError, url);
  }
});

test('host bridge reports capabilities and sends correlated responses', async () => {
  const sent = [];
  const worker = { addEventListener(_type, fn) { this.fn = fn; }, postMessage(message) { sent.push(message); } };
  const logs = [];
  const scope = { document: {}, navigator: {}, WebSocket: undefined, WebTransport: undefined };
  const bridge = new CordialBrowserHostBridge({ worker, scope, onLog: line => logs.push(line) });
  worker.fn({ data: { type: 'cordial-host-request', request: { request_id: 17, command: { type: 'log', data: { level: 'info', message: 'hello' } } } } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(logs[0], '[info] hello');
  assert.deepEqual(sent[0], { type: 'cordial-host-event', event: { type: 'response', data: { request_id: 17, result: { type: 'unit' } } } });
  assert.equal(bridge.capabilities().opfs, false);
  bridge.close();
});


test('Rust HostRequest serde wire shape is accepted without field translation', async () => {
  const sent = [];
  const logs = [];
  const worker = { addEventListener(_type, fn) { this.fn = fn; }, postMessage(message) { sent.push(message); } };
  const bridge = new CordialBrowserHostBridge({ worker, scope: {}, onLog: line => logs.push(line) });
  // Exact shape emitted by serde for HostRequest { request_id, command: Log { .. } }.
  const request = JSON.parse('{"request_id":734,"command":{"type":"log","data":{"level":"info","message":"platform adapter online"}}}');
  worker.fn({ data: { type: 'cordial-host-request', request } });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(logs, ['[info] platform adapter online']);
  assert.deepEqual(sent[0], { type: 'cordial-host-event', event: {
    type: 'response', data: { request_id: 734, result: { type: 'unit' } },
  } });
  bridge.close();
});

test('TCP relay URLs require secure WebSocket outside localhost development', () => {
  assert.equal(validateWebSocketUrl('wss://relay.example.test/tcp'), 'wss://relay.example.test/tcp');
  assert.equal(validateWebSocketUrl('ws://localhost:9000/tcp'), 'ws://localhost:9000/tcp');
  assert.throws(() => validateWebSocketUrl('https://relay.example.test/tcp'), TypeError);
  assert.throws(() => validateWebSocketUrl('ws://relay.example.test/tcp'), TypeError);
  assert.throws(() => validateWebSocketUrl('wss://user:pass@relay.example.test'), TypeError);
});

test('UDP relay URLs require HTTPS for WebTransport', () => {
  assert.equal(validateWebTransportUrl('https://relay.example.test/udp'), 'https://relay.example.test/udp');
  assert.throws(() => validateWebTransportUrl('http://relay.example.test/udp'), TypeError);
  assert.throws(() => validateWebTransportUrl('wss://relay.example.test/udp'), TypeError);
});


class FakeFileHandle {
  constructor(name) { this.name = name; this.kind = 'file'; this.bytes = new Uint8Array(); this.lastModified = 1; }
  async getFile() {
    const bytes = this.bytes.slice();
    return {
      size: bytes.length,
      lastModified: this.lastModified,
      slice(start, end) { const part = bytes.slice(start, end); return { async arrayBuffer() { return part.buffer.slice(part.byteOffset, part.byteOffset + part.byteLength); } }; },
    };
  }
  async createWritable({ keepExistingData = false } = {}) {
    const owner = this;
    let next = keepExistingData ? this.bytes.slice() : new Uint8Array();
    let position = 0;
    return {
      async seek(offset) { position = Number(offset); },
      async write(value) {
        const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
        const end = position + bytes.length;
        if (end > next.length) { const grown = new Uint8Array(end); grown.set(next); next = grown; }
        next.set(bytes, position); position = end;
      },
      async close() { owner.bytes = next; owner.lastModified += 1; },
    };
  }
}

class FakeDirectoryHandle {
  constructor(name = '') { this.name = name; this.kind = 'directory'; this.dirs = new Map(); this.files = new Map(); }
  async getDirectoryHandle(name, { create = false } = {}) {
    if (!this.dirs.has(name)) {
      if (!create) throw new DOMException('Missing directory', 'NotFoundError');
      this.dirs.set(name, new FakeDirectoryHandle(name));
    }
    return this.dirs.get(name);
  }
  async getFileHandle(name, { create = false } = {}) {
    if (!this.files.has(name)) {
      if (!create) throw new DOMException('Missing file', 'NotFoundError');
      this.files.set(name, new FakeFileHandle(name));
    }
    return this.files.get(name);
  }
  async *entries() {
    for (const [name, handle] of this.dirs) yield [name, handle];
    for (const [name, handle] of this.files) yield [name, handle];
  }
  async removeEntry(name) { this.dirs.delete(name); this.files.delete(name); }
}

test('OPFS adapter writes files and reads bounded byte chunks', async () => {
  const root = new FakeDirectoryHandle();
  const sent = [];
  const worker = { addEventListener(_type, fn) { this.fn = fn; }, postMessage(message) { sent.push(message); } };
  const scope = { navigator: { storage: { async getDirectory() { return root; } } } };
  const bridge = new CordialBrowserHostBridge({ worker, scope });
  worker.fn({ data: { type: 'cordial-host-request', request: { request_id: 1, command: { type: 'write-file', data: { path: 'Roblox-Web/cache.bin', bytes: [0, 1, 2, 255] } } } } });
  await new Promise(resolve => setImmediate(resolve));
  worker.fn({ data: { type: 'cordial-host-request', request: { request_id: 2, command: { type: 'read-file-chunk', data: { path: 'Roblox-Web/cache.bin', offset: 1, max_bytes: 2 } } } } });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(sent[0].event.data.result, { type: 'unit' });
  assert.deepEqual(sent[1].event.data.result, { type: 'bytes', data: { bytes: [1, 2] } });
  bridge.close();
});


test('OPFS chunk writer supports offset updates and explicit truncation', async () => {
  const root = new FakeDirectoryHandle();
  const sent = [];
  const worker = { addEventListener(_type, fn) { this.fn = fn; }, postMessage(message) { sent.push(message); } };
  const scope = { navigator: { storage: { async getDirectory() { return root; } } } };
  const bridge = new CordialBrowserHostBridge({ worker, scope });
  const send = async (id, command) => {
    worker.fn({ data: { type: 'cordial-host-request', request: { request_id: id, command } } });
    await new Promise(resolve => setImmediate(resolve));
  };
  await send(1, { type: 'write-file', data: { path: 'data/a.bin', bytes: [1, 2, 3, 4] } });
  await send(2, { type: 'write-file-chunk', data: { path: 'data/a.bin', offset: 1, bytes: [9, 8], truncate: false } });
  await send(3, { type: 'read-file', data: { path: 'data/a.bin', offset: 0, max_bytes: 8 } });
  assert.deepEqual(sent[2].event.data.result.data.bytes, [1, 9, 8, 4]);
  await send(4, { type: 'write-file-chunk', data: { path: 'data/a.bin', offset: 0, bytes: [7], truncate: true } });
  await send(5, { type: 'read-file', data: { path: 'data/a.bin', offset: 0, max_bytes: 8 } });
  assert.deepEqual(sent[4].event.data.result.data.bytes, [7]);
  bridge.close();
});

test('clipboard operations are returned only after a user-gesture action', async () => {
  const sent = [];
  const actions = [];
  const worker = { addEventListener(_type, fn) { this.fn = fn; }, postMessage(message) { sent.push(message); } };
  const scope = { navigator: { clipboard: { async readText() { return 'clipboard text'; }, async writeText(value) { scope.clipboardWritten = value; } } } };
  const bridge = new CordialBrowserHostBridge({ worker, scope, onActionRequired: action => actions.push(action) });
  worker.fn({ data: { type: 'cordial-host-request', request: { request_id: 8, command: { type: 'read-clipboard' } } } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(actions[0].kind, 'read-clipboard');
  await actions[0].run();
  assert.deepEqual(sent[0].event.data.result, { type: 'text', data: { text: 'clipboard text' } });
  worker.fn({ data: { type: 'cordial-host-request', request: { request_id: 9, command: { type: 'write-clipboard', data: { text: 'copied' } } } } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(actions[1].kind, 'write-clipboard');
  await actions[1].run();
  assert.equal(scope.clipboardWritten, 'copied');
  assert.deepEqual(sent[1].event.data.result, { type: 'unit' });
  bridge.close();
});


test('TCP adapter opens a secure relay, forwards binary frames and closes cleanly', async () => {
  const sent = [];
  const sockets = [];
  class FakeWebSocket {
    static OPEN = 1;
    constructor(url, protocol) {
      this.url = url; this.protocol = protocol; this.readyState = 0;
      this.listeners = new Map(); this.sent = []; sockets.push(this);
      queueMicrotask(() => { this.readyState = 1; this.listeners.get('open')?.(); });
    }
    addEventListener(type, fn) { this.listeners.set(type, fn); }
    send(bytes) { this.sent.push(Array.from(bytes)); }
    close(code, reason) { this.readyState = 3; this.closeArgs = [code, reason]; }
  }
  const worker = { addEventListener(_type, fn) { this.fn = fn; }, postMessage(message) { sent.push(message); } };
  const scope = { WebSocket: FakeWebSocket };
  const bridge = new CordialBrowserHostBridge({ worker, scope });
  const request = (id, command) => worker.fn({ data: { type: 'cordial-host-request', request: { request_id: id, command } } });
  request(21, { type: 'tcp-connect', data: { socket_id: 3, url: 'wss://relay.example.test/socket/3' } });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(sent[0].event.data.result, { type: 'unit' });
  assert.equal(sockets[0].protocol, 'cordial-tcp-v1');
  sockets[0].onmessage({ data: new Uint8Array([0, 7, 255]) });
  assert.deepEqual(sent[1].event.data, { socket_id: 3, bytes: [0, 7, 255] });
  request(22, { type: 'tcp-send', data: { socket_id: 3, bytes: [9, 8] } });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(sockets[0].sent, [[9, 8]]);
  request(23, { type: 'tcp-close', data: { socket_id: 3 } });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(sockets[0].closeArgs, [1000, 'guest close']);
  bridge.close();
});


test('UDP adapter preserves WebTransport datagram boundaries and closes cleanly', async () => {
  const sent = [];
  const transports = [];
  class FakeWebTransport {
    constructor(url) {
      this.url = url;
      this.writes = [];
      this.closed = false;
      this.readQueue = [{ value: new Uint8Array([0, 0xff, 7]), done: false }];
      const thisOwner = this;
      this.reader = {
        async read() {
          if (thisOwner.readQueue.length) return thisOwner.readQueue.shift();
          return new Promise(resolve => { thisOwner.finishRead = resolve; });
        },
      };
      this.writer = {
        async write(bytes) { thisOwner.writes.push(Array.from(bytes)); },
        async close() { thisOwner.writerClosed = true; },
      };
      this.datagrams = {
        readable: { getReader: () => this.reader },
        writable: { getWriter: () => this.writer },
      };
      this.ready = Promise.resolve();
      transports.push(this);
    }
    close() {
      this.closed = true;
      this.finishRead?.({ value: undefined, done: true });
    }
  }
  const worker = { addEventListener(_type, fn) { this.fn = fn; }, postMessage(message) { sent.push(message); } };
  const bridge = new CordialBrowserHostBridge({ worker, scope: { WebTransport: FakeWebTransport } });
  const request = (id, command) => worker.fn({ data: { type: 'cordial-host-request', request: { request_id: id, command } } });
  request(31, { type: 'udp-connect', data: { socket_id: 8, url: 'https://relay.example.test/udp/8' } });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(sent[0].event.data.result, { type: 'unit' });
  assert.equal(transports[0].url, 'https://relay.example.test/udp/8');
  assert.deepEqual(sent[1].event, { type: 'udp-data', data: { socket_id: 8, bytes: [0, 255, 7] } });
  request(32, { type: 'udp-send', data: { socket_id: 8, bytes: [1, 2, 3] } });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(transports[0].writes, [[1, 2, 3]], 'one guest send remains one WebTransport datagram');
  request(33, { type: 'udp-close', data: { socket_id: 8 } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(transports[0].writerClosed, true);
  assert.equal(transports[0].closed, true);
  bridge.close();
});

test('shared response ring uses atomic SPSC framing and applies backpressure', () => {
  const capacity = 4;
  const frameMax = 256;
  const address = 64;
  const stride = 4 + frameMax;
  const buffer = new SharedArrayBuffer(address + 8 + capacity * stride);
  const ring = new SharedHostResponseRing({ buffer, address, capacity, frameMax });
  const event = { type: 'response', data: { request_id: 91, result: { type: 'unit' } } };
  assert.equal(ring.enqueue(event), true);
  const words = new Int32Array(buffer, address, 2);
  assert.equal(Atomics.load(words, 0), 1);
  const view = new DataView(buffer);
  const length = view.getUint32(address + 8, true);
  const bytes = new Uint8Array(buffer, address + 12, length);
  assert.deepEqual(JSON.parse(new TextDecoder().decode(bytes)), event);
  assert.equal(ring.enqueue(event), true);
  assert.equal(ring.enqueue(event), true);
  assert.equal(ring.enqueue(event), false, 'ring must reject writes when full');
  assert.equal(ring.enqueue({ type: 'x'.repeat(300) }), false, 'oversize frame must be rejected');
});


test('attached shared ring announces browser capabilities to the guest', () => {
  const worker = { addEventListener() {}, postMessage() { throw new Error('shared-ring mode should not use message fallback'); } };
  const capacity = 4, frameMax = 512, address = 64;
  const buffer = new SharedArrayBuffer(address + 8 + capacity * (4 + frameMax));
  const bridge = new CordialBrowserHostBridge({ worker, scope: { navigator: { clipboard: {} }, document: {} } });
  bridge.attachSharedResponseRing({ buffer, address, capacity, frameMax });
  const head = Atomics.load(new Int32Array(buffer, address, 2), 0);
  assert.equal(head, 1);
  const view = new DataView(buffer);
  const length = view.getUint32(address + 8, true);
  const bytes = new Uint8Array(buffer, address + 12, length);
  const event = JSON.parse(new TextDecoder().decode(bytes));
  assert.equal(event.type, 'capabilities');
  assert.equal(event.data.capabilities.clipboard, true);
  bridge.close();
});

test('shared ring backpressure queues and retries host responses', async () => {
  const worker = { addEventListener() {}, postMessage() { throw new Error('shared-ring mode should not use message fallback'); } };
  const capacity = 2, frameMax = 512, address = 64;
  const buffer = new SharedArrayBuffer(address + 8 + capacity * (4 + frameMax));
  const bridge = new CordialBrowserHostBridge({ worker });
  bridge.attachSharedResponseRing({ buffer, address, capacity, frameMax });
  assert.equal(bridge.pendingHostEvents.length, 0);
  bridge.respond(44, { type: 'unit' });
  assert.equal(bridge.pendingHostEvents.length, 1, 'full ring should retain the pending response');
  const header = new Int32Array(buffer, address, 2);
  Atomics.store(header, 1, 1); // Simulate Blink consuming the capabilities frame.
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(bridge.pendingHostEvents.length, 0, 'pending response should be retried after capacity returns');
  assert.equal(Atomics.load(header, 0), 0);
  bridge.close();
});


test('host bridge forwards scheduler notifications to the dedicated worker', () => {
  const sent = [];
  const worker = { addEventListener() {}, postMessage(message) { sent.push(message); } };
  const bridge = new CordialBrowserHostBridge({ worker });
  bridge.enqueueTimerTicks(7);
  bridge.enqueueFutexWakeup(0x7fff00001234n, 5, 0x1);
  assert.deepEqual(sent, [
    { type: 'queue-timer-ticks', count: 7 },
    { type: 'queue-futex-wakeup', guest_address: Number(0x7fff00001234n), count: 5, bitset: 1 },
  ]);
  bridge.close();
});

test('worker interrupt batcher coalesces timer ticks once per microtask', async () => {
  const sent = [];
  const batcher = new InterruptBatcher(batch => sent.push(batch), { queueMicrotask });
  batcher.enqueueTimerTicks(3);
  batcher.enqueueTimerTicks(4);
  assert.equal(sent.length, 0, 'batch must not flush synchronously');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].timer_ticks, 7);
  assert.deepEqual(sent[0].futex_wakeups, []);
  batcher.close();
});

test('worker interrupt batcher coalesces futex wakeups by guest address and bitset', async () => {
  const sent = [];
  const batcher = new InterruptBatcher(batch => sent.push(batch), { queueMicrotask });
  batcher.enqueueFutexWakeup(0x7fff00001234n, 2, 0x1);
  batcher.enqueueFutexWakeup('140733193392692', 3, 0x1);
  batcher.enqueueFutexWakeup(0x7fff00001234n, 1, 0x2);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].timer_ticks, 0);
  assert.deepEqual(sent[0].futex_wakeups, [
    { guest_address: Number(0x7fff00001234n), count: 5, bitset: 1 },
    { guest_address: Number(0x7fff00001234n), count: 1, bitset: 2 },
  ]);
  batcher.close();
});

test('worker interrupt batcher flushes when its bounded address table fills', async () => {
  const sent = [];
  const batcher = new InterruptBatcher(batch => sent.push(batch), { queueMicrotask, maxFutexAddresses: 2 });
  batcher.enqueueFutexWakeup(0x1000, 1, 1);
  batcher.enqueueFutexWakeup(0x2000, 1, 1);
  batcher.enqueueFutexWakeup(0x3000, 1, 1); // forces the prior batch out
  assert.equal(sent.length, 1);
  assert.equal(sent[0].futex_wakeups.length, 2);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1].futex_wakeups, [{ guest_address: 0x3000, count: 1, bitset: 1 }]);
  batcher.close();
});

test('main-thread bridge accepts one coalesced worker batch into the shared ring', () => {
  const worker = { addEventListener() {}, postMessage() { throw new Error('shared-ring mode should not use message fallback'); } };
  const capacity = 4, frameMax = 512, address = 64;
  const buffer = new SharedArrayBuffer(address + 8 + capacity * (4 + frameMax));
  const bridge = new CordialBrowserHostBridge({ worker });
  bridge.attachSharedResponseRing({ buffer, address, capacity, frameMax });
  const start = Atomics.load(new Int32Array(buffer, address, 2), 0);
  bridge.acceptWorkerInterruptBatch({
    timer_ticks: 4,
    futex_wakeups: [{ guest_address: 4096, count: 2, bitset: 1 }],
  });
  const header = new Int32Array(buffer, address, 2);
  assert.equal(Atomics.load(header, 0), (start + 1) % capacity);
  const view = new DataView(buffer);
  const frame = address + 8 + start * (4 + frameMax);
  const length = view.getUint32(frame, true);
  const event = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, frame + 4, length)));
  assert.deepEqual(event, {
    type: 'interrupt-batch',
    data: { timer_ticks: 4, futex_wakeups: [{ guest_address: 4096, count: 2, bitset: 1 }] },
  });
  bridge.close();
});


test('browser surface create responds with geometry and publishes viewport events', async () => {
  const sent = [];
  const listeners = new Map();
  const canvas = {
    hidden: true, tabIndex: -1, width: 0, height: 0,
    dataset: {}, style: {},
    getBoundingClientRect() { return { width: 640, height: 360 }; },
  };
  const stage = { hidden: true };
  const document = {
    title: 'Cordial Web', hidden: false, fullscreenElement: null,
    getElementById(id) { return id === 'cordial-canvas' ? canvas : id === 'cordial-runtime-stage' ? stage : null; },
    addEventListener(type, fn) { listeners.set(type, fn); },
    removeEventListener(type, fn) { if (listeners.get(type) === fn) listeners.delete(type); },
  };
  class FakeResizeObserver {
    constructor(fn) { this.fn = fn; this.disconnected = false; }
    observe() { this.observed = true; }
    disconnect() { this.disconnected = true; }
  }
  const worker = { addEventListener(_type, fn) { this.fn = fn; }, postMessage(message) { sent.push(message); } };
  const scopeListeners = new Map();
  const scope = { document, devicePixelRatio: 1.5, ResizeObserver: FakeResizeObserver, addEventListener(type, fn) { scopeListeners.set(type, fn); }, removeEventListener(type, fn) { if (scopeListeners.get(type) === fn) scopeListeners.delete(type); } };
  const bridge = new CordialBrowserHostBridge({ worker, scope });
  worker.fn({ data: { type: 'cordial-host-request', request: { request_id: 81, command: {
    type: 'create-surface', data: { surface_id: 7, title: 'Cordial GLES3', width: 1280, height: 720, software_fallback: false },
  } } } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(canvas.hidden, false);
  assert.equal(stage.hidden, false);
  assert.equal(canvas.width, 960);
  assert.equal(canvas.height, 540);
  assert.equal(canvas.dataset.rendererPreference, 'gles3-webgl2');
  assert.equal(document.title, 'Cordial GLES3');
  assert.deepEqual(sent[0].event, { type: 'response', data: { request_id: 81, result: {
    type: 'surface-created', data: { surface_id: 7, width: 960, height: 540, scale_milli: 1500 },
  } } });
  assert.equal(sent.some(message => message.event?.type === 'viewport-changed'), true);
  assert.equal(bridge.capabilities().browserSurface, true);
  canvas.getBoundingClientRect = () => ({ width: 800, height: 450 });
  bridge.surfaceResizeObserver.fn();
  assert.equal(canvas.width, 1200);
  assert.equal(canvas.height, 675);
  assert.equal(sent.some(message => message.event?.data?.width === 1200 && message.event?.data?.height === 675), true);
  scopeListeners.get('pagehide')();
  assert.equal(sent.at(-1).event.type, 'runtime-shutdown');
  bridge.close();
  assert.equal(canvas.hidden, true);
  assert.equal(stage.hidden, true);
  assert.equal(listeners.size, 0);
  assert.equal(scopeListeners.size, 0);
});

test('browser surface destroy and software fallback preference are explicit', async () => {
  const sent = [];
  const canvas = { hidden: true, dataset: {}, style: {}, getBoundingClientRect() { return { width: 320, height: 200 }; } };
  const stage = { hidden: true };
  const document = {
    title: '', hidden: false, fullscreenElement: null,
    getElementById(id) { return id === 'cordial-canvas' ? canvas : id === 'cordial-runtime-stage' ? stage : null; },
    addEventListener() {}, removeEventListener() {},
  };
  const worker = { addEventListener(_type, fn) { this.fn = fn; }, postMessage(message) { sent.push(message); } };
  const bridge = new CordialBrowserHostBridge({ worker, scope: { document, devicePixelRatio: 1 } });
  const request = (request_id, command) => worker.fn({ data: { type: 'cordial-host-request', request: { request_id, command } } });
  request(82, { type: 'create-surface', data: { surface_id: 8, title: 'Software fallback', width: 320, height: 200, software_fallback: true } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(canvas.dataset.rendererPreference, 'software');
  request(83, { type: 'destroy-surface', data: { surface_id: 8 } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(canvas.hidden, true);
  assert.equal(stage.hidden, true);
  assert.deepEqual(sent.at(-1).event, { type: 'response', data: { request_id: 83, result: { type: 'unit' } } });
  bridge.close();
});

test('host bridge transfers the rendering canvas to the worker before startup', () => {
  const sent = [];
  const offscreen = { kind: 'offscreen' };
  const canvas = { transferControlToOffscreen() { this.transferred = true; return offscreen; } };
  const document = { getElementById(id) { return id === 'cordial-canvas' ? canvas : null; } };
  const worker = { addEventListener() {}, postMessage(message, transfer) { sent.push({ message, transfer }); } };
  const bridge = new CordialBrowserHostBridge({ worker, scope: { document } });
  assert.equal(canvas.transferred, true);
  assert.equal(bridge.offscreenCanvas, offscreen);
  assert.equal(sent[0].message.type, 'cordial-offscreen-canvas');
  assert.equal(sent[0].message.canvas, offscreen);
  assert.deepEqual(sent[0].transfer, [offscreen]);
  bridge.close();
});

test('WebGL2 capability requires a real WebGL2 context, not just DOM canvas support', () => {
  const worker = { addEventListener() {}, postMessage() {} };
  const context = { getExtension(name) { assert.equal(name, 'WEBGL_lose_context'); return { loseContext() { this.lost = true; } }; } };
  const scope = { document: { createElement(name) { assert.equal(name, 'canvas'); return { getContext(kind) { assert.equal(kind, 'webgl2'); return context; } }; } } };
  const bridge = new CordialBrowserHostBridge({ worker, scope });
  assert.equal(bridge.capabilities().gpuWebgl2, true);
  bridge.scope.document.createElement = () => ({ getContext() { return null; } });
  assert.equal(bridge.capabilities().gpuWebgl2, false);
  bridge.close();
});


test('browser surface forwards pointer, wheel and keyboard events to Android input bridge', async () => {
  const sent = [];
  const canvasListeners = new Map();
  const canvas = {
    hidden: true, tabIndex: -1, width: 800, height: 600, dataset: {}, style: {},
    addEventListener(type, fn) { canvasListeners.set(type, fn); },
    getBoundingClientRect() { return { left: 10, top: 20, width: 400, height: 300 }; },
    focus() {}, setPointerCapture() {},
  };
  const stage = { hidden: true };
  const document = {
    title: 'Cordial', hidden: false, fullscreenElement: null,
    getElementById(id) { return id === 'cordial-canvas' ? canvas : id === 'cordial-runtime-stage' ? stage : null; },
    addEventListener() {}, removeEventListener() {},
  };
  const worker = { addEventListener(_type, fn) { this.fn = fn; }, postMessage(message) { sent.push(message); } };
  const scope = { document, devicePixelRatio: 2, addEventListener() {}, removeEventListener() {} };
  const bridge = new CordialBrowserHostBridge({ worker, scope });
  worker.fn({ data: { type: 'cordial-host-request', request: { request_id: 93, command: {
    type: 'create-surface', data: { surface_id: 9, title: 'Cordial', width: 800, height: 600, software_fallback: false },
  } } } });
  await new Promise(resolve => setImmediate(resolve));
  const emitted = [];
  bridge.postEvent = event => emitted.push(event);
  canvasListeners.get('pointermove')({ clientX: 110, clientY: 120, pointerId: 4, pointerType: 'mouse', button: -1, timeStamp: 12 });
  canvasListeners.get('pointerdown')({ clientX: 110, clientY: 120, pointerId: 4, pointerType: 'mouse', button: 2, timeStamp: 13, preventDefault() {} });
  canvasListeners.get('wheel')({ clientX: 110, clientY: 120, deltaX: 0, deltaY: 100, deltaMode: 0, timeStamp: 14, preventDefault() {} });
  canvasListeners.get('keydown')({ code: 'KeyW', shiftKey: true, ctrlKey: false, altKey: false, timeStamp: 15, preventDefault() {} });
  assert.equal(emitted[0].type, 'surface-pointer');
  assert.equal(emitted[0].data.action, 0);
  assert.equal(emitted[0].data.pointer_type, 0);
  assert.equal(emitted[0].data.x_milli, 200000);
  assert.equal(emitted[1].data.button, 2);
  assert.equal(emitted[2].data.action, 4);
  assert.equal(emitted[2].data.delta_y_milli, -1000);
  assert.deepEqual(emitted[3], { type: 'surface-key', data: { down: true, evdev_code: 17, modifiers: 1, time_ms: 15 } });
  bridge.close();
});
