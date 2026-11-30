FROM oven/bun:1

WORKDIR /app
COPY apps/kick-eventsub/package.json apps/kick-eventsub/bun.lock ./
RUN bun install --frozen-lockfile --production
COPY apps/kick-eventsub/ .

EXPOSE 3011
CMD ["bun", "run", "src/index.ts"]
