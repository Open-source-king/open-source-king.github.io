/* Bidirectional Cordial audio transport.
 *
 * Playback: Blink's worker-side syscall producer publishes interleaved stereo
 * float32 frames into a SharedArrayBuffer ring. This AudioWorklet is the sole
 * consumer. Capture: this processor is the sole producer of a mono float32
 * ring; Blink's worker-side syscall is the sole consumer. PCM is never sent
 * through postMessage. The only message is the one-time SAB/layout handoff.
 */
const HEADER_WORDS = 4;
const HEADER_BYTES = HEADER_WORDS * Int32Array.BYTES_PER_ELEMENT;
const PLAYBACK_CHANNELS = 2;

export class CordialAudioWorkletProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const config = options?.processorOptions || {};
    const buffer = config.buffer;
    const capacity = config.capacity;
    const playbackAddress = config.playbackAddress;
    const captureAddress = config.captureAddress;
    if (typeof SharedArrayBuffer === 'undefined' || !(buffer instanceof SharedArrayBuffer) ||
        !Number.isInteger(capacity) || capacity < 2 || (capacity & (capacity - 1)) !== 0 ||
        !Number.isInteger(playbackAddress) || !Number.isInteger(captureAddress) ||
        playbackAddress < 0 || captureAddress < 0 ||
        (playbackAddress & 3) !== 0 || (captureAddress & 3) !== 0 ||
        playbackAddress + HEADER_BYTES + capacity * PLAYBACK_CHANNELS * 4 > buffer.byteLength ||
        captureAddress + HEADER_BYTES + capacity * 4 > buffer.byteLength) {
      throw new TypeError('Invalid Cordial shared audio ring layout');
    }
    this.capacity = capacity;
    this.mask = capacity - 1;
    this.playbackHeader = new Int32Array(buffer, playbackAddress, HEADER_WORDS);
    this.playbackSamples = new Float32Array(
      buffer, playbackAddress + HEADER_BYTES, capacity * PLAYBACK_CHANNELS,
    );
    this.captureHeader = new Int32Array(buffer, captureAddress, HEADER_WORDS);
    this.captureSamples = new Float32Array(buffer, captureAddress + HEADER_BYTES, capacity);
  }

  process(inputs, outputs) {
    const output = outputs[0];
    const left = output?.[0];
    const right = output?.[1];
    if (left && right) {
      let read = Atomics.load(this.playbackHeader, 1) >>> 0;
      const write = Atomics.load(this.playbackHeader, 0) >>> 0;
      let available = (write - read) >>> 0;
      if (available > this.capacity) available = 0;
      const count = available < left.length ? available : left.length;
      for (let i = 0; i < count; i++) {
        const source = ((read + i) & this.mask) * PLAYBACK_CHANNELS;
        left[i] = this.playbackSamples[source];
        right[i] = this.playbackSamples[source + 1];
      }
      for (let i = count; i < left.length; i++) {
        left[i] = 0;
        right[i] = 0;
      }
      read = (read + count) >>> 0;
      Atomics.store(this.playbackHeader, 1, read | 0);
      if (count < left.length) Atomics.add(this.playbackHeader, 3, 1);
    }

    const input = inputs[0];
    const mono = input && input.length ? input[0] : null;
    if (mono && mono.length) {
      const write = Atomics.load(this.captureHeader, 0) >>> 0;
      const read = Atomics.load(this.captureHeader, 1) >>> 0;
      let used = (write - read) >>> 0;
      if (used > this.capacity) used = this.capacity;
      let available = this.capacity - used;
      const count = available < mono.length ? available : mono.length;
      for (let i = 0; i < count; i++) {
        let sample = mono[i];
        for (let channel = 1; channel < input.length; channel++) {
          sample += input[channel][i] || 0;
        }
        this.captureSamples[(write + i) & this.mask] = sample / input.length;
      }
      Atomics.store(this.captureHeader, 0, (write + count) | 0);
      if (count < mono.length) Atomics.add(this.captureHeader, 2, 1);
    }
    return true;
  }
}

if (typeof registerProcessor === 'function') {
  registerProcessor('cordial-audio', CordialAudioWorkletProcessor);
}
