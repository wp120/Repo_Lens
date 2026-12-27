# RepoLens

RepoLens is an AI-assisted workspace for exploring GitHub repositories. It ingests GitHub repository branches, indexes source files into PostgreSQL with `pgvector`, and supports branch-scoped conversations with cited answers.

## Features

- Email/password registration, login, logout, Redis-backed sessions, and CSRF protection
- Public GitHub repository and branch resolution
- GitHub App account connection, installation authorization, and private repository ingestion
- Two-stage BullMQ indexing with retrying background workers
- Tree-sitter-based source chunking with configurable ingestion limits
- Voyage embeddings stored as 1024-dimensional vectors
- Agentic retrieval that combines vector search, full-text and identifier search, and repository structure lookup
- Conversation creation, history, renaming, deletion, and idempotent message sending
- Source citations linked to repository files, commit SHAs, and line ranges
- React/Vite dashboard with repository, branch, indexing, and conversation states
- Leased recruiter demo accounts with restricted workspace actions
- Multi-repository retrieval evaluation harness with recall, MRR, and nDCG reporting

## Technology stack

- **Frontend:** React 19, React Router, TypeScript, and Vite
- **Backend:** Node.js, Express 5, TypeScript, Prisma 7, and BullMQ
- **Data stores:** PostgreSQL 17 with `pgvector`, Redis, and a Redis-backed session store
- **AI and source processing:** Voyage embeddings, OpenAI-compatible chat providers, GitHub REST API, and Tree-sitter

## Repository layout

```text
frontend/src/        React application, pages, layouts, components, services, and routes
backend/src/         Express API, authentication, ingestion, retrieval, and conversation logic
backend/src/jobs/    BullMQ queues plus the ingestion and embedding workers
backend/eval/        Retrieval evaluation datasets, metrics, runner, and reports
backend/scripts/     Operational scripts, including demo account provisioning
backend/src/tests/   Backend unit and integration-style tests
database/migrations  Prisma SQL migrations
database/init/       PostgreSQL pgvector initialization
vercel.json          SPA rewrite configuration for Vercel deployments
```

## Prerequisites

- Node.js 20.19+ or 22.12+ and npm
- Docker Desktop or another Docker Compose installation
- Voyage API credentials for embedding generation
- API credentials for the configured AI chat provider
- A GitHub personal access token for higher public API rate limits (optional)
- A GitHub App configured for account connection and private repository access (optional)

## Local setup

1. Copy the environment template:

   ```sh
   Copy-Item .env.example .env
   ```

   On macOS or Linux, use `cp .env.example .env`.

2. Update `.env` with credentials and secrets:

   - Set `SESSION_SECRET` to a unique random value of at least 32 characters.
   - Set `VOYAGE_API_KEY` and the embedding/chat values supported by your provider.
   - Optionally set `GITHUB_TOKEN` to a GitHub token for higher public API rate limits.
   - Set `DEMO_ACCOUNT_PASSWORD` if you plan to provision demo accounts.
   - Keep local service URLs and ports unchanged unless Docker Compose was customized.

   The repository-root `.env` is loaded by the backend and used by Prisma. Keep it private and do not commit credentials.

3. Install workspace dependencies:

   ```sh
   npm run bootstrap
   ```

4. Start PostgreSQL and Redis:

   ```sh
   docker compose up -d
   ```

   PostgreSQL uses host port `5433`; Redis uses host port `6380`. Their Docker volumes preserve local data.

5. Apply the database migrations:

   ```sh
   npm run prisma:migrate:deploy --workspace=backend
   ```

6. Start the frontend and API:

   ```sh
   npm run dev
   ```

7. In separate terminals, start the ingestion and embedding workers:

   ```sh
   npm run dev:ingestion-worker --workspace=backend
   npm run dev:embedding-worker --workspace=backend
   ```

   Each worker exposes its own health server on `PORT` (or a worker-specific port). Give the workers ports that differ from the API. For local dev, keep `PORT=3001` for the API and set `INGESTION_WORKER_PORT=3002` / `EMBEDDING_WORKER_PORT=3003` for the workers. Without both workers, ingestion jobs stay queued and branches remain `indexing`. Setting `INGESTION_WORKER_URL` and `EMBEDDING_WORKER_URL` enables the API's periodic worker heartbeat.

