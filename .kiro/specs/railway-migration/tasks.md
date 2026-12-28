# Tasks — Railway Migration

Tasks are ordered by dependency. Each task maps to one or more requirements in `requirements.md`.

---

## T-01 — Remove Netlify and Aiven artifacts

**Requirement:** REQ-01

**What to do:**

1. Check whether `netlify.toml`, `netlify/`, or any `netlify/edge-functions/` / `netlify/functions/` directories exist. Delete them if present.
2. In `package.json`, remove any `@netlify/*` packages from both `dependencies` and `devDependencies`. Run `npm install` to update `package-lock.json`.
3. Search `src/`, `db/`, and `scripts/` for any import of `@netlify/*` and remove it.
4. Confirm `process.env.NETLIFY`, `process.env.NETLIFY_DATABASE_URL`, and `process.env.AIVEN_DATABASE_URL` are not referenced anywhere. (The current `db/index.ts` references `AIVEN_DATABASE_URL` — that is handled in T-02.)

**Files likely touched:** `package.json`, `package-lock.json`.

**Tests:** `npm run build` must succeed after this task.

---

## T-02 — Simplify `db/index.ts` to use only `DATABASE_URL`

**Requirement:** REQ-01, REQ-02

**What to do:**

Replace the existing connection logic in `db/index.ts`:

- Remove the `AIVEN_DATABASE_URL || DATABASE_URL` fallback.
- Remove the `AIVEN_CA_CERT` block entirely (the `if (!AIVEN_CA_CERT)` throw, the SSL `ca:` option, and all references to that variable).
- Keep the `globalThis` singleton pattern, the pool settings (`max: 10`, `idle_timeout: 60`, `max_lifetime: 1800`, `connect_timeout: 5`, `prepare: false`), and the `drizzle` export.
- Replace the SSL logic with:

```ts
const isPrivate = DATABASE_URL.includes('.railway.internal')
const ssl = isPrivate ? false : (DATABASE_URL.includes('sslmode=require') ? 'require' : false)
```

- Keep the startup throw if `DATABASE_URL` is missing.

**Files touched:** `db/index.ts`.

**Tests:** Existing unit tests for the db layer must pass. Confirm `npm run build` succeeds.

---

## T-03 — Update `package.json` scripts

**Requirement:** REQ-03

**What to do:**

1. Change `"start"` from `"next build && next start"` to `"next start -H 0.0.0.0 -p ${PORT:-3000}"`.
2. Change `"build"` from `"next build && npm run db:seed"` to `"next build"`.
3. Rename `"db:migrate"` to `"db:json-migrate"` (preserves the JSON → RDBMS migration script without breaking it).
4. Add `"db:drizzle-migrate": "drizzle-kit migrate"`.

**Files touched:** `package.json`.

**Tests:** `npm run build` succeeds. `npm run start` starts on the correct host/port.

---

## T-04 — Generate Drizzle migrations and verify idempotency

**Requirement:** REQ-04

**What to do:**

1. Run `npm run db:generate` (which calls `drizzle-kit generate --name rdbms_schema`). This writes `drizzle/0000_rdbms_schema.sql` from `db/schema.ts`.
2. Inspect the generated SQL: confirm every `CREATE TABLE` statement is wrapped by Drizzle's standard `IF NOT EXISTS` guard (Drizzle's `migrate` runner adds this automatically via its journal).
3. Run `npm run db:drizzle-migrate` against the local dev Postgres (`DATABASE_URL` from `.env`). Confirm it completes without errors.
4. Run it a second time and confirm it is a no-op (journal check).
5. Verify `rate_limit` is created as part of this single migration run, not by any separate bootstrap SQL.
6. Confirm no SQL file under `drizzle/` or anywhere else performs a bare `CREATE TABLE rate_limit` (without `IF NOT EXISTS`).

**Files touched:** `drizzle/` (generated files committed to repo), `package.json` (already updated in T-03).

**Tests:** `npm run db:drizzle-migrate` completes cleanly twice on a fresh database.

---

## T-05 — Update `next.config.ts` for Railway

**Requirement:** REQ-03

**What to do:**

1. Add `images.remotePatterns` to allow the Railway Object Storage hostname:

```ts
images: {
  remotePatterns: [
    {
      protocol: 'https',
      hostname: process.env.S3_PUBLIC_URL
        ? new URL(process.env.S3_PUBLIC_URL).hostname
        : '*.up.railway.app',
    },
    // Keep any existing patterns if present
  ],
},
```

2. In the CSP `img-src` directive, replace `https://firebasestorage.googleapis.com` with `https://*.up.railway.app` (or the actual Railway Object Storage domain if known at this point). If `S3_PUBLIC_URL` is a custom domain, add it too.
3. In the CSP `connect-src` directive, remove `https://*.neon.tech` and `wss://*.neon.tech` (no longer used). Keep `'self'` and YouTube entries.
4. Remove any Netlify adapter imports or `experimental.serverComponentsExternalPackages` entries that were only needed for Netlify.
5. No other changes to the existing headers block.

**Files touched:** `next.config.ts`.

**Tests:** `npm run build` succeeds with no warnings about image domains or CSP.

---

## T-06 — Install S3 SDK and create `src/lib/storage.ts`

**Requirement:** REQ-05

**What to do:**

1. Install packages:
   ```
   npm install @aws-sdk/client-s3 @aws-sdk/s3-request-presigner
   ```

2. Create `src/lib/storage.ts` with the following shape:

