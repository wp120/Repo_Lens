# RepoLens

RepoLens is an AI-assisted workspace for exploring GitHub repositories. It ingests public repository branches, indexes source files into PostgreSQL with `pgvector`, and supports branch-scoped conversations with cited answers.

## Features

- Email/password registration, login, logout, and Redis-backed sessions
- Public GitHub repository and branch resolution
- BullMQ repository ingestion with a retrying background worker
- Tree-sitter-based source chunking with configurable ingestion limits
- Voyage embeddings stored as 1024-dimensional vectors
- Repository-wide retrieval for conversational questions
- Conversation creation, history, renaming, deletion, and idempotent message sending
- Source citations linked to repository files, commit SHAs, and line ranges
- React/Vite dashboard with repository, branch, indexing, and conversation states

## Technology stack

- **Frontend:** React 19, React Router, TypeScript, and Vite
- **Backend:** Node.js, Express 5, TypeScript, Prisma 7, and BullMQ
- **Data stores:** PostgreSQL 17 with `pgvector`, Redis, and a Redis-backed session store
- **AI and source processing:** Voyage embeddings, OpenAI-compatible chat providers, GitHub REST API, and Tree-sitter

## Repository layout

```text
frontend/src/       React application, pages, layouts, components, services, and routes
backend/src/        Express API, authentication, ingestion, retrieval, and conversation logic
backend/src/jobs/   BullMQ queue and ingestion worker
backend/src/tests/  Backend unit and integration-style tests
database/migrations Prisma SQL migrations
database/init/      PostgreSQL pgvector initialization
```

## Prerequisites

- Node.js 20.19+ or 22.12+ and npm
- Docker Desktop or another Docker Compose installation
- A GitHub access token for repository access
- Voyage API credentials for embedding generation
- API credentials for the configured AI chat provider

## Local setup

1. Copy the environment template:

   ```sh
   Copy-Item .env.example .env
   ```

   On macOS or Linux, use `cp .env.example .env`.

2. Update `.env` with credentials and secrets:

   - Set `SESSION_SECRET` to a unique random value of at least 32 characters.
   - Set `GITHUB_TOKEN` to a GitHub token that can read public repositories.
   - Set `VOYAGE_API_KEY` and the embedding/chat values supported by your provider.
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

6. Start the frontend and backend:

   ```sh
   npm run dev
   ```

The frontend is available at <http://127.0.0.1:5173>. The API listens on <http://127.0.0.1:3001> by default.

Check the backend with:

```sh
curl http://127.0.0.1:3001/api/health
```

## Development commands

| Command                            | Description                                                  |
| ---------------------------------- | ------------------------------------------------------------ |
| `npm run bootstrap`                | Install workspace dependencies                               |
| `npm run dev`                      | Run the frontend and backend concurrently                    |
| `npm run dev:frontend`             | Run only the Vite frontend                                   |
| `npm run dev:backend`              | Run the backend and ingestion worker with automatic restarts |
| `npm run build`                    | Build both applications                                      |
| `npm run build:frontend`           | Build the frontend                                           |
| `npm run build:backend`            | Build the backend                                            |
| `npm run typecheck`                | Type-check both applications                                 |
| `npm run typecheck:frontend`       | Type-check the frontend                                      |
| `npm run typecheck:backend`        | Type-check the backend                                       |
| `npm run test --workspace=backend` | Run backend tests                                            |
| `npm run lint`                     | Lint the workspace                                           |
| `npm run format`                   | Format files with Prettier                                   |
| `npm run format:check`             | Check workspace formatting                                   |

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

The backend checks repository and file limits before enqueueing the branch. Once submitted, the BullMQ worker:

1. Downloads the repository tree and source files.
2. Chunks source code with the configured language support.
3. Generates embeddings for each chunk.
4. Stores chunks and vectors in PostgreSQL.
5. Marks the branch `ready`, or `failed` with an error that is visible in the dashboard.

Private repository URLs can be submitted after GitHub App authorization (see Phase 5 below). GitHub account connection is managed from **Settings → GitHub**.

## Conversations

Ready branches can be assigned conversations. Conversations are private to the signed-in user and are stored with their messages and citations.

Sending a message:

- searches relevant indexed chunks,
- uses the configured chat provider to answer the repository question,
- persists the assistant response,
- and returns source citations for the supporting code.

Duplicate message submissions can be deduplicated by a client message ID.

## Authentication and security

Email/password accounts use bcrypt password hashes. Sessions are stored in Redis, with session identifiers kept in an HTTP-only cookie.

State-changing authenticated requests require a CSRF token obtained from `GET /api/auth/csrf`. Authentication and CSRF endpoints are also rate-limited. Set `FRONTEND_ORIGIN` to the exact browser origin that may call the API.

