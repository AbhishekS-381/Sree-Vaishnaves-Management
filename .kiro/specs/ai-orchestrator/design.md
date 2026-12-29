# Design Document — AI Orchestrator

## Overview

The AI Orchestrator is a standalone Node.js service deployed on Railway alongside the existing Management Portal and POS services. It owns all AI generation logic, all external channel integrations (GBP, Instagram, Facebook, WhatsApp), and all background jobs. The Management Portal gets a new `/management/ai-orchestrator` module that reads task state directly from the shared Postgres database and writes approval/rejection decisions back — no HTTP calls between services.

The northstar topology:

```
Railway Service A: Management Portal  (Next.js, existing repo)
Railway Service B: POS Service        (future, out of scope)
Railway Service C: AI Orchestrator    (new repo, this spec)
                        │
                        └── Shared Railway Postgres ──► all three services read/write
```

**Key design decisions:**

1. **No inter-service HTTP.** All coordination flows through Postgres. The orchestrator polls `ai_tasks` for `approved` tasks; the portal reads `ai_tasks` for the queue display. No REST API between them.
2. **Cross-service write safety via Postgres advisory locks.** The in-process mutex in `withTransaction` only guards within one process. Advisory locks guard across both services.
3. **Separate repository.** The AI Orchestrator is a new repo (`ai-orchestrator/`) deployed as its own Railway service. It shares the DB schema types via a copy of the relevant Drizzle table definitions (not a package — just copied types that stay in sync).
4. **Full human approval by default.** No task reaches a live channel without at least one approval action, until an admin explicitly enables an auto-approve rule.
5. **Gemini free tier only.** All generation uses `gemini-2.0-flash`, `gemini-1.5-pro`, and `imagen-3` — the free-tier models. Daily cap enforced at 1,400 calls with a 100-call buffer.
6. **Railway Object Storage for images.** Generated images are uploaded immediately after generation and referenced by URL in tasks. Never held in memory at publish time.

---

## Manual Setup Steps Required (Before Any Code Runs)

These are external dependencies that require manual action. They are listed here so they can be completed in parallel with the build.

### SETUP-01 — Google Cloud Project & GBP API Access

**Who:** You (the owner/developer)  
**When:** Start this on Day 1 — Google review takes a few days.

