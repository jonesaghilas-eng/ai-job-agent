# Nexus apply worker — Playwright + Chromium on Railway.
FROM node:22-bookworm-slim

WORKDIR /app

# Install deps first (layer cache), then the Chromium browser + its system libs.
COPY package.json ./
RUN npm install --omit=dev \
  && npx playwright install --with-deps chromium

COPY . .

ENV HEADLESS=true
CMD ["npm", "start"]
