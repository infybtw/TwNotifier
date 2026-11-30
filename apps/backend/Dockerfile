FROM oven/bun:1

WORKDIR /app

# Shared protobuf/Connect codegen package used by all services.
COPY apps/shared/package.json apps/shared/bun.lock ./shared/
WORKDIR /app/shared
RUN bun install --frozen-lockfile --production

WORKDIR /app
COPY apps/shared/ ./shared/

WORKDIR /app/backend
COPY apps/backend/package.json apps/backend/bun.lock ./
RUN bun install --frozen-lockfile --production
COPY apps/backend/ .

CMD ["bun", "run", "index.ts"]