1. Go to [console.cloud.google.com](https://console.cloud.google.com) → Create a new project, e.g. `vaishnaves-ai-orchestrator`.
2. Enable the **Business Profile API** and **My Business Notifications API** in the API Library.
3. Go to **APIs & Services → Credentials → Create Credentials → OAuth 2.0 Client ID**. Set application type to "Web application". Add your Railway AI Orchestrator URL as an authorised redirect URI: `https://<your-orchestrator-domain>/auth/gbp/callback`.
4. Download the JSON credentials. You will need `client_id` and `client_secret` as environment variables: `GBP_CLIENT_ID`, `GBP_CLIENT_SECRET`.
5. Submit the GBP API access request form at [support.google.com/business/contact/api_default](https://support.google.com/business/contact/api_default) — select "Application for Basic API Access". Provide your Cloud project number. **This approval can take 2–5 business days.** Until approved, the GBP channel shows `disabled` in the health endpoint.
6. Once approved (quota changes from 0 to 300 QPM), complete the OAuth flow in the AI Orchestrator Settings UI to get a refresh token stored in `ai_channels.json`.

**GBP Pub/Sub Notifications (optional but recommended after API approval):**
7. In Google Cloud, create a Pub/Sub topic, e.g. `projects/vaishnaves-ai-orchestrator/topics/gbp-reviews`.
8. Grant `mybusiness-api-pubsub@system.gserviceaccount.com` the `Pub/Sub Publisher` role on that topic.
9. Create a Pub/Sub push subscription pointing to `https://<your-orchestrator-domain>/webhooks/gbp-notifications`.
10. Call the GBP Notifications API to register the topic for your account. After this, new reviews arrive via push rather than polling. **Action required before January 31, 2027:** verify Cloud Pub/Sub topic ownership per Google's security update notice.

### SETUP-02 — Gemini Developer API Key

**Who:** You  
**When:** Day 1, takes 5 minutes.

1. Go to [aistudio.google.com](https://aistudio.google.com) → Sign in with a Google account (**not** the Workspace account — use a personal Google account to access the free tier, as Workspace accounts may default to billing).
2. Click **Get API Key → Create API Key**.
3. Copy the key. Set it as `GEMINI_API_KEY` in the Railway AI Orchestrator service environment variables.
4. **Important:** This is a separate product from your Google Workspace Gemini Pro subscription. The Workspace plan cannot make programmatic API calls. This key is free up to 1,500 requests/day on Flash and Pro models.

### SETUP-03 — Meta Developer App (Instagram, Facebook, WhatsApp)

**Who:** You  
**When:** Day 1 setup, App Review takes 1–5 days.

1. Go to [developers.facebook.com](https://developers.facebook.com) → Create App → Type: **Business**.
2. Add products: **WhatsApp**, **Instagram Graph API**, **Pages API**.
3. Under App Settings → Basic: note your `App ID` and `App Secret`. Set `WHATSAPP_APP_SECRET` in Railway env vars.
4. Under WhatsApp → Configuration: set Webhook URL to `https://<your-orchestrator-domain>/webhooks/whatsapp`. Set a Verify Token (any random string you choose) and set it as `WHATSAPP_VERIFY_TOKEN` in Railway env vars. Subscribe to the `messages` field.
5. Under WhatsApp → API Setup: note your test phone number and generate a temporary access token. The permanent access token comes after App Review.
6. Submit App Review for permissions: `pages_manage_posts`, `pages_read_engagement`, `instagram_content_publish`, `instagram_basic`, `whatsapp_business_messaging`. This is **required for publishing to real accounts** (test mode works without it).
7. Once approved, generate a **System User** token from Meta Business Manager → System Users → Generate Token. This is a long-lived token (never expires). Set it as `META_ACCESS_TOKEN` in Railway env vars.
8. For Instagram: the connected Instagram account **must be a Business or Creator account** linked to your Facebook Page. Verify this in Meta Business Suite before connecting.

### SETUP-04 — Railway AI Orchestrator Service

**Who:** You  
**When:** When code is ready to deploy.

1. In Railway dashboard → New Project → Deploy from GitHub repo (the new `ai-orchestrator` repo).
2. Add a service → link to the **same** Railway Postgres database used by the Management Portal. Set `DATABASE_URL` to the same private internal URL (`*.railway.internal`).
3. Set all required environment variables (see Environment Variables section below).
4. Railway will assign a public domain. Use this domain for all webhook URLs and OAuth redirect URIs registered in steps above.

### SETUP-05 — Railway Object Storage Bucket

**Who:** You  
**When:** Before deploying the orchestrator.

1. In Railway dashboard → your project → Add Plugin → **Object Storage** (if not already present from the portal deployment).
2. The existing portal may already have an Object Storage instance. The orchestrator should use a **separate bucket prefix** (`ai-images/`) but can share the same Object Storage service.
3. Note the `RAILWAY_BUCKET_NAME`, `RAILWAY_ACCESS_KEY_ID`, `RAILWAY_SECRET_ACCESS_KEY`, and `RAILWAY_ENDPOINT_URL` values and set them as environment variables in the AI Orchestrator service.

---

## Architecture

### Service Structure

```
ai-orchestrator/                    ← new repository
├── src/
│   ├── index.ts                    ← entry point: starts Hono server + background jobs
│   ├── server.ts                   ← Hono app, route registration
│   ├── db/
│   │   ├── index.ts                ← postgres-js + drizzle singleton (copy from portal)
│   │   ├── schema.ts               ← shared tables (copy subset) + new AI tables
│   │   └── aiSchema.ts             ← ai_tasks, ai_channels, ai_auto_approve_rules tables
│   ├── lib/
│   │   ├── advisoryLock.ts         ← pg_advisory_lock helpers
│   │   ├── geminiClient.ts         ← Gemini API wrapper (text + image)
│   │   ├── objectStorage.ts        ← Railway S3-compatible upload/delete
│   │   ├── encryption.ts           ← AES-256-GCM for credential encryption
│   │   └── logger.ts               ← structured JSON stdout logger
│   ├── jobs/
│   │   ├── reviewPoller.ts         ← GBP review polling loop
│   │   ├── approvedTaskRunner.ts   ← polls for approved tasks → publishes (handles scheduled posts too)
│   │   ├── windowExpiryChecker.ts  ← marks WhatsApp tasks expired after 24h
│   │   └── imageCleanup.ts         ← deletes old images from Object Storage
│   ├── adapters/
│   │   ├── gbpAdapter.ts           ← GBP review reply + post publish
│   │   ├── instagramAdapter.ts     ← Instagram Graph API post
│   │   ├── facebookAdapter.ts      ← Facebook Graph API post
│   │   └── whatsappAdapter.ts      ← WhatsApp Cloud API send message
│   ├── webhooks/
│   │   ├── whatsapp.ts             ← GET verification + POST handler
│   │   └── gbpNotifications.ts     ← Pub/Sub push handler
│   └── routes/
│       ├── health.ts               ← GET /health
│       └── auth/
│           └── gbp.ts              ← GET /auth/gbp/callback (OAuth return)
├── package.json
├── tsconfig.json
└── railway.json                    ← Railway config (startCommand, healthcheckPath)
```

### Data Flow — Review Reply (Full Lifecycle)

```
GBP (new review)
      │
      ▼
reviewPoller.ts (every 15 min)  OR  gbpNotifications.ts (Pub/Sub push)
      │  calls GBP Reviews API, checks for unanswered reviews
      │  deduplicates against ai_tasks (reviewId check)
      ▼
geminiClient.ts
      │  builds prompt with Branch_Fact_Sheet + review text + star rating
      │  calls gemini-2.0-flash (4★–5★) or gemini-1.5-pro (1★–3★)
      ▼
ai_tasks row inserted (state: pending)
      │
      ├── Auto-approve rule enabled? ──YES──► state: approved ──► approvedTaskRunner.ts
      │                                                                    │
      └── NO                                                               │
            │                                                              │
            ▼                                                              │
  Management Portal (/management/ai-orchestrator)                         │
  operator sees task in Pending tab                                        │
  operator taps Approve                                                    │
  Portal writes state: approved to ai_tasks                               │
            │                                                              │
            └──────────────────────────────────────────────────────────────┘
                                                                           │
                                                                           ▼
                                                                  gbpAdapter.ts
                                                                  calls GBP Reviews API
                                                                  PATCH reply endpoint
                                                                           │
                                                                           ▼
                                                               ai_task.state = published
                                                               ai_task.publishedAt = now()
                                                               audit_logs entry written
```

---

## Database Schema — New Tables

These tables are added to the shared Railway Postgres database via Drizzle migration. They must be migrated from **either** the Management Portal or the AI Orchestrator repo (choose one — the AI Orchestrator repo owns these migrations).

### `ai_tasks` table

```typescript
// ai-orchestrator/src/db/aiSchema.ts

export const aiTasks = pgTable('ai_tasks', {
  pk:              bigserial('pk', { mode: 'number' }).primaryKey(),
  id:              uuid('id').notNull().unique().defaultRandom(),
  branchId:        uuid('branch_id').notNull(),
  channel:         varchar('channel', { length: 30 }).notNull(),
  // 'gbp_review' | 'gbp_post' | 'instagram' | 'facebook' | 'whatsapp'

  contentCategory: varchar('content_category', { length: 40 }).notNull(),
  // 'positive_review_reply' | 'negative_review_reply' | 'social_image_post' | 'whatsapp_service_reply'

  state:           varchar('state', { length: 25 }).notNull().default('pending'),
  // 'pending' | 'approved' | 'rejected' | 'published' | 'failed'
  // | 'generation_failed' | 'rate_limited' | 'blocked' | 'expired' | 'cancelled'

  // Source context (what triggered this task)
  sourceType:      varchar('source_type', { length: 30 }),
  // 'gbp_review' | 'whatsapp_message' | 'manual_compose'
  sourceId:        varchar('source_id', { length: 255 }),
  // reviewId, wamid, or null for manual
  sourceText:      text('source_text'),
  // review text, inbound WhatsApp message, or compose prompt

  // Generated content
  generatedText:   text('generated_text'),
  generatedImageUrl: varchar('generated_image_url', { length: 1000 }),
  imageStoragePath:  varchar('image_storage_path', { length: 500 }),
  // Object Storage path for cleanup

  // Gemini audit
  geminiPrompt:    text('gemini_prompt'),
  geminiResponse:  text('gemini_response'),
  geminiModel:     varchar('gemini_model', { length: 50 }),

  // Human edit tracking
  humanEdited:     boolean('human_edited').notNull().default(false),
  editedText:      text('edited_text'),
  // If humanEdited=true, this is what gets published, not generatedText

  // Scheduling (for posts)
  scheduledAt:     timestamp('scheduled_at', { withTimezone: true, mode: 'date' }),

  // Approval/rejection
  approvedBy:      varchar('approved_by', { length: 255 }),
  approvedAt:      timestamp('approved_at', { withTimezone: true, mode: 'date' }),
  rejectedBy:      varchar('rejected_by', { length: 255 }),
  rejectedAt:      timestamp('rejected_at', { withTimezone: true, mode: 'date' }),
  rejectionReason: varchar('rejection_reason', { length: 500 }),
  autoApproved:    boolean('auto_approved').notNull().default(false),

  // Publish outcome
  publishedAt:     timestamp('published_at', { withTimezone: true, mode: 'date' }),
  publishResult:   text('publish_result'),
  // JSON string: { url, postId, etc } on success; error message on failure
  externalUrl:     varchar('external_url', { length: 1000 }),
  // Direct link to the published content (review reply URL, post URL)

  // WhatsApp-specific
  whatsappWindowExpiresAt: timestamp('whatsapp_window_expires_at', { withTimezone: true, mode: 'date' }),
  senderPhoneLastFour:     varchar('sender_phone_last_four', { length: 4 }),
  // Display only — masked for UI
  senderContact:           text('sender_contact'),
  // Encrypted: JSON { phone?: string, bsuid?: string }
  // phone: E.164 format e.g. "916282211774" (present when user has no username)
  // bsuid: Business-Scoped User ID e.g. "IN.13491208655302741918" (present from June 2026 onward)
  // Always store both when available. Send prefers bsuid if phone is null.

  // Linked tasks (for multi-platform posts)
  linkedTaskId:    uuid('linked_task_id'),

  // Retry tracking
  retryCount:      integer('retry_count').notNull().default(0),
  lastError:       text('last_error'),

  createdAt:       timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
  updatedAt:       timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull(),
}, (table) => [
  index('ai_tasks_state_idx').on(table.state),
  index('ai_tasks_channel_idx').on(table.channel),
  index('ai_tasks_branch_idx').on(table.branchId),
  index('ai_tasks_created_idx').on(table.createdAt),
  index('ai_tasks_source_id_idx').on(table.sourceId),
  // Fast lookup for deduplication
  uniqueIndex('ai_tasks_source_uniq')
    .on(table.channel, table.sourceId)
    .where(sql`source_id IS NOT NULL`),
]);
```

### `ai_channels` table

```typescript
export const aiChannels = pgTable('ai_channels', {
  pk:                  bigserial('pk', { mode: 'number' }).primaryKey(),
  id:                  uuid('id').notNull().unique().defaultRandom(),
  branchId:            uuid('branch_id').notNull(),
  channel:             varchar('channel', { length: 30 }).notNull(),
  status:              varchar('status', { length: 20 }).notNull().default('disconnected'),
  // 'connected' | 'disconnected' | 'error' | 'pending_approval'

  // Encrypted credentials blob (AES-256-GCM, base64)
  encryptedCredentials: text('encrypted_credentials'),

  tokenExpiresAt:      timestamp('token_expires_at', { withTimezone: true, mode: 'date' }),
  lastValidatedAt:     timestamp('last_validated_at', { withTimezone: true, mode: 'date' }),
  lastPublishedAt:     timestamp('last_published_at', { withTimezone: true, mode: 'date' }),
  lastError:           text('last_error'),
  createdAt:           timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
  updatedAt:           timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull(),
}, (table) => [
  uniqueIndex('ai_channels_branch_channel_uniq').on(table.branchId, table.channel),
]);
```

### `ai_auto_approve_rules` table

```typescript
export const aiAutoApproveRules = pgTable('ai_auto_approve_rules', {
  pk:              bigserial('pk', { mode: 'number' }).primaryKey(),
  id:              uuid('id').notNull().unique().defaultRandom(),
  branchId:        uuid('branch_id').notNull(),
  channel:         varchar('channel', { length: 30 }).notNull(),
  contentCategory: varchar('content_category', { length: 40 }).notNull(),
  enabled:         boolean('enabled').notNull().default(false),
  enabledBy:       varchar('enabled_by', { length: 255 }),
  enabledAt:       timestamp('enabled_at', { withTimezone: true, mode: 'date' }),
  updatedAt:       timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull(),
}, (table) => [
  uniqueIndex('ai_auto_approve_branch_channel_cat_uniq')
    .on(table.branchId, table.channel, table.contentCategory),
]);
```

### `ai_branch_facts` table

```typescript
// One row per branch — replaces the json_store approach for structured data
export const aiBranchFacts = pgTable('ai_branch_facts', {
  pk:                   bigserial('pk', { mode: 'number' }).primaryKey(),
  id:                   uuid('id').notNull().unique().defaultRandom(),
  branchId:             uuid('branch_id').notNull().unique(),
  openingHours:         varchar('opening_hours', { length: 30 }),
  // Format: "HH:MM–HH:MM" IST e.g. "06:30–22:00"
  address:              varchar('address', { length: 300 }),
  phone:                varchar('phone', { length: 20 }),
  whatsappNumber:       varchar('whatsapp_number', { length: 20 }),
  menuHighlights:       text('menu_highlights'),
  // Comma-separated: "idli, vada, masala dosa, ghee roast, banana-leaf meals"
  acSurchargePercent:   integer('ac_surcharge_percent'),
  parkingCapacity:      integer('parking_capacity'),
  eventHallAvailable:   boolean('event_hall_available').notNull().default(false),
  notes:                varchar('notes', { length: 500 }),
  updatedAt:            timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull(),
});
```

### `ai_usage_log` table

```typescript
// Tracks daily Gemini API call counts for free-tier enforcement
export const aiUsageLog = pgTable('ai_usage_log', {
  pk:        bigserial('pk', { mode: 'number' }).primaryKey(),
  date:      varchar('date', { length: 10 }).notNull().unique(),
  // IST date "YYYY-MM-DD"
  callCount: integer('call_count').notNull().default(0),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull(),
});
```

---

## Cross-Service Write Safety — Advisory Locks

The in-process `withTransaction` mutex in the portal prevents concurrent writes **within** a single process. When both the Management Portal and the AI Orchestrator write to the same tables, only Postgres advisory locks provide cross-process safety.

### Implementation — `src/lib/advisoryLock.ts`

> **Critical — PgBouncer compatibility:** Railway's PgBouncer uses transaction-mode pooling by default. Session-level `pg_advisory_lock` holds the lock for the lifetime of a connection session. In transaction pooling, connections are returned to the pool after each transaction commit, so `pg_advisory_unlock` may execute on a *different* backend connection than `pg_advisory_lock` — silently failing to release and causing a permanent deadlock. The implementation **must** use `pg_advisory_xact_lock` (transaction-scoped), which auto-releases on transaction commit or rollback and is fully safe with PgBouncer transaction pooling.

```typescript
// ai-orchestrator/src/lib/advisoryLock.ts
import { db } from '../db/index'
import { sql } from 'drizzle-orm'

// Deterministic integer keys per table — must match between services
export const LOCK_KEYS = {
  AI_TASKS:              7001,
  AI_CHANNELS:           7002,
  AI_AUTO_APPROVE_RULES: 7003,
  AI_USAGE_LOG:          7004,
} as const

/**
 * Acquires a transaction-scoped advisory lock (pg_advisory_xact_lock).
 * Safe with PgBouncer transaction-mode pooling — lock is released automatically
 * on transaction commit or rollback, no explicit unlock needed or possible.
 * The fn() callback runs inside a Drizzle transaction so the lock lifetime
 * matches the transaction lifetime exactly.
 */
export async function withAdvisoryLock<T>(
  key: number,
  fn: (tx: typeof db) => Promise<T>
): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${key})`)
    return fn(tx)
  })
}
```

**Key change from session-level lock:** The callback now receives the transaction `tx` and all reads/writes inside `fn` must use `tx`, not the top-level `db`, so they execute within the same transaction that holds the lock.

**Usage pattern** — every write to `ai_tasks` goes through this:

```typescript
// Example: creating a new AI task
const task = await withAdvisoryLock(LOCK_KEYS.AI_TASKS, async () => {
  // Check for duplicate (deduplication)
  const existing = await db.select().from(aiTasks)
    .where(and(eq(aiTasks.channel, 'gbp_review'), eq(aiTasks.sourceId, reviewId)))
    .limit(1)
  if (existing.length > 0) return null

  // Insert
  const [created] = await db.insert(aiTasks).values({ ... }).returning()
  return created
})
```

**The same `LOCK_KEYS` constants must be copied into the Management Portal** (in `src/app/actions/ai_tasks.ts`) so both services use identical lock keys. Any portal Server Action that writes to AI tables uses the same `withAdvisoryLock` wrapper.

---

## Postgres Advisory Lock in the Management Portal

The Management Portal needs to import and use the same advisory lock pattern when it writes approval/rejection decisions. This means:

**Code to add to the Management Portal repo:**

```typescript
// src/lib/advisoryLock.ts  (add to existing portal)
import { db } from './db'
import { sql } from 'drizzle-orm'

