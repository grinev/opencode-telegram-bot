# syntax=docker/dockerfile:1

# Build stage
FROM node:22-bookworm-slim AS builder

WORKDIR /app

# Install only native build dependencies
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 \
    make \
    g++ \
    && rm -rf /var/lib/apt/lists/*

# Copy package files first for better layer caching
COPY package.json package-lock.json ./

# Install ALL dependencies (including dev for build)
RUN npm ci

# Copy TypeScript config and source code
COPY tsconfig.json ./
COPY src/ ./src/

# Build the project
RUN npm run build

# Prune dev dependencies from the final image
RUN npm prune --omit=dev


# Runtime stage
FROM node:22-bookworm-slim AS runtime

WORKDIR /app

# Install dumb-init and ca-certificates for proper signal handling and HTTPS
RUN apt-get update && apt-get install -y --no-install-recommends \
    dumb-init \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# Set production environment
ENV NODE_ENV=production

# Set persistent home for the bot
ENV OPENCODE_TELEGRAM_HOME=/app/data

# Create data directories with correct ownership for node user
RUN mkdir -p /app/data/logs /app/data/run && \
    chown -R node:node /app

# Copy built application and production dependencies from builder
COPY --from=builder --chown=node:node /app/dist ./dist
COPY --from=builder --chown=node:node /app/node_modules ./node_modules
COPY --from=builder --chown=node:node /app/package.json ./package.json

# Ship the corresponding source from the npm release's gitHead and the license texts.
ADD --chmod=0644 --checksum=sha256:af8f08f0ff9a13777f2ffff737b48e40019b53a4b21db270dd62e829574e2b83 \
    https://codeload.github.com/gideonstele/lamejs/tar.gz/1fb0ef5fa177413107e2e107d054a9b994e3f79c \
    /app/licenses/lamejs/lamejs-1.2.7-source.tar.gz
RUN test "$(node -p "require('./node_modules/@breezystack/lamejs/package.json').version")" = "1.2.7" && \
    cp /usr/share/common-licenses/GPL-3 /usr/share/common-licenses/LGPL-3 /app/licenses/lamejs/ && \
    cp node_modules/@breezystack/lamejs/LICENSE /app/licenses/lamejs/NOTICE

# Run as non-root node user (uid 1000)
USER node

# Probe the loopback health endpoint (BOT_HEALTH_PORT, 3100 by default in a container)
HEALTHCHECK --interval=30s --timeout=10s --start-period=45s --retries=3 \
    CMD ["node", "dist/runtime/healthcheck.js"]

# Single dumb-init entrypoint
ENTRYPOINT ["dumb-init", "--"]
CMD ["node", "dist/index.js"]
