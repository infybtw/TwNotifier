# TwitchNotifierBot - Agent Guidance

## Development Commands
- `bun dev` - Start the whole local project through `cli/`: PostgreSQL + NATS in Docker, then backend, twitch-eventsub, kick-eventsub and web with prefixed logs and watch mode
- `bun dev --docker-only|--stop-docker|--skip-docker|--skip-install|--skip-web|--no-watch` - CLI dev flags; `--docker-only` runs the full Compose stack, `--stop-docker` stops only PostgreSQL/NATS
- `bun cli down` - Stop the dev Docker Compose stack
- `bun run dev:backend`, `bun run dev:twitch`, `bun run dev:kick` - Run individual Bun processes
- `docker compose -f docker-compose.dev.yml up --build` - Run the full containerized dev stack
- There is no `start` script; production runs via Docker
- Web app (from `web/`): `bun run dev`, `bun run build`, `bun run typecheck`, `bun test`

## Environment Setup
- Environment file: `.env` (Bun loads it automatically; the CLI overrides container hostnames for local processes)
- `.env.example` documents all required variables, including Twitch, Kick, NATS and Mini App settings
- Production `.env` is rendered by Ansible from `deploy/ansible/vault.yaml` (`templates/.env.j2`); no runtime secret manager is used
- Development and production use real Twitch endpoints (`wss://eventsub.wss.twitch.tv/ws`, `https://api.twitch.tv`)
- `DATABASE_URL` is built in `apps/backend/config.ts` from `POSTGRES_USER/PASSWORD/DB` and `POSTGRES_HOST/PORT`; do not set it
- Services connect to NATS via `NATS_URL` (default `nats://nats:4222`; local host runs use `nats://localhost:4222`)

## Architecture Notes
- `cli/` is a dependency-light Bun CLI (`bun dev` → `cli/src/main.ts dev`) that orchestrates the local stack using Bun built-ins and `node:util`
- Bun/TypeScript application packages live in `apps/`:
  - `apps/shared` - generated Protobuf and grpc-js service stubs (`@twn/shared`)
  - `apps/backend` - migrations, Telegram bot, PostgreSQL, REST API, JetStream consumer, gRPC clients
  - `apps/twitch-eventsub` - Twitch token, conduit/WebSocket or webhook transport, EventSub subscriptions, reconnect handling, gRPC server
  - `apps/kick-eventsub` - Kick token, webhook verification, event subscriptions, gRPC server
- Protobuf sources live in `proto/`; `bun run generate:proto` writes generated TypeScript into `apps/shared/src/gen`
- Events flow from provider services to the backend through NATS JetStream (`TWN_EVENTS`); subscription management uses gRPC via @grpc/grpc-js; provider webhooks are served by the EventSub services directly
- `/webhook/twitch` is served by `twitch-eventsub` (`TWITCH_HTTP_PORT`, default 3012) and `/webhook/kick` by `kick-eventsub` (`KICK_HTTP_PORT`, default 3013); Cloudflare routes must target those containers directly
- The backend is the only service with PostgreSQL access. EventSub services reconcile subscriptions from channel lists sent by the backend.
- Uses Bun runtime with TypeScript (ES modules, `"type": "module"` in package.json)
- `web/` is an Astro 7 + Tailwind 4 SSR app: routes in `src/pages`, page controllers in `src/lib/pages`, shared client runtime in `src/lib`, styles in `src/styles/global.css`
- Telegram bot built with grammy.js framework (`apps/backend/bot/`)
- PostgreSQL database via Drizzle ORM (`apps/backend/database/`)
- Schema: `apps/backend/database/schema.ts`, migrations: `apps/backend/drizzle/` directory
- Drizzle config: `apps/backend/drizzle.config.ts` (uses `DATABASE_URL` env var)
- Backend startup order: migrate → NATS consumer → bot → provider REST tokens → HTTP server → reconcile provider subscriptions

## Database
- PostgreSQL 16 (not SQLite)
- Drizzle ORM with `drizzle-orm/bun-sql` driver
- Run migrations: `cd apps/backend && bun run migrate.ts` (also runs automatically on startup)
- Generate migrations: `npx drizzle-kit generate`
- Schema tables: `users`, `channels`, `users_follows`, `users_settings`, `admin_keys`, `stream_sessions`, `stream_logs`, `user_notifications`, `eventsub_reconnects`

## Docker Compose Files
- `docker-compose.dev.yml` - PostgreSQL + NATS + backend + twitch-eventsub + kick-eventsub + Mini App + Caddy. `bun dev` uses only PostgreSQL/NATS from it and runs the app processes locally; plain Compose starts the full containerized stack
- `compose.yaml` - PostgreSQL + NATS + backend + twitch-eventsub + kick-eventsub + Mini App + cloudflared + DBX + postgres-backup (production, images pulled from GHCR, config from `.env`)
- In production, `cloudflared` is the sole public entry point; `TUNNEL_TOKEN` is required. Routes are managed in Cloudflare, not in local ingress files. The backend container keeps the `twn` network alias so the existing `http://twn:3000` API route keeps working. Webhook traffic goes directly to the EventSub services.
- DBX uses `t8y2/dbx:latest` with `DBX_PUBLIC_BASE_PATH=/dbx` and persistent `dbx-data`. Cloudflare must forward `^/dbx(/.*)?$` unchanged to `http://dbx:4224` before the Mini App catch-all, with Cloudflare Access protecting this path. The bot link defaults to `https://twn.infybtw.dev/dbx` (`DBX_URL`).

## Build & Type Checking
- Each app has its own `package.json`, `bun.lock` and `tsconfig.json`; Dockerfiles install only that app's lockfile
- `apps/shared`: `bun run typecheck`
- `apps/backend`: `bun run typecheck`, `bun test`
- `apps/twitch-eventsub`: `bun run typecheck`
- `apps/kick-eventsub`: `bun run typecheck`
- `cli/`: `bun run typecheck`
- `web/`: `bun run typecheck`, `bun test`, `bun run build`
- `bun run generate:proto` regenerates `apps/shared` after editing `proto/`; commit the generated files
- CI (`.github/workflows/docker-build.yml`) detects changed paths and only checks/builds the affected components. Shared/proto changes rebuild backend and both EventSub images. On release tags, unchanged images are promoted from `latest` to the new tag so `TWN_VERSION` exists for every service.

## Git Commit Convention
- All commits MUST follow the [Conventional Commits](https://www.conventionalcommits.org/) specification
- Format: `<type>(<optional scope>): <description>`
- Common types: `feat`, `fix`, `docs`, `style`, `refactor`, `perf`, `test`, `build`, `ci`, `chore`, `revert`
- Examples:
  - `feat(bot): add Kick stream notification handler`
  - `fix(twitch): reconnect websocket on token expiry`
  - `docs: update .env.example with Kick variables`
  - `chore(deps): bump drizzle-orm to latest`

## Important Constraints
- Database file (`*.db`) and session files (`/sessions`) are git-ignored
- Logs directory (`logs/`) is git-ignored
- Frontend tests cover pagination (`bun test` in `web/`); static checks are `typecheck` scripts (`tsc --noEmit` for backend services, `astro check` for the web app)
- `APP_TOKEN` and `CONDUIT_ID` are mutable globals in `apps/twitch-eventsub/src/config.ts`; `KICK_APP_TOKEN` is a mutable global in both `apps/kick-eventsub/src/config.ts` and the backend (REST lookups)
