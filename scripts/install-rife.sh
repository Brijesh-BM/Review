#!/usr/bin/env bash
# Downloads RIFE ncnn-Vulkan (MIT, nihui) into tools/rife on Linux/macOS.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DEST="$ROOT/tools/rife"
TMP="$(mktemp -t rife.XXXXXX.zip)"
trap 'rm -f "$TMP"' EXIT

case "$(uname -s)" in
  Linux)  URL="https://github.com/nihui/rife-ncnn-vulkan/releases/download/20221029/rife-ncnn-vulkan-20221029-ubuntu.zip"; SHA256="1e2c7ee7fa7daa326542d50622f0afedc80cf6f1858bda411d16385ffa5cdf68" ;;
  Darwin) URL="https://github.com/nihui/rife-ncnn-vulkan/releases/download/20221029/rife-ncnn-vulkan-20221029-macos.zip"; SHA256="4a63a1f3c9c715773c57d2ee51df1b315ed20cd6c63103e45c483ecc4400b595" ;;
  *) echo "Unsupported OS: $(uname -s)" >&2; exit 1 ;;
esac

echo "Downloading RIFE ncnn-vulkan..."
curl -fsSL "$URL" -o "$TMP"
if command -v sha256sum >/dev/null; then GOT="$(sha256sum < "$TMP")"; else GOT="$(shasum -a 256 < "$TMP")"; fi
if [[ "${GOT%% *}" != "$SHA256" ]]; then echo "Download refused: SHA-256 is ${GOT%% *}, expected $SHA256" >&2; exit 1; fi
rm -rf "$DEST"
mkdir -p "$DEST"
unzip -q "$TMP" -d "$DEST"

BIN="$(find "$DEST" -name 'rife-ncnn-vulkan' -type f | head -n 1)"
if [[ -z "$BIN" ]]; then echo "rife-ncnn-vulkan binary not found" >&2; exit 1; fi
BIN_DIR="$(dirname "$BIN")"
if [[ "$BIN_DIR" != "$DEST" ]]; then mv "$BIN_DIR"/* "$DEST"/; rmdir "$BIN_DIR" 2>/dev/null || true; fi
chmod +x "$DEST/rife-ncnn-vulkan"

echo "Installed to $DEST"
echo "Restart the Revive server to enable AI smooth motion."
