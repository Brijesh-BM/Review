# Revive4K web server. Used by docker-compose.yml (with Caddy for HTTPS); see docs/HOSTING.md.
#   docker build -t revive4k .
# The AI work normally runs on GPU workers (gpu-worker/). To also use a Vulkan GPU inside this container,
# build with --build-arg WITH_LOCAL_AI=1 and run it with the GPU passed through.
FROM node:22-bookworm-slim

ARG FFMPEG_VERSION=8.1
ARG WITH_LOCAL_AI=0
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl xz-utils unzip libvulkan1 \
 && curl -fsSL "https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-n${FFMPEG_VERSION}-latest-linux64-gpl-${FFMPEG_VERSION}.tar.xz" -o /tmp/ff.tar.xz \
 && tar -xJf /tmp/ff.tar.xz -C /opt && mv /opt/ffmpeg-n${FFMPEG_VERSION}-* /opt/ffmpeg \
 && ln -s /opt/ffmpeg/bin/ffmpeg /usr/local/bin/ffmpeg && ln -s /opt/ffmpeg/bin/ffprobe /usr/local/bin/ffprobe \
 && rm /tmp/ff.tar.xz && apt-get purge -y xz-utils && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json server.js ./
COPY lib ./lib
COPY public ./public

# Optional local Vulkan AI engines (Real-ESRGAN + RIFE), only useful with a GPU passed into the container.
RUN if [ "$WITH_LOCAL_AI" = "1" ]; then \
      mkdir -p tools && cd tools \
      && curl -fsSL -o r.zip https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.5.0/realesrgan-ncnn-vulkan-20220424-ubuntu.zip \
      && unzip -q r.zip -d realesrgan && rm r.zip && chmod +x realesrgan/realesrgan-ncnn-vulkan \
      && curl -fsSL -o f.zip https://github.com/nihui/rife-ncnn-vulkan/releases/download/20221029/rife-ncnn-vulkan-20221029-ubuntu.zip \
      && unzip -q f.zip && mv rife-ncnn-vulkan-20221029-ubuntu rife && rm f.zip && chmod +x rife/rife-ncnn-vulkan ; fi

ENV HOST=0.0.0.0 PORT=4000 REVIVE_DATA=/data NODE_ENV=production
# The server runs as the unprivileged "node" user, so it must own its data folder (a new named volume
# copies this ownership when first mounted).
RUN mkdir -p /data && chown node:node /data
VOLUME /data
EXPOSE 4000
USER node
CMD ["node", "server.js"]
