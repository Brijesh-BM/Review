#!/usr/bin/env bash
# One-time setup of the Revive GPU worker on Linux with an NVIDIA GPU (cloud VM, RunPod, Vast.ai...).
#   bash setup-linux.sh            # Real-ESRGAN family models
#   bash setup-linux.sh --seedvr2  # also SeedVR2 (16 GB+ VRAM recommended)
set -euo pipefail
cd "$(dirname "$0")"
command -v ffmpeg >/dev/null || { sudo apt-get update && sudo apt-get install -y ffmpeg; }
command -v uv >/dev/null || { curl -LsSf https://astral.sh/uv/install.sh | sh; export PATH="$HOME/.local/bin:$PATH"; }

uv venv .venv --python 3.12
uv pip install --python .venv torch torchvision --index-url https://download.pytorch.org/whl/cu124
uv pip install --python .venv -r requirements.txt

EXTRA=""
if [[ "${1:-}" == "--seedvr2" ]]; then
  git clone --depth 1 https://github.com/numz/ComfyUI-SeedVR2_VideoUpscaler seedvr2
  uv pip install --python .venv -r seedvr2/requirements.txt
  EXTRA="export SEEDVR2_DIR=\"\$(dirname \"\$0\")/seedvr2\""
fi

TOKEN="${WORKER_TOKEN:-$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')}"
cat > start-worker.sh <<EOF
#!/usr/bin/env bash
cd "\$(dirname "\$0")"
export WORKER_TOKEN=$TOKEN
$EXTRA
exec .venv/bin/python worker.py --port 7860
EOF
chmod +x start-worker.sh
echo
echo "Done. Start with ./start-worker.sh"
echo "In Revive > GPU workers add: https://<server-ip>:7860  token: $TOKEN"
echo "The worker prints its certificate fingerprint when it starts: paste that too."
