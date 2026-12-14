FROM node:22-bookworm-slim AS base

RUN apt-get update && apt-get install -y --no-install-recommends \
  python3 \
  make \
  g++ \
  ca-certificates \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json* bun.lock* ./
RUN npm ci --omit=dev=false

COPY . .
RUN npm run build

ENV NODE_ENV=production
ENV SKYEYE_CONFIG=/data/config.yaml

VOLUME ["/data"]
EXPOSE 8772

CMD ["npx", "tsx", "src/backend/main.ts"]
