FROM node:22.23.1-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-fund --no-audit
COPY . .
RUN npm run build && npm test

FROM node:22.23.1-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends openssh-client && rm -rf /var/lib/apt/lists/*
# A dedicated uid: 1000 is a real login account on the production host.
RUN useradd --uid 10121 --create-home --shell /usr/sbin/nologin agentconfig
ENV NODE_ENV=production DATA_DIR=/data SOCKET_PATH=/run/agent-config/app.sock
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-fund --no-audit && npm cache clean --force
COPY --from=build /app/dist ./dist
COPY server ./server
COPY remote ./remote
USER agentconfig
CMD ["node", "--import", "tsx", "server/index.ts"]
