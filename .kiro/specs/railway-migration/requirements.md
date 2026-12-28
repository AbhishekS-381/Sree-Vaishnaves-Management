# Requirements — Railway Migration

> Migrate the application from Netlify + Aiven to run entirely on Railway:  
> always-on Node.js container · Railway Postgres · Railway S3-compatible Object Storage · Railway CDN.

---

## REQ-01 — Remove all Netlify and Aiven dependencies

**Story:** As a developer, I want no Netlify or Aiven code remaining in the repository so that the app builds and runs without those services.

**Acceptance criteria:**

1. `netlify.toml`, any `netlify/` subdirectory, `netlify/functions/`, and `netlify/edge-functions/` are deleted.
2. No `@netlify/*` packages remain in `package.json` dependencies or devDependencies.
3. No import or `require` of any `@netlify/*` package exists in `src/`, `db/`, or `scripts/`.
4. `process.env.NETLIFY`, `process.env.NETLIFY_DATABASE_URL`, `process.env.NETLIFY_*`, and `process.env.AIVEN_DATABASE_URL` are not referenced anywhere in the codebase.
5. `process.env.AIVEN_CA_CERT` and all Aiven-specific SSL/CA cert logic are removed from `db/index.ts`.
6. `npm run build` completes without errors or edge-bundling warnings after these removals.

---

## REQ-02 — Single `DATABASE_URL` for all Postgres connections

**Story:** As an operator, I want the app to connect to Railway Postgres using a single environment variable so there is no ambiguity about which database is being used.

**Acceptance criteria:**

1. `db/index.ts` reads only `process.env.DATABASE_URL`. No fallback to `AIVEN_DATABASE_URL` or any other variable.
2. SSL is enabled automatically when `DATABASE_URL` contains `sslmode=require`; SSL is disabled for `*.railway.internal` private URLs (plain `false`).
3. The connection pool is a singleton attached to `globalThis` to survive HMR and container warm-starts, with `max: 10`, `idle_timeout: 60`, `max_lifetime: 1800`, `connect_timeout: 5`.
4. The app throws a clear startup error if `DATABASE_URL` is missing.
5. `drizzle.config.ts` reads only `process.env.DATABASE_URL`.

---

## REQ-03 — Next.js configured for always-on Node.js container

**Story:** As a developer, I want `next.config.ts` and `package.json` scripts to reflect always-on container deployment so that Railway can build and start the app correctly.

**Acceptance criteria:**

