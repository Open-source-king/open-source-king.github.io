// Small incremental SHA-256 implementation for hashing large imported builds
// without loading a complete APK/XAPK into one ArrayBuffer.
const K = new Uint32Array([
  0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
  0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
  0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
  0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
  0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
  0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
  0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
  0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2,
]);
const rotr = (value, count) => (value >>> count) | (value << (32 - count));

export class Sha256Stream {
  constructor() {
    this.state = new Uint32Array([0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19]);
    this.schedule = new Uint32Array(64);
    this.buffer = new Uint8Array(64);
    this.bufferLength = 0;
    this.byteLength = 0;
    this.finished = false;
  }

  update(input) {
    if (this.finished) throw new Error('SHA-256 digest is already finalized');
    const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
    this.byteLength += bytes.byteLength;
    let offset = 0;
    if (this.bufferLength) {
      const count = Math.min(64 - this.bufferLength, bytes.length);
      this.buffer.set(bytes.subarray(0, count), this.bufferLength);
      this.bufferLength += count;
      offset += count;
      if (this.bufferLength === 64) { this.#compress(this.buffer); this.bufferLength = 0; }
    }
    while (offset + 64 <= bytes.length) {
      this.#compress(bytes.subarray(offset, offset + 64));
      offset += 64;
    }
    if (offset < bytes.length) {
      this.buffer.set(bytes.subarray(offset), 0);
      this.bufferLength = bytes.length - offset;
    }
    return this;
  }

  #compress(block) {
    const w = this.schedule;
    for (let i = 0; i < 16; i++) {
      const p = i * 4;
      w[i] = ((block[p] << 24) | (block[p + 1] << 16) | (block[p + 2] << 8) | block[p + 3]) >>> 0;
    }
    for (let i = 16; i < 64; i++) {
      const x = w[i - 15], y = w[i - 2];
      const s0 = rotr(x, 7) ^ rotr(x, 18) ^ (x >>> 3);
      const s1 = rotr(y, 17) ^ rotr(y, 19) ^ (y >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let [a,b,c,d,e,f,g,h] = this.state;
    for (let i = 0; i < 64; i++) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const choose = (e & f) ^ (~e & g);
      const t1 = (h + s1 + choose + K[i] + w[i]) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const majority = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (s0 + majority) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    const s = this.state;
    s[0] = (s[0] + a) >>> 0; s[1] = (s[1] + b) >>> 0;
    s[2] = (s[2] + c) >>> 0; s[3] = (s[3] + d) >>> 0;
    s[4] = (s[4] + e) >>> 0; s[5] = (s[5] + f) >>> 0;
    s[6] = (s[6] + g) >>> 0; s[7] = (s[7] + h) >>> 0;
  }

  digestHex() {
    if (this.finished) throw new Error('SHA-256 digest is already finalized');
    const bitHigh = Math.floor(this.byteLength / 0x20000000) >>> 0;
    const bitLow = (this.byteLength * 8) >>> 0;
    const paddedLength = this.bufferLength < 56 ? 64 : 128;
    const tail = new Uint8Array(paddedLength);
    tail.set(this.buffer.subarray(0, this.bufferLength));
    tail[this.bufferLength] = 0x80;
    const lengthOffset = paddedLength - 8;
    tail[lengthOffset] = bitHigh >>> 24;
    tail[lengthOffset + 1] = bitHigh >>> 16;
    tail[lengthOffset + 2] = bitHigh >>> 8;
    tail[lengthOffset + 3] = bitHigh;
    tail[lengthOffset + 4] = bitLow >>> 24;
    tail[lengthOffset + 5] = bitLow >>> 16;
    tail[lengthOffset + 6] = bitLow >>> 8;
    tail[lengthOffset + 7] = bitLow;
    for (let offset = 0; offset < paddedLength; offset += 64) this.#compress(tail.subarray(offset, offset + 64));
    this.finished = true;
    return [...this.state].map(word => word.toString(16).padStart(8, '0')).join('');
  }
}
