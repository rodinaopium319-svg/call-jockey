# call-jockey: WhatsApp call bot. Node + ffmpeg, sized for a 0.5 GB / shared-CPU box.
FROM node:22-bookworm-slim

# ffmpeg decodes the audio files into the 16 kHz mono PCM the call needs.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Dependencies first, so a code change does not reinstall them.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY index.js dj.js commands.js queue.js config.js logger.js ./
RUN mkdir -p /app/media

# The WhatsApp session lives here. Mount a volume at /data so a restart keeps the pairing.
ENV NODE_ENV=production \
    AUTH_DIR=/data/auth \
    MEDIA_DIR=/app/media
RUN mkdir -p /data/auth
VOLUME ["/data"]

CMD ["node", "index.js"]