export const AI_LOCK_KEYS = {
  AI_TASKS:              7001,
  AI_CHANNELS:           7002,
  AI_AUTO_APPROVE_RULES: 7003,
  AI_USAGE_LOG:          7004,
} as const

/**
 * Transaction-scoped advisory lock — safe with PgBouncer transaction pooling.
 * Lock is held for the duration of the Drizzle transaction and released automatically on commit/rollback.
 */
export async function withAdvisoryLock<T>(
  key: number,
  fn: (tx: typeof db) => Promise<T>
): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${key})`)
    return fn(tx)
  })
}
```

---

## Gemini Client

### `src/lib/geminiClient.ts`

```typescript
import { GoogleGenerativeAI } from '@google/generative-ai'
import { db } from '../db/index'
import { aiUsageLog } from '../db/aiSchema'
import { withAdvisoryLock, LOCK_KEYS } from './advisoryLock'
import { logger } from './logger'
import { eq } from 'drizzle-orm'

const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY!)

const DAILY_CAP = 1400
const RETRY_DELAYS = [2000, 4000, 8000] // ms

export type GeminiModel = 'gemini-2.0-flash' | 'gemini-1.5-pro'

export async function generateText(
  model: GeminiModel,
  prompt: string
): Promise<{ text: string; rawResponse: string }> {
  // 1. Check AND increment daily cap atomically inside the advisory lock
  // The read must happen INSIDE the lock to prevent TOCTOU race where two
  // concurrent callers both read count=1399, both pass the check, and both increment.
  let capExceeded = false
  await withAdvisoryLock(LOCK_KEYS.AI_USAGE_LOG, async (tx) => {
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
    const usageRow = await tx.select().from(aiUsageLog).where(eq(aiUsageLog.date, today)).limit(1)
    const currentCount = usageRow[0]?.callCount ?? 0
    if (currentCount >= DAILY_CAP) {
      capExceeded = true
      return
    }
    if (usageRow.length === 0) {
      await tx.insert(aiUsageLog).values({ date: today, callCount: 1, updatedAt: new Date() })
    } else {
      await tx.update(aiUsageLog)
        .set({ callCount: currentCount + 1, updatedAt: new Date() })
        .where(eq(aiUsageLog.date, today))
    }
  })

  if (capExceeded) {
    throw new Error('RATE_LIMITED: Daily Gemini API cap reached')
  }

  // 2. Call Gemini with retry
  let lastError: Error | null = null
  for (let attempt = 0; attempt <= RETRY_DELAYS.length; attempt++) {
    try {
      const geminiModel = genAI.getGenerativeModel({ model })
      const result = await geminiModel.generateContent(prompt)
      const text = result.response.text()
      const rawResponse = JSON.stringify(result.response)
      return { text, rawResponse }
    } catch (err) {
      lastError = err as Error
      logger.warn({ model, attempt, error: (err as Error).message }, 'Gemini call failed, retrying')
      if (attempt < RETRY_DELAYS.length) {
        await new Promise(r => setTimeout(r, RETRY_DELAYS[attempt]))
      }
    }
  }
  throw lastError ?? new Error('Gemini call failed after retries')
}

export async function generateImage(prompt: string): Promise<Buffer> {
  // Imagen 3 on the Gemini Developer API free tier uses the ImageGenerationModel
  // accessed via the @google/generative-ai SDK. The correct model ID is
  // 'imagen-3.0-generate-001'. The response comes back as inline base64 data.
  // NOTE: Imagen 3 returns PNG. The caller MUST convert to JPEG before uploading
  // to Object Storage, as Instagram's Graph API accepts JPEG only.
  // Use the 'sharp' library for the conversion: sharp(buffer).jpeg({ quality: 90 }).toBuffer()
  const model = genAI.getGenerativeModel({ model: 'imagen-3.0-generate-001' })
  const result = await (model as any).generateImages({
    prompt,
    numberOfImages: 1,
    aspectRatio: '1:1', // Square for Instagram feed
  })
  const base64Data = result.generatedImages?.[0]?.image?.imageBytes
  if (!base64Data) throw new Error('No image returned from Imagen 3')
  return Buffer.from(base64Data, 'base64')
  // ↑ This is PNG. Caller converts to JPEG before S3 upload.
}
```

### Prompt Templates

Each content type has a dedicated prompt builder. These live in `src/lib/prompts.ts`:

```typescript
// src/lib/prompts.ts

import type { AiBranchFacts } from '../db/aiSchema'

export function buildReviewReplyPrompt(
  facts: AiBranchFacts,
  reviewText: string,
  rating: number
): string {
  return `
You are the manager of ${facts.address?.split(',')[0] ?? 'Hotel Vaishnavi Classic'}, 
a pure vegetarian South Indian restaurant in Kannur, Kerala.

Branch facts:
- Opening hours: ${facts.openingHours} (IST)
- Address: ${facts.address}
- WhatsApp: ${facts.whatsappNumber}
- Highlights: ${facts.menuHighlights}
- Free parking for ${facts.parkingCapacity}+ cars
- AC dining available${facts.acSurchargePercent ? ` (+${facts.acSurchargePercent}% AC surcharge)` : ''}
${facts.eventHallAvailable ? '- Upstairs event hall available for small gatherings' : ''}
${facts.notes ? `- Note: ${facts.notes}` : ''}

A customer left a ${rating}-star review:
"${reviewText}"

Write a reply that:
1. Acknowledges ONE specific detail from the review text (quote or paraphrase it)
2. Is warm, polite, and non-defensive — never argue with the customer
3. For 1-3 star reviews: genuinely apologise and mention one concrete improvement being made
4. For 4-5 star reviews: thank them and invite them back
5. Mentions our WhatsApp number (${facts.whatsappNumber}) as a contact option
6. Does NOT mention competitor names
7. Does NOT mention pricing unless it is exactly as stated above
8. Is under 200 words
9. Does NOT use the reviewer's name more than once
10. Signs off as "Management, ${facts.address?.split(',')[0] ?? 'Hotel Vaishnavi Classic'}"

Reply only with the review response text. No preamble.
`.trim()
}

export function buildWhatsAppReplyPrompt(
  facts: AiBranchFacts,
  customerMessage: string
): string {
  return `
You are a friendly customer service assistant for ${facts.address?.split(',')[0] ?? 'Hotel Vaishnavi Classic'}, 
a pure vegetarian South Indian restaurant on ${facts.address}, Kannur, Kerala.

Branch facts:
- Opening hours: ${facts.openingHours} (IST)  
- Phone: ${facts.phone}
- WhatsApp: ${facts.whatsappNumber}
- Menu: ${facts.menuHighlights}
- AC dining: available${facts.acSurchargePercent ? ` (+${facts.acSurchargePercent}%)` : ''}, Non-AC also available
- Free parking for ${facts.parkingCapacity}+ cars
${facts.eventHallAvailable ? '- Upstairs hall available for small gatherings and events' : ''}
- Takeaway/parcel orders: available
${facts.notes ? `- ${facts.notes}` : ''}

A customer sent this WhatsApp message:
"${customerMessage}"

