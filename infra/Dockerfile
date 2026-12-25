# Monday server: API, agent runners and the Nansen collector in one process.
FROM node:22-slim
WORKDIR /app
# A wallet library pulls in bufferutil, which compiles from source where no prebuilt binary fits the platform.
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
COPY packages/core/package.json packages/core/
RUN npm ci --omit=dev --workspace @monday/server --workspace @monday/core
COPY tsconfig.base.json ./
COPY packages/core packages/core
COPY apps/server apps/server
WORKDIR /app/apps/server
ENV NODE_ENV=production
EXPOSE 3001
# node itself as process 1: npx would sit there instead and not pass on the SIGTERM that cancels the resting orders.
CMD ["node", "--import", "tsx", "src/index.ts"]
