# call-jockey: WhatsApp call bot. Node + ffmpeg + yt-dlp, sized for a 0.5 GB / shared-CPU box.
FROM node:22-bookworm-slim

# yt-dlp is a single self-contained binary; bump the version here when YouTube changes something.
ARG YTDLP_VERSION=2026.12.12

# ffmpeg decodes the audio (files and yt-dlp streams) into the 16 kHz mono PCM the call needs.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
 && rm -rf /var/lib/apt/lists/*

ADD https://github.com/yt-dlp/yt-dlp/releases/download/${YTDLP_VERSION}/yt-dlp_linux /usr/local/bin/yt-dlp
RUN chmod +x /usr/local/bin/yt-dlp && /usr/local/bin/yt-dlp --version

WORKDIR /app

# Dependencies first, so a code change does not reinstall them.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY chatapp-server.js chatapp.js chatapp.html ./
COPY index.js dj.js commands.js queue.js config.js logger.js yt.js perms.js playlists.js groupSettings.js access.js stickers.js menu.js tiktok.js stickerPack.js heavy.js ytCheck.js audio.js whisper.js memory.js ./
COPY media ./media

# The WhatsApp session lives here. Mount a volume at /data so a restart keeps the pairing.
ENV NODE_ENV=production \
    AUTH_DIR=/data/auth \
    MEDIA_DIR=/app/media
RUN mkdir -p /data/auth

CMD ["node", "--max-old-space-size=192", "index.js"]
