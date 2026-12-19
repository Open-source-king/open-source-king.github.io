// GL smoke test worker: runs a freestanding x86-64 guest (build/gl-smoke) inside Blink.
// The guest issues Cordial EGL/GLES3 commands (syscall 4095) that Blink dispatches to
// the WebGL2 context of the transferred OffscreenCanvas.
import createBlinkModule from './build/cordial-blink.mjs';
self.onmessage = async ({ data }) => {
  const say = line => postMessage({ log: line });
  try {
    const M = await createBlinkModule({
      noInitialRun: true,
      canvas: data.canvas,
      print: say,
      printErr: l => say('[stderr] ' + l),
      locateFile: f => new URL('./build/' + (f === 'blink.wasm' ? 'cordial-blink.wasm' : f), import.meta.url).href,
    });
    const elf = new Uint8Array(await (await fetch(new URL('./build/gl-smoke', import.meta.url))).arrayBuffer());
    M.FS.writeFile('/gl-smoke', elf, { mode: 0o755 });
    say('blink ready; launching /gl-smoke (' + elf.length + ' bytes)');
    try { M.callMain(['/gl-smoke']); } catch (e) { say('callMain ended: ' + (e && e.message || e)); }
  } catch (e) { say('FATAL: ' + (e && e.stack || e)); }
  postMessage({ done: true });
};
