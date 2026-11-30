FROM oven/bun:1

WORKDIR /app

COPY apps/shared/package.json apps/shared/bun.lock ./shared/
WORKDIR /app/shared
RUN bun install --frozen-lockfile --production

WORKDIR /app
COPY apps/shared/ ./shared/

WORKDIR /app/twitch-eventsub
COPY apps/twitch-eventsub/package.json apps/twitch-eventsub/bun.lock ./
RUN bun install --frozen-lockfile --production
COPY apps/twitch-eventsub/ .

EXPOSE 3010 3012
CMD ["bun", "run", "src/index.ts"]
