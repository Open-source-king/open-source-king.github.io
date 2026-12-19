import test from 'node:test';
import assert from 'node:assert/strict';
import { CordialBrowserHostBridge } from './host-bridge.js';

function makeHarness({ sampleRate = 44100, getUserMedia, crossOriginIsolated = true } = {}) {
  const sent = [];
  const actions = [];
  const streams = [];
  class FakeAudioContext {
    constructor() {
      this.sampleRate = sampleRate;
      this.state = 'running';
      this.destination = {};
      this.audioWorklet = { async addModule(url) { this.url = url; } };
      this.closed = false;
      FakeAudioContext.last = this;
    }
    async resume() { this.state = 'running'; }
    createMediaStreamSource(stream) {
      const source = { stream, connected: false, connect(node) { this.node = node; this.connected = true; }, disconnect() { this.connected = false; } };
      this.source = source;
      return source;
    }
    async close() { this.state = 'closed'; this.closed = true; }
  }
  class FakeAudioWorkletNode {
    constructor(context, name, options) {
      this.context = context; this.name = name; this.options = options; this.connected = false;
      FakeAudioWorkletNode.count = (FakeAudioWorkletNode.count || 0) + 1;
      FakeAudioWorkletNode.last = this;
    }
    connect(destination) { this.destination = destination; this.connected = true; }
    disconnect() { this.connected = false; }
  }
  const mediaDevices = {
    async getUserMedia(constraints) {
      if (getUserMedia) return getUserMedia(constraints);
      const stream = { stopped: false, constraints, getTracks() { return [{ stop: () => { stream.stopped = true; } }]; } };
      streams.push(stream);
      return stream;
    },
  };
  const worker = {
    postMessage(message) { sent.push(message); },
    addEventListener(_type, fn) { this.fn = fn; },
    removeEventListener() {},
  };
  const scope = {
    crossOriginIsolated,
    AudioContext: FakeAudioContext,
    AudioWorkletNode: FakeAudioWorkletNode,
    navigator: { mediaDevices },
    setTimeout,
    clearTimeout,
  };
  const bridge = new CordialBrowserHostBridge({ worker, scope, onActionRequired: action => actions.push(action) });
  const layout = {
    buffer: new SharedArrayBuffer(64 + 16 + 16 * 8 + 64 + 16 + 16 * 4),
    playbackAddress: 64,
    captureAddress: 64 + 16 + 16 * 8 + 64,
    capacity: 16,
  };
  bridge.attachAudioSharedMemory(layout);
  const request = (id, type, data = {}) => bridge._handle({
    type: 'cordial-host-request',
    request: { request_id: id, command: { type, data } },
  });
  return { bridge, sent, actions, streams, request, FakeAudioContext, FakeAudioWorkletNode };
}

test('AAudio open negotiates the exact host AudioContext rate and creates one shared worklet graph', async () => {
  const h = makeHarness({ sampleRate: 44100 });
  await h.request(1, 'audio-open', { stream_id: 1, direction: 0, channel_count: 2, requested_sample_rate: 48000 });
  assert.deepEqual(h.sent.at(-1).event.data.result, {
    type: 'audio', data: { sample_rate: 44100, frames_per_burst: 128 },
  });
  assert.equal(h.FakeAudioWorkletNode.last.name, 'cordial-audio');
  assert.equal(h.FakeAudioWorkletNode.last.connected, true);
  assert.equal(h.FakeAudioWorkletNode.last.options.processorOptions.buffer instanceof SharedArrayBuffer, true);
  h.bridge.close();
});