### GitHub account connection (Phase 2)

An authenticated user can connect a GitHub account from **Settings → GitHub**. The backend uses the GitHub App web application flow with a short-lived, single-use OAuth state and PKCE (`S256`) stored in Redis. The callback exchanges the authorization code for an expiring user access token and refresh token, verifies the account with `GET /user`, and associates GitHub's stable numeric user ID with the RepoLens user.

Tokens are encrypted at rest with AES-256-GCM using `GITHUB_TOKEN_ENCRYPTION_KEY` and are never returned to the browser. The reusable backend token service refreshes expiring access tokens under a Redis lock with refresh-token rotation; if a refresh token expires or is revoked, the connection is marked as requiring reconnection. Disconnect revokes the GitHub authorization where possible and removes only that user's association.

Register `GITHUB_OAUTH_CALLBACK_URL` as a callback URL in the GitHub App settings. It must match the value used for authorization and token exchange exactly. Enable expiring user access tokens for the app so GitHub returns both an access token and a refresh token. Requesting `offline_access` is for expiring tokens only; it does not grant repository permissions.

Generate `GITHUB_TOKEN_ENCRYPTION_KEY` with `openssl rand -base64 32` and keep it stable: rotating the key makes existing stored credentials unreadable. All backend instances must share the same Redis because OAuth state and refresh locks are stored there, not in process memory.

### GitHub App installation (Phase 3)

An authenticated user with an active GitHub connection can start an installation from **Settings → GitHub**. The backend stores a short-lived, single-use, hashed state in Redis (in a namespace separate from OAuth state) and redirects to `https://github.com/apps/<GITHUB_APP_SLUG>/installations/new?state=<state>`.

GitHub redirects to the Setup URL after installation. The setup callback consumes the state atomically, re-reads the connection, obtains a valid user access token through the Phase 2 token service, and pages through `GET /user/installations`. The callback `installation_id` is never trusted by itself: the installation must appear in the authenticated user's accessible installations and match both `GITHUB_APP_ID` and `GITHUB_APP_SLUG`. Personal installations must belong to the connected GitHub user; organization installations are authorized by the user's access to that installation. Pending administrator approvals (`setup_action=request`) do not create an installation record. Installation metadata is persisted per RepoLens user, and the same installation cannot be transferred to another user.

`GET /api/integrations/github/status` returns only safe installation metadata (ID, account login/type, and suspension state) for the current user. Settings shows active installations and replaces the install action with an “Add another installation” link after a successful installation.

Configure these values in the GitHub App dashboard:

- Local Setup URL: `http://127.0.0.1:3001/api/integrations/github/setup`
- Production Setup URL: `https://<your-api-domain>/api/integrations/github/setup`

The Setup URL is different from `GITHUB_OAUTH_CALLBACK_URL`. Installation access tokens are minted on demand with the App private key, cached in Redis until shortly before GitHub expires them, and are never stored in the database or job payloads. Webhook delivery is configured separately in Phase 7 below.

### Private repository authorization (Phase 5)

Public repository URLs keep the existing unauthenticated resolution path. When GitHub reports that a repository is private or not publicly accessible, the backend authorizes it through the signed-in user's GitHub connection: it reads only that user's App installations, re-checks that each installation is still visible to the user, mints an installation token through the Phase 4 service, requires `Contents: read`, resolves repository metadata with that token, and confirms the repository is in the installation's own repository listing (including installations configured for selected repositories). Suspended, uninstalled and inaccessible installations are skipped, while rate limits and network failures produce a retryable error instead of an authorization failure.

The submission responses and ingestion job carry only the successful installation's ID as authorization context for Phase 6. No access token is written to the database or to a BullMQ payload.

### Private repository ingestion (Phase 6)

Private submissions reuse the same ingestion pipeline. The pre-enqueue limit checks and the BullMQ worker build one installation-aware fetcher from the server-authorized installation ID and the persisted numeric GitHub repository ID. Every GitHub request asks the shared Phase 4 token service for a token, so an expired token is renewed automatically during a long-running ingestion without restarting the job. Tokens are repository-scoped, request only `Contents: read`, are never taken from `GITHUB_TOKEN`, and are never sent to another host or redirect. Public repositories keep the original unauthenticated path.

Revocation, suspension, and removed repository access permanently fail the attempt: staged data is cleaned up under the attempt/processing-token guard while the previously published index stays active, and BullMQ does not retry. Network errors, 5xx responses, and rate limits remain retryable with bounded exponential backoff (`REPOLENS_INGESTION_ATTEMPTS`, `REPOLENS_INGESTION_BACKOFF_MS`). Access tokens and App credentials are never placed in job payloads, the database, or logs.

