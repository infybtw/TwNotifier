# TwitchNotifierBot

A Telegram bot that sends real-time notifications when Twitch/Kick streamers go live. Built with TypeScript and the Bun runtime as a backend (Telegram bot, database, REST API) plus dedicated Twitch/Kick EventSub workers. Events flow over NATS JetStream; control calls use gRPC.

## Project Description

TwitchNotifierBot is a notification system that monitors Twitch and Kick streamers and sends Telegram notifications when they start or stop streaming. For Twitch, it supports two EventSub transport modes: **conduit** (persistent WebSocket connection) or **webhook** (HTTP callback). Kick uses webhook integration. Provider transports and provider subscription bookkeeping live in isolated services; the backend owns Telegram, PostgreSQL and the REST API. Events flow through NATS JetStream, subscription control uses gRPC via @grpc/grpc-js, and provider webhooks terminate in the owning EventSub service.

### Key Features
- Real-time Twitch and Kick stream notifications via Telegram
- Twitch EventSub with configurable transport: conduit (WebSocket) or webhook
- Kick webhook integration for stream notifications
- NATS JetStream event bus with durable backend consumption
- Independently built and deployed `backend`, `twitch-eventsub` and `kick-eventsub` images
- PostgreSQL database for persistent user preferences
- Grammy.js framework for Telegram bot interactions
- Development mode with Twitch API mocking support

## Quickstart