Write a helpful, friendly reply in the same language the customer used (Malayalam if they wrote Malayalam, English if English).
- Answer their specific question using only the facts above
- If the question cannot be answered from the facts (e.g. real-time table availability), say you will check and ask them to call ${facts.phone}
- Keep it under 100 words
- Do not mention any other restaurant or competitor
- Do not make promises not supported by the facts above

Reply only with the WhatsApp message text. No preamble.
`.trim()
}

export function buildSocialPostImagePrompt(
  facts: AiBranchFacts,
  caption: string
): string {
  return `
Food photography style image for a South Indian vegetarian restaurant Instagram post.
Restaurant: ${facts.address?.split(',')[0] ?? 'Hotel Vaishnavi Classic'}, Kannur, Kerala.
Post caption theme: ${caption}
Style: bright, warm, appetising. Top-down or 45-degree angle. 
Show authentic South Indian dishes — banana leaf meals, dosas, idli, filter coffee.
No text or logos in the image. High quality, natural lighting.
`.trim()
}
```

---

## Background Jobs

All jobs are started once in `src/index.ts` after the server starts. They use `setInterval` for simplicity — no external scheduler needed.

### `src/jobs/reviewPoller.ts`

```typescript
import { db } from '../db/index'
import { aiChannels, aiTasks, aiBranchFacts } from '../db/aiSchema'
import { gbpAdapter } from '../adapters/gbpAdapter'
import { generateText } from '../lib/geminiClient'
import { buildReviewReplyPrompt } from '../lib/prompts'
import { withAdvisoryLock, LOCK_KEYS } from '../lib/advisoryLock'
import { logger } from '../lib/logger'
import { eq, and } from 'drizzle-orm'

const POLL_INTERVAL_MS = 15 * 60 * 1000 // 15 minutes, configurable via env

export function startReviewPoller() {
  const run = async () => {
    // 1. Get all connected GBP channels
    const channels = await db.select().from(aiChannels)
      .where(and(eq(aiChannels.channel, 'gbp_review'), eq(aiChannels.status, 'connected')))

    for (const channel of channels) {
      try {
        // 2. Fetch unanswered reviews from GBP API
        const reviews = await gbpAdapter.fetchUnansweredReviews(channel)

        for (const review of reviews) {
          // 3. Skip if task already exists (deduplication)
          const existing = await db.select().from(aiTasks)
            .where(and(eq(aiTasks.channel, 'gbp_review'), eq(aiTasks.sourceId, review.reviewId)))
            .limit(1)
          if (existing.length > 0) continue

          // 4. Load branch facts
          const facts = await db.select().from(aiBranchFacts)
            .where(eq(aiBranchFacts.branchId, channel.branchId)).limit(1)
          if (facts.length === 0) {
            // Create blocked task
            await createTask(channel.branchId, review, null, 'blocked')
            continue
          }

          // 5. Generate reply
          const model = review.rating >= 4 ? 'gemini-2.0-flash' : 'gemini-1.5-pro'
          const prompt = buildReviewReplyPrompt(facts[0], review.comment, review.rating)
          let generatedText: string, geminiResponse: string
          try {
            const result = await generateText(model, prompt)
            generatedText = result.text
            geminiResponse = result.rawResponse
          } catch (err) {
            const state = (err as Error).message.startsWith('RATE_LIMITED') ? 'rate_limited' : 'generation_failed'
            await createTask(channel.branchId, review, null, state, { error: (err as Error).message, prompt })
            continue
          }

          // 6. Check auto-approve rule
          const category = review.rating >= 4 ? 'positive_review_reply' : 'negative_review_reply'
          const autoApproveRule = await getAutoApproveRule(channel.branchId, 'gbp_review', category)
          const state = autoApproveRule?.enabled ? 'approved' : 'pending'

          // 7. Insert task (advisory locked)
          await withAdvisoryLock(LOCK_KEYS.AI_TASKS, async () => {
            await db.insert(aiTasks).values({
              id: crypto.randomUUID(),
              branchId: channel.branchId,
              channel: 'gbp_review',
              contentCategory: category,
              state,
              sourceType: 'gbp_review',
              sourceId: review.reviewId,
              sourceText: review.comment,
              generatedText,
              geminiPrompt: prompt,
              geminiResponse,
              geminiModel: model,
              autoApproved: autoApproveRule?.enabled ?? false,
              createdAt: new Date(),
              updatedAt: new Date(),
            })
          })

          logger.info({ reviewId: review.reviewId, state, model }, 'Review task created')
        }
      } catch (err) {
        logger.error({ branchId: channel.branchId, error: (err as Error).message }, 'Review poller error')
      }
    }
  }

  run() // Run immediately on start
  setInterval(run, parseInt(process.env.REVIEW_POLL_INTERVAL_MS ?? String(POLL_INTERVAL_MS)))
}
```

### `src/jobs/approvedTaskRunner.ts`

Polls for tasks in `approved` state every 30 seconds and dispatches to the correct publish adapter:

```typescript
export function startApprovedTaskRunner() {
  const run = async () => {
    const tasks = await db.select().from(aiTasks)
      .where(eq(aiTasks.state, 'approved'))

    for (const task of tasks) {
      // Skip scheduled posts that aren't due yet
      if (task.scheduledAt && task.scheduledAt > new Date()) continue

      // Skip WhatsApp tasks whose 24-hour window has closed
      if (task.channel === 'whatsapp' && task.whatsappWindowExpiresAt) {
        if (task.whatsappWindowExpiresAt < new Date()) {
          await updateTaskState(task.id, 'expired')
          continue
        }
      }

      await publishTask(task)
    }
  }

  setInterval(run, 30_000)
}

async function publishTask(task: AiTask) {
  const contentToPublish = task.humanEdited && task.editedText
    ? task.editedText
    : task.generatedText

  try {
    let result: { url?: string; postId?: string }
    switch (task.channel) {
      case 'gbp_review':  result = await gbpAdapter.postReply(task, contentToPublish!); break
      case 'gbp_post':    result = await gbpAdapter.publishPost(task, contentToPublish!); break
      case 'instagram':   result = await instagramAdapter.publish(task, contentToPublish!); break
      case 'facebook':    result = await facebookAdapter.publish(task, contentToPublish!); break
      case 'whatsapp':    result = await whatsappAdapter.send(task, contentToPublish!); break
      default: throw new Error(`Unknown channel: ${task.channel}`)
    }

    await withAdvisoryLock(LOCK_KEYS.AI_TASKS, async () => {
      await db.update(aiTasks).set({
        state: 'published',
        publishedAt: new Date(),
        publishResult: JSON.stringify(result),
        externalUrl: result.url ?? null,
        updatedAt: new Date(),
      }).where(eq(aiTasks.id, task.id))
    })

    await writeAuditEntry(task, 'approved', 'published', 'system')
  } catch (err) {
    const retryCount = (task.retryCount ?? 0) + 1
    const nextState = retryCount >= 3 ? 'failed' : 'approved' // keep approved to retry

    await withAdvisoryLock(LOCK_KEYS.AI_TASKS, async () => {
      await db.update(aiTasks).set({
        state: nextState,
        retryCount,
        lastError: (err as Error).message,
        updatedAt: new Date(),
      }).where(eq(aiTasks.id, task.id))
    })

    logger.error({ taskId: task.id, channel: task.channel, retryCount, error: (err as Error).message }, 'Publish failed')
  }
}
```

### Other Jobs (summary)

| Job file | Interval | What it does |
|---|---|---|
| `windowExpiryChecker.ts` | 5 min | Finds `pending` or `approved` WhatsApp tasks where `whatsappWindowExpiresAt < now()` → marks `expired` |
| `imageCleanup.ts` | Daily at 02:00 IST | Finds `rejected`/`failed` tasks older than 7 days with `imageStoragePath` → deletes from Object Storage. Finds `published` tasks older than 90 days → same |

> **Note:** `postScheduler.ts` is not a separate file. Scheduled post publishing is handled by `approvedTaskRunner.ts` — it already skips tasks where `scheduledAt > now()`. No second scheduler job is needed.

---

## Webhook Handlers

### `src/webhooks/whatsapp.ts`

