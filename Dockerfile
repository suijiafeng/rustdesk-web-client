# BuildKit skips the entire Rust build stage in the default image.
ARG WITH_UDP_KCP=false
FROM node:24-bookworm-slim AS base
WORKDIR /app
RUN npm install --global --force yarn@1.22.22

FROM base AS build
COPY package.json yarn.lock ./
RUN yarn install --frozen-lockfile --non-interactive
COPY . .
RUN yarn build

FROM base AS prod-deps
COPY package.json yarn.lock ./
RUN yarn install --frozen-lockfile --production=true --non-interactive && yarn cache clean

FROM rust:1-bookworm AS udp-build
RUN apt-get update && apt-get install -y --no-install-recommends libclang-dev \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /src
COPY native/udp-kcp/ ./
RUN cargo build --locked --release --bin rustdesk-udp-kcp

FROM node:24-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000
COPY package.json ./
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY build/checkContainer.mjs ./
RUN mkdir -p /app/data && chown node:node /app/data && chmod 700 /app/data
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "checkContainer.mjs"]
CMD ["node", "dist/server.js"]

FROM runtime AS udp-true
COPY --from=udp-build /src/target/release/rustdesk-udp-kcp ./dist/rustdesk-udp-kcp
FROM runtime AS udp-false
FROM udp-${WITH_UDP_KCP} AS final
