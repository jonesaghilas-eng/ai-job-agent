# Nexus apply worker — Playwright + Chromium on Railway.
FROM node:22-bookworm-slim

WORKDIR /app

# Install deps first (layer cache), then the Chromium browser + its system libs.
# npm ci against the committed lockfile = reproducible, pinned worker builds.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev \
  && npx playwright install --with-deps chromium

COPY . .

ENV HEADLESS=true
CMD ["npm", "start"]