### GitHub webhooks and access revocation (Phase 7)

`POST /api/integrations/github/webhook` is signature-authenticated and intentionally has no session, CSRF, or `User-Agent` requirement. GitHub signs the exact request bytes with `X-Hub-Signature-256`; the endpoint verifies an `sha256=<hex>` HMAC using `GITHUB_APP_WEBHOOK_SECRET` and a constant-time comparison before parsing JSON. `X-GitHub-Delivery` must be a UUID and `X-GitHub-Event` must be present. The raw body is limited to 1 MB. Invalid signatures return `401`, malformed headers/payloads return `400`, configuration or queue failures return `503`, newly accepted deliveries return `202`, and duplicates or irrelevant events return `200`.

Handled events:

- `installation`: `deleted`, `suspend`, `unsuspend`
- `installation_repositories`: `removed`, `added`
- `github_app_authorization`: `revoked`

An all-to-selected `removed` event can contain an empty `repositories_removed` array. In that case the processor reconciles the installation's paginated `GET /installation/repositories` listing against repositories known to have been ingested with installation authorization. Only those repositories are treated as revoked.

Each delivery ID is recorded durably in `github_webhook_deliveries` and enqueued with a deterministic BullMQ job ID (`delivery-<delivery-id>`). Concurrent or repeated deliveries cannot apply the event twice; a delivery stuck in `processing` for over ten minutes may be reclaimed. A delivery is marked processed only after the event has been applied, and failed deliveries remain retryable. The webhook worker runs in the backend process and is closed on shutdown.

Revocation marks installations inactive/suspended, invalidates cached installation and repository-scoped tokens, and cancels waiting, delayed, and paused ingestion jobs. Active jobs stop at durable database authorization checkpoints before their next GitHub request, staging write, embedding call, or finalization; revoked failures are terminal and are not retried indefinitely. Private repository cleanup deletes code chunks and embeddings plus staged/published file paths and commit metadata only for the affected user and repository, only when no other active installation still has access. Repository rows, lightweight metadata, conversations, citations, and public repositories are preserved. Unsuspension restores installation state but does not restart canceled jobs.

To configure production webhooks:

1. Apply all committed migrations with `npm run prisma:migrate:deploy --workspace=backend`. Do not use `prisma migrate reset` on an existing environment.
2. Generate a strong webhook secret and set `GITHUB_APP_WEBHOOK_SECRET` in every backend instance. Restart the backend so the new value is loaded.
3. In the GitHub App settings, set **Webhook URL** to `https://<your-api-domain>/api/integrations/github/webhook` and **Webhook secret** to the exact same value. Ensure **Active** is enabled.
4. Subscribe to **Installation**, **Installation repositories**, and **GitHub app authorization** events, then save the App settings.
5. Trigger a real event (for example, remove a repository from the installation, suspend the App, or revoke the user authorization). In **Advanced → Recent Deliveries**, verify GitHub shows a `202` or `200` response, inspect the delivery row in `github_webhook_deliveries`, and confirm the queued webhook worker processed it.
6. Confirm that only revoked private data was removed and that a separate public repository index remains available.

For local testing, GitHub must be able to reach the API over HTTPS. Use a tunnel to `http://127.0.0.1:3001`, set the GitHub App Webhook URL to `https://<tunnel-host>/api/integrations/github/webhook`, set the same secret locally, and use GitHub's **Redeliver** action with a real delivery. Unit tests can exercise signature verification and event handling without a public URL via `npm run test --workspace=backend`. The endpoint is not operational until a real GitHub delivery has been configured and observed; setting the environment variable alone is not sufficient.

For production:

- Serve both frontend and API over HTTPS.
- Set `COOKIE_SECURE=true`.
- Set `COOKIE_SAME_SITE=none` for cross-site cookies.
- Use a strong, stable `SESSION_SECRET`.
- Restrict and rotate external API credentials.

## API overview

