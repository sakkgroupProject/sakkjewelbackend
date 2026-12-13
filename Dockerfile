FROM node:22-alpine AS base
WORKDIR /app

# Install runtime dependencies for Playwright/Chromium PDF rendering if enabled
RUN apk add --no-cache openssl ca-certificates

COPY package*.json ./
RUN npm ci --omit=dev

COPY prisma ./prisma
RUN npx prisma generate

COPY . .

ENV NODE_ENV=production
ENV PORT=5000
EXPOSE 5000

CMD ["node", "server.js"]
