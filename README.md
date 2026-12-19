# Cordial Web launcher and browser host

This directory is the browser presentation/host layer for the Cordial-specific
Blink fork. It retains the native shell's central interaction model: profile
switcher at the left of the header bar; Preferences, Report a Problem and About
in the application menu; and one centered Roblox launch action. Settings and
diagnostics are separate windows, not extra cards on the home surface. The
web theme follows the light/dark/system preference and uses the packaged Cordial
and Frostbite SVG application marks.

The browser is not GTK/libadwaita: CSS recreates the shell structure, spacing,
colour roles, controls and interactions, but it cannot reproduce native GTK
window decorations, portal integration, accessibility semantics, or every
widget pixel exactly. Settings are grouped into Graphics, Frame Rate Limit,
General, Input, Audio, Account Session, Plugins, Shaders & Diagnostics, and
FastFlags. The editor provides token-coloured JSON highlighting and validates
Cordial's flat FastFlags object shape before saving.

## Persistent profile/config filesystem

`browser-store.js` uses the Origin Private File System (OPFS) as the persistent
browser backing store, and mirrors it into Blink's Emscripten filesystem when
Play is clicked. Its relative paths reproduce the Cordial XDG layout:

- `home/cordial/.local/share/cordial/profiles/<profile>/flags.json`
- `home/cordial/.local/share/cordial/profiles/<profile>/appData/`
- `home/cordial/.local/share/cordial/plugins/` (shared installed plugin files)
- `home/cordial/.local/share/cordial/profiles/<profile>/plugin-enabled.json` (per-profile plugin enablement)
- `home/cordial/.config/cordial/shell.json`

Inside Blink these become `/home/cordial/.local/share/cordial/profiles/...`
and `/home/cordial/.config/cordial/shell.json`. Profile names use the native
ASCII alphanumeric/underscore/hyphen restriction. The shell config is shared
between profiles; FastFlags, plugin enablement and sessions belong to a profile; installed plugin code is shared across profiles.
Changes made by the guest to profile/config files (including deletions) are
copied back to OPFS after the guest process exits; closing the game from the
overlay waits (up to 20 s) for that sync before the worker is terminated. The
encrypted `session-cookie.enc` is never staged into, or overwritten from, the
guest filesystem.

Browser persistence is origin-scoped, not a native home directory. Clearing
site data, changing browser profiles/origins, or storage eviction can remove
it; users should export/backup anything important separately.

## Roblox session import

The Account Session page accepts a `.ROBLOSECURITY` cookie value for the active
profile. It is encrypted using AES-GCM-256; the ciphertext is in OPFS and a
non-extractable WebCrypto key is stored in IndexedDB. Immediately before a
validated guest launch the value is decrypted and staged as Cordial's native
`profiles/<profile>/cookies` file, then removed from the OPFS mirror on sync
back and re-encrypted. This is browser-origin at-rest protection, not an OS
keyring, not an XSS boundary, and not protection against a compromised browser
profile. Do not use this on an untrusted origin or shared browser account. The
cookie is never intentionally written to logs.

## Roblox package import and validation

Install / Import Roblox Build accepts `.apk` and `.xapk`, hashes it incrementally
(4 MiB chunks) and stores the original bytes plus `metadata.json` under
`home/cordial/.local/share/cordial/builds/.incoming/<sha256>/`. Right after the
import (and on page load for any package still `pending-validation`),
`apk-validator.js` runs against the stored file using bounded `Blob.slice`
reads:

- parses the ZIP central directory (ZIP64 supported) and verifies the size and
  CRC-32 of everything it unpacks;
- parses the binary `AndroidManifest.xml` and requires package `com.roblox.client`;
- requires an APK signature to be *present* (v1 `META-INF` or a v2+ signing block);
- requires `lib/x86_64/libroblox.so`; extracts `lib/x86_64/*.so` to `<sha256>/lib/x86_64/`;
- for XAPK, unpacks the nested APKs, keeps the base APK (`xapk/<name>.apk`) and
  takes the x86_64 libraries from whichever split carries them.

