/* Coalesces timer/futex scheduler notifications inside the dedicated runtime
 * worker. The worker emits one message per microtask batch; the main thread is
 * the sole writer to the shared C response ring. */
export class InterruptBatcher {
  constructor(onBatch, { queueMicrotask: enqueueMicrotask = globalThis.queueMicrotask,
                         maxFutexAddresses = 128 } = {}) {
    if (typeof onBatch !== 'function') throw new TypeError('onBatch must be a function');
    if (typeof enqueueMicrotask !== 'function') throw new TypeError('queueMicrotask is required');
    if (!Number.isInteger(maxFutexAddresses) || maxFutexAddresses < 1 || maxFutexAddresses > 4096) {
      throw new TypeError('maxFutexAddresses must be between 1 and 4096');
    }
    this.onBatch = onBatch;
    this.enqueueMicrotask = enqueueMicrotask;
    this.maxFutexAddresses = maxFutexAddresses;
    this.timerTicks = 0;
    this.futexWakeups = new Map();
    this.scheduled = false;
    this.closed = false;
  }

  enqueueTimerTicks(count = 1) {
    if (!Number.isSafeInteger(count) || count < 1 || count > 0xffffffff) {
      throw new TypeError('Timer tick count must be a positive uint32');
    }
    this.timerTicks = Math.min(0xffffffff, this.timerTicks + count);
    this.schedule();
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
    const normalized = Number(address);
    const key = `${normalized}:${bitset}`;
    let current = this.futexWakeups.get(key);
    if (!current && this.futexWakeups.size >= this.maxFutexAddresses) this.flush();
    current = this.futexWakeups.get(key);
    if (current) current.count = Math.min(0xffffffff, current.count + count);
    else this.futexWakeups.set(key, { guest_address: normalized, count, bitset });
    this.schedule();
  }

  schedule() {
    if (this.scheduled || this.closed) return;
    this.scheduled = true;
    this.enqueueMicrotask(() => this.flush());
  }

  flush() {
    this.scheduled = false;
    if (this.closed || (!this.timerTicks && !this.futexWakeups.size)) return false;
    const batch = {
      timer_ticks: this.timerTicks,
      futex_wakeups: Array.from(this.futexWakeups.values()),
    };
    this.timerTicks = 0;
    this.futexWakeups.clear();
    this.onBatch(batch);
    return true;
  }

  close() {
    this.closed = true;
    this.timerTicks = 0;
    this.futexWakeups.clear();
  }
}