1. `package.json` `"start"` script is `"next start -H 0.0.0.0 -p ${PORT:-3000}"` (not `next build && next start`).
2. `package.json` `"build"` script runs only `next build` (seed is a separate step, not chained into build).
3. `package.json` adds a `"db:drizzle-migrate"` script: `"drizzle-kit migrate"`.
4. `next.config.ts` has no Netlify adapter, no edge-bundling workarounds, and no `@netlify/*` imports.
5. `next.config.ts` `images.remotePatterns` allows the Railway Object Storage public bucket domain (read from `process.env.S3_PUBLIC_URL` or a fixed Railway bucket hostname pattern).
6. `next.config.ts` CSP `img-src` and `connect-src` are updated to permit the Railway Object Storage domain in place of or in addition to `firebasestorage.googleapis.com`.
7. Static assets remain cacheable (Railway's CDN serves `/_next/static/*` from edge cache).

---

## REQ-04 — Idempotent Drizzle migrations for a fresh Railway Postgres instance

**Story:** As a developer, I want `npm run db:drizzle-migrate` to succeed cleanly on a brand-new Railway Postgres database so that first deploys never fail with `relation already exists`.

**Acceptance criteria:**

1. `drizzle-kit generate` produces a migration file that creates all tables with `IF NOT EXISTS` semantics (Drizzle's default for `generate` + `migrate`).
2. Running `npm run db:drizzle-migrate` twice against the same database is a no-op on the second run (idempotent via Drizzle's migration journal `__drizzle_migrations`).
3. No raw `CREATE TABLE` SQL without `IF NOT EXISTS` exists in any file under `drizzle/` or `netlify/database/migrations/`.
4. The `rate_limit` table is created by the same migration pipeline as all other tables — no separate bootstrap SQL that would cause the `42P07` duplicate error.
5. The migration run does not drop or truncate any table on startup.

---

## REQ-05 — Railway S3-compatible Object Storage helper

**Story:** As a developer, I want a single storage helper module so that any file upload in the app goes to Railway Object Storage rather than the local filesystem or Netlify Blobs.

**Acceptance criteria:**

1. `src/lib/storage.ts` is created and exports: `uploadObject(key, body, contentType)`, `getObjectUrl(key)`, and `deleteObject(key)`.
2. The `S3Client` from `@aws-sdk/client-s3` is configured from these environment variables: `S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`. `forcePathStyle: true` is set.
3. `getObjectUrl(key)` returns `${S3_PUBLIC_URL}/${S3_BUCKET}/${key}` when `S3_PUBLIC_URL` is set, otherwise constructs a URL from the endpoint + bucket + key.
4. `@aws-sdk/client-s3` is added to `dependencies` in `package.json`.
5. `@aws-sdk/s3-request-presigner` is added to `dependencies` and a `getSignedUploadUrl(key, expiresIn)` helper is exported from `src/lib/storage.ts`.
6. No server action or component writes to the local filesystem (`fs.writeFile`, `fs.createWriteStream`). Menu item image uploads and any receipt/media uploads use `uploadObject`.
7. The module throws a startup error if any of `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, or `S3_SECRET_ACCESS_KEY` is missing.

---

## REQ-06 — Health check endpoint

**Story:** As an operator, I want Railway to verify the app is live before routing traffic so that zero-downtime deploys do not send requests to a container that is still starting.

**Acceptance criteria:**

1. `src/app/api/health/route.ts` exists and responds to `GET /api/health`.
2. The response is `200 OK` with `Content-Type: application/json` and body `{ "status": "ok", "ts": "<ISO timestamp>" }`.
3. The handler performs a lightweight DB ping (e.g., `SELECT 1`) and returns `503` with `{ "status": "error", "reason": "db" }` if the ping fails.
4. The endpoint is exempt from the management auth guard in `src/proxy.ts` (already passes through because it does not start with `/management`).
5. The endpoint responds in under 2 seconds under normal conditions.

---

## REQ-07 — Environment variable documentation and Railway config

**Story:** As a developer, I want an `.env.example` and a `railway.toml` so that setting up a new Railway service is self-explanatory.

**Acceptance criteria:**

1. `.env.example` lists every required environment variable with a comment explaining what it is:
   - `DATABASE_URL` — Railway Postgres connection string (private `*.railway.internal` URL preferred).
   - `JWT_SECRET` — 64-hex-char secret for HS256 JWT signing.
   - `SECURE_COOKIE` — `true` in production, `false` in local dev.
   - `PORT` — container port (Railway injects this automatically; default `3000`).
   - `S3_ENDPOINT` — Railway Object Storage bucket endpoint URL.
   - `S3_REGION` — region string (e.g. `auto`).
   - `S3_BUCKET` — bucket name.
   - `S3_ACCESS_KEY_ID` — Railway Object Storage access key.
   - `S3_SECRET_ACCESS_KEY` — Railway Object Storage secret key.
   - `S3_PUBLIC_URL` — optional public CDN base URL for serving objects.
2. `.env.example` contains no real secrets.
3. `railway.toml` exists at the repo root with:
   - `[build] buildCommand = "npm ci && npm run build"`
   - `[deploy] startCommand = "npm run start"` and `healthcheckPath = "/api/health"`.
4. `railway.toml` does not set `restartPolicyType` to anything that would cause infinite restart loops.

---

## REQ-08 — `src/proxy.ts` contains no database queries or Node-only imports

**Story:** As a developer, I want the middleware to stay edge-compatible so that Next.js does not complain about bundling Node.js-only modules.

**Acceptance criteria:**

1. `src/proxy.ts` imports only `next/server`, `jose`, and standard Web APIs — no `db`, `postgres`, `pg`, or Node.js built-ins (`fs`, `net`, `crypto` from Node).
2. No database query is executed inside `src/proxy.ts`.
3. `npm run build` produces no warnings about Node.js modules being bundled for the edge runtime.

---

## REQ-09 — Verification checklist passes

**Story:** As a developer, I want a documented checklist that confirms the migration is complete and correct.

**Acceptance criteria (all must hold before the migration is considered done):**

1. `npm run build` succeeds with zero errors.
2. `npm run start` binds to `0.0.0.0:3000` (or `$PORT`) and `GET /api/health` returns `200`.
3. `npm run db:drizzle-migrate` completes cleanly against a fresh Postgres instance.
4. `grep -r "NETLIFY\|AIVEN\|@netlify" src/ db/ scripts/ package.json` returns no matches.
5. `grep -r "fs\.writeFile\|fs\.createWriteStream\|\.local-db\|writeJSON\|readJSON" src/app/actions` returns no matches that write to disk outside of `withDbTransaction`.
6. All existing Vitest unit tests pass (`npm run test`).
7. All existing Playwright integration tests pass (`npm run test:integration`).
