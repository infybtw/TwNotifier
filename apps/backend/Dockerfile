FROM oven/bun:1

WORKDIR /app
COPY apps/backend/package.json apps/backend/bun.lock ./
RUN bun install --frozen-lockfile --production
COPY apps/backend/ .
COPY apps/backend/drizzle ./drizzle

CMD ["bun", "run", "index.ts"]