test('microphone is acquired only on input start with mono/48 kHz constraints and released for its owner', async () => {
  const h = makeHarness({ sampleRate: 48000 });
  await h.request(1, 'audio-open', { stream_id: 7, direction: 1, channel_count: 1, requested_sample_rate: 48000 });
  assert.equal(h.streams.length, 0, 'open alone must not activate the microphone');
  await h.request(2, 'audio-start-input', { stream_id: 7, channel_count: 1, requested_sample_rate: 48000 });
  assert.deepEqual(h.streams[0].constraints, { audio: { channelCount: 1, sampleRate: 48000 } });
  assert.equal(h.FakeAudioContext.last.source.connected, true);
  await h.request(3, 'audio-stop-input', { stream_id: 99 });
  assert.equal(h.streams[0].stopped, false, 'stopping an unrelated stream must not release the active mic');
  await h.request(4, 'audio-stop-input', { stream_id: 7 });
  assert.equal(h.streams[0].stopped, true);
  h.bridge.close();
});

test('denied microphone permission maps directly to permission-denied without retaining a track', async () => {
  const denied = () => { const error = new Error('permission denied'); error.name = 'NotAllowedError'; throw error; };
  const h = makeHarness({ getUserMedia: async () => denied() });
  await h.request(11, 'audio-open', { stream_id: 9, direction: 1, channel_count: 1, requested_sample_rate: 48000 });
  await h.request(12, 'audio-start-input', { stream_id: 9, channel_count: 1, requested_sample_rate: 48000 });
  assert.deepEqual(h.sent.at(-1).event.data.result, {
    type: 'error', data: { code: 'permission-denied', message: 'permission denied' },
  });
  assert.equal(h.actions.length, 0);
  assert.equal(h.bridge.audioMicStream, null);
  h.bridge.close();
});


test('browser audio refuses to start without cross-origin isolation', async () => {
  const h = makeHarness({ crossOriginIsolated: false });
  await h.request(21, 'audio-open', { stream_id: 21, direction: 0, channel_count: 2, requested_sample_rate: 48000 });
  assert.equal(h.sent.at(-1).event.data.result.type, 'error');
  assert.match(h.sent.at(-1).event.data.result.data.message, /cross-origin isolation/);
  assert.equal(h.FakeAudioWorkletNode.last, undefined);
  h.bridge.close();
});


test('stereo playback and mono microphone streams share one AudioContext and Worklet', async () => {
  const h = makeHarness({ sampleRate: 48000 });
  await Promise.all([
    h.request(31, 'audio-open', { stream_id: 31, direction: 0, channel_count: 2, requested_sample_rate: 48000 }),
    h.request(32, 'audio-open', { stream_id: 32, direction: 1, channel_count: 1, requested_sample_rate: 48000 }),
  ]);
  await h.request(33, 'audio-start-input', { stream_id: 32, channel_count: 1, requested_sample_rate: 48000 });
  assert.equal(h.FakeAudioWorkletNode.count, 1);
  assert.equal(h.FakeAudioWorkletNode.last.options.outputChannelCount[0], 2);
  assert.equal(h.streams[0].constraints.audio.channelCount, 1);
  assert.equal(h.streams[0].constraints.audio.sampleRate, 48000);
  assert.equal(h.sent.filter(item => item.event.data.result?.type === 'audio').length, 2);
  h.bridge.close();
});


test('closing an input stream while the browser permission prompt is pending stops a late track', async () => {
  let resolveMedia;
  let requested = false;
  const h = makeHarness({ getUserMedia: async () => {
    requested = true;
    return new Promise(resolve => { resolveMedia = resolve; });
  } });
  await h.request(51, 'audio-open', { stream_id: 51, direction: 1, channel_count: 1, requested_sample_rate: 48000 });
  const start = h.request(52, 'audio-start-input', { stream_id: 51, channel_count: 1, requested_sample_rate: 48000 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requested, true);
  await h.request(53, 'audio-close', { stream_id: 51 });
  const lateStream = {
    stopped: false,
    getTracks() { return [{ stop: () => { lateStream.stopped = true; } }]; },
  };
  resolveMedia(lateStream);
  await start;
  const startResponse = h.sent.find(item => item.event?.data?.request_id === 52);
  assert.equal(startResponse.event.data.result.data.code, 'cancelled');
  assert.equal(lateStream.stopped, true);
  assert.equal(h.FakeAudioContext.last.source, undefined);
  h.bridge.close();
});