```typescript
import { Hono } from 'hono'
import { createHmac } from 'crypto'

const whatsappRouter = new Hono()

// GET — Meta's one-time challenge-response verification
whatsappRouter.get('/', (c) => {
  const mode      = c.req.query('hub.mode')
  const token     = c.req.query('hub.verify_token')
  const challenge = c.req.query('hub.challenge')

  if (mode === 'subscribe' && token === process.env.WHATSAPP_VERIFY_TOKEN) {
    return c.text(challenge ?? '', 200)
  }
  return c.text('Forbidden', 403)
})

// POST — Inbound messages
whatsappRouter.post('/', async (c) => {
  // 1. Validate X-Hub-Signature-256
  const signature = c.req.header('x-hub-signature-256') ?? ''
  const body = await c.req.text()
  const expected = 'sha256=' + createHmac('sha256', process.env.WHATSAPP_APP_SECRET!)
    .update(body).digest('hex')
  if (signature !== expected) {
    return c.text('Forbidden', 403)
  }

  // 2. Parse payload
  const payload = JSON.parse(body)
  const entry = payload.entry?.[0]?.changes?.[0]?.value
  const messages = entry?.messages ?? []

  for (const message of messages) {
    if (message.type !== 'text') continue // Only handle text messages for now

    const wamid = message.id
    const senderPhone = message.from ?? null   // null when user has adopted a username
    const senderBsuid = message.bsuid ?? null  // present from June 2026 onward
    const messageText = message.text?.body ?? ''
    const receivedAt = new Date(parseInt(message.timestamp) * 1000)

    if (!senderPhone && !senderBsuid) {
      logger.warn({ wamid }, 'WhatsApp message has neither phone nor bsuid — skipping')
      continue
    }

    // 3. Deduplicate by wamid
    const existing = await db.select().from(aiTasks)
      .where(and(eq(aiTasks.channel, 'whatsapp'), eq(aiTasks.sourceId, wamid))).limit(1)
    if (existing.length > 0) {
      return c.json({ status: 'ok' }) // Already processed
    }

    // 4. Determine branch from WhatsApp business phone number
    const branchId = await resolveBranchFromPhone(entry.metadata?.phone_number_id)
    if (!branchId) {
      logger.warn({ wamid }, 'Could not resolve branch for WhatsApp message')
      return c.json({ status: 'ok' })
    }

    // 5. Load branch facts
    const facts = await db.select().from(aiBranchFacts)
      .where(eq(aiBranchFacts.branchId, branchId)).limit(1)

    // 6. Generate reply
    const windowExpiresAt = new Date(receivedAt.getTime() + 24 * 60 * 60 * 1000)
    let generatedText = '', geminiResponse = ''
    let taskState = 'pending'

    if (facts.length === 0) {
      taskState = 'blocked'
    } else {
      try {
        const prompt = buildWhatsAppReplyPrompt(facts[0], messageText)
        const result = await generateText('gemini-2.0-flash', prompt)
        generatedText = result.text
        geminiResponse = result.rawResponse
      } catch (err) {
        taskState = (err as Error).message.startsWith('RATE_LIMITED') ? 'rate_limited' : 'generation_failed'
      }
    }

    // 7. Check auto-approve
    const autoApproveRule = await getAutoApproveRule(branchId, 'whatsapp', 'whatsapp_service_reply')
    if (autoApproveRule?.enabled && taskState === 'pending') taskState = 'approved'

    // 8. Insert task
    await withAdvisoryLock(LOCK_KEYS.AI_TASKS, async () => {
      await db.insert(aiTasks).values({
        id: crypto.randomUUID(),
        branchId,
        channel: 'whatsapp',
        contentCategory: 'whatsapp_service_reply',
        state: taskState,
        sourceType: 'whatsapp_message',
        sourceId: wamid,
        sourceText: messageText,
        generatedText,
        geminiResponse,
        geminiModel: 'gemini-2.0-flash',
        autoApproved: autoApproveRule?.enabled ?? false,
        whatsappWindowExpiresAt: windowExpiresAt,
        senderPhoneLastFour: senderPhone ? senderPhone.slice(-4) : senderBsuid?.slice(-4) ?? null,
        senderContact: encryptCredentials({ phone: senderPhone, bsuid: senderBsuid }),
        // ^ Encrypted contact blob — used by whatsappAdapter.send() to address the reply
        createdAt: new Date(),
        updatedAt: new Date(),
      })
    })
  }

  return c.json({ status: 'ok' })
})

export { whatsappRouter }
```

---

## Publish Adapters

### `src/adapters/gbpAdapter.ts`

```typescript
// GBP uses OAuth 2.0. The access token is refreshed automatically using the stored refresh token.

export const gbpAdapter = {
  async fetchUnansweredReviews(channel: AiChannel) {
    const creds = decryptCredentials(channel.encryptedCredentials!)
    const accessToken = await refreshIfNeeded(creds)
    
    // GBP Reviews API v4
    // GET https://mybusiness.googleapis.com/v4/accounts/{accountId}/locations/{locationId}/reviews
    const res = await fetch(
      `https://mybusiness.googleapis.com/v4/${creds.locationName}/reviews?pageSize=50`,
      { headers: { Authorization: `Bearer ${accessToken}` } }
    )
    const data = await res.json()
    
    // Filter: no reviewReply already set
    return (data.reviews ?? [])
      .filter((r: any) => !r.reviewReply?.comment)
      .map((r: any) => ({
        reviewId: r.reviewId,
        rating: STAR_MAP[r.starRating] ?? 3,
        comment: r.comment ?? '',
        reviewerName: r.reviewer?.displayName ?? 'Guest',
        createTime: r.createTime,
      }))
  },

  async postReply(task: AiTask, replyText: string) {
    const channel = await getChannelForBranch(task.branchId, 'gbp_review')
    const creds = decryptCredentials(channel.encryptedCredentials!)
    const accessToken = await refreshIfNeeded(creds)

    // PUT https://mybusiness.googleapis.com/v4/accounts/{accountId}/locations/{locationId}/reviews/{reviewId}/reply
    const res = await fetch(
      `https://mybusiness.googleapis.com/v4/${creds.locationName}/reviews/${task.sourceId}/reply`,
      {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ comment: replyText }),
      }
    )
    if (!res.ok) {
      const err = await res.text()
      throw new Error(`GBP reply failed: ${res.status} ${err}`)
    }
    return { url: `https://maps.google.com/maps?cid=${creds.locationCid}` }
  },

  async publishPost(task: AiTask, caption: string) {
    // POST https://mybusiness.googleapis.com/v4/accounts/{}/locations/{}/localPosts
    // Check for existing active post first (GBP limit: 1 active update at a time)
    // ...
  }
}

const STAR_MAP: Record<string, number> = {
  ONE: 1, TWO: 2, THREE: 3, FOUR: 4, FIVE: 5
}
```

### `src/adapters/instagramAdapter.ts`

```typescript
// Two-step process: (1) create media container, (2) wait for processing, (3) publish it
// IMPORTANT: Instagram Graph API accepts JPEG only. Imagen 3 returns PNG.
// Images MUST be converted to JPEG via sharp before upload to Object Storage.
// The objectStorage.uploadImage() function handles this conversion.
export const instagramAdapter = {
  async publish(task: AiTask, caption: string) {
    const channel = await getChannelForBranch(task.branchId, 'instagram')
    const creds = decryptCredentials(channel.encryptedCredentials!)
    const { igUserId, pageAccessToken } = creds

    // Step 1: Create media container
    // generatedImageUrl must be a publicly accessible JPEG URL (not PNG, not localhost)
    const containerRes = await fetch(
      `https://graph.facebook.com/v19.0/${igUserId}/media`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          image_url: task.generatedImageUrl,  // Must be public HTTPS JPEG URL
          caption,
          access_token: pageAccessToken,
        })
      }
    )
    const container = await containerRes.json()
    if (!container.id) throw new Error(`IG container error: ${JSON.stringify(container)}`)

    // Step 2: Poll for container processing — Instagram requires status_code = FINISHED
    // before publish. Containers in IN_PROGRESS state return error on publish.
    // Poll up to 10 times with 3s intervals (30s total max wait).
    let statusCode = 'IN_PROGRESS'
    for (let i = 0; i < 10 && statusCode !== 'FINISHED'; i++) {
      await new Promise(r => setTimeout(r, 3000))
      const statusRes = await fetch(
        `https://graph.facebook.com/v19.0/${container.id}?fields=status_code&access_token=${pageAccessToken}`
      )
      const status = await statusRes.json()
      statusCode = status.status_code ?? 'IN_PROGRESS'
      if (statusCode === 'ERROR') throw new Error(`IG container processing failed: ${JSON.stringify(status)}`)
    }
    if (statusCode !== 'FINISHED') throw new Error('IG container did not finish processing within 30 seconds')

    // Step 3: Publish the container
    const publishRes = await fetch(
      `https://graph.facebook.com/v19.0/${igUserId}/media_publish`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          creation_id: container.id,
          access_token: pageAccessToken,
        })
      }
    )
    const published = await publishRes.json()
    if (!published.id) throw new Error(`IG publish error: ${JSON.stringify(published)}`)

    return {
      postId: published.id,
      url: `https://www.instagram.com/p/${published.id}/`,
    }
  }
}
```

### `src/adapters/whatsappAdapter.ts`

```typescript
export const whatsappAdapter = {
  async send(task: AiTask, messageText: string) {
    // Check 24-hour window
    if (task.whatsappWindowExpiresAt && task.whatsappWindowExpiresAt < new Date()) {
      throw new Error('WhatsApp 24-hour customer service window has expired')
    }

    const channel = await getChannelForBranch(task.branchId, 'whatsapp')
    const creds = decryptCredentials(channel.encryptedCredentials!)
    const { phoneNumberId, accessToken } = creds

    // Resolve the send-to identifier from the encrypted contact stored at ingest time.
    // Prefer BSUID (works even when user hides phone via username, July 2026+).
    // Fall back to E.164 phone number if no BSUID is present.
    if (!task.senderContact) throw new Error('No sender contact stored on task')
    const contact = decryptCredentials<{ phone: string | null; bsuid: string | null }>(task.senderContact)
    const to = contact.bsuid ?? contact.phone
    if (!to) throw new Error('No valid send-to identifier on task (no phone or bsuid)')

    const res = await fetch(
      `https://graph.facebook.com/v19.0/${phoneNumberId}/messages`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          to,
          type: 'text',
          text: { body: messageText },
        })
      }
    )
    const data = await res.json()
    if (!data.messages?.[0]?.id) throw new Error(`WhatsApp send failed: ${JSON.stringify(data)}`)
    return { messageId: data.messages[0].id }
  }
}
```

---

## Credential Encryption

Credentials stored in `ai_channels.encryptedCredentials` are AES-256-GCM encrypted. The encryption key is derived from an environment variable `CREDENTIAL_ENCRYPTION_KEY` (a 32-byte hex string).

### `src/lib/encryption.ts`

```typescript
import { createCipheriv, createDecipheriv, randomBytes } from 'crypto'

const ALGO = 'aes-256-gcm'
const KEY = Buffer.from(process.env.CREDENTIAL_ENCRYPTION_KEY!, 'hex') // 32 bytes