| Method   | Route                               | Purpose                                       |
| -------- | ----------------------------------- | --------------------------------------------- |
| `GET`    | `/api/health`                       | API and dependency health                     |
| `POST`   | `/api/auth/register`                | Register an account                           |
| `POST`   | `/api/auth/login`                   | Start a session                               |
| `POST`   | `/api/auth/logout`                  | End a session                                 |
| `GET`    | `/api/auth/me`                      | Get the current user                          |
| `GET`    | `/api/auth/csrf`                    | Get a session CSRF token                      |
| `GET`    | `/api/integrations/github/connect`  | Start GitHub authorization (redirect)         |
| `GET`    | `/api/integrations/github/callback` | Complete GitHub authorization                 |
| `GET`    | `/api/integrations/github/status`   | Get GitHub connection and installation status |
| `GET`    | `/api/integrations/github/install`  | Start a verified GitHub App installation      |
| `GET`    | `/api/integrations/github/setup`    | GitHub App Setup URL callback                 |
| `POST`   | `/api/integrations/github/webhook`  | Signature-authenticated GitHub webhook        |
| `DELETE` | `/api/integrations/github`          | Disconnect the GitHub account                 |
| `GET`    | `/api/repositories`                 | List accessible repositories and branches     |
| `POST`   | `/api/repositories/resolve`         | Resolve a GitHub repository URL               |
| `POST`   | `/api/repositories/ingest`          | Start branch ingestion                        |
| `GET`    | `/api/conversations?branchId=<id>`  | List branch conversations                     |
| `POST`   | `/api/conversations`                | Create a conversation                         |
| `GET`    | `/api/conversations/:id`            | Retrieve conversation history                 |
| `PATCH`  | `/api/conversations/:id`            | Rename a conversation                         |
| `DELETE` | `/api/conversations/:id`            | Delete a conversation                         |
| `POST`   | `/api/conversations/:id/messages`   | Send a user message                           |

Repository and conversation routes require authentication. Most state-changing routes also require the session CSRF token; the GitHub webhook is the deliberate exception and is authenticated only by its HMAC signature.

## Environment variables

The following variables are available in `.env.example`. Provider-specific values can remain empty when the corresponding feature is not used locally.

| Variable                           | Purpose                                                          |
| ---------------------------------- | ---------------------------------------------------------------- |
| `DATABASE_URL`                     | PostgreSQL connection string                                     |
| `REDIS_URL`                        | Redis connection string                                          |
| `SESSION_SECRET`                   | Redis session signing secret                                     |
| `SESSION_COOKIE_NAME`              | Session cookie name                                              |
| `FRONTEND_ORIGIN`                  | Allowed Vite/browser origin                                      |
| `VITE_API_URL`                     | Optional frontend API base URL                                   |
| `COOKIE_SECURE`                    | Enables secure cookies                                           |
| `COOKIE_SAME_SITE`                 | Cookie SameSite policy                                           |
| `PORT`                             | Backend API port                                                 |
| `GITHUB_TOKEN`                     | GitHub REST API token for public repository ingestion            |
| `GITHUB_CLIENT_ID`                 | GitHub App client ID for the web application flow                |
| `GITHUB_CLIENT_SECRET`             | GitHub App client secret (backend only)                          |
| `GITHUB_OAUTH_CALLBACK_URL`        | Registered GitHub App callback URL                               |
| `GITHUB_OAUTH_STATE_TTL_SECONDS`   | OAuth state lifetime in seconds (default: 600)                   |
| `GITHUB_TOKEN_ENCRYPTION_KEY`      | Base64-encoded 32-byte AES key for stored tokens                 |
| `GITHUB_APP_ID`                    | GitHub App ID, verified against installation responses           |
| `GITHUB_APP_SLUG`                  | GitHub App URL slug used to build the installation URL           |
| `GITHUB_APP_SETUP_URL`             | Setup URL configured in the GitHub App dashboard                 |
| `GITHUB_INSTALL_STATE_TTL_SECONDS` | Installation state lifetime in seconds (default: 600)            |
| `GITHUB_APP_PRIVATE_KEY`           | RSA private key for App JWTs (`\n` escapes allowed)              |
| `GITHUB_APP_WEBHOOK_SECRET`        | GitHub App webhook secret for HMAC-SHA256 verification           |
| `VOYAGE_API_KEY`                   | Voyage embeddings API key                                        |
| `AI_PROVIDER`                      | Chat provider, such as the configured OpenAI-compatible provider |
| `AI_API_KEY`                       | Chat provider API key                                            |
| `AI_CHAT_MODEL`                    | Chat model identifier                                            |
| `AI_EMBEDDING_MODEL`               | Embedding model identifier, if used by provider configuration    |
| `AI_BASE_URL`                      | Optional OpenAI-compatible provider base URL                     |

Ingestion limits and retrieval tuning can also be configured with environment variables. See `backend/src/config/ingestionLimits.ts`, `backend/src/config/voyageRateLimits.ts`, and [background jobs](backend/src/jobs/README.md) for defaults.

## Database and migrations

The PostgreSQL database uses the `pgvector` extension from `database/init/001-enable-pgvector.sql`. Prisma models cover users, repositories, branch indexes, user access, ingestions, code chunks, conversations, messages, citations, GitHub connections and installations, per-installation repository access metadata, and webhook delivery records.

Committed migration files are stored under `database/migrations`. For local schema changes:

```sh
npm run prisma:migrate:dev --workspace=backend
```

Use a descriptive migration name when prompted.
