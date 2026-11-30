FROM oven/bun:1

WORKDIR /app

COPY apps/shared/package.json apps/shared/bun.lock ./shared/
WORKDIR /app/shared
RUN bun install --frozen-lockfile --production

WORKDIR /app
COPY apps/shared/ ./shared/

WORKDIR /app/kick-eventsub
COPY apps/kick-eventsub/package.json apps/kick-eventsub/bun.lock ./
RUN bun install --frozen-lockfile --production
COPY apps/kick-eventsub/ .

EXPOSE 3011 3013
CMD ["bun", "run", "src/index.ts"]