The frontend is available at <http://127.0.0.1:5173>. The API listens on <http://127.0.0.1:3001> by default.

Check API liveness with:

```sh
curl http://127.0.0.1:3001/api/health
```

It returns `{"status":"ok"}`. Worker health is available at `GET /health` on each worker's port.

## Development commands

| Command                                               | Description                                      |
| ----------------------------------------------------- | ------------------------------------------------ |
| `npm run bootstrap`                                   | Install workspace dependencies                   |
| `npm run dev`                                         | Run the frontend and API concurrently            |
| `npm run dev:frontend`                                | Run only the Vite frontend                       |
| `npm run dev:backend`                                 | Run only the API with automatic restarts         |
| `npm run dev:ingestion-worker --workspace=backend`    | Run the ingestion worker with automatic restarts |
| `npm run dev:embedding-worker --workspace=backend`    | Run the embedding worker with automatic restarts |
| `npm run build`                                       | Build both applications                          |
| `npm run build:frontend`                              | Build the frontend                               |
| `npm run build:backend`                               | Build the backend                                |
| `npm run start --workspace=backend`                   | Start the compiled API                           |
| `npm run start:ingestion-worker --workspace=backend`  | Start the compiled ingestion worker              |
| `npm run start:embedding-worker --workspace=backend`  | Start the compiled embedding worker              |
| `npm run typecheck`                                   | Type-check both applications                     |
| `npm run typecheck:frontend`                          | Type-check the frontend                          |
| `npm run typecheck:backend`                           | Type-check the backend                           |
| `npm run test --workspace=backend`                    | Run backend and evaluation tests                 |
| `npm run test:eval --workspace=backend`               | Run evaluation metric tests                      |
| `npm run eval --workspace=backend`                    | Run the retrieval evaluation harness             |
| `npm run provision:demo-accounts --workspace=backend` | Create or verify the six demo accounts           |
| `npm run lint`                                        | Lint the workspace                               |
| `npm run format`                                      | Format files with Prettier                       |
| `npm run format:check`                                | Check workspace formatting                       |

Useful Prisma commands:

| Command                                             | Description                        |
| --------------------------------------------------- | ---------------------------------- |
| `npm run prisma:generate --workspace=backend`       | Generate the Prisma client         |
| `npm run prisma:validate --workspace=backend`       | Validate the Prisma schema         |
| `npm run prisma:migrate:deploy --workspace=backend` | Apply committed migrations         |
| `npm run prisma:migrate:dev --workspace=backend`    | Create and apply a local migration |
| `npm run prisma:studio --workspace=backend`         | Open Prisma Studio                 |

Stop local containers with `docker compose down`. Add `-v` only when local PostgreSQL and Redis data should also be deleted.

## Repository ingestion

After signing in, submit a public GitHub repository or branch URL from **Add repository**. RepoLens resolves the repository's default branch when no branch is present and verifies public repository access.

The backend checks repository and file limits before enqueueing the branch. Indexing then runs in two BullMQ stages:

1. The **ingestion worker** downloads the repository tree and source files, chunks source code with the configured language support, stages the chunks, and enqueues embedding batches.
2. The **embedding worker** generates Voyage embeddings and stores chunks with their vectors in PostgreSQL.
3. When every staged chunk is embedded, the batch worker publishes the branch index and marks the branch `ready`.
4. Failures mark the branch `failed` with an error that is visible in the dashboard.

