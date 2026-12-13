# --- Stage 1: Build Frontend Dashboard and SDK ---
FROM node:22-alpine AS builder

WORKDIR /app

# Copy package descriptors
COPY package*.json ./
COPY packages/alsabase/package*.json ./packages/alsabase/

# Install all dependencies including devDependencies
RUN npm ci

# Copy full application source code
COPY . .

# Build React Admin Dashboard UI into ./dist and compile SDK package
RUN npm run build
RUN npm run build --prefix packages/alsabase

# --- Stage 2: Production Server Runtime ---
FROM node:22-alpine AS runner

WORKDIR /app

ENV NODE_ENV=production
ENV PORT=8090
ENV CHROMIUM_PATH=/usr/bin/chromium-browser
ENV PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium-browser

# Install Chromium and system libraries so Playwright/headless browser hooks survive container restarts
RUN apk add --no-cache \
  chromium \
  nss \
  freetype \
  harfbuzz \
  ca-certificates \
  ttf-freefont

# Copy package descriptors and install dependencies
COPY package*.json ./
COPY packages/alsabase/package*.json ./packages/alsabase/

RUN npm ci

# Copy built frontend assets from builder stage
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/packages/alsabase/dist ./packages/alsabase/dist

# Copy backend server code, public assets, and configs
COPY server ./server
COPY public ./public
COPY tsconfig.server.json ./
COPY tsconfig.json ./

# Create directories for persistent SQLite data, backups, hooks, and static files
RUN mkdir -p /app/data/backups /app/_hooks /app/_public

# Expose HTTP port
EXPOSE 8090

# Health check
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD wget --no-verbose --tries=1 --spider http://localhost:8090/api/health || exit 1

# Start AlsaBase server
CMD ["npm", "run", "server"]
