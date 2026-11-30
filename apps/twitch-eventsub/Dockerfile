FROM oven/bun:1

WORKDIR /app
COPY apps/twitch-eventsub/package.json apps/twitch-eventsub/bun.lock ./
RUN bun install --frozen-lockfile --production
COPY apps/twitch-eventsub/ .

EXPOSE 3010
CMD ["bun", "run", "src/index.ts"]
