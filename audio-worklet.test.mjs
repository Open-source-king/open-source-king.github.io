import test from 'node:test';
import assert from 'node:assert/strict';

// AudioWorklet globals are supplied by the browser at runtime. Install only
// the minimal constructor shim before importing the processor for unit tests.
globalThis.AudioWorkletProcessor ??= class AudioWorkletProcessor {
  constructor() { this.port = { postMessage() {} }; }
};
const { CordialAudioWorkletProcessor } = await import('./audio-worklet.js?unit-test');

function makeLayout(capacity = 16) {
  const playbackAddress = 64;
  const playbackBytes = 16 + capacity * 2 * Float32Array.BYTES_PER_ELEMENT;
  const captureAddress = playbackAddress + playbackBytes + 64;
  const buffer = new SharedArrayBuffer(captureAddress + 16 + capacity * 4 + 64);
  return { buffer, capacity, playbackAddress, captureAddress };
}

test('AudioWorklet drains interleaved stereo playback and writes mono capture without messages', () => {
  const layout = makeLayout(16);
  const processor = new CordialAudioWorkletProcessor({ processorOptions: layout });
  const playback = new Int32Array(layout.buffer, layout.playbackAddress, 4);
  const playbackSamples = new Float32Array(layout.buffer, layout.playbackAddress + 16, 32);
  playbackSamples.set([0.25, -0.25, 0.5, -0.5]);
  Atomics.store(playback, 0, 2);

  const left = new Float32Array(4);
  const right = new Float32Array(4);
  const microphone = new Float32Array([0.1, -0.2, 0.3]);
  let posted = 0;
  processor.port.postMessage = () => { posted++; };
  assert.equal(processor.process([[microphone]], [[left, right]]), true);

  assert.deepEqual(Array.from(left), [0.25, 0.5, 0, 0]);
  assert.deepEqual(Array.from(right), [-0.25, -0.5, 0, 0]);
  assert.equal(Atomics.load(playback, 1), 2);
  assert.equal(Atomics.load(playback, 3), 1, 'one underrun is counted for a partially empty quantum');

  const capture = new Int32Array(layout.buffer, layout.captureAddress, 4);
  const captureSamples = new Float32Array(layout.buffer, layout.captureAddress + 16, 16);
  assert.equal(Atomics.load(capture, 0), 3);
  assert.deepEqual(Array.from(captureSamples.slice(0, 3), value => Number(value.toFixed(5))), [0.1, -0.2, 0.3]);
  assert.equal(posted, 0, 'PCM never crosses the message port');
});

test('AudioWorklet records capture overrun and emits silence on playback underrun', () => {
  const layout = makeLayout(4);
  const processor = new CordialAudioWorkletProcessor({ processorOptions: layout });
  const left = new Float32Array(8).fill(9);
  const right = new Float32Array(8).fill(9);
  const mic = new Float32Array([1, 2, 3, 4, 5, 6]);
  processor.process([[mic]], [[left, right]]);
  assert.deepEqual(Array.from(left), Array(8).fill(0));
  assert.deepEqual(Array.from(right), Array(8).fill(0));

  const playback = new Int32Array(layout.buffer, layout.playbackAddress, 4);
  const capture = new Int32Array(layout.buffer, layout.captureAddress, 4);
  assert.equal(Atomics.load(playback, 3), 1);
  assert.equal(Atomics.load(capture, 0), 4);
  assert.equal(Atomics.load(capture, 2), 1);
});

test('AudioWorklet rejects unaligned or out-of-bounds ring layouts', () => {
  const layout = makeLayout(8);
  assert.throws(() => new CordialAudioWorkletProcessor({
    processorOptions: { ...layout, playbackAddress: layout.playbackAddress + 1 },
  }), TypeError);
  assert.throws(() => new CordialAudioWorkletProcessor({
    processorOptions: { ...layout, captureAddress: layout.buffer.byteLength - 8 },
  }), TypeError);
});

test('AudioWorklet downmixes a multi-channel microphone input to mono without allocation', () => {
  const layout = makeLayout(8);
  const processor = new CordialAudioWorkletProcessor({ processorOptions: layout });
  const left = new Float32Array([0.2, 0.4]);
  const right = new Float32Array([0.6, 0.8]);
  processor.process([[left, right]], [[new Float32Array(2), new Float32Array(2)]]);
  const captured = new Float32Array(layout.buffer, layout.captureAddress + 16, 8);
  assert.deepEqual(Array.from(captured.slice(0, 2), value => Number(value.toFixed(5))), [0.4, 0.6]);
});
