#!/usr/bin/env bash
# Downloads Real-ESRGAN ncnn-Vulkan (BSD-3-Clause, xinntao) into tools/realesrgan on Linux/macOS.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DEST="$ROOT/tools/realesrgan"
TMP="$(mktemp -t realesrgan.XXXXXX.zip)"
trap 'rm -f "$TMP"' EXIT

case "$(uname -s)" in
  Linux)  URL="https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.5.0/realesrgan-ncnn-vulkan-20220424-ubuntu.zip" ;;
  Darwin) URL="https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.5.0/realesrgan-ncnn-vulkan-20220424-macos.zip" ;;
  *) echo "Unsupported OS: $(uname -s)" >&2; exit 1 ;;
esac

echo "Downloading Real-ESRGAN ncnn-vulkan..."
curl -fsSL "$URL" -o "$TMP"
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
