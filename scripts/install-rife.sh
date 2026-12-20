#!/usr/bin/env bash
# Downloads RIFE ncnn-Vulkan (MIT, nihui) into tools/rife on Linux/macOS.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DEST="$ROOT/tools/rife"
TMP="$(mktemp -t rife.XXXXXX.zip)"
trap 'rm -f "$TMP"' EXIT

case "$(uname -s)" in
  Linux)  URL="https://github.com/nihui/rife-ncnn-vulkan/releases/download/20221029/rife-ncnn-vulkan-20221029-ubuntu.zip" ;;
  Darwin) URL="https://github.com/nihui/rife-ncnn-vulkan/releases/download/20221029/rife-ncnn-vulkan-20221029-macos.zip" ;;
  *) echo "Unsupported OS: $(uname -s)" >&2; exit 1 ;;
esac

echo "Downloading RIFE ncnn-vulkan..."
curl -fsSL "$URL" -o "$TMP"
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
