# Revive web server. Used by docker-compose.yml (with Caddy for HTTPS); see docs/HOSTING.md.
#   docker build -t revive .
# The AI work normally runs on GPU workers (gpu-worker/). To also use a Vulkan GPU inside this container,
# build with --build-arg WITH_LOCAL_AI=1 and run it with the GPU passed through.
# Note: BtbN "gpl" builds include libx264/libx265; switch FFMPEG_FLAVOR=lgpl if redistributing binaries under LGPL.
FROM node:22-bookworm-slim

ARG FFMPEG_VERSION=8.1
ARG FFMPEG_FLAVOR=gpl
ARG WITH_LOCAL_AI=0
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl xz-utils unzip libvulkan1 \
 && curl -fsSL "https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-n${FFMPEG_VERSION}-latest-linux64-${FFMPEG_FLAVOR}-${FFMPEG_VERSION}.tar.xz" -o /tmp/ff.tar.xz \
 && tar -xJf /tmp/ff.tar.xz -C /opt && mv /opt/ffmpeg-n${FFMPEG_VERSION}-* /opt/ffmpeg \
 && ln -s /opt/ffmpeg/bin/ffmpeg /usr/local/bin/ffmpeg && ln -s /opt/ffmpeg/bin/ffprobe /usr/local/bin/ffprobe \
 && rm /tmp/ff.tar.xz && apt-get purge -y xz-utils && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json server.js ./
COPY lib ./lib
COPY public ./public
COPY assets ./assets

# Optional local Vulkan AI engines (Real-ESRGAN + RIFE), only useful with a GPU passed into the container.
# Also copies bundled extra models (realesr-general-x4v3) so the default local photo model works.
RUN if [ "$WITH_LOCAL_AI" = "1" ]; then \
      mkdir -p tools && cd tools \
      && curl -fsSL -o r.zip https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.5.0/realesrgan-ncnn-vulkan-20220424-ubuntu.zip \
      && echo "e5aa6eb131234b87c0c51f82b89390f5e3e642b7b70f2b9bbe95b6a285a40c96  r.zip" | sha256sum -c - \
      && unzip -q r.zip -d realesrgan && rm r.zip && chmod +x realesrgan/realesrgan-ncnn-vulkan \
      && if [ -d /app/assets/ai-models ]; then cp -f /app/assets/ai-models/* realesrgan/models/ ; fi \
      && curl -fsSL -o f.zip https://github.com/nihui/rife-ncnn-vulkan/releases/download/20221029/rife-ncnn-vulkan-20221029-ubuntu.zip \
      && echo "1e2c7ee7fa7daa326542d50622f0afedc80cf6f1858bda411d16385ffa5cdf68  f.zip" | sha256sum -c - \
      && unzip -q f.zip && mv rife-ncnn-vulkan-20221029-ubuntu rife && rm f.zip && chmod +x rife/rife-ncnn-vulkan ; fi

ENV HOST=0.0.0.0 PORT=4000 REVIVE_DATA=/data NODE_ENV=production
# The server runs as the unprivileged "node" user, so it must own its data folder (a new named volume
# copies this ownership when first mounted).
RUN mkdir -p /data && chown node:node /data
VOLUME /data
EXPOSE 4000
USER node
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD curl -fsS http://127.0.0.1:4000/healthz || exit 1
CMD ["node", "server.js"]
