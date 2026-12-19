import test from 'node:test';
import assert from 'node:assert/strict';
import { enterGameFocus, leaveGameFocus } from './keyboard-focus.js';

function fakeBrowser({ fullscreen = true, lock = async () => {}, requestFullscreen = async function () { doc.fullscreenElement = target; } } = {}) {
  const doc = {
    fullscreenElement: fullscreen ? {} : null,
    exitCalls: 0,
    async exitFullscreen() { this.exitCalls++; this.fullscreenElement = null; },
  };
  const target = {
    focused: 0,
    async requestFullscreen() { await requestFullscreen.call(this); },
    focus() { this.focused++; },
  };
  const nav = { keyboard: { lock, unlockCalls: 0, unlock() { this.unlockCalls++; } } };
  return { doc, target, nav };
}

test('Keyboard Lock is requested after fullscreen and focuses the game target', async () => {
  const order = [];
  const b = fakeBrowser({
    fullscreen: false,
    requestFullscreen: async function () { order.push('fullscreen'); b.doc.fullscreenElement = b.target; },
    lock: async () => { order.push('keyboard-lock'); },
  });
  const result = await enterGameFocus({ ...{ documentRef: b.doc, navigatorRef: b.nav, target: b.target } });
  assert.deepEqual(order, ['fullscreen', 'keyboard-lock']);
  assert.equal(result.keyboardLocked, true);
  assert.equal(b.target.focused, 1);
});

test('missing Keyboard Lock API still gives fullscreen game focus', async () => {
  const b = fakeBrowser();
  const result = await enterGameFocus({ documentRef: b.doc, navigatorRef: {}, target: b.target });
  assert.equal(result.fullscreen, true);
  assert.equal(result.keyboardLocked, false);
  assert.equal(result.reason, 'keyboard-lock-unavailable');
});

test('fullscreen denial does not try keyboard lock', async () => {
  let locked = false;
  const b = fakeBrowser({ fullscreen: false, requestFullscreen: async () => { throw new Error('denied'); }, lock: async () => { locked = true; } });
  const result = await enterGameFocus({ documentRef: b.doc, navigatorRef: b.nav, target: b.target });
  assert.equal(result.reason, 'fullscreen-denied');
  assert.equal(locked, false);
  assert.equal(b.target.focused, 1);
});

test('keyboard lock rejection is reported without blocking the game', async () => {
  const b = fakeBrowser({ lock: async () => { throw new Error('not allowed'); } });
  const result = await enterGameFocus({ documentRef: b.doc, navigatorRef: b.nav, target: b.target });
  assert.equal(result.reason, 'keyboard-lock-denied');
  assert.equal(result.keyboardLocked, false);
});

test('returning to launcher unlocks keyboard and exits fullscreen', async () => {
  const b = fakeBrowser();
  await leaveGameFocus({ documentRef: b.doc, navigatorRef: b.nav });
  assert.equal(b.nav.keyboard.unlockCalls, 1);
  assert.equal(b.doc.exitCalls, 1);
  assert.equal(b.doc.fullscreenElement, null);
});