export function encryptCredentials(plaintext: object): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv(ALGO, KEY, iv)
  const encrypted = Buffer.concat([
    cipher.update(JSON.stringify(plaintext), 'utf8'),
    cipher.final()
  ])
  const tag = cipher.getAuthTag()
  // Format: iv(12 bytes) + tag(16 bytes) + ciphertext, all base64
  return Buffer.concat([iv, tag, encrypted]).toString('base64')
}

export function decryptCredentials<T = Record<string, string>>(blob: string): T {
  const buf = Buffer.from(blob, 'base64')
  const iv  = buf.subarray(0, 12)
  const tag = buf.subarray(12, 28)
  const enc = buf.subarray(28)
  const decipher = createDecipheriv(ALGO, KEY, iv)
  decipher.setAuthTag(tag)
  const plain = Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8')
  return JSON.parse(plain)
}
```

**Generate `CREDENTIAL_ENCRYPTION_KEY`:**
```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```
Add this to Railway AI Orchestrator environment variables. Never commit it.

---

## Health Endpoint

### `src/routes/health.ts`

```typescript
import { db } from '../db/index'
import { aiChannels } from '../db/aiSchema'
import { aiUsageLog } from '../db/aiSchema'
import { eq } from 'drizzle-orm'

export async function healthHandler(c: Context) {
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
  
  const channels = await db.select().from(aiChannels)
  const usage = await db.select().from(aiUsageLog).where(eq(aiUsageLog.date, today)).limit(1)

  const channelStatus: Record<string, string> = {
    gbp: 'disabled', instagram: 'disabled', facebook: 'disabled', whatsapp: 'disabled'
  }
  for (const ch of channels) {
    const key = ch.channel.replace('_review', '').replace('_post', '')
    channelStatus[key] = ch.status
  }

  return c.json({
    status: 'ok',
    service: 'ai-orchestrator',
    timestamp: new Date().toISOString(),
    geminiDailyUsage: usage[0]?.callCount ?? 0,
    geminiDailyCap: 1400,
    channels: channelStatus,
  })
}
```

---

## Management Portal Changes

These changes are made to the **existing Management Portal repo** (not the AI Orchestrator repo).

### New files to create in the portal

```
src/app/management/ai-orchestrator/
├── page.tsx                        ← server loader
└── AIOrchClientPage.tsx            ← client UI (approval queue)

src/app/actions/
├── ai_tasks.ts                     ← approve, reject, edit, compose
└── ai_orchestrator_settings.ts    ← branch facts, auto-approve, channel status

src/lib/
└── advisoryLock.ts                 ← cross-service lock (same keys as orchestrator)
```

### `src/app/management/ai-orchestrator/page.tsx`

```typescript
import { getSession } from '@/app/actions/auth'
import { redirect } from 'next/navigation'
import { db } from '@/lib/db'
import { aiTasks, aiBranchFacts, aiAutoApproveRules, aiChannels } from '@/lib/db'
// These tables are added to the portal's schema.ts after migration

export default async function AIOrchPage() {
  const session = await getSession()
  if (!session) redirect('/management/login')

  // Only admin, owner, manager can access
  if (!['admin', 'owner', 'manager'].includes(session.role)) redirect('/management')

  // Branch scoping: managers only see their branch's tasks
  const branchFilter = session.isGlobalAdmin ? undefined : session.branchId

  const pendingTasks = await db.select().from(aiTasks)
    .where(
      branchFilter
        ? and(eq(aiTasks.state, 'pending'), eq(aiTasks.branchId, branchFilter))
        : eq(aiTasks.state, 'pending')
    )
    .orderBy(desc(aiTasks.createdAt))

  // Load recent tasks for history tabs (last 7 days)
  const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000)
  const recentTasks = await db.select().from(aiTasks)
    .where(
      and(
        inArray(aiTasks.state, ['approved', 'rejected', 'published', 'failed']),
        gte(aiTasks.createdAt, sevenDaysAgo),
        branchFilter ? eq(aiTasks.branchId, branchFilter) : undefined
      )
    )
    .orderBy(desc(aiTasks.createdAt))
    .limit(100)

  return <AIOrchClientPage
    pendingTasks={pendingTasks}
    recentTasks={recentTasks}
    session={session}
  />
}
```

### `src/app/actions/ai_tasks.ts`

```typescript
'use server'

import { getSession } from './auth'
import { db } from '@/lib/db'
import { aiTasks } from '@/lib/db'  // from schema
import { withAdvisoryLock, AI_LOCK_KEYS } from '@/lib/advisoryLock'
import { eq, and } from 'drizzle-orm'
import { z } from 'zod'
import { revalidatePath } from 'next/cache'
import { logAction } from '@/lib/audit'

export async function approveTask(taskId: string) {
  const session = await getSession()
  if (!session || !['admin', 'owner', 'manager'].includes(session.role)) {
    return { error: 'Forbidden' }
  }

  try {
    await withAdvisoryLock(AI_LOCK_KEYS.AI_TASKS, async (tx) => {
      const tasks = await tx.select().from(aiTasks).where(eq(aiTasks.id, taskId)).limit(1)
      const task = tasks[0]
      if (!task) return

      // Branch scope check for managers — throw inside lock so advisory lock releases cleanly
      if (session.role === 'manager' && task.branchId !== session.branchId) {
        throw new Error('FORBIDDEN: branch mismatch')
      }
      if (task.state !== 'pending') return // Already actioned

      await tx.update(aiTasks).set({
        state: 'approved',
        approvedBy: session.userId,
        approvedAt: new Date(),
        updatedAt: new Date(),
      }).where(eq(aiTasks.id, taskId))
    })
  } catch (err) {
    if ((err as Error).message.startsWith('FORBIDDEN')) return { error: 'Forbidden' }
    return { error: 'Failed to approve task' }
  }

  await logAction('APPROVE_AI_TASK', 'AI_TASK', `Approved task ${taskId}`, taskId)
  revalidatePath('/management/ai-orchestrator')
  return { success: true }
}

export async function rejectTask(taskId: string, reason: string) {
  const session = await getSession()
  if (!session || !['admin', 'owner', 'manager'].includes(session.role)) {
    return { error: 'Forbidden' }
  }

  const parsed = z.string().min(5, 'Reason must be at least 5 characters').safeParse(reason)
  if (!parsed.success) return { error: parsed.error.issues[0].message }

  await withAdvisoryLock(AI_LOCK_KEYS.AI_TASKS, async () => {
    await db.update(aiTasks).set({
      state: 'rejected',
      rejectedBy: session.userId,
      rejectedAt: new Date(),
      rejectionReason: reason,
      updatedAt: new Date(),
    }).where(and(eq(aiTasks.id, taskId), eq(aiTasks.state, 'pending')))
  })

  await logAction('REJECT_AI_TASK', 'AI_TASK', `Rejected: ${reason}`, taskId)
  revalidatePath('/management/ai-orchestrator')
  return { success: true }
}

export async function editAndApproveTask(taskId: string, editedText: string) {
  const session = await getSession()
  if (!session || !['admin', 'owner', 'manager'].includes(session.role)) {
    return { error: 'Forbidden' }
  }

  const parsed = z.string().min(10).max(2000).safeParse(editedText)
  if (!parsed.success) return { error: parsed.error.issues[0].message }

  await withAdvisoryLock(AI_LOCK_KEYS.AI_TASKS, async () => {
    await db.update(aiTasks).set({
      state: 'approved',
      humanEdited: true,
      editedText,
      approvedBy: session.userId,
      approvedAt: new Date(),
      updatedAt: new Date(),
    }).where(and(eq(aiTasks.id, taskId), eq(aiTasks.state, 'pending')))
  })

  await logAction('EDIT_APPROVE_AI_TASK', 'AI_TASK', `Edited and approved task ${taskId}`, taskId)
  revalidatePath('/management/ai-orchestrator')
  return { success: true }
}
```

### Navigation Badge

Add to `src/components/Navigation.tsx` — the AI Orchestrator nav item with a pending count badge:

```typescript
// In navItems array, add:
{ name: 'AI Orchestrator', href: '/management/ai-orchestrator', icon: Bot }
// Import Bot from lucide-react

// In the Navigation component, fetch pending count server-side and pass as prop:
// <span className="ml-auto bg-purple-500 text-white text-xs rounded-full px-2 py-0.5">
//   {pendingCount}
// </span>
```

The pending count is passed as a prop from the layout. In `management/layout.tsx`:

```typescript
// Add to layout.tsx — fetch pending count for badge
const pendingAiCount = await db.select({ count: sql<number>`count(*)` })
  .from(aiTasks)
  .where(
    and(
      eq(aiTasks.state, 'pending'),
      session?.isGlobalAdmin ? undefined : eq(aiTasks.branchId, session?.branchId!)
    )
  )
  .then(r => r[0]?.count ?? 0)
