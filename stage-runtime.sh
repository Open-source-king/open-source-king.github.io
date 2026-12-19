#!/usr/bin/env bash
set -euo pipefail

WEB_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
: "${BLINK_MJS:?Set BLINK_MJS to the generated Cordial Blink Emscripten .mjs loader}"
: "${BLINK_WASM:?Set BLINK_WASM to the generated Cordial Blink .wasm binary}"
: "${CORDIAL_RUN:?Set CORDIAL_RUN to the built x86-64 guest cordial-run ELF}"

for artifact in "$BLINK_MJS" "$BLINK_WASM" "$CORDIAL_RUN"; do
  [[ -f "$artifact" ]] || { echo "Missing runtime artifact: $artifact" >&2; exit 1; }
done

if command -v readelf >/dev/null 2>&1; then
  machine="$(readelf -h "$CORDIAL_RUN" | awk -F: '/Machine:/ { sub(/^[[:space:]]+/, "", $2); print $2; exit }')"
  [[ "$machine" == *"X86-64"* ]] || {
    echo "cordial-run must be an x86-64 guest ELF; readelf reports: ${machine:-unknown}" >&2
    exit 1
  }
fi

mkdir -p "$WEB_DIR/build"
install -m 0644 "$BLINK_MJS" "$WEB_DIR/build/cordial-blink.mjs"
install -m 0644 "$BLINK_WASM" "$WEB_DIR/build/cordial-blink.wasm"
install -m 0755 "$CORDIAL_RUN" "$WEB_DIR/build/cordial-run"
printf 'Staged browser runtime artifacts in %s/build\n' "$WEB_DIR"
printf 'Blink loader: %s bytes\n' "$(wc -c < "$WEB_DIR/build/cordial-blink.mjs")"
printf 'Blink Wasm:   %s bytes\n' "$(wc -c < "$WEB_DIR/build/cordial-blink.wasm")"
printf 'cordial-run:  %s bytes\n' "$(wc -c < "$WEB_DIR/build/cordial-run")"
