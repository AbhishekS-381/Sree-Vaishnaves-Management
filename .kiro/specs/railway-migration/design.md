# Design — Railway Migration

## Overview

This migration replaces Netlify (hosting + serverless functions) and Aiven (managed Postgres) with an all-Railway stack:

| Concern | Before | After |
|---------|--------|-------|
| Hosting | Netlify (serverless) | Railway — always-on Node.js container |
| Database | Aiven PostgreSQL | Railway Managed Postgres |
| File storage | None in use / local filesystem | Railway S3-compatible Object Storage |
| CDN | Netlify Edge | Railway global edge CDN |
| Networking | Public TLS everywhere | Private `*.railway.internal` for DB; public HTTPS for app |

No new product features are added. No existing schema changes. No routes or modules change.

---

## 1. Database connection (`db/index.ts`)

**Current state:** `db/index.ts` reads `AIVEN_DATABASE_URL || DATABASE_URL` and conditionally enables SSL with a PEM CA cert from `AIVEN_CA_CERT`.

**After migration:** Read only `DATABASE_URL`. SSL logic becomes a one-liner: enable `require` only when the URL explicitly contains `sslmode=require`; disable it for private `*.railway.internal` addresses (which are plain TCP inside Railway's VPC).

```ts
// Simplified SSL decision
const isPrivate = DATABASE_URL.includes('.railway.internal')
const ssl = isPrivate ? false : (DATABASE_URL.includes('sslmode=require') ? 'require' : false)
```

The `postgres` driver, pool sizing, and `globalThis` singleton pattern are **kept as-is** — they already match Railway's always-on model.

**Driver:** `postgres` (the `postgres` npm package, not `pg`). Already in `dependencies`. No change needed.

**Drizzle ORM:** Already using `drizzle-orm/postgres-js`. No change needed.

---

## 2. Drizzle migrations

**Current state:** No `drizzle/` migrations folder exists. `db:generate` and `db:push` scripts exist but `db:migrate` currently runs the custom JSON-store migration script, not Drizzle.

**After migration:**

1. Run `drizzle-kit generate --name rdbms_schema` to produce `drizzle/0000_rdbms_schema.sql` from the existing `db/schema.ts`. This covers every table including `json_store`, `rate_limit`, and all 27 domain tables.
2. Add `"db:drizzle-migrate": "drizzle-kit migrate"` to `package.json`.
3. Drizzle's `migrate` command checks `__drizzle_migrations` and skips already-applied files — idempotent by design. The `42P07` error from the previous Netlify attempt was caused by a hand-written SQL bootstrap that pre-created `rate_limit` before the migration ran. That bootstrap does not exist in this repo, so clean migration will work.
4. The existing `db:migrate` script (JSON-store migration) is renamed to `db:json-migrate` to avoid confusion; it is only needed once during the JSON → RDBMS transition and does not run on Railway.
5. Railway deploy sequence: `npm ci && npm run build` → then, as a one-off railway task on first deploy, `npm run db:drizzle-migrate && npm run db:seed`.

---

## 3. `next.config.ts` changes

Three targeted changes only; all existing security headers stay untouched.

**a. `images.remotePatterns`** — Add Railway Object Storage domain. Because the exact hostname is determined by the Railway bucket configuration, it is read from `S3_PUBLIC_URL` at config evaluation time. If not set, falls back to a permissive pattern for the `*.up.railway.app` domain:

```ts
images: {
  remotePatterns: [
    {
      protocol: 'https',
      hostname: process.env.S3_PUBLIC_URL
        ? new URL(process.env.S3_PUBLIC_URL).hostname
        : '*.up.railway.app',
    },
  ],
},
```

**b. CSP `img-src`** — Add the Railway Object Storage public URL hostname alongside (or replacing) `firebasestorage.googleapis.com`. The app does not currently use Firebase Storage; the entry is a leftover from an earlier iteration.

**c. Output** — No change needed. Railway runs `next start` against the standard `.next/` build output. `output: 'standalone'` is optional; leave it out unless image size becomes a problem.

---

## 4. `package.json` script changes

| Script | Before | After |
|--------|--------|-------|
| `build` | `next build && npm run db:seed` | `next build` |
| `start` | `next build && next start` | `next start -H 0.0.0.0 -p ${PORT:-3000}` |
| `db:migrate` | `npx tsx scripts/migrate-from-json-store.ts` | rename to `db:json-migrate` |
| `db:drizzle-migrate` | (new) | `drizzle-kit migrate` |

Seed (`db:seed`) is **not** chained into `build`. On Railway it runs once as a manual one-off command after the first migration. It is safe to run repeatedly (all upserts).

---

## 5. `src/lib/storage.ts` — new file

Railway Object Storage is S3-compatible (MinIO-based). `@aws-sdk/client-s3` is the standard client.

**Exports:**

```ts
uploadObject(key: string, body: Buffer | Uint8Array | ReadableStream, contentType: string): Promise<void>
deleteObject(key: string): Promise<void>
getObjectUrl(key: string): string            // synchronous; returns public URL
getSignedUploadUrl(key: string, expiresIn?: number): Promise<string>  // presigned PUT URL
```

**Client construction:**

```ts
const s3 = new S3Client({
  endpoint: process.env.S3_ENDPOINT,
  region:   process.env.S3_REGION ?? 'auto',
  credentials: {
    accessKeyId:     process.env.S3_ACCESS_KEY_ID!,
    secretAccessKey: process.env.S3_SECRET_ACCESS_KEY!,
  },
  forcePathStyle: true,  // required for MinIO-based endpoints
})
```

**`getObjectUrl`:** constructs `${S3_PUBLIC_URL}/${key}` when `S3_PUBLIC_URL` is set (Railway CDN URL), otherwise `${S3_ENDPOINT}/${S3_BUCKET}/${key}`.

**Usage in actions:** Menu item image uploads in `src/app/actions/menu.ts` will call `uploadObject` and store the returned key (not full URL) in `menuItems.imageUrl`. `getObjectUrl` is called at read time to construct the full URL. This decouples storage from domain changes.

**Testing:** `src/lib/storage.ts` is thin infrastructure glue. Unit tests mock `@aws-sdk/client-s3` using `vi.mock`. Integration tests verify real upload/download against a local MinIO instance (optional; can be skipped in CI by checking for `S3_ENDPOINT` env var).

---

## 6. `src/app/api/health/route.ts` — new file

A minimal `GET` handler:

```ts
import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { sql } from 'drizzle-orm'

export async function GET() {
  try {
    await db.execute(sql`SELECT 1`)
    return NextResponse.json({ status: 'ok', ts: new Date().toISOString() })
  } catch (e) {
    return NextResponse.json({ status: 'error', reason: 'db' }, { status: 503 })
  }
}
```

This is not behind the management auth guard because `src/proxy.ts` only intercepts `/management/*`. No auth cookie is required. Railway's health check hits this URL every 30 seconds by default.

---

## 7. `railway.toml`

```toml
[build]
buildCommand = "npm ci && npm run build"

[deploy]
startCommand  = "npm run start"
healthcheckPath = "/api/health"
healthcheckTimeout = 30
restartPolicyType = "ON_FAILURE"
restartPolicyMaxRetries = 3
```

`restartPolicyType = "ON_FAILURE"` avoids infinite restart loops on configuration errors (e.g., missing `DATABASE_URL`).

---

## 8. `.env.example`

Documents every variable the app reads. Contains no real values. Commits alongside the code so a new contributor (or Railway service) knows exactly what to set.

---

## 9. `src/proxy.ts` — no changes needed

The file already imports only `next/server` and `jose`. It has no database queries. It is already edge-compatible. No action required.

---

## 10. CSP and security header audit

The existing `next.config.ts` headers block is kept intact. The only modifications are targeted additions to `img-src` and `connect-src` to allow the Railway Object Storage domain. The `connect-src` entry for `*.neon.tech` is removed (no longer used).

---

## Decisions and trade-offs

| Decision | Rationale |
|----------|-----------|
| Keep `postgres` driver (not `pg`) | Already in use; Railway Postgres works with both; no migration risk. |
| `forcePathStyle: true` on S3Client | Railway Object Storage (MinIO-based) requires path-style URLs; virtual-hosted-style would fail. |
| Store object key in DB, not full URL | Decouples storage URL from bucket/CDN domain changes. Full URL computed at read time. |
| No `output: 'standalone'` for now | Standalone reduces image size but requires copying static assets manually in Dockerfile. Railway's default Node.js builder handles the full `.next/` output correctly without it. Add if container size becomes a problem. |
| Seed not in build command | Build should be idempotent and stateless. Seed touches the database; it belongs in the deploy/startup lifecycle, not the build step. |
| `db:migrate` renamed to `db:json-migrate` | Preserves the JSON-store migration script for the RDBMS migration spec without breaking it; avoids naming collision with the new Drizzle migrate command. |
| Health check at `/api/health` | The only `/api` route in a codebase that otherwise forbids API routes — justified because Railway requires an HTTP endpoint for health checks, and this is infrastructure, not application logic. It is explicitly listed as an exception in this spec. |