The outcome is written to `metadata.json` as `validated-x86_64` + `launchable: true`,
or `rejected` with a human-readable `reason`. **The APK signature is not
cryptographically verified** (`signature: "present-unverified"`); the launch gate
is also metadata in same-origin storage, so it is a consistency check, not a
security boundary. The worker re-checks that the APK and extracted libraries
exist with the recorded sizes before calling `cordial-run`.

## Worker launch and runtime handover

Clicking Roblox transfers the game canvas to an `OffscreenCanvas`, starts the
Blink worker, initializes the browser host/audio bridge, copies the selected
profile and `shell.json` into Blink's VFS, stages the package, applies the
native shell configuration's supported launch environment, and invokes
Blink's `callMain` with `/home/cordial/.local/bin/cordial-run` and the selected
profile/build arguments. The game surface fills the viewport; the overlay can
open logs, settings, or return to the launcher. Settings edited while a guest
is running are persisted for the next launch unless that subsystem explicitly
supports a live host operation; the web shell does not claim every setting is
hot-applied.

A real game boot still requires all of the following artifacts and runtime
steps:

1. Generated Cordial Blink Emscripten loader and Wasm module in `web/build/`.
2. An x86-64 Linux guest `cordial-run` ELF built from this Cordial tree.
3. A Roblox package that has actually been validated and extracted to include
   `lib/x86_64/libroblox.so` and the required assets.
4. A browser that supports OffscreenCanvas, WebGL2, OPFS, WebCrypto, AudioWorklet
   and cross-origin-isolated SharedArrayBuffer memory.

The checked-in `web/wasm/` ABI probe is only a small integration test; it is not
the Blink runtime. This archive may also carry staged `web/build/` artifacts
(Blink loader/Wasm, the guest `cordial-run`, a GL smoke test); a Roblox package
is never included. Source tests do not establish a live game boot.

## Build and stage locally

Build the x86-64 guest executable from the Cordial workspace:

```sh
cargo build --release --bin cordial-run
```

Build Blink with the Cordial browser Emscripten profile documented at
`blink-master/tools/cordial/README.md`, then stage its output and the guest ELF:

```sh
BLINK_MJS=/absolute/path/to/cordial-blink.mjs \
BLINK_WASM=/absolute/path/to/cordial-blink.wasm \
CORDIAL_RUN=/absolute/path/to/cordial/target/release/cordial-run \
  ./web/stage-runtime.sh
```

The staging script checks that the three files exist and, when `readelf` is
available, checks that the guest loader is x86-64. Start the development host:

```sh
python3 web/run-dev-server.py
```

Open `http://127.0.0.1:8000/`. The server sends
`Cross-Origin-Opener-Policy: same-origin`,
`Cross-Origin-Embedder-Policy: require-corp`, and
`Cross-Origin-Resource-Policy: same-origin`, which are required by the shared
memory/threaded browser host. Deploy over HTTPS with equivalent isolation
headers and suitable CORP/CORS rules for every external asset.

## Browser diagnostics and native differences

Report a Problem produces a browser-host diagnostics report for secure context,
COOP/COEP/SAB, OPFS, IndexedDB, WebAssembly, AudioWorklet, microphone API,
WebGL2, Blink loader, guest loader and imported-build validation state. It
explicitly labels native checks that a webpage cannot perform: Wayland/X11,
Vulkan driver, desktop keyring, Deno, native process state and disk mounts.
It is not a reimplementation of every check in `cordial --doctor`.

The Audio page shows the browser AudioContext rate and microphone state when
the host reports them. Device selection uses browser defaults; desktop PipeWire
node names are not portable to WebAudio. Vulkan/VkBasalt/MangoHUD and native
GameMode are unavailable in this browser backend and are not silently claimed
to work. Plugin controls use Cordial's native `plugin-enabled.json` format, including the master `*` switch and per-plugin entries. Plugin files are staged from the shared XDG `cordial/plugins/` directory; browser-side plugin installation, permission grants and live discovery still require the runtime/plugin host.

## Tests

```sh
cd web
npm test
```

`npm run test:wasm` builds/runs the independent ABI probe and requires
Emscripten. The full Blink build and `cargo build --release` are separate local
steps and were not run by this browser source-test suite.