Both workers must be running for indexing to finish. Private repository URLs can be submitted after GitHub App authorization (see [Private repository authorization](#private-repository-authorization) below). GitHub account connection is managed from **Settings → GitHub**.

## Conversations

Ready branches can be assigned conversations. Conversations are private to the signed-in user and are stored with their messages and citations.

Sending a message:

- runs the retrieval agent with a configurable budget,
- searches the indexed branch with vector similarity, full-text and identifier search, and repository structure lookup,
- uses the configured chat provider to answer the repository question,
- persists the assistant response,
- and returns source citations for the supporting code.

Duplicate message submissions can be deduplicated by a client message ID.

## Retrieval evaluation

The backend includes a multi-repository retrieval benchmark used to tune the retrieval agent.

- Datasets live in `backend/eval/dataset/` and must end in `-retrieval-eval-v1.json`.
- The runner requires each dataset repository and branch to already be ingested with a `ready` branch index.
- Run the benchmark with `npm run eval --workspace=backend`.
- Timestamped JSON reports are written to `backend/eval/results/`.
- Results include recall, MRR, and nDCG, reported both question-weighted and repository-weighted.
- `npm run test:eval --workspace=backend` runs the evaluation metric tests without indexing repositories.

## Authentication and security

Email/password accounts use bcrypt password hashes. Sessions are stored in Redis, with session identifiers kept in an HTTP-only cookie.

State-changing authenticated requests require a CSRF token obtained from `GET /api/auth/csrf`. Authentication and CSRF endpoints are also rate-limited. Set `FRONTEND_ORIGIN` to the exact browser origin that may call the API.

### GitHub account connection

An authenticated user can connect a GitHub account from **Settings → GitHub**. The backend uses the GitHub App web application flow with a short-lived, single-use OAuth state and PKCE (`S256`) stored in Redis. The callback exchanges the authorization code for an expiring user access token and refresh token, verifies the account with `GET /user`, and associates GitHub's stable numeric user ID with the RepoLens user.

Tokens are encrypted at rest with AES-256-GCM using `GITHUB_TOKEN_ENCRYPTION_KEY` and are never returned to the browser. The reusable backend token service refreshes expiring access tokens under a Redis lock with refresh-token rotation; if a refresh token expires or is revoked, the connection is marked as requiring reconnection. Disconnect revokes the GitHub authorization where possible and removes only that user's association.

Register `GITHUB_OAUTH_CALLBACK_URL` as a callback URL in the GitHub App settings. It must match the value used for authorization and token exchange exactly. Enable expiring user access tokens for the app so GitHub returns both an access token and a refresh token. Requesting `offline_access` is for expiring tokens only; it does not grant repository permissions.

Generate `GITHUB_TOKEN_ENCRYPTION_KEY` with `openssl rand -base64 32` and keep it stable: rotating the key makes existing stored credentials unreadable. All backend instances must share the same Redis because OAuth state and refresh locks are stored there, not in process memory.

### GitHub App installation

An authenticated user with an active GitHub connection can start an installation from **Settings → GitHub**. The backend stores a short-lived, single-use, hashed state in Redis (in a namespace separate from OAuth state) and redirects to `https://github.com/apps/<GITHUB_APP_SLUG>/installations/new?state=<state>`.

GitHub redirects to the Setup URL after installation. The setup callback consumes the state atomically, re-reads the connection, obtains a valid user access token through the GitHub connection token service, and pages through `GET /user/installations`. The callback `installation_id` is never trusted by itself: the installation must appear in the authenticated user's accessible installations and match both `GITHUB_APP_ID` and `GITHUB_APP_SLUG`. Personal installations must belong to the connected GitHub user; organization installations are authorized by the user's access to that installation. Pending administrator approvals (`setup_action=request`) do not create an installation record. Installation metadata is persisted per RepoLens user, and the same installation cannot be transferred to another user.

`GET /api/integrations/github/status` returns only safe installation metadata (ID, account login/type, and suspension state) for the current user. Settings shows active installations and replaces the install action with an “Add another installation” link after a successful installation.

Configure these values in the GitHub App dashboard:

- Local Setup URL: `http://127.0.0.1:3001/api/integrations/github/setup`
- Production Setup URL: `https://<your-api-domain>/api/integrations/github/setup`

The Setup URL is different from `GITHUB_OAUTH_CALLBACK_URL`. Webhooks remain disabled. Installation access tokens are minted on demand with the App private key, cached in Redis until shortly before GitHub expires them, and are never stored in the database or job payloads.

### Private repository authorization

Public repository URLs keep the existing unauthenticated resolution path. When GitHub reports that a repository is private or not publicly accessible, the backend authorizes it through the signed-in user's GitHub connection: it reads only that user's App installations, re-checks that each installation is still visible to the user, mints an installation token through the shared installation token service, requires `Contents: read`, resolves repository metadata with that token, and confirms the repository is in the installation's own repository listing (including installations configured for selected repositories). Suspended, uninstalled and inaccessible installations are skipped, while rate limits and network failures produce a retryable error instead of an authorization failure.

The submission responses and ingestion job carry only the successful installation's ID as authorization context for private ingestion. No access token is written to the database or to a BullMQ payload.

### Private repository ingestion

Private submissions reuse the same ingestion pipeline. The pre-enqueue limit checks and the BullMQ worker build one installation-aware fetcher from the server-authorized installation ID and the persisted numeric GitHub repository ID. Every GitHub request asks the shared installation token service for a token, so an expired token is renewed automatically during a long-running ingestion without restarting the job. Tokens are repository-scoped, request only `Contents: read`, are never taken from `GITHUB_TOKEN`, and are never sent to another host or redirect. Public repositories keep the original unauthenticated path.

Revocation, suspension, and removed repository access permanently fail the attempt: staged data is cleaned up under the attempt/processing-token guard while the previously published index stays active, and BullMQ does not retry. Network errors, 5xx responses, and rate limits remain retryable with bounded exponential backoff (`REPOLENS_INGESTION_ATTEMPTS`, `REPOLENS_INGESTION_BACKOFF_MS`). Access tokens and App credentials are never placed in job payloads, the database, or logs.

### Recruiter demo mode

RepoLens can provision six demo accounts (`User.isDemo`). Set `DEMO_ACCOUNT_PASSWORD` and run:

```sh
npm run provision:demo-accounts --workspace=backend
```

The script creates any missing accounts, leaves existing demo accounts unchanged, and refuses to overwrite non-demo accounts with the same addresses. Set `RESTRICT_DEMO_ACCOUNTS=true` to expose the **Try Demo** button and the `POST /api/auth/demo` endpoint; leave it `false` and demo accounts behave like ordinary accounts while the endpoint returns `404`.

The demo endpoint claims one of the demo accounts with an atomic PostgreSQL `FOR UPDATE SKIP LOCKED` update, clears that account's previous conversations in the same transaction, and stores a per-visitor lease ID in the session. The database columns `demo_lease_id` and `demo_lease_expires_at` are the source of truth, so an old browser session is rejected when the account is reassigned — no session keys need to be scanned in Redis. Leases last `DEMO_LEASE_MINUTES` (default 30) and renew while in use when less than `DEMO_LEASE_RENEW_MINUTES` (default 10) remains. If every demo account is leased, the endpoint returns `503 DEMO_UNAVAILABLE` with `Retry-After: 60`.

While restricted, demo accounts cannot be used through the regular login form and cannot add or remove repositories or connect, install, or disconnect GitHub. Those routes return `403 DEMO_RESTRICTED`; conversations remain fully usable. Demo sessions end on explicit logout or when the lease is reassigned or expires.

## API overview

| Method   | Route                               | Purpose                                                                                                      |
| -------- | ----------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `GET`    | `/api/health`                       | API liveness probe (`{"status":"ok"}`)                                                                       |
| `POST`   | `/api/auth/register`                | Register an account                                                                                          |
| `POST`   | `/api/auth/login`                   | Start a session                                                                                              |
| `POST`   | `/api/auth/demo`                    | Start or resume a demo session (404 when disabled)                                                           |
| `POST`   | `/api/auth/logout`                  | End a session and release a demo lease                                                                       |
| `GET`    | `/api/auth/me`                      | Get the current user and demo availability                                                                   |
| `GET`    | `/api/auth/csrf`                    | Get a session CSRF token                                                                                     |
| `GET`    | `/api/integrations/github/connect`  | Start GitHub authorization (redirect or `{ authorizationUrl }` when `Accept: application/json`)              |
| `GET`    | `/api/integrations/github/callback` | Complete GitHub authorization                                                                                |
| `GET`    | `/api/integrations/github/status`   | Get GitHub connection and installation status                                                                |
| `GET`    | `/api/integrations/github/install`  | Start a verified GitHub App installation (redirect or `{ installationUrl }` when `Accept: application/json`) |
| `GET`    | `/api/integrations/github/setup`    | GitHub App Setup URL callback                                                                                |
| `DELETE` | `/api/integrations/github`          | Disconnect the GitHub account                                                                                |
| `GET`    | `/api/repositories`                 | List accessible repositories and branches                                                                    |
| `POST`   | `/api/repositories/resolve`         | Resolve a GitHub repository URL                                                                              |
| `POST`   | `/api/repositories/ingest`          | Start branch ingestion                                                                                       |
| `GET`    | `/api/conversations?branchId=<id>`  | List branch conversations                                                                                    |
| `POST`   | `/api/conversations`                | Create a conversation                                                                                        |
| `GET`    | `/api/conversations/:id`            | Retrieve conversation history                                                                                |
| `PATCH`  | `/api/conversations/:id`            | Rename a conversation                                                                                        |
| `DELETE` | `/api/conversations/:id`            | Delete a conversation                                                                                        |
| `POST`   | `/api/conversations/:id/messages`   | Send a user message                                                                                          |

Repository and conversation routes require authentication. Most state-changing routes also require the session CSRF token.

The two GitHub flow start routes (`/connect` and `/install`) redirect browsers to GitHub. When called with `Accept: application/json` they return `{ authorizationUrl }` or `{ installationUrl }` instead, so the SPA can obtain the URL through an authenticated background request and then navigate itself. This keeps the flow working when the frontend and API are on different sites and the browser does not attach the session cookie to a cross-site top-level navigation.

Each worker exposes `GET /health` (and `/`) on its own health-server port (`PORT`, or `INGESTION_WORKER_PORT` / `EMBEDDING_WORKER_PORT`); the response includes the service name and worker running status. The API does not aggregate these worker checks.

## Deployment

`vercel.json` rewrites all frontend routes to `index.html`, so React Router paths work when the SPA is hosted on Vercel.

Build both applications with `npm run build`, then run the API and both workers as separate long-running Node services:

```sh
npm run start --workspace=backend
npm run start:ingestion-worker --workspace=backend
npm run start:embedding-worker --workspace=backend
```

All three services share the same `DATABASE_URL`, `REDIS_URL`, GitHub, Voyage, and AI provider configuration. Set `VITE_API_URL` at frontend build time when the API is on a different origin, and set `FRONTEND_ORIGIN` on the API to the exact frontend origin.

On sleeping hosts such as Render's free tier, the frontend shows a "Waking up RepoLens…" screen while the API starts up. The initial `GET /api/auth/me` triggers the cold start; if it fails with a network or gateway error, the frontend retries that request every `VITE_WAKE_RETRY_INTERVAL_MS` (default 2500 ms) for up to `VITE_WAKE_TIMEOUT_MS` (default 90000 ms), with each attempt capped at `VITE_WAKE_ATTEMPT_TIMEOUT_MS` (default 20000 ms). State-changing requests are never replayed automatically. If the API still cannot be reached after the timeout, the screen offers a **Try again** button instead of showing a raw "Failed to fetch" error. These `VITE_*` values are set at frontend build time. An external uptime ping can also keep a sleeping service awake so visitors never see the loading screen.

For production:

- Serve the frontend and API over HTTPS.
- Set `COOKIE_SECURE=true`.
- Set `COOKIE_SAME_SITE=none` for cross-site cookies.
- Use a strong, stable `SESSION_SECRET`.
- Restrict and rotate external API credentials.
- Keep the API and workers on the same Redis instance so queues, sessions, OAuth state, and token caches are shared.

## Environment variables

`.env.example` is the authoritative list of supported variables. Provider-specific values can remain empty when the corresponding feature is not used locally. All services load the repository-root `.env`.

### Core

| Variable              | Purpose                                                          |
| --------------------- | ---------------------------------------------------------------- |
| `DATABASE_URL`        | PostgreSQL connection string                                     |
| `REDIS_URL`           | Redis connection string                                          |
| `SESSION_SECRET`      | Redis session signing secret                                     |
| `SESSION_COOKIE_NAME` | Session cookie name                                              |
| `FRONTEND_ORIGIN`     | Allowed Vite/browser origin                                      |
| `VITE_API_URL`        | Optional frontend API base URL                                   |
| `VITE_WAKE_TIMEOUT_MS` | Total frontend wake-up retry budget in ms (default: 90000)       |
| `VITE_WAKE_RETRY_INTERVAL_MS` | Delay between frontend wake-up retries in ms (default: 2500) |
| `VITE_WAKE_ATTEMPT_TIMEOUT_MS` | Per-attempt frontend wake-up timeout in ms (default: 20000) |
| `COOKIE_SECURE`       | Enables secure cookies                                           |
| `COOKIE_SAME_SITE`    | Cookie SameSite policy                                           |
| `NODE_ENV`            | Enables production cookie and proxy behavior                     |
| `PORT`                | API listen port (workers also fall back to this)                 |

### Background workers

| Variable                       | Purpose                                                 |
| ------------------------------ | ------------------------------------------------------- |
| `INGESTION_WORKER_PORT`        | Optional ingestion worker health-server port (defaults to `PORT`) |
| `EMBEDDING_WORKER_PORT`        | Optional embedding worker health-server port (defaults to `PORT`) |
| `INGESTION_WORKER_URL`         | Optional ingestion worker URL for API health heartbeats |
| `EMBEDDING_WORKER_URL`         | Optional embedding worker URL for API health heartbeats |
| `WORKER_HEARTBEAT_INTERVAL_MS` | Heartbeat interval in milliseconds (default: 600000)    |

### GitHub

| Variable                           | Purpose                                                     |
| ---------------------------------- | ----------------------------------------------------------- |
| `GITHUB_TOKEN`                     | Optional GitHub REST API token for public repository access |
| `GITHUB_CLIENT_ID`                 | GitHub App client ID for the web application flow           |
| `GITHUB_CLIENT_SECRET`             | GitHub App client secret (backend only)                     |
| `GITHUB_OAUTH_CALLBACK_URL`        | Registered GitHub App callback URL                          |
| `GITHUB_OAUTH_STATE_TTL_SECONDS`   | OAuth state lifetime in seconds (default: 600)              |
| `GITHUB_TOKEN_ENCRYPTION_KEY`      | Base64-encoded 32-byte AES key for stored tokens            |
| `GITHUB_APP_ID`                    | GitHub App ID, verified against installation responses      |
| `GITHUB_APP_SLUG`                  | GitHub App URL slug used to build the installation URL      |
| `GITHUB_APP_SETUP_URL`             | Setup URL configured in the GitHub App dashboard            |
| `GITHUB_INSTALL_STATE_TTL_SECONDS` | Installation state lifetime in seconds (default: 600)       |
| `GITHUB_APP_PRIVATE_KEY`           | RSA private key for App JWTs (`\n` escapes allowed)         |
| `GITHUB_APP_WEBHOOK_SECRET`        | Reserved for future webhook support; webhooks are disabled  |

### AI and embeddings

| Variable             | Purpose                                                          |
| -------------------- | ---------------------------------------------------------------- |
| `VOYAGE_API_KEY`     | Voyage embeddings API key                                        |
| `AI_PROVIDER`        | Chat provider, such as the configured OpenAI-compatible provider |
| `AI_API_KEY`         | Chat provider API key                                            |
| `AI_CHAT_MODEL`      | Chat and retrieval-agent model identifier                        |
| `AI_EMBEDDING_MODEL` | Voyage embedding model (default: `voyage-code-4`)                |
| `AI_BASE_URL`        | Optional OpenAI-compatible provider base URL                     |

Voyage request pacing is configurable with `VOYAGE_RATE_LIMIT_SCOPE`, `VOYAGE_MAX_REQUESTS_PER_MINUTE`, `VOYAGE_ESTIMATED_TOKEN_BUDGET_PER_MINUTE`, `VOYAGE_MAX_TOKENS_PER_REQUEST`, `VOYAGE_MIN_REQUEST_SPACING_MS`, `VOYAGE_RATE_LIMIT_MAX_WAIT_MS`, `VOYAGE_MAX_EMBEDDING_INPUTS`, `VOYAGE_MAX_RETRIES`, `VOYAGE_INITIAL_BACKOFF_MS`, and `VOYAGE_MAX_BACKOFF_MS`; see `backend/src/config/voyageRateLimits.ts`.

### Retrieval

| Variable                             | Purpose                                                   |
| ------------------------------------ | --------------------------------------------------------- |
| `RETRIEVAL_MAX_SEARCH_CALLS`         | Vector search calls per answer (default: 4)               |
| `RETRIEVAL_MAX_CHUNKS_PER_SEARCH`    | Chunks returned per search (default: 10)                  |
| `RETRIEVAL_MAX_UNIQUE_CHUNKS`        | Unique chunks collected per answer (default: 25)          |
| `RETRIEVAL_MAX_CONTEXT_TOKENS`       | Context token budget (default: 12000)                     |
| `RETRIEVAL_MAX_AGENT_TURNS`          | Maximum agent turns (default: 12)                         |
| `RETRIEVAL_MAX_KEYWORD_SEARCH_CALLS` | Full-text and identifier searches per answer (default: 4) |

### Ingestion and embedding jobs

| Variable                              | Purpose                                                       |
| ------------------------------------- | ------------------------------------------------------------- |
| `REPOLENS_INGESTION_ATTEMPTS`         | Ingestion job attempts (default: 3)                           |
| `REPOLENS_INGESTION_BACKOFF_MS`       | Initial ingestion retry delay in milliseconds (default: 1000) |
| `REPOLENS_CHUNK_EMBEDDING_ATTEMPTS`   | Embedding job attempts (default: 3)                           |
| `REPOLENS_CHUNK_EMBEDDING_BACKOFF_MS` | Initial embedding retry delay in milliseconds (default: 1000) |

Repository, file, chunk, and embedding limits are documented in [background jobs](backend/src/jobs/README.md) and can be overridden through the `.env.example` entries. Defaults are enforced in `backend/src/config/ingestionLimits.ts`.

### Demo accounts

| Variable                   | Purpose                                                             |
| -------------------------- | ------------------------------------------------------------------- |
| `DEMO_ACCOUNT_PASSWORD`    | Shared password for the provisioned demo accounts                   |
| `RESTRICT_DEMO_ACCOUNTS`   | Restricts demo accounts to the Try Demo flow (default: false)       |
| `DEMO_LEASE_MINUTES`       | Demo lease length in minutes (default: 30)                          |
| `DEMO_LEASE_RENEW_MINUTES` | Remaining lease time that triggers renewal in minutes (default: 10) |

## Database and migrations

The PostgreSQL database uses the `pgvector` extension from `database/init/001-enable-pgvector.sql`. Prisma models cover users, repositories, branch indexes, user access, ingestions, code chunks, conversations, messages, and citations.

Committed migration files are stored under `database/migrations`. For local schema changes:

```sh
npm run prisma:migrate:dev --workspace=backend
```

Use a descriptive migration name when prompted.