```ts
import { S3Client, PutObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'

// Validate required env vars at module load time
const { S3_ENDPOINT, S3_REGION, S3_BUCKET, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY, S3_PUBLIC_URL } = process.env
if (!S3_ENDPOINT || !S3_BUCKET || !S3_ACCESS_KEY_ID || !S3_SECRET_ACCESS_KEY) {
  throw new Error('[storage] S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY_ID, and S3_SECRET_ACCESS_KEY are required')
}

const s3 = new S3Client({
  endpoint: S3_ENDPOINT,
  region: S3_REGION ?? 'auto',
  credentials: { accessKeyId: S3_ACCESS_KEY_ID, secretAccessKey: S3_SECRET_ACCESS_KEY },
  forcePathStyle: true,
})

export async function uploadObject(key: string, body: Buffer | Uint8Array, contentType: string): Promise<void> { ... }
export async function deleteObject(key: string): Promise<void> { ... }
export function getObjectUrl(key: string): string { ... }
export async function getSignedUploadUrl(key: string, expiresIn = 300): Promise<string> { ... }
```

3. `getObjectUrl` returns `${S3_PUBLIC_URL}/${key}` when `S3_PUBLIC_URL` is set, otherwise `${S3_ENDPOINT}/${S3_BUCKET}/${key}`.

4. Add Vitest unit tests in `test/unit/lib/storage.test.ts` that mock `@aws-sdk/client-s3` via `vi.mock` and assert the correct commands are sent.

**Files touched:** `src/lib/storage.ts` (new), `test/unit/lib/storage.test.ts` (new), `package.json`, `package-lock.json`.

**Tests:** `npm run test` passes including the new storage unit tests.

---

## T-07 — Create health check endpoint

**Requirement:** REQ-06

**What to do:**

1. Create `src/app/api/health/route.ts`:

```ts
import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { sql } from 'drizzle-orm'

export async function GET() {
  try {
    await db.execute(sql`SELECT 1`)
    return NextResponse.json({ status: 'ok', ts: new Date().toISOString() })
  } catch {
    return NextResponse.json({ status: 'error', reason: 'db' }, { status: 503 })
  }
}
```

2. Confirm `src/proxy.ts` matcher regex does not intercept `/api/health` — the existing matcher `/((?!_next/static|_next/image|favicon\.ico|assets|images|main\.css).*)` will match `/api/health`, but the proxy only redirects routes that start with `/management`, so health check passes through unauthenticated.
3. Add a Vitest unit test in `test/unit/pages/health.test.ts` that mocks `@/lib/db` and asserts `200` on healthy DB and `503` on DB failure.

**Files touched:** `src/app/api/health/route.ts` (new), `test/unit/pages/health.test.ts` (new).

**Note:** This is the one permitted `/api` route — it is infrastructure, not application logic. See design.md §7.

**Tests:** `npm run test` passes. Manual check: `npm run start` then `curl http://localhost:3000/api/health` returns `{"status":"ok",...}`.

---

## T-08 — Create `.env.example` and `railway.toml`

**Requirement:** REQ-07

**What to do:**

1. Create `.env.example` at the repo root:

```
# ── Database ──────────────────────────────────────────────────────
# Railway Postgres connection string.
# Use the private internal URL (*.railway.internal) in production for lower latency and no SSL overhead.
DATABASE_URL=postgresql://postgres:password@monorail.proxy.rlwy.net:12345/railway

# ── Authentication ────────────────────────────────────────────────
# 64-hex-char secret used to sign HS256 JWTs. Generate with: openssl rand -hex 32
JWT_SECRET=

# ── Cookie security ───────────────────────────────────────────────
# Set to true in production (Railway), false in local dev.
SECURE_COOKIE=true

# ── Server port ───────────────────────────────────────────────────
# Railway injects PORT automatically. 3000 is the local dev default.
PORT=3000

# ── Railway Object Storage (S3-compatible) ────────────────────────
S3_ENDPOINT=https://<bucket-id>.us-east-1.cloudflarestorage.com
S3_REGION=auto
S3_BUCKET=sree-vaishnaves
S3_ACCESS_KEY_ID=
S3_SECRET_ACCESS_KEY=
# Optional: CDN/public base URL for serving stored objects (omit trailing slash)
S3_PUBLIC_URL=https://pub-<id>.r2.dev
```

2. Create `railway.toml` at the repo root:

```toml
[build]
buildCommand = "npm ci && npm run build"

[deploy]
startCommand        = "npm run start"
healthcheckPath     = "/api/health"
healthcheckTimeout  = 30
restartPolicyType   = "ON_FAILURE"
restartPolicyMaxRetries = 3
```

3. Confirm `.env.example` is **not** in `.gitignore`. Confirm `.env` and `.env.local` remain in `.gitignore`.

**Files touched:** `.env.example` (new), `railway.toml` (new).

**Tests:** No automated tests. Reviewer check: no real secrets in `.env.example`.

---

## T-09 — Final verification pass

**Requirement:** REQ-09

**What to do:**

Run every item in the verification checklist and record results:

1. `npm run build` — must succeed with zero errors.
2. `npm run start` — start the server locally; `curl http://localhost:3000/api/health` must return `200`.
3. `npm run db:drizzle-migrate` — against the local dev Postgres; must complete without errors.
4. Search for Netlify/Aiven remnants:
   ```powershell
   Select-String -Recurse -Path "src","db","scripts","package.json" -Pattern "NETLIFY|AIVEN|@netlify"
   ```
   Must return no matches.
5. `npm run test` — all unit tests must pass.
6. `npm run test:integration` — all Playwright tests must pass.
7. Review `drizzle/0000_rdbms_schema.sql` to confirm no bare `CREATE TABLE` without `IF NOT EXISTS`.

Document any failures and resolve before marking this spec done.

**Files touched:** None (read-only verification step).