### Prerequisites
- [Bun](https://bun.sh/) runtime (v1.0+)
- PostgreSQL database
- Telegram Bot Token from [@BotFather](https://t.me/botfather)
- Twitch API credentials (Client ID and Client Secret)
- Kick API credentials (optional, for Kick stream notifications)

### Installation

1. Clone the repository:
   ```bash
   git clone https://github.com/infybtw/TwNotifier
   cd TwNotifier
   ```

2. Install dependencies for the services you plan to run:
   ```bash
   (cd apps/shared && bun install)
   (cd apps/backend && bun install)
   (cd apps/twitch-eventsub && bun install)
   (cd apps/kick-eventsub && bun install)
   (cd web && bun install)
   (cd cli && bun install)  # only for typechecking the CLI
   ```

3. Configure environment variables:
   ```bash
   cp .env.example .env
   ```

4. Edit `.env` — fill in the values documented in `.env.example` (Telegram,
   Twitch/Kick credentials, Mini App settings). It is git-ignored, so secrets
   stay local. In production this file is rendered by Ansible (see below).

### Running the Bot

**One-command development**:
```bash
bun dev
```

`bun dev` runs the monorepo CLI (`cli/`). It:

1. starts PostgreSQL and NATS JetStream with `docker-compose.dev.yml`;
2. installs missing dependencies in each app;
3. starts `backend`, `twitch-eventsub`, `kick-eventsub` and the Astro Mini App
   locally in watch mode;
4. prefixes every log line with the service name and stops all children on
   `Ctrl+C`.

Local URLs:

| Service | URL |
| --- | --- |
| Mini App | `http://localhost:3001` |
| Backend API | `http://localhost:3000/api/v1` |
| Twitch EventSub gRPC | `localhost:3010` |
| Kick EventSub gRPC | `localhost:3011` |
| Twitch webhook | `http://localhost:3012/webhook/twitch` |
| Kick webhook | `http://localhost:3013/webhook/kick` |
| PostgreSQL | `localhost:54322` (default) |
| NATS | `localhost:4222` (default) |

If the default PostgreSQL or NATS host port is already taken (common when
several worktrees run at once), the CLI picks the next free port, prints it, and
passes it to the backend and EventSub services. Set `POSTGRES_HOST_PORT` /
`NATS_HOST_PORT` to pin specific host ports.

Useful flags and commands:

```bash
bun dev --docker-only     # build and run the whole stack in Docker
bun dev --stop-docker     # stop PostgreSQL/NATS infrastructure and exit
bun dev --skip-docker     # assume PostgreSQL/NATS are already running
bun dev --skip-web        # backend + EventSub services only
bun dev --no-watch        # run once without Bun --watch
bun dev --skip-install    # skip the missing-dependencies check
bun cli down              # stop the dev Docker Compose stack
bun cli --help            # CLI help
```

`--docker-only` is the containerized counterpart of `bun dev`: it builds and
starts every service from `docker-compose.dev.yml` (including Caddy on
`http://localhost:3000`), streams Docker Compose logs, and stops the stack on
`Ctrl+C`. It also picks free host ports for PostgreSQL, NATS and Caddy when the
defaults are busy.

`--stop-docker` only stops the `postgres` and `nats` containers used by the
local `bun dev` stack. Use `bun cli down` to stop the full dev Compose stack.

The CLI loads the root `.env`, overrides container hostnames for local
processes (`postgres` → `localhost:54322`, `nats://nats:4222` →
`nats://localhost:4222`), and adds localhost origins to `CORS_ORIGINS`.

**Full Docker development stack** (everything in containers, including Caddy):
```bash
docker compose -f docker-compose.dev.yml up --build
```

The stack is available on `http://localhost:3000`; Caddy forwards the Mini App
and `API_PATH` to the backend container, and each provider webhook path directly
to its EventSub service.

Individual processes can still be run manually:
```bash
bun run dev:backend
bun run dev:twitch
bun run dev:kick
```

**Production mode** (via Docker):
```bash
docker compose pull

docker compose up -d --remove-orphans
```

### Type checking
Each service has its own package and lockfile:
```bash
(cd apps/shared && bun run typecheck)
(cd apps/backend && bun run typecheck && bun test)
(cd apps/twitch-eventsub && bun run typecheck)
(cd apps/kick-eventsub && bun run typecheck)
(cd cli && bun run typecheck)
```

Protobuf RPC contracts (from the repository root):
```bash
bun install             # Buf + protoc-gen-es tooling
bun run lint:proto
bun run generate:proto  # writes apps/shared/src/gen
```

Frontend commands (from `web/`):
```bash
bun install
bun run dev        # Astro dev server on :3001
bun run typecheck  # astro check
bun test           # pagination tests
bun run build      # SSR build into web/dist
```

### Deep Links

To open the bot and automatically follow a Twitch or Kick channel, use its platform and channel name in the `start` payload:

```
https://t.me/<bot_username>?start=prefollow_<platform>_<channel_name>
```

For example:

```
https://t.me/<bot_username>?start=prefollow_twitch_justovich221337
https://t.me/<bot_username>?start=prefollow_kick_justovich221337
```

Telegram deep links use the `start` parameter, so `?prefollow=twitch/justovich221337` is not delivered to the bot.

## Telegram Mini App

The bot ships with a Telegram Mini App (an Astro SSR app in `web/`) that covers
every user-facing feature: follows, adding and removing channels, live status,
all notification settings, language and help. Chat commands and buttons keep
working in parallel; notifications are always delivered in the private chat,
whether or not the Mini App is open.

```
web/ (Astro 7 + Tailwind 4, Node SSR)
      │ HTTPS /api/v1 + bearer token
      ▼
Bun / Elysia: auth → validation → services ─── PostgreSQL
      ▲                                      └── Twitch / Kick API
Telegram commands / callbacks ─ services ────┘
```

### Backend API

All routes except the `initData` exchange require an
`Authorization: Bearer <token>` header. The token is opaque, stored hashed in
`web_sessions`, and short-lived (default 1 hour).

| Method and path | Purpose |
| --- | --- |
| `POST /api/v1/auth/telegram` | Verify `initData`, register the user, issue a session |
| `DELETE /api/v1/auth/session` | Revoke the current session |
| `GET /api/v1/me` | Profile, language, chat-delivery state |
| `GET /api/v1/settings` | All user settings (booleans) |
| `PATCH /api/v1/settings` | Set explicitly supplied values |
| `POST /api/v1/channels/resolve` | Resolve a username/URL to platform matches |
| `GET /api/v1/follows` | Paginated follows with `platform`/`search` filters |
| `POST /api/v1/follows` | Add `{ platform, channelId }` after server-side verification |
| `GET /api/v1/follows/:platform/:channelId` | Follow details and share links |
| `DELETE /api/v1/follows/:platform/:channelId` | Remove a follow (idempotent) |
| `GET /api/v1/follows/:platform/:channelId/live` | Live status and stream details |
| `GET /api/v1/online` | Live channels from the user's follows |

Errors use `{ "error": { "code", "message", "requestId" } }`; the frontend
localizes by `code`. A provider outage yields `unknown`, never `offline`.

Authentication follows Telegram's HMAC-SHA-256 scheme: `secret = HMAC("WebAppData", bot_token)`,
`hash = HMAC(secret, data_check_string)`. `initData` is accepted only from the
JSON body (size limited), `auth_date` must be fresh (5 minutes by default), and
the bot token never reaches the frontend.

### Frontend

The Mini App is an Astro SSR app under `web/`; frontend commands are listed
above. Public configuration is limited to `PUBLIC_API_BASE` and
`PUBLIC_BOT_USERNAME`; no backend secret is exposed.

### Launching the Mini App

1. Create the Mini App in [@BotFather](https://t.me/botfather) and set its
   production HTTPS URL (`WEB_APP_URL`).
2. Set the menu button to that URL (BotFather or `setChatMenuButton`).
3. The private chat main menu already contains an "Open app" inline button when
   `WEB_APP_URL` is set; commands remain available below it.
4. Share links use the Main Mini App form:
   `https://t.me/<bot_username>?startapp=prefollow_<platform>_<login>`.
   Existing `?start=prefollow_...` links keep working through the bot.

### Docker deployment

`compose.yaml` uses **Cloudflare Tunnel as the only public entry point**:

```text
Internet → Cloudflare (HTTPS) → cloudflared → twn (backend) / twitch-eventsub / kick-eventsub / web / dbx
```

The connector makes outbound connections; no inbound HTTP/HTTPS ports are
published on the server. Allow outbound tunnel traffic on port `7844` (UDP for
QUIC or TCP for HTTP/2). The API and Mini App run independently:

- API: `HTTP_SERVER_PORT` (default `3000`) with routes under `API_PATH`
  (default `/api/v1`).
- Mini App: `WEB_SERVER_PORT` (default `3001`); the web image runs Astro's
  standalone Node server and does not include Caddy.
- EventSub services: `twitch-eventsub` and `kick-eventsub` only join the
  internal network. They consume and publish through NATS and expose their own
  public webhook listeners (`TWITCH_HTTP_PORT` / `KICK_HTTP_PORT`). The backend
  no longer proxies provider webhooks.

#### Cloudflare Tunnel setup

1. Add your domain to Cloudflare and create a remotely-managed Cloudflare
   Tunnel in the dashboard (Networking → Tunnels).
2. Copy the connector token from the Docker installation command into
   `TUNNEL_TOKEN` in `.env`, or into the encrypted Ansible vault for production.
   The connector receives only this token, not the other application secrets.
3. Add published application routes in this order (path values are regular
   expressions). Protect `/dbx` and `/dbx/*` with Cloudflare Access and an
   explicit allow policy **before publishing the DBX route**:

   | Hostname | Path | HTTP service |
   | --- | --- | --- |
   | `twn.infybtw.dev` | `^/api/v1(/.*)?$` | `http://twn:3000` |
   | `twn.infybtw.dev` | `^/webhook/twitch$` | `http://twitch-eventsub:3012` |
   | `twn.infybtw.dev` | `^/webhook/kick$` | `http://kick-eventsub:3013` |
   | `twn.infybtw.dev` | `^/dbx(/.*)?$` | `http://dbx:4224` |
   | `twn.infybtw.dev` | empty (all remaining paths) | `http://web:3001` |

   Specific paths must precede the Mini App catch-all. Paths are forwarded
   unchanged. Match the API expression to `API_PATH` if you change it, and use
   the configured internal ports if they differ from `3000`/`3001`.
   The origin hostnames are Docker service names, **not `localhost`**.
   The backend container keeps the `twn` network alias for API compatibility.
   Webhook routes must target the EventSub containers directly; no webhook
   traffic goes through the backend anymore.
4. Set `WEB_APP_URL=https://twn.infybtw.dev`, `BOT_URL=https://twn.infybtw.dev`
   (webhook callback base), and `CORS_ORIGINS=https://twn.infybtw.dev`.
   Keep the frontend API base at `/api/v1` for this same-origin setup. A custom
   API prefix also requires rebuilding the web image with matching
   `PUBLIC_API_BASE`.
5. DBX is available at `https://twn.infybtw.dev/dbx`. Its native
   `DBX_PUBLIC_BASE_PATH=/dbx` handles the prefix, including assets and API;
   do not strip it or add a separate proxy. `DBX_URL` sets the admin bot button
   and defaults to this URL even with an older vault. Replace the old
   `ADMINER_URL` vault key with `DBX_URL` when next editing the vault. Remove
   any old Adminer tunnel route; `--remove-orphans` removes its container.
   Connect to PostgreSQL at `postgres:5432` using the configured `POSTGRES_*`
   credentials. The `dbx-data` volume persists DBX settings and saved
   connections; back it up in full, including `.dbx/secret.key`, which encrypts
   stored credentials. The existing PostgreSQL backup service does not back up
   this volume. The dev stack is unchanged and does not include DBX.

Do not put Access login or interactive challenges in front of the public Mini
App/API or provider webhook routes: Telegram and webhook providers must reach
them without a browser login. Keep normal API authentication and webhook
signature verification enabled. Disable Cloudflare caching for API, webhook
and DBX paths; never add a cache-everything rule covering authenticated API
responses.

For migration, remove `EDGE_HTTP_PORT` from your vault/local `.env`, add
`TUNNEL_TOKEN`, configure the routes, then deploy with `--remove-orphans` as
above. Ansible also removes orphaned containers so the old `edge_proxy` cannot
keep port 80 exposed. Stop using any external reverse proxy for this app and
remove obsolete public origin DNS/port-forwarding rules. Existing Caddy volumes
are left untouched. The development stack continues to use local Caddy and
does not run a Cloudflare Tunnel connector.

If the Mini App fails to load, users can keep managing everything through chat
commands; reopening the Mini App from the bot button is the recovery path for
expired sessions.

## Server Provisioning (Ansible)

The `deploy/ansible/` directory contains playbooks that prepare a fresh Ubuntu or Debian
server to run TWN: they install Docker, clone the repository, render the
`.env` file from an Ansible Vault, and start the Compose stack.

`playbooks/docker-setup.yaml` automatically detects the distribution and release
codename using Ansible facts, then installs Docker using the matching official
Docker APT repository and GPG key. All Docker setup tasks are in this single
playbook.
Other distributions are rejected before installation. If Docker is already
installed, package installation is skipped; the service is enabled and started,
and the deploy user is added to the `docker` group.

### Prerequisites

- Ansible with `ansible-core` 2.15 or newer installed on your control machine (the machine you run the playbook
  from).
- SSH access to the target server with a user that can escalate via `sudo`.
- The `community.docker` collection:

  ```bash
  ansible-galaxy collection install community.docker
  ```

### Configure the inventory

Copy the example inventory and point it at your server:

```bash
cp deploy/ansible/inventory.ini.example deploy/ansible/inventory.ini
```

```ini
[servers]
server1 ansible_host=your_host_ip ansible_user=your_user
```

`inventory.ini` is git-ignored, so your host details stay local.

### Configure the vault

Copy the example vault, fill in real values, and encrypt it:

```bash
cp deploy/ansible/vault.example.yaml deploy/ansible/vault.yaml
$EDITOR deploy/ansible/vault.yaml
ansible-vault encrypt deploy/ansible/vault.yaml
```

The vault holds every secret and deployment value: Telegram, Twitch and Kick
credentials, the Cloudflare Tunnel token, PostgreSQL, Mini App/API settings,
internal ports, the backup schedule and S3 credentials. The full key list is in
`vault.example.yaml`.
The deploy play renders the server's `.env` from `templates/.env.j2` with
these values, so nothing is pulled from an external secret manager at runtime.

If you are migrating a vault created before the secrets moved into it, add the
new keys from `vault.example.yaml` and remove `DOPPLER_TOKEN`.

`vault.yaml` can be committed only after encryption with Ansible Vault.
Keep the vault password outside the repository and never commit decrypted secrets.
The `.env` file on the server is rendered from `templates/.env.j2` with these
variables — never edited by hand.

### Run the playbook

```bash
cd deploy/ansible
ansible-playbook twn-deploy.yaml -K --ask-vault-pass
```

(`-K` asks for the sudo password, `--ask-vault-pass` for the vault password.
Omit `--ask-vault-pass` if you kept `vault.yaml` unencrypted.)

The entrypoint `twn-deploy.yaml` imports two playbooks and then deploys:

| Playbook | What it does |
| --- | --- |
| `playbooks/docker-setup.yaml` | Detects Ubuntu or Debian, installs Docker Engine and the Compose and Buildx plugins, enables the Docker service, and adds the deploy user to the `docker` group |
| `playbooks/twn-setup.yaml` | Clones `TwNotifier` into `~/twn` and pulls the Compose images |
| `twn-deploy.yaml` (deploy play) | Resolves the latest git tag, renders `~/twn/.env` from `templates/.env.j2` + `vault.yaml` (mode `0600`) and starts the stack with `docker compose up` |

The deploy does not follow the moving `latest` image tag: the play runs
`git fetch --tags` in the deployed clone, picks the newest tag by creation date
(`3.1.1`, `3.0.8-beta11`, …) and writes it as `TWN_VERSION` into the rendered
`.env`, which `compose.yaml` interpolates into both image names
(`ghcr.io/infybtw/twnotifier:<tag>`, `ghcr.io/infybtw/twnotifier-twitch-eventsub:<tag>`,
`ghcr.io/infybtw/twnotifier-kick-eventsub:<tag>` and
`ghcr.io/infybtw/twnotifier-web:<tag>`).
So each deploy runs the images built by the `docker-build.yml` run for that
tag. Leave `TWN_VERSION` unset in `vault.yaml` to always track the newest tag;
set it (e.g. `TWN_VERSION: "3.1.1"`) to pin a release, including rolling back.
Bare `docker compose up` without that variable still uses `latest`.

The release workflow only builds images whose source paths changed. It compares
the new tag with the previous tag across `apps/backend/`,
`apps/twitch-eventsub/`, `apps/kick-eventsub/` and `web/`. Components that did
not change are promoted by retagging their existing `latest` image to the new
release tag, so `TWN_VERSION` stays valid for the whole stack without rebuilding
unrelated services. Pull requests run type checks only for the changed
components.

The EventSub services publish to new GHCR packages
(`ghcr.io/infybtw/twnotifier-twitch-eventsub` and
`ghcr.io/infybtw/twnotifier-kick-eventsub`). Make both packages public like the
existing backend/web packages, or add GHCR credentials to the server before the
first deploy that includes them.

Tags created before the EventSub split do not have the two new images. Rolling
back across that boundary requires retagging/building those images for the old
tag first; normal rollbacks between later releases work unchanged.

When it finishes, the stack is already running — no manual `.env` editing on
the server needed. To change backend config (bot tokens, provider credentials,
webhook secrets, API settings), edit `vault.yaml` and re-run the playbook;
`.env` is only re-rendered during deploy, so restarting the container alone
does not pick up vault changes. To change DB credentials, ports, the backup
schedule or the pinned version, edit `vault.yaml` and re-run the playbook as
well.

Backups run in the `backup` service (`ghcr.io/infybtw/postgres-backup`), which
dumps PostgreSQL to S3-compatible storage on `BACKUP_SCHEDULE`. Its `S3_*`
credentials are stored in `vault.yaml` and land in the same rendered `.env`.

## Architecture

```text
cli/                          # Bun monorepo CLI: bun dev / bun cli
│   └── src/commands/dev.ts   # Docker infra, dependency install, service supervision
proto/                        # Protobuf contracts for backend ↔ EventSub RPC
├── twn/twitch/v1/eventsub.proto
└── twn/kick/v1/eventsub.proto
apps/
├── shared/                   # Generated ts-proto messages + grpc-js service stubs
│   └── src/gen/              # `bun run generate:proto` output (committed)
├── backend/                  # Telegram bot + PostgreSQL + REST API
│   ├── index.ts              # Startup: DB, NATS consumer, bot, HTTP, reconcile
│   ├── nats.ts               # JetStream stream/consumer
│   ├── eventsub_clients.ts   # gRPC clients for both EventSub services
│   ├── provider_subscriptions.ts # Subscription RPC calls
│   ├── events/               # JetStream consumer, Twitch/Kick business logic
│   ├── bot/                  # Telegram bot handlers
│   ├── http/                 # User-facing REST API (v1)
│   ├── database/             # Drizzle schema and queries
│   └── services/             # Shared business logic (bot + API)
├── twitch-eventsub/          # Twitch app token, conduit/WebSocket or webhook
│   ├── src/index.ts          # Transport startup + gRPC server
│   ├── src/grpc.ts           # gRPC service implementation
│   ├── src/http.ts           # Public webhook + health listener
│   ├── src/shards.ts         # Conduit WebSocket reconnect/liveness
│   ├── src/subscriptions.ts  # EventSub subscription reconciliation
│   ├── src/webhook.ts        # Twitch webhook verification + publishing
│   └── src/nats.ts           # JetStream publisher
└── kick-eventsub/            # Kick app token, webhook verification, subscriptions
    ├── src/index.ts          # gRPC server startup
    ├── src/grpc.ts           # gRPC service implementation
    ├── src/http.ts           # Public webhook + health listener
    ├── src/webhook.ts        # Kick signature verification + publishing
    ├── src/subscriptions.ts  # Kick event subscriptions
    └── src/nats.ts           # JetStream publisher
web/                          # Telegram Mini App (Astro 7 + Tailwind 4, Node SSR)
```

Event flow:

```text
Twitch EventSub (conduit or webhook) ─→ twitch-eventsub ─┐
Kick webhook ─────────────────────────→ kick-eventsub ───┼─→ NATS JetStream (TWN_EVENTS)
                                                          │
                                                          ▼
                                          backend durable consumer
                                          (PostgreSQL + Telegram)

backend ── gRPC ──→ twitch-eventsub / kick-eventsub
          (subscription management)
```

- `twn.events.twitch` and `twn.events.kick` carry verified notifications.
- `twn.events.twitch.reconnect` carries reconnect diagnostics for the admin UI.
- `twn.events.twitch.revocation` asks the backend to decide whether a revoked
  subscription still has followers.
- `twn.twitch.v1.TwitchEventSubService` and `twn.kick.v1.KickEventSubService` are
  gRPC services for listing, adding, deleting and reconciling subscriptions.
- Public provider webhooks are served by the EventSub services themselves on
  their own HTTP ports; the backend exposes only the API.
- Protobuf sources live in `proto/`; `bun run generate:proto` writes generated
  TypeScript to `apps/shared`, which all three Bun services import as `@twn/shared`.

The backend remains the only process with PostgreSQL access. Provider services
own tokens, transports and subscription bookkeeping, but never read the
database: the backend sends the current channel list with reconcile requests.

## Libraries Used

### Core Dependencies
- **[grammy](https://grammy.dev/)** (^1.42.0) - Telegram Bot Framework
- **[@grammyjs/conversations](https://grammy.dev/plugins/conversations)** (^2.1.1) - Conversation management for Telegram bots
- **[@grammyjs/storage-file](https://grammy.dev/plugins/storage-file)** (^2.5.1) - File-based session storage
- **[drizzle-orm](https://orm.drizzle.team/)** (^0.45.2) - TypeScript ORM for PostgreSQL
- **[elysia](https://elysiajs.com/)** (^1.4.29) - User-facing REST API
- **[@nats-io/nats-core](https://github.com/nats-io/nats.js)** (3.5.0) - NATS core client, JetStream event bus and RPC
- **[@nats-io/jetstream](https://github.com/nats-io/nats.js)** (3.5.0) - JetStream streams, consumers and publishing
- **[@nats-io/transport-node](https://github.com/nats-io/nats.js)** (3.5.0) - Node/Bun TCP transport
- **[@bufbuild/protobuf](https://github.com/bufbuild/protobuf-es)** (2.17.0) - Protobuf wire runtime used by generated code
- **[@grpc/grpc-js](https://github.com/grpc/grpc-node)** (1.14.7) - Standard Node/Bun gRPC client and server
- **[ts-proto](https://github.com/stephenh/ts-proto)** (2.23.11) - TypeScript Protobuf and grpc-js client/server code generation
- **[Buf](https://buf.build/)** (1.75.0) - Protobuf linting and code generation
- **[ws](https://github.com/websockets/ws)** (8.18.3) - Twitch conduit WebSocket client
- **[pg](https://node-postgres.com/)** (^8.22.0) - PostgreSQL client
- Custom logger (`apps/backend/logger.ts`) - Zero-dependency logger with json/pretty/plain formats, compatible with Grafana Alloy/Loki

### Development Dependencies
- **[@types/bun](https://bun.sh/docs/typescript)** - TypeScript definitions for Bun
- **[typescript](https://www.typescriptlang.org/)** (^5) - TypeScript compiler
- **[drizzle-kit](https://orm.drizzle.team/kit-docs/overview)** (^0.31.10) - Database migration tooling

### Runtime
- **[Bun](https://bun.sh/)** - JavaScript runtime and package manager
- **[PostgreSQL](https://www.postgresql.org/)** - Database for persistence

## Development

Pull requests are the primary review surface; automation (including n8n workflows) reacts to PR and review events.

### TypeScript Configuration
- Target: ES2020
- Module: ES modules (`"type": "module"` in package.json)
- Source directories: `apps/backend/`, `apps/twitch-eventsub/src/`, `apps/kick-eventsub/src/`, `web/src/`
- Output directory: `dist/`
