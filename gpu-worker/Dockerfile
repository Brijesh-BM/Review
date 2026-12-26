# Revive4K GPU worker for cloud GPUs (RunPod, Vast.ai, Lambda, AWS/GCP with NVIDIA).
#   docker build -t revive4k-worker .
#   docker run --gpus all -p 7860:7860 -e WORKER_TOKEN=your-long-secret -v r4k-tls:/app/tls revive4k-worker
#   (the volume keeps the TLS certificate, so its fingerprint stays the same across restarts)
FROM pytorch/pytorch:2.5.1-cuda12.4-cudnn9-runtime

RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg git && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

# Pre-download the default model so the first job starts immediately.
RUN mkdir -p models && python -c "import urllib.request as u; u.urlretrieve('https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.5.0/realesr-general-x4v3.pth','models/realesr-general-x4v3.pth')"

# Optional SeedVR2 (best quality, needs 16 GB+ VRAM): build with --build-arg WITH_SEEDVR2=1
ARG WITH_SEEDVR2=0
RUN if [ "$WITH_SEEDVR2" = "1" ]; then \
      git clone --depth 1 https://github.com/numz/ComfyUI-SeedVR2_VideoUpscaler /opt/seedvr2 && \
      pip install --no-cache-dir -r /opt/seedvr2/requirements.txt ; fi

COPY engines.py worker.py colorize.py dust.py realbasicvsr.py ./
COPY docker-entrypoint.sh /usr/local/bin/
RUN chmod +x /usr/local/bin/docker-entrypoint.sh

EXPOSE 7860
ENTRYPOINT ["docker-entrypoint.sh"]
