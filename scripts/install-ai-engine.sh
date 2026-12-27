#!/usr/bin/env bash
# Downloads Real-ESRGAN ncnn-Vulkan (BSD-3-Clause, xinntao) into tools/realesrgan on Linux/macOS.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DEST="$ROOT/tools/realesrgan"
TMP="$(mktemp -t realesrgan.XXXXXX.zip)"
trap 'rm -f "$TMP"' EXIT

case "$(uname -s)" in
  Linux)  URL="https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.5.0/realesrgan-ncnn-vulkan-20220424-ubuntu.zip"; SHA256="e5aa6eb131234b87c0c51f82b89390f5e3e642b7b70f2b9bbe95b6a285a40c96" ;;
  Darwin) URL="https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.5.0/realesrgan-ncnn-vulkan-20220424-macos.zip"; SHA256="e0ad05580abfeb25f8d8fb55aaf7bedf552c375b5b4d9bd3c8d59764d2cc333a" ;;
  *) echo "Unsupported OS: $(uname -s)" >&2; exit 1 ;;
esac

echo "Downloading Real-ESRGAN ncnn-vulkan..."
curl -fsSL "$URL" -o "$TMP"
if command -v sha256sum >/dev/null; then GOT="$(sha256sum < "$TMP")"; else GOT="$(shasum -a 256 < "$TMP")"; fi
if [[ "${GOT%% *}" != "$SHA256" ]]; then echo "Download refused: SHA-256 is ${GOT%% *}, expected $SHA256" >&2; exit 1; fi
rm -rf "$DEST"
mkdir -p "$DEST"
unzip -q "$TMP" -d "$DEST"

BIN="$(find "$DEST" -name 'realesrgan-ncnn-vulkan' -type f | head -n 1)"
if [[ -z "$BIN" ]]; then echo "realesrgan-ncnn-vulkan binary not found" >&2; exit 1; fi
BIN_DIR="$(dirname "$BIN")"
if [[ "$BIN_DIR" != "$DEST" ]]; then mv "$BIN_DIR"/* "$DEST"/; fi
chmod +x "$DEST/realesrgan-ncnn-vulkan"

if [[ -d "$ROOT/assets/ai-models" ]]; then
  cp -f "$ROOT/assets/ai-models/"* "$DEST/models/"
fi
rm -f "$DEST"/*.jpg "$DEST"/*.png "$DEST"/*.mp4 "$DEST"/*.gif 2>/dev/null || true

echo "Installed to $DEST"
echo "Restart the Revive server to enable the local AI engine."