```

---

## UI Layout — Approval Queue (Mobile-First)

The `AIOrchClientPage.tsx` is a client component with four tabs: Pending, Approved, Rejected, Published. Each task card is a full-width stacked card on mobile.

**Pending task card structure:**

```
┌─────────────────────────────────────┐
│ [Channel badge] [Category badge]    │  ← e.g. "GBP Review" "1★ Reply"
│ Branch: Vaishnavi Classic           │
│ 2 hours ago                         │
├─────────────────────────────────────┤
│ CUSTOMER REVIEW:                    │
│ "The dosa was soggy and the waiter  │
│  was rude when I complained..."     │
├─────────────────────────────────────┤
│ AI DRAFT:                           │
│ "Thank you for visiting us. We      │
│  sincerely apologise for..."        │
├─────────────────────────────────────┤  ← WhatsApp tasks show countdown here
│ ⏱ 18h 42m remaining                │
├─────────────────────────────────────┤
│ [Edit]  [Reject]  [✓ Approve]       │  ← full-width tap targets
└─────────────────────────────────────┘
```

Edit opens an inline textarea (not a modal) replacing the AI draft section, with a "Save & Approve" button. Reject opens a bottom sheet with a reason textarea.

---

## Environment Variables

### AI Orchestrator Service (Railway)

| Variable | Required | Description |
|---|---|---|
| `DATABASE_URL` | ✅ | Same Railway Postgres URL as the portal (use internal `*.railway.internal` URL) |
| `GEMINI_API_KEY` | ✅ | From Google AI Studio (free tier key) |
| `CREDENTIAL_ENCRYPTION_KEY` | ✅ | 32-byte hex string for AES-256-GCM. Generate once, never rotate without re-encrypting stored credentials |
| `WHATSAPP_VERIFY_TOKEN` | ✅ (if WhatsApp connected) | Random string set during Meta webhook registration |
| `WHATSAPP_APP_SECRET` | ✅ (if WhatsApp connected) | From Meta Developer App → App Settings → Basic |
| `GBP_CLIENT_ID` | ✅ (if GBP connected) | From Google Cloud OAuth 2.0 credentials |
| `GBP_CLIENT_SECRET` | ✅ (if GBP connected) | From Google Cloud OAuth 2.0 credentials |
| `META_ACCESS_TOKEN` | ✅ (if IG/FB connected) | Long-lived System User token from Meta Business Manager |
| `RAILWAY_BUCKET_NAME` | ✅ (if image gen enabled) | Railway Object Storage bucket name |
| `RAILWAY_ACCESS_KEY_ID` | ✅ (if image gen enabled) | Railway Object Storage key |
| `RAILWAY_SECRET_ACCESS_KEY` | ✅ (if image gen enabled) | Railway Object Storage secret |
| `RAILWAY_ENDPOINT_URL` | ✅ (if image gen enabled) | Railway Object Storage S3 endpoint |
| `REVIEW_POLL_INTERVAL_MS` | optional | Default: 900000 (15 min). Minimum: 300000 (5 min) |
| `PORT` | optional | Default: 3001 (Railway sets this automatically) |

### Key npm dependencies (AI Orchestrator repo)

| Package | Purpose |
|---|---|
| `hono` | HTTP server framework |
| `@google/generative-ai` | Gemini text generation + Imagen 3 |
| `@aws-sdk/client-s3` | Railway Object Storage uploads/deletes |
| `sharp` | PNG→JPEG conversion (Imagen 3 returns PNG; Instagram requires JPEG) |
| `drizzle-orm`, `postgres` | Database access |
| `zod` | Input validation |
| `pino` | Structured JSON logging to stdout |

### Management Portal Service (add these)

| Variable | Required | Description |
|---|---|---|
| No new env vars needed | — | The portal reads from the same `DATABASE_URL` it already has |

---

## Drizzle Migration

The new tables (`ai_tasks`, `ai_channels`, `ai_auto_approve_rules`, `ai_branch_facts`, `ai_usage_log`) are added to the shared Postgres database. The migration is owned by the **AI Orchestrator repo** to keep concerns separated.

**Steps:**
1. Add `aiSchema.ts` to the AI Orchestrator repo.
2. Configure `drizzle.config.ts` in the AI Orchestrator repo pointing to the same `DATABASE_URL`.
3. Run `drizzle-kit generate` → generates migration file in `drizzle/`.
4. Run `drizzle-kit migrate` on first deploy (add to Railway start command or run manually once).
5. The Management Portal repo does **not** run this migration — it only reads from and writes to these tables via the Drizzle client, importing the table definitions from a shared types file.

**Management Portal schema update:**
Add `import { aiTasks, aiChannels, aiAutoApproveRules, aiBranchFacts } from './aiSchema'` to `db/schema.ts` in the portal, with the table definitions copied (not the migration). Both services share the same table shapes.

---

## Object Storage — Image Lifecycle

Images are stored at `ai-images/{taskId}/{timestamp}.jpg`.

**Upload (in `src/lib/objectStorage.ts` — called after `generateImage`):**
```typescript
import { S3Client, PutObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3'
import sharp from 'sharp'  // npm install sharp — converts PNG from Imagen 3 to JPEG for Instagram

const s3 = new S3Client({
  region: 'auto',
  endpoint: process.env.RAILWAY_ENDPOINT_URL,
  credentials: {
    accessKeyId: process.env.RAILWAY_ACCESS_KEY_ID!,
    secretAccessKey: process.env.RAILWAY_SECRET_ACCESS_KEY!,
  },
})

/**
 * Converts the raw PNG buffer from Imagen 3 to JPEG (required by Instagram Graph API),
 * uploads to Railway Object Storage, and returns the public HTTPS URL.
 * The key uses the taskId so the cleanup job can find it by task.imageStoragePath.
 */
export async function uploadImage(taskId: string, pngBuffer: Buffer): Promise<{ url: string; key: string }> {
  // Convert PNG → JPEG (Instagram requires JPEG, 8MB max, 320–1440px wide)
  const jpegBuffer = await sharp(pngBuffer)
    .jpeg({ quality: 90 })
    .resize({ width: 1080, withoutEnlargement: true }) // 1080px is Instagram's ideal width
    .toBuffer()

  const key = `ai-images/${taskId}/${Date.now()}.jpg`
  await s3.send(new PutObjectCommand({
    Bucket: process.env.RAILWAY_BUCKET_NAME,
    Key: key,
    Body: jpegBuffer,
    ContentType: 'image/jpeg',
    ACL: 'public-read',
  }))
  const url = `${process.env.RAILWAY_ENDPOINT_URL}/${process.env.RAILWAY_BUCKET_NAME}/${key}`
  return { url, key }
}

export async function deleteImage(key: string): Promise<void> {
  await s3.send(new DeleteObjectCommand({
    Bucket: process.env.RAILWAY_BUCKET_NAME!,
    Key: key,
  }))
}
```

**Cleanup (in `imageCleanup.ts`):**
```typescript
// Runs daily. Finds tasks with imageStoragePath where:
// - state in ('rejected', 'failed') and updatedAt < 7 days ago
// - state = 'published' and publishedAt < 90 days ago
// Calls s3.send(new DeleteObjectCommand({ Bucket, Key })) for each
```

---

## Error Handling

| Scenario | Behaviour |
|---|---|
| `DATABASE_URL` missing at startup | Process exits with code 1 and message `[ai-orchestrator] DATABASE_URL is required` |
| `GEMINI_API_KEY` missing at startup | Process exits with code 1 |
| Channel credential missing (optional) | Channel status set to `disabled`; startup continues; log warning |
| Gemini call fails (network/rate) | Retry 3× with 2s/4s/8s backoff; task → `generation_failed` |
| Daily Gemini cap (1,400) reached | New tasks → `rate_limited`; resumes at midnight IST |
| GBP API not approved (0 QPM) | Channel stays `disabled`; portal shows pending-approval notice |
| GBP API error on reply | Retry 3×; task → `failed` after 3rd failure |
| Meta auth error | Task → `failed`; portal shows re-auth prompt for that channel |
| WhatsApp 24h window expired | Task → `expired`; never sent |
| WhatsApp message has no phone or BSUID | Webhook acknowledged 200; no task created; warning logged |
| Instagram container IN_PROGRESS timeout | Error thrown after 30s; task → `failed`; retried up to 3× |
| Instagram image is not JPEG | Prevented at upload: `sharp` always converts to JPEG before S3 |
| Advisory lock timeout (PgBouncer txn) | Transaction rolls back; lock auto-released; log error; retry on next cycle |
| Object Storage upload fails | Task → `generation_failed`; image not referenced; `sharp` buffer discarded |
| `CREDENTIAL_ENCRYPTION_KEY` wrong at decrypt | Decryption throws; task publish fails; logged as error — do not rotate key without re-encrypting all credentials |

---

## Testing Strategy

### Unit tests (Vitest — in AI Orchestrator repo)

- `geminiClient.ts` — mock `@google/generative-ai`; test daily cap enforcement, retry logic, rate-limit path
- `advisoryLock.ts` — mock `db.execute`; verify lock/unlock called in correct order even on error
- `prompts.ts` — pure functions; snapshot-test each prompt builder with known branch facts
- `encryption.ts` — round-trip test: encrypt → decrypt produces original object
- `reviewPoller.ts` — mock GBP adapter and DB; test deduplication, blocked task creation, auto-approve path
- `whatsapp.ts` webhook — test GET verification challenge, POST signature validation rejection, 24h window calculation

### Integration tests (Playwright — Management Portal)

- Load `/management/ai-orchestrator` as owner; verify pending badge count matches DB
- Approve a task; verify DB state changes to `approved`
- Reject a task with short reason; verify validation error
- Edit and approve; verify `humanEdited: true` and `editedText` stored
- Manager role; verify only their branch's tasks are visible
- Admin enables `positive_review_reply` auto-approve; verify confirmation step appears
- Verify mobile layout at 375px: no horizontal scroll, all buttons tappable

### Manual verification checklist (run after each channel is connected)

- [ ] WhatsApp: send a test message → verify task appears in Pending within 60 seconds
- [ ] GBP: post a test review (use a secondary Google account) → verify task appears within 15 minutes
- [ ] Approve a WhatsApp task → verify message appears in customer's WhatsApp within 60 seconds
- [ ] Approve a GBP review reply → verify reply visible on Google Maps within a few minutes
- [ ] Approve an Instagram post → verify post appears on Instagram profile

---

## Components and Interfaces

### AI Orchestrator Service Components

| Component | File | Responsibility |
|---|---|---|
| HTTP Server | `src/server.ts` | Hono app, route registration, request lifecycle |
| Health Route | `src/routes/health.ts` | `GET /health` — channel status + Gemini usage |
| GBP OAuth Route | `src/routes/auth/gbp.ts` | `GET /auth/gbp/callback` — OAuth return handler |
| WhatsApp Webhook | `src/webhooks/whatsapp.ts` | `GET` challenge + `POST` message handler |
| GBP Notifications Webhook | `src/webhooks/gbpNotifications.ts` | Pub/Sub push handler for new reviews |
| Review Poller Job | `src/jobs/reviewPoller.ts` | 15-min interval — fetches new GBP reviews, creates tasks |
| Approved Task Runner Job | `src/jobs/approvedTaskRunner.ts` | 30s interval — dispatches approved tasks to adapters; also handles scheduled posts |
| Window Expiry Checker Job | `src/jobs/windowExpiryChecker.ts` | 5-min interval — expires overdue WhatsApp tasks (pending and approved) |
| Image Cleanup Job | `src/jobs/imageCleanup.ts` | Daily — deletes old images from Object Storage |
| GBP Adapter | `src/adapters/gbpAdapter.ts` | GBP Reviews API (fetch, reply) + localPosts API (publish) |
| Instagram Adapter | `src/adapters/instagramAdapter.ts` | Instagram Graph API (create container + publish) |
| Facebook Adapter | `src/adapters/facebookAdapter.ts` | Facebook Graph API (page feed post) |
| WhatsApp Adapter | `src/adapters/whatsappAdapter.ts` | WhatsApp Cloud API (send message) |
| Gemini Client | `src/lib/geminiClient.ts` | Text generation, image generation, daily cap enforcement |
| Prompt Builder | `src/lib/prompts.ts` | Per-channel prompt templates injecting branch facts |
| Advisory Lock | `src/lib/advisoryLock.ts` | `pg_advisory_lock` wrapper for cross-service write safety |
| Object Storage | `src/lib/objectStorage.ts` | S3-compatible upload/delete via `@aws-sdk/client-s3` |
| Encryption | `src/lib/encryption.ts` | AES-256-GCM encrypt/decrypt for stored credentials |
| Logger | `src/lib/logger.ts` | Structured JSON stdout (pino or similar) |
| DB Index | `src/db/index.ts` | postgres-js + drizzle singleton (copy of portal pattern) |
| AI Schema | `src/db/aiSchema.ts` | Drizzle table definitions for all 5 new AI tables |

### Management Portal New Components

| Component | File | Responsibility |
|---|---|---|
| AI Orch Page | `src/app/management/ai-orchestrator/page.tsx` | Server loader — fetches tasks, branch-scoped |
| AI Orch Client Page | `src/app/management/ai-orchestrator/AIOrchClientPage.tsx` | Client UI — tabs, task cards, approve/reject/edit |
| AI Tasks Action | `src/app/actions/ai_tasks.ts` | `approveTask`, `rejectTask`, `editAndApproveTask`, `composeSocialPost` |
| AI Settings Action | `src/app/actions/ai_orchestrator_settings.ts` | Branch fact CRUD, auto-approve toggle, channel connect/disconnect |
| Advisory Lock Lib | `src/lib/advisoryLock.ts` | Same lock keys as orchestrator — guards portal writes to AI tables |

### Key Interfaces Between Components

```typescript
// Task passed from job → adapter
interface AiTask {
  id: string
  branchId: string
  channel: string
  contentCategory: string
  state: string
  generatedText: string | null
  editedText: string | null
  humanEdited: boolean
  generatedImageUrl: string | null
  imageStoragePath: string | null
  sourceId: string | null
  whatsappWindowExpiresAt: Date | null
  scheduledAt: Date | null
  retryCount: number
}

// Adapter return value
interface PublishResult {
  url?: string      // Link to published content
  postId?: string   // Platform-specific post ID
  messageId?: string // WhatsApp message ID
}

// Branch facts injected into every Gemini prompt
interface BranchFacts {
  branchId: string
  openingHours: string | null
  address: string | null
  phone: string | null
  whatsappNumber: string | null
  menuHighlights: string | null
  acSurchargePercent: number | null
  parkingCapacity: number | null
  eventHallAvailable: boolean
  notes: string | null
}

// Channel credentials stored encrypted (shape varies per channel)
interface GbpCredentials {
  accountName: string   // "accounts/123456789"
  locationName: string  // "accounts/123456789/locations/987654321"
  locationCid: string   // For building the Maps URL
  refreshToken: string
  accessToken: string
  accessTokenExpiresAt: string // ISO string
}

interface MetaCredentials {
  pageId: string
  pageAccessToken: string   // Long-lived
  igUserId: string          // Instagram Business Account ID
  phoneNumberId: string     // WhatsApp phone number ID
}

interface WhatsAppCredentials extends MetaCredentials {
  businessAccountId: string
}
```

---

## Data Models

### AI_Task full field reference

```
id                        UUID PK
branchId                  UUID FK → branches.id
channel                   'gbp_review' | 'gbp_post' | 'instagram' | 'facebook' | 'whatsapp'
contentCategory           'positive_review_reply' | 'negative_review_reply' | 'social_image_post' | 'whatsapp_service_reply'
state                     'pending' | 'approved' | 'rejected' | 'published' | 'failed'
                          | 'generation_failed' | 'rate_limited' | 'blocked' | 'expired' | 'cancelled'
sourceType                'gbp_review' | 'whatsapp_message' | 'manual_compose'
sourceId                  reviewId / wamid / null  — UNIQUE per channel (dedup index)
sourceText                Original review text, inbound WhatsApp message, or compose prompt
generatedText             AI-generated reply / caption text
generatedImageUrl         Public HTTPS URL in Railway Object Storage
imageStoragePath          Storage key for cleanup (e.g. "ai-images/{id}/{ts}.jpg")
geminiPrompt              Full prompt sent to Gemini (stored for audit, 90-day TTL)
geminiResponse            Raw Gemini API response JSON (stored for audit, 90-day TTL)
geminiModel               'gemini-2.0-flash' | 'gemini-1.5-pro' | 'imagen-3.0-generate-002'
humanEdited               boolean — true if operator edited generatedText before approving
editedText                The edited version; published instead of generatedText when humanEdited=true
scheduledAt               Publish time for posts (null = immediate on approval)
approvedBy                userId of approving operator (null for auto-approved)
approvedAt                Timestamp of approval
rejectedBy                userId of rejecting operator
rejectedAt                Timestamp of rejection
rejectionReason           Min 5 chars; required on rejection
autoApproved              boolean — true if published without human review
publishedAt               Timestamp of successful publish
publishResult             JSON: { url, postId } on success; error message on failure
externalUrl               Direct link to published content on the platform
whatsappWindowExpiresAt   receivedAt + 24 hours; null for non-WhatsApp tasks
senderPhoneLastFour       Last 4 digits of sender phone or BSUID (for display only — masked in UI)
senderContact             AES-256-GCM encrypted JSON: { phone: string|null, bsuid: string|null }
                          Used by whatsappAdapter.send() to address the reply.
                          Prefers bsuid for send if phone is null (BSUID support from June 2026)
linkedTaskId              UUID of sibling task (when same post goes to both IG and FB)
retryCount                0–3; task moves to 'failed' after 3rd failed publish attempt
lastError                 Error message from most recent failed publish attempt
createdAt                 Timestamp
updatedAt                 Timestamp
```

### State Machine Diagram

```
                    ┌─────────────────────┐
                    │                     │
         ┌──────────▼──────────┐          │  (auto-approve enabled)
         │       pending        │──────────┘
         └──────────┬──────────┘
                    │
         ┌──────────┼──────────┐
         │                     │
    ┌────▼─────┐          ┌────▼─────┐
    │ approved │          │ rejected │  (terminal)
    └────┬─────┘          └──────────┘
         │
    ┌────┼────────┐
    │             │
┌───▼────┐   ┌───▼───┐
│published│   │ failed│  (terminal after 3 retries)
└─────────┘   └───────┘

Direct terminal states (no pending step):
  generation_failed  — Gemini call failed after retries
  rate_limited       — Daily cap reached at generation time
  blocked            — Branch fact sheet missing
  expired            — WhatsApp 24h window closed (from pending or approved)
  cancelled          — Channel disconnected by admin (from pending)
```

### Collection naming in `json_store` (legacy) vs new Postgres tables

The new AI tables use proper Postgres tables (not `json_store`). The Branch_Fact_Sheet is also a proper table (`ai_branch_facts`), not a `json_store` row, because it has structured fields that need individual validation.

The `json_store` collections added are:
- None for AI Orchestrator — all AI data uses real Postgres tables.

---

## Correctness Properties

### Property 1: Advisory lock prevents duplicate AI_Task creation

For any two concurrent requests attempting to create an AI_Task for the same `(channel, sourceId)`, exactly one succeeds and one is a no-op.

**Validates: Requirements 2.2, 4.8**

### Property 2: WhatsApp 24-hour window is always enforced

For any AI_Task with `channel = 'whatsapp'`, if `whatsappWindowExpiresAt < now()` at any point during the approval or publish flow, the task transitions to `expired` and no outbound message is sent — regardless of its current state.

**Validates: Requirements 7.4**

### Property 3: Gemini daily cap is monotonically enforced

The count in `ai_usage_log` for any given IST date never exceeds 1,400. Any call that would exceed the cap results in a `rate_limited` task state, never in an API call being made.

**Validates: Requirements 8.3**

### Property 4: Credentials are never stored in plaintext

For every row in `ai_channels`, the `encrypted_credentials` column is always a valid AES-256-GCM ciphertext. `decryptCredentials(encryptCredentials(x))` equals `x` for any object `x`.

**Validates: Requirements 11.2**

### Property 5: Branch isolation in approval queue

A session with `role = 'manager'` and `branchId = B` can never read, approve, reject, or edit an AI_Task whose `branchId ≠ B`.

**Validates: Requirements 3.1, 3.8**
