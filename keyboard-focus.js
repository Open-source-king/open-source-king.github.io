/**
 * Browser game-focus integration.
 * Keyboard Lock is only requested after a user gesture and after fullscreen
 * succeeds. Browsers can reserve Escape and other system shortcuts; the API
 * never guarantees that every physical key can be captured.
 */
export async function enterGameFocus({
  documentRef = globalThis.document,
  navigatorRef = globalThis.navigator,
  target,
  onStatus = () => {},
} = {}) {
  if (!documentRef || !target) {
    const result = { fullscreen: false, keyboardLocked: false, reason: 'missing-document-or-target' };
    onStatus(result);
    return result;
  }

  let fullscreen = Boolean(documentRef.fullscreenElement);
  if (!fullscreen) {
    if (typeof target.requestFullscreen !== 'function') {
      const result = { fullscreen: false, keyboardLocked: false, reason: 'fullscreen-unavailable' };
      try { target.focus?.({ preventScroll: true }); } catch {}
      onStatus(result);
      return result;
    }
    try {
      await target.requestFullscreen({ navigationUI: 'hide' });
      fullscreen = Boolean(documentRef.fullscreenElement) || true;
    } catch (error) {
      const result = { fullscreen: false, keyboardLocked: false, reason: 'fullscreen-denied', error };
      try { target.focus?.({ preventScroll: true }); } catch {}
      onStatus(result);
      return result;
    }
  }

  try { target.focus?.({ preventScroll: true }); } catch {}
  const keyboard = navigatorRef?.keyboard;
  if (typeof keyboard?.lock !== 'function') {
    const result = { fullscreen, keyboardLocked: false, reason: 'keyboard-lock-unavailable' };
    onStatus(result);
    return result;
  }

  try {
    // No key list means request all lockable keys. The browser still reserves
    // escape/system shortcuts where required by the user agent.
    await keyboard.lock();
    const result = { fullscreen, keyboardLocked: true, reason: 'locked' };
    onStatus(result);
    return result;
  } catch (error) {
    const result = { fullscreen, keyboardLocked: false, reason: 'keyboard-lock-denied', error };
    onStatus(result);
    return result;
  }
}

export async function leaveGameFocus({
  documentRef = globalThis.document,
  navigatorRef = globalThis.navigator,
} = {}) {
  try { navigatorRef?.keyboard?.unlock?.(); } catch {}
  if (documentRef?.fullscreenElement && typeof documentRef.exitFullscreen === 'function') {
    try { await documentRef.exitFullscreen(); } catch {}
  }
}
