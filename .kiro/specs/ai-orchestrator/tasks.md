# Implementation Plan: AI Orchestrator

## Overview

This plan builds two deliverables in parallel: a new standalone `ai-orchestrator/` repository (deployed as its own Railway service) and a new `/management/ai-orchestrator` module added to the existing Management Portal. The two services coordinate exclusively through the shared Railway Postgres database — no HTTP calls between them.

Manual external-setup tasks (Epics 10) must run alongside the code work from Day 1; several code tasks cannot be end-to-end tested until the corresponding manual step is complete, and those dependencies are noted per task.

Tasks marked `[MANUAL]` require human action outside of code and cannot be executed by an agent.

---

## Tasks

### Epic 1: AI Orchestrator repo scaffold

- [ ] 1. Initialise AI Orchestrator repository and project structure
  - Create `ai-orchestrator/` as a new repository root (separate from the management portal)
  - Add `package.json` with dependencies: `hono`, `drizzle-orm`, `postgres`, `zod`, `pino`, `@google/generative-ai`, `@aws-sdk/client-s3`, `sharp`; devDependencies: `typescript`, `tsup`, `tsx`, `vitest`, `drizzle-kit`
  - Add a `build` script: `"build": "tsup src/index.ts --out-dir dist --format cjs"` and a `start` script: `"start": "node dist/index.js"` to `package.json`; Railway will run `npm run build` then `npm run start`
  - Add `tsconfig.json` with `strict: true`, `moduleResolution: "bundler"`, `target: "ES2022"`
  - Add `railway.json` with `buildCommand: "npm run build"`, `startCommand: "npm run start"`, and `healthcheckPath: "/health"`
  - Create `src/index.ts` (entry point: imports server + starts background jobs) and `src/server.ts` (Hono app constructor, route registration stubs)
  - Create `drizzle.config.ts` pointing `out: "drizzle/"` and schema at `src/db/aiSchema.ts`
  - _Requirements: 1.1_

- [ ] 2. Database layer — Drizzle schema and singleton
  - [ ] 2.1 Create `src/db/index.ts` — postgres-js + Drizzle singleton using `DATABASE_URL` (mirror portal pattern exactly)
    - _Requirements: 1.2_
  - [ ] 2.2 Create `src/db/aiSchema.ts` — define all five tables: `ai_tasks` (with all columns from design including BSUID fields, indexes, partial unique index on `(channel, source_id) WHERE source_id IS NOT NULL`), `ai_channels`, `ai_auto_approve_rules`, `ai_branch_facts`, `ai_usage_log`
    - Use `pgTable`, `bigserial`, `uuid`, `varchar`, `text`, `boolean`, `integer`, `timestamp`, `index`, `uniqueIndex` from `drizzle-orm/pg-core`
    - Include `sql` import for the conditional unique index on `ai_tasks`
    - _Requirements: 2.1, 2.5_
  - [ ] 2.3 Run `drizzle-kit generate` and `drizzle-kit migrate` to create migration files and apply them to the shared Postgres DB
    - Verify all five tables exist with correct columns and indexes after migration
    - _Requirements: 2.1_
  - [ ]* 2.4 Write unit test for DB singleton — verify it exports a usable `db` instance and does not create duplicate connections
    - Mock `postgres` module; assert singleton pattern holds across multiple imports
    - _Requirements: 1.2_

- [ ] 3. Core library modules
  - [ ] 3.1 Create `src/lib/advisoryLock.ts` — implement `withAdvisoryLock<T>(key, fn)` using `pg_advisory_xact_lock` (transaction-scoped, PgBouncer-safe); export `LOCK_KEYS` constants (`AI_TASKS: 7001`, `AI_CHANNELS: 7002`, `AI_AUTO_APPROVE_RULES: 7003`, `AI_USAGE_LOG: 7004`)
    - The callback receives the Drizzle transaction `tx` — all reads/writes inside `fn` must use `tx`
    - _Requirements: 2.2_
  - [ ] 3.2 Create `src/lib/encryption.ts` — AES-256-GCM `encryptCredentials(obj)` and `decryptCredentials<T>(blob)` using `CREDENTIAL_ENCRYPTION_KEY` env var (32-byte hex); format: `iv(12) + authTag(16) + ciphertext`, base64-encoded
    - _Requirements: 11.2_
  - [ ] 3.3 Create `src/lib/logger.ts` — pino JSON stdout logger; default fields: `service: "ai-orchestrator"`, log level from `LOG_LEVEL` env var (default `"info"`); export typed `logger` instance
    - _Requirements: 12.5_
  - [ ] 3.4 Create `src/lib/taskUtils.ts` — shared helpers used across jobs and adapters:
    - `getAutoApproveRule(branchId, channel, contentCategory)`: query `ai_auto_approve_rules` and return the matching row or `null`
    - `updateTaskState(taskId, state, extra?)`: update `ai_tasks.state` + `updatedAt` + any extra fields inside `withAdvisoryLock(LOCK_KEYS.AI_TASKS)` using the passed `tx`
    - `writeAuditEntry(task, fromState, toState, actor)`: insert a row into the `audit_logs` Postgres table directly (the orchestrator has no access to the portal's `logAction` helper — it writes to the shared `audit_logs` table via Drizzle); cap at 3,000 entries consistent with Requirement 12.4
    - `resolveBranchFromPhone(phoneNumberId)`: query `ai_channels` where `channel = "whatsapp"` and `encryptedCredentials` contains the given `phoneNumberId`; decrypt each row and compare; return matching `branchId` or `null`
    - _Requirements: 12.1, 12.2, 7.2_
  - [ ]* 3.5 Write property test for `advisoryLock.ts` — **Property 1: Advisory lock prevents duplicate AI_Task creation** — mock `db.transaction` and `tx.execute`; simulate two concurrent `withAdvisoryLock` calls for the same key; verify exactly one insert succeeds and one is skipped
    - **Validates: Requirements 2.2, 4.8**
  - [ ]* 3.6 Write property test for `encryption.ts` — **Property 4: Credentials are never stored in plaintext** — for any arbitrary object, `decryptCredentials(encryptCredentials(x))` returns a deep-equal clone of `x`; also assert the blob is valid base64 and not equal to the plaintext JSON
    - **Validates: Requirements 11.2**

- [ ] 4. Checkpoint — Epic 1 complete
  - Ensure all tests pass and `src/index.ts` starts without errors (stub `DATABASE_URL` in env). Ask the user if questions arise.

---

### Epic 2: Gemini client, object storage, and prompt builders

- [ ] 5. Gemini client with daily cap enforcement
  - [ ] 5.1 Create `src/lib/geminiClient.ts` — implement `generateText(model, prompt)`: atomically check-and-increment `ai_usage_log` inside `withAdvisoryLock(LOCK_KEYS.AI_USAGE_LOG)` before every call; throw `'RATE_LIMITED: Daily Gemini API cap reached'` if `callCount >= 1400`; call Gemini with retry 3× at 2s/4s/8s backoff; return `{ text, rawResponse }`
    - Implement `generateImage(prompt)`: call `imagen-3.0-generate-001`, return PNG `Buffer` (caller handles JPEG conversion)
    - Log a warning if a model is unavailable on the free tier before falling back
    - _Requirements: 8.2, 8.3, 8.6, 8.7_
  - [ ]* 5.2 Write unit tests for `geminiClient.ts` — mock `@google/generative-ai`; test: (a) cap enforcement blocks at 1400 and throws `RATE_LIMITED`; (b) retry fires 3 times on network error then throws; (c) successful call increments `ai_usage_log`; (d) `generateImage` returns a Buffer
    - _Requirements: 8.3, 8.6_

- [ ] 6. Object storage — image upload and delete
  - [ ] 6.1 Create `src/lib/objectStorage.ts` — implement `uploadImage(taskId, pngBuffer)`: convert PNG→JPEG via `sharp` (quality 90, resize to max 1080px wide), upload to Railway Object Storage under key `ai-images/{taskId}/{timestamp}.jpg`, return `{ url, key }`; implement `deleteImage(key)` using `DeleteObjectCommand`
    - Use `@aws-sdk/client-s3` with `RAILWAY_ENDPOINT_URL`, `RAILWAY_BUCKET_NAME`, `RAILWAY_ACCESS_KEY_ID`, `RAILWAY_SECRET_ACCESS_KEY`
    - _Requirements: 6.5_
  - [ ]* 6.2 Write unit tests for `objectStorage.ts` — mock `@aws-sdk/client-s3` and `sharp`; verify: PNG input produces a `PutObjectCommand` with `ContentType: "image/jpeg"`; `deleteImage` sends a `DeleteObjectCommand` with the correct key
    - _Requirements: 6.5_

- [ ] 7. Prompt builders
  - [ ] 7.1 Create `src/lib/prompts.ts` — implement three pure functions: `buildReviewReplyPrompt(facts, reviewText, rating)`, `buildWhatsAppReplyPrompt(facts, customerMessage)`, `buildSocialPostImagePrompt(facts, caption)` — each injects branch facts per design spec
    - Every prompt must include explicit output safety constraints (Requirement 8.4): instruct the model NOT to mention competitor names, NOT to state prices not in the fact sheet, NOT to offer discounts not authorised by management, and NOT to admit operational failures — these are numbered rules in the prompt text, not post-processing filters
    - _Requirements: 4.6, 7.3, 8.1, 8.4_
  - [ ]* 7.2 Write snapshot tests for `prompts.ts` — call each builder with known branch facts fixtures; assert the output contains required substrings (WhatsApp number in review reply, language-match instruction in WhatsApp prompt, style instruction in image prompt); store baseline snapshots
    - _Requirements: 4.6, 7.3_

---

### Epic 3: Health endpoint and startup validation

- [ ] 8. Health endpoint
  - [ ] 8.1 Create `src/routes/health.ts` — `GET /health` handler: query `ai_channels` for status per channel, query `ai_usage_log` for today's count (IST date), return `{ status: "ok", service: "ai-orchestrator", timestamp, geminiDailyUsage, geminiDailyCap: 1400, channels: { gbp, instagram, facebook, whatsapp } }` where each channel maps `"connected" | "disabled" | "error"`
    - Register route in `src/server.ts`
    - _Requirements: 1.6, 8.7_
  - [ ] 8.2 Add startup validation in `src/index.ts` — check `DATABASE_URL` and `GEMINI_API_KEY`; `process.exit(1)` with clear message if either is missing; log a warning (not an error) for each optional channel credential that is absent and set that channel to `disabled` in `ai_channels` on first run
    - _Requirements: 1.4, 1.5_
  - [ ]* 8.3 Write unit tests for the health handler — mock `db` to return controlled channel rows and usage row; verify correct mapping of channel status strings; verify `geminiDailyUsage` reflects today's count
    - _Requirements: 1.6_

---

### Epic 4: GBP adapter and review poller

- [ ] 9. GBP adapter
  - [ ] 9.1 Create `src/adapters/gbpAdapter.ts` — implement `fetchUnansweredReviews(channel)`: call GBP Reviews API v4 (`mybusiness.googleapis.com/v4/{locationName}/reviews`), filter reviews with no `reviewReply.comment`, return mapped array; implement `postReply(task, replyText)`: PUT reply endpoint, throw on non-2xx; implement `publishPost(task, caption)`: POST `localPosts`, check for existing active post first; implement `refreshIfNeeded(creds)` token refresh helper using `GBP_CLIENT_ID`/`GBP_CLIENT_SECRET`
    - Decrypt credentials via `decryptCredentials` before every API call
    - _Requirements: 4.1, 4.7, 5.4, 5.6_
  - [ ] 9.2 Create `src/routes/auth/gbp.ts` — `GET /auth/gbp/callback`: exchange OAuth `code` for tokens, encrypt and store in `ai_channels` row for the matching branch, redirect to portal settings page
    - _Requirements: 11.1, 11.2_

- [ ] 10. Review poller job
  - [ ] 10.1 Create `src/jobs/reviewPoller.ts` — `startReviewPoller()`: interval defaulting to 15 min (configurable via `REVIEW_POLL_INTERVAL_MS`, minimum 5 min); per connected GBP channel: call `gbpAdapter.fetchUnansweredReviews`, deduplicate against `ai_tasks` by `sourceId`, load `ai_branch_facts`, create `blocked` task if no facts, generate reply via `geminiClient.generateText` (Flash for 4★–5★, Pro for 1★–3★), check auto-approve rule, insert task via `withAdvisoryLock(LOCK_KEYS.AI_TASKS)`, log every task creation
    - Set `autoApproved: true` and `state: "approved"` when rule is enabled
    - Store full `geminiPrompt`, `geminiResponse`, `geminiModel` on every task
    - _Requirements: 4.1, 4.2, 4.3, 4.4, 4.5, 4.8, 8.5_
  - [ ] 10.2 Create `src/webhooks/gbpNotifications.ts` — POST handler for GBP Pub/Sub push events; parse the notification envelope, extract `reviewId` and `locationName`, trigger the same dedup + generate + insert flow as the poller for that specific review (avoid re-fetching the full list)
    - Register route at `POST /webhooks/gbp-notifications` in `src/server.ts`
    - _Requirements: 4.1_
  - [ ]* 10.3 Write unit tests for `reviewPoller.ts` — mock `gbpAdapter`, `geminiClient`, `db`; test: (a) duplicate `reviewId` is skipped; (b) missing branch facts → `blocked` task created; (c) auto-approve rule enabled → task inserted with `state: "approved"` and `autoApproved: true`; (d) `RATE_LIMITED` Gemini error → task inserted with `state: "rate_limited"`
    - **Property 1 (partial): deduplication — for the same reviewId, only one task row is ever created**
    - _Requirements: 4.4, 4.5, 4.8, 9.5_

---

### Epic 5: WhatsApp webhook and adapter

- [ ] 11. WhatsApp webhook handler
  - [ ] 11.1 Create `src/webhooks/whatsapp.ts` — Hono router at `/webhooks/whatsapp`; `GET`: verify `hub.mode === "subscribe"` and `hub.verify_token === WHATSAPP_VERIFY_TOKEN`, return `hub.challenge`; `POST`: validate `X-Hub-Signature-256` using HMAC-SHA256 with `WHATSAPP_APP_SECRET` (reject 403 on mismatch); parse messages array; skip non-text messages; for each text message: extract `wamid`, `senderPhone` (may be null), `senderBsuid` (may be null, present from June 2026), skip if neither present; deduplicate by `wamid`; resolve `branchId` from `phone_number_id`; load branch facts; generate reply via `generateText('gemini-2.0-flash')`; compute `whatsappWindowExpiresAt = receivedAt + 24h`; store `senderContact` as encrypted JSON `{ phone, bsuid }`; check auto-approve; insert task via `withAdvisoryLock(LOCK_KEYS.AI_TASKS)`; always return 200
    - Register router in `src/server.ts`
    - _Requirements: 7.1, 7.2, 7.3, 7.4, 7.6, 7.8_
  - [ ] 11.2 Create `src/adapters/whatsappAdapter.ts` — `send(task, messageText)`: check `whatsappWindowExpiresAt < now()` and throw if expired; decrypt `senderContact`; prefer `bsuid` as `to`, fall back to `phone`; throw if neither present; POST to `graph.facebook.com/v19.0/{phoneNumberId}/messages`; return `{ messageId }`
    - _Requirements: 7.4, 7.5_
  - [ ] 11.3 Create `src/jobs/windowExpiryChecker.ts` — `startWindowExpiryChecker()`: 5-min `setInterval`; query `ai_tasks` where `channel = "whatsapp"` and `state IN ("pending", "approved")` and `whatsappWindowExpiresAt < now()`; update each to `state: "expired"` via `withAdvisoryLock(LOCK_KEYS.AI_TASKS)`
    - **Property 2 (enforced here): WhatsApp 24-hour window is always enforced**
    - _Requirements: 7.4_
  - [ ]* 11.4 Write unit tests for `whatsapp.ts` webhook — test: (a) GET with correct token returns challenge; (b) GET with wrong token returns 403; (c) POST with invalid signature returns 403; (d) POST with valid signature creates task with correct `whatsappWindowExpiresAt` (receivedAt + 24h); (e) POST with duplicate `wamid` is acknowledged without creating a second task; (f) POST with no phone and no bsuid logs warning and skips; (g) POST with bsuid-only sets `senderContact` with `bsuid` field populated and `phone: null`
    - **Property 2: for any task with channel=whatsapp and expired window, send is blocked**
    - _Requirements: 7.1, 7.4, 7.6_

---

### Epic 6: Instagram, Facebook adapters, approved task runner, and image cleanup

- [ ] 12. Instagram and Facebook adapters
  - [ ] 12.1 Create `src/adapters/instagramAdapter.ts` — `publish(task, caption)`: (1) POST container to `/{igUserId}/media` with `image_url` (must be public HTTPS JPEG URL) and caption; (2) poll `/{containerId}?fields=status_code` up to 10× with 3s delay until `FINISHED` or throw on `ERROR` / timeout; (3) POST `/{igUserId}/media_publish` with `creation_id`; return `{ postId, url }`
    - Throw descriptive error if the platform returns an authorisation error
    - _Requirements: 6.4, 6.7, 6.8_
  - [ ] 12.2 Create `src/adapters/facebookAdapter.ts` — `publish(task, caption)`: POST to `/{pageId}/feed` with `message: caption` and optionally `link` or `full_picture` if `generatedImageUrl` present; return `{ postId, url }`
    - _Requirements: 6.4_

- [ ] 13. Approved task runner
  - [ ] 13.1 Create `src/jobs/approvedTaskRunner.ts` — `startApprovedTaskRunner()`: 30s `setInterval`; query all `state = "approved"` tasks; skip scheduled posts where `scheduledAt > now()`; skip WhatsApp tasks where `whatsappWindowExpiresAt < now()` (call `updateTaskState` to `expired` instead); dispatch to correct adapter by `channel`; on success: call `updateTaskState` to `published` with `publishedAt`, `publishResult`, `externalUrl`; call `writeAuditEntry(task, 'approved', 'published', 'system')` from `taskUtils.ts` (writes directly to `audit_logs` Postgres table — do NOT use the portal's `logAction`); on error: increment `retryCount`; if `retryCount >= 3` call `updateTaskState` to `failed`; else keep `state: "approved"` for retry; log all outcomes
    - Resolve `humanEdited ? editedText : generatedText` as the content to publish
    - _Requirements: 3.3, 4.7, 5.4, 6.4, 7.5, 10.6, 12.1, 12.2_
  - [ ] 13.2 Create `src/jobs/imageCleanup.ts` — daily job at 02:00 IST via `setInterval` computing next-midnight offset; find `rejected`/`failed` tasks with `imageStoragePath` and `updatedAt < 7 days ago`; find `published` tasks with `publishedAt < 90 days ago`; call `deleteImage(task.imageStoragePath)` for each; log deletions
    - _Requirements: 6.6_
  - [ ]* 13.3 Write unit tests for `approvedTaskRunner.ts` — mock all adapters and `db`; test: (a) scheduled post with `scheduledAt > now()` is skipped; (b) WhatsApp task with expired window is updated to `expired`, not published; (c) publish success → `state: "published"`, `publishedAt` set, audit entry written; (d) publish failure increments `retryCount`; (e) `retryCount = 3` on failure → `state: "failed"`; (f) `humanEdited: true` task publishes `editedText` not `generatedText`; (g) auto-approved task writes `autoApproved: true` in audit
    - **Property 2 (second enforcement point): WhatsApp expired tasks are never published by the runner**
    - _Requirements: 3.3, 7.4, 10.6_

- [ ] 14. Checkpoint — AI Orchestrator repo core complete
  - All unit tests pass. `src/index.ts` starts, `/health` responds, jobs initialise without crashing. Ask the user if questions arise.

---

### Epic 7: Management Portal — advisory lock and DB schema sync

- [ ] 15. Add advisory lock to the Management Portal
  - [ ] 15.1 Create `src/lib/advisoryLock.ts` in the **Management Portal repo** (`d:\Repos\Sree-Vaishnaves-Management\src\lib\advisoryLock.ts`) — same `withAdvisoryLock<T>(key, fn)` signature and same `AI_LOCK_KEYS` constants (`AI_TASKS: 7001`, `AI_CHANNELS: 7002`, `AI_AUTO_APPROVE_RULES: 7003`, `AI_USAGE_LOG: 7004`) as the orchestrator; use portal's `db` from `@/lib/db`; use `pg_advisory_xact_lock` (transaction-scoped, PgBouncer-safe)
    - _Requirements: 2.2_
  - [ ] 15.2 Add AI table definitions to the portal's database layer — in the Management Portal, add `src/db/aiSchema.ts` (copy of Drizzle table definitions from the orchestrator — not the migration, just the schema types); update any portal db export to also export `aiTasks`, `aiChannels`, `aiAutoApproveRules`, `aiBranchFacts` so portal server components and actions can import them
    - _Requirements: 2.3_
  - [ ]* 15.3 Write unit tests for portal `advisoryLock.ts` — mock portal `db.transaction` and `tx.execute`; verify `pg_advisory_xact_lock` is called with the correct key before the callback; verify the callback result is returned; verify the lock is released on callback error (transaction rolls back)
    - _Requirements: 2.2_

---

### Epic 8: Management Portal — approval queue UI

- [ ] 16. Server loader — `/management/ai-orchestrator/page.tsx`
  - Create `src/app/management/ai-orchestrator/page.tsx` in the portal — server component: `getSession()`, redirect to login if no session; redirect to `/management` if `role` is `readonly`; compute `branchFilter` (managers: `session.branchId`, global admins: `undefined`); query `aiTasks` for `state = "pending"` ordered by `createdAt desc`; query `aiTasks` for history tabs (`state IN ["approved","rejected","published","failed"]`, last 7 days, `limit 100`); pass both arrays to `AIOrchClientPage`
  - _Requirements: 3.1, 3.2, 3.6_

- [ ] 17. AI Orchestrator Server Actions
  - [ ] 17.1 Create `src/app/actions/ai_tasks.ts` in the portal — implement:
    - `approveTask(taskId)`: `getSession()`, role check `['admin','owner','manager']`, load task inside `withAdvisoryLock(AI_LOCK_KEYS.AI_TASKS)`, enforce branch scope (manager mismatch → `{ error: 'Forbidden' }`), validate state is `pending`, update to `approved`, call `logAction`, `revalidatePath`
    - `rejectTask(taskId, reason)`: same auth; Zod validates `reason` as `z.string().min(5)`; update to `rejected` with `rejectionReason`, `rejectedBy`, `rejectedAt`; `logAction`; `revalidatePath`
    - `editAndApproveTask(taskId, editedText)`: same auth; Zod validates `editedText` as `z.string().min(10).max(2000)`; update with `humanEdited: true`, `editedText`, `state: 'approved'`; `logAction`; `revalidatePath`
    - `composeSocialPost(prevState, formData)`: session check (`isGlobalAdmin` only — admin or owner); Zod validates caption (max 1,500 chars), postType (`update`|`offer`|`event`|`instagram`|`facebook`), scheduledAt (IST datetime string), branchId; if `generateImage: true` is set, write a task with `state: 'pending'` and `sourceType: 'manual_compose'` so the orchestrator generates the image; otherwise accept a manually uploaded image URL; insert via `withAdvisoryLock`; `revalidatePath`
    - _Requirements: 3.3, 3.4, 3.5, 5.1, 5.3, 6.1, 6.3_
  - [ ]* 17.2 Write unit tests for portal `ai_tasks.ts` actions — mock `db`, `getSession`, `logAction`; test: (a) `approveTask` as manager on another branch's task returns `{ error: "Forbidden" }`; (b) `rejectTask` with 4-char reason returns validation error; (c) `editAndApproveTask` sets `humanEdited: true` and stores `editedText`; (d) all three mutating actions call `revalidatePath`; (e) `composeSocialPost` by manager returns `{ error: 'Forbidden' }`; (f) `composeSocialPost` with caption over 1,500 chars returns validation error
    - **Property 5: Branch isolation — manager cannot act on another branch's tasks**
    - _Requirements: 3.3, 3.4, 3.5, 5.1, 6.1_

- [ ] 18. Approval queue client UI
  - [ ] 18.1 Create `src/app/management/ai-orchestrator/AIOrchClientPage.tsx` — client component with five tabs: Pending, Approved, Rejected, Published, Compose; mobile-first card layout (375px viewport, no horizontal scroll, full-width tap targets); each pending card shows: channel badge, content category badge, branch name, relative time since created, source text (review snippet or inbound WhatsApp message), AI-generated content (reply text or image preview), WhatsApp countdown timer (remaining time to `whatsappWindowExpiresAt`); action buttons: Edit (opens inline textarea with Save & Approve), Reject (opens bottom sheet with reason textarea), Approve; approved/rejected/published tabs show read-only cards with actor name and timestamp; Compose tab: form for admin/owner to create a GBP post or Social Post — fields: caption (max 1,500 chars), post type (update/offer/event for GBP; instagram/facebook for social), target platform checkboxes, scheduled publish time (IST), and an "AI Generate Image" toggle vs manual image URL input; Compose tab is hidden for manager role
    - Published tasks show `externalUrl` as a link when available
    - _Requirements: 3.2, 3.6, 3.7, 3.9, 5.1, 6.1, 7.7_
  - [ ] 18.2 Add AI Orchestrator nav item to `src/components/Navigation.tsx` — import `Bot` from `lucide-react`; add `{ name: 'AI Orchestrator', href: '/management/ai-orchestrator', icon: Bot }` to the nav items array; show a purple badge with pending count passed as prop; hide the item entirely for `readonly` role
    - Add pending count query to `src/app/management/layout.tsx` (query `aiTasks` where `state = "pending"`, scoped by branch for managers)
    - _Requirements: 3.1_
  - [ ]* 18.3 Write Playwright integration tests for the approval queue — test: (a) load `/management/ai-orchestrator` as owner; verify pending badge count matches a seeded DB state; (b) click Approve on a pending task; verify toast success and task moves to Approved tab; (c) click Reject with a 4-char reason; verify validation error message; (d) click Edit, change text, click Save & Approve; verify `humanEdited: true` in DB; (e) log in as manager; verify only own-branch tasks visible; (f) verify 375px viewport shows no horizontal scrollbar and all buttons are reachable
    - **Property 5: Branch isolation verified end-to-end**
    - _Requirements: 3.1, 3.3, 3.4, 3.5, 3.9_

- [ ] 19. Checkpoint — Management Portal approval queue complete
  - All unit tests and Playwright tests pass. Navigation badge renders. Ask the user if questions arise.

---

### Epic 9: Management Portal — settings (branch facts, auto-approve, channels)

- [ ] 20. AI Orchestrator settings actions
  - [ ] 20.1 Create `src/app/actions/ai_orchestrator_settings.ts` in the portal — implement:
    - `saveBranchFacts(prevState, formData)`: session check (`isGlobalAdmin` or matching manager branch); Zod validation — `openingHours` must match `/^\d{2}:\d{2}–\d{2}:\d{2}$/` (HH:MM–HH:MM), `acSurchargePercent` must be `z.number().int().min(1).max(50)`, `notes` max 500 chars; upsert into `ai_branch_facts`; `revalidatePath`
    - `toggleAutoApprove(branchId, channel, contentCategory, enable)`: session check (`isRootAdmin` only — admin role); for `negative_review_reply` or `whatsapp_service_reply` with `enable: true`, require a typed confirmation phrase; upsert `ai_auto_approve_rules`; log to `audit_logs`; `revalidatePath`
    - `getChannelStatuses()`: read `ai_channels` and return status + `lastPublishedAt` per channel
    - _Requirements: 9.1, 9.4, 10.1, 10.2, 10.4, 11.3_
  - [ ]* 20.2 Write unit tests for `ai_orchestrator_settings.ts` — test: (a) `saveBranchFacts` with `openingHours: "6:30–22:00"` (missing leading zero) returns validation error; (b) `saveBranchFacts` with `acSurchargePercent: 0` returns error; (c) `toggleAutoApprove` by owner returns `{ error: 'Forbidden' }`; (d) `toggleAutoApprove` for `negative_review_reply` without confirmation phrase returns error
    - _Requirements: 9.4, 10.2_

- [ ] 21. Settings tab UI
  - [ ] 21.1 Add a Settings tab to `AIOrchClientPage.tsx` — three panels within the tab: (1) Branch Fact Sheet editor per branch (fields: opening hours, address, phone, WhatsApp number, menu highlights, AC surcharge %, parking capacity, event hall toggle, notes); shows `[MANUAL] Complete branch facts first` prompt if no facts exist for a branch; (2) Auto-Approve panel (admin only — hidden for owner/manager) — one toggle per `contentCategory` × channel; `negative_review_reply` and `whatsapp_service_reply` toggles require a typed confirmation phrase input before saving; (3) Channels panel — one card per channel showing status badge (`connected`/`disabled`/`error`/`pending_approval`), last published timestamp, re-auth button (OAuth redirect) for connected channels, GBP pending-approval notice with link to the GBP API contact form when status is `pending_approval`
    - _Requirements: 9.1, 9.2, 10.1, 10.2, 10.3, 11.1, 11.3, 11.6, 4.9_

---

### Epic 10: Manual setup tasks

- [ ] 22. [MANUAL] MANUAL-02: Google Cloud project and GBP API access request
  - Create a new Google Cloud project (e.g. `vaishnaves-ai-orchestrator`). Enable Business Profile API and My Business Notifications API. Create OAuth 2.0 Client ID (Web application), add the AI Orchestrator Railway domain as an authorised redirect URI (`https://<orchestrator-domain>/auth/gbp/callback`). Download credentials and note `GBP_CLIENT_ID` and `GBP_CLIENT_SECRET`. Submit the GBP API access request form at support.google.com/business/contact/api_default selecting "Application for Basic API Access" with your Cloud project number. **Approval takes 2–5 business days.**
  - _Requirements: 4.1, 5.1_

- [ ] 23. [MANUAL] MANUAL-01: Get Gemini API key
  - Go to aistudio.google.com. Sign in with a **personal** Google account (not a Workspace account — Workspace accounts do not get the free tier). Click Get API Key → Create API Key. Copy the key and set `GEMINI_API_KEY` in the Railway AI Orchestrator service environment variables. This key is free up to 1,500 requests/day.
  - _Requirements: 8.2_

- [ ] 24. [MANUAL] MANUAL-03: Meta Developer App setup and App Review submission
  - Go to developers.facebook.com → Create App → Type: Business. Add products: WhatsApp, Instagram Graph API, Pages API. Under App Settings → Basic: note `App ID` and `App Secret`; set `WHATSAPP_APP_SECRET` in Railway env. Under WhatsApp → Configuration: set Webhook URL to `https://<orchestrator-domain>/webhooks/whatsapp`, set a Verify Token string, save it as `WHATSAPP_VERIFY_TOKEN` in Railway env. Subscribe to the `messages` field. Submit App Review for permissions: `pages_manage_posts`, `pages_read_engagement`, `instagram_content_publish`, `instagram_basic`, `whatsapp_business_messaging`. **App Review takes 1–5 business days.** (Test mode works for initial testing before approval.)
  - _Requirements: 6.1, 7.1_

- [ ] 25. [MANUAL] MANUAL-04: Railway Object Storage confirmation
  - Confirm whether the existing Management Portal Railway project already has an Object Storage plugin. If yes, the AI Orchestrator service should use the same storage instance with prefix `ai-images/`. If not, add an Object Storage plugin in Railway dashboard. Note the `RAILWAY_BUCKET_NAME`, `RAILWAY_ACCESS_KEY_ID`, `RAILWAY_SECRET_ACCESS_KEY`, and `RAILWAY_ENDPOINT_URL` values. Set all four as environment variables in the AI Orchestrator Railway service.
  - _Requirements: 6.5_

- [ ] 26. [MANUAL] MANUAL-05: Deploy AI Orchestrator as a new Railway service
  - In Railway dashboard → New Project → Deploy from GitHub repo (the new `ai-orchestrator` repo). Link to the **same** Railway Postgres database as the Management Portal (same `DATABASE_URL` internal URL). Set all required environment variables: `DATABASE_URL`, `GEMINI_API_KEY`, `CREDENTIAL_ENCRYPTION_KEY` (generate with `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`), `WHATSAPP_VERIFY_TOKEN`, `WHATSAPP_APP_SECRET`, `GBP_CLIENT_ID`, `GBP_CLIENT_SECRET`, Object Storage vars. Confirm the `/health` endpoint returns `{ status: "ok" }` after deploy. Note the assigned public domain — this is the `<orchestrator-domain>` used in webhook and OAuth URLs above.
  - _Requirements: 1.1, 1.4, 1.5_

- [ ] 27. [MANUAL] MANUAL-06: Register WhatsApp webhook URL in Meta dashboard
  - After the AI Orchestrator is deployed (MANUAL-05), go to the Meta Developer App → WhatsApp → Configuration. Set the Webhook URL to `https://<orchestrator-domain>/webhooks/whatsapp`. Enter the same `WHATSAPP_VERIFY_TOKEN` value. Click Verify — Meta will call `GET /webhooks/whatsapp` and confirm the challenge response. Subscribe to the `messages` field.
  - _Requirements: 7.1_

- [ ] 28. [MANUAL] MANUAL-07: GBP OAuth flow — connect GBP channel in portal Settings
  - After GBP API is approved by Google (MANUAL-02 follow-up), log in to the Management Portal as admin. Go to `/management/ai-orchestrator` → Settings → Channels. Click the Connect button next to the GBP channel. Complete the Google OAuth flow in the browser. Confirm the channel status changes to `connected` in the Channels panel.
  - _Requirements: 11.1_

- [ ] 29. [MANUAL] MANUAL-08: Meta OAuth flow — connect Instagram, Facebook, WhatsApp channels in portal Settings
  - After Meta App Review is approved (MANUAL-03 follow-up), generate a System User token from Meta Business Manager → System Users → Generate Token (this is a long-lived token). Set it as `META_ACCESS_TOKEN` in Railway env. Log in to the Management Portal as admin. Go to `/management/ai-orchestrator` → Settings → Channels. Connect Instagram (confirm the account is a Business or Creator account linked to your Facebook Page), Facebook, and WhatsApp channels. Confirm all three show `connected`.
  - _Requirements: 6.8, 6.9, 11.1_

- [ ] 30. [MANUAL] MANUAL-09: GBP Pub/Sub setup (optional — before January 31, 2027)
  - In Google Cloud, create a Pub/Sub topic e.g. `projects/vaishnaves-ai-orchestrator/topics/gbp-reviews`. Grant `mybusiness-api-pubsub@system.gserviceaccount.com` the Pub/Sub Publisher role on that topic. Create a push subscription pointing to `https://<orchestrator-domain>/webhooks/gbp-notifications`. Call the GBP Notifications API to register the topic for the account. After this, new reviews arrive via push rather than polling. **Required before January 31, 2027** per Google's security update notice.
  - _Requirements: 4.1_

- [ ] 31. [MANUAL] MANUAL-10: Enter branch fact sheets in portal Settings for each branch
  - Log in to the Management Portal as admin or owner. Go to `/management/ai-orchestrator` → Settings → Branch Fact Sheet. For each branch, fill in: opening hours (HH:MM–HH:MM format), address, phone, WhatsApp number, menu highlights (comma-separated), AC surcharge %, parking capacity, event hall availability, and notes. Save each branch. No AI task can be successfully generated for a branch until its fact sheet is complete.
  - _Requirements: 9.1, 9.5_

---

### Epic 11: End-to-end verification

- [ ] 32. Verify health endpoint and Gemini cap counter
  - [ ] 32.1 Call `GET /health` on the deployed AI Orchestrator and verify the response shows all connected channels as `"connected"` and `geminiDailyUsage` is a non-negative integer below 1,400
    - Approve a test task and verify `geminiDailyUsage` increments by 1 on the next `/health` call
    - _Requirements: 1.6, 8.7_
  - [ ]* 32.2 Write an automated assertion that `geminiDailyUsage` never exceeds 1,400 — query `ai_usage_log` after simulating 1,400 `generateText` calls (mocked); assert the 1,401st call receives `rate_limited` and `callCount` stays at 1,400
    - **Property 3: Gemini daily cap is monotonically enforced — count never exceeds 1,400**
    - _Requirements: 8.3_

- [ ] 33. [MANUAL] MANUAL verification checklist — channel end-to-end tests
  - Run these checks after all channels are connected (MANUAL-07, MANUAL-08):
  - **WhatsApp:** Send a test WhatsApp message to the business number. Verify a pending task appears in the portal Approval Queue within 60 seconds. Approve it. Verify the reply is delivered to the sender's WhatsApp within 60 seconds.
  - **GBP review:** Post a test review using a secondary Google account. Verify a pending task appears in the portal within 15 minutes (or within seconds if Pub/Sub is configured). Approve the reply. Verify the reply is visible on Google Maps within a few minutes.
  - **Instagram:** Compose a Social Post from the portal with an AI-generated image. Approve it. Verify the post appears on the connected Instagram Business profile.
  - **Facebook:** Compose a Social Post targeting Facebook. Approve it. Verify the post appears on the connected Facebook Page.
  - _Requirements: 3.3, 4.3, 7.5, 6.4_

- [ ] 34. Final checkpoint — Ensure all automated tests pass
  - Run `npm run test` in both the AI Orchestrator repo and the Management Portal repo. All unit tests and Playwright integration tests must pass. Ask the user if questions arise.

---

## Notes

- Tasks marked `[MANUAL]` require human action outside of code and cannot be executed by an agent. They have no code sub-tasks.
- Sub-tasks marked `*` are optional and can be skipped for a faster MVP (they are property-based and integration tests).
- **Day 1 parallelism:** Tasks 22 (MANUAL-02 GBP), 23 (MANUAL-01 Gemini), 24 (MANUAL-03 Meta), and 25 (MANUAL-04 Object Storage) are all independent and should be started on Day 1 in parallel while the code work begins.
- **Deployment dependency:** Task 26 (MANUAL-05 deploy) can only happen when Epic 1–3 are complete and the repo is push-ready. Tasks 27, 28 depend on Task 26.
- **GBP API approval gate:** Task 28 (MANUAL-07 GBP OAuth) can only happen after Google approves the API access request (Task 22). The GBP channel will show `pending_approval` in the portal until then.
- **Meta App Review gate:** Task 29 (MANUAL-08 Meta OAuth) requires App Review approval (Task 24). Instagram, Facebook, and WhatsApp channels remain in test mode until approval.
- **Branch facts prerequisite:** No useful AI tasks can be generated for a branch until Task 31 (MANUAL-10) is complete for that branch.
- Each task references specific requirements for traceability. Property tests are annotated with their design document property number.
- Checkpoints ensure incremental validation; reach them before moving to the next epic.
- The AI Orchestrator repo uses TypeScript with Vitest for unit tests. The Management Portal uses Vitest (unit) and Playwright (integration) per existing project conventions.

---

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1", "22", "23", "24", "25"] },
    { "id": 1, "tasks": ["2.1", "2.2"] },
    { "id": 2, "tasks": ["2.3", "2.4"] },
    { "id": 3, "tasks": ["3.1", "3.2", "3.3"] },
    { "id": 4, "tasks": ["3.4"] },
    { "id": 5, "tasks": ["3.5", "3.6"] },
    { "id": 6, "tasks": ["4"] },
    { "id": 7, "tasks": ["5.1", "6.1", "7.1"] },
    { "id": 8, "tasks": ["5.2", "6.2", "7.2"] },
    { "id": 9, "tasks": ["8.1", "8.2"] },
    { "id": 10, "tasks": ["8.3"] },
    { "id": 11, "tasks": ["9.1", "9.2"] },
    { "id": 12, "tasks": ["10.1", "10.2"] },
    { "id": 13, "tasks": ["10.3"] },
    { "id": 14, "tasks": ["11.1", "11.2", "11.3"] },
    { "id": 15, "tasks": ["11.4"] },
    { "id": 16, "tasks": ["12.1", "12.2"] },
    { "id": 17, "tasks": ["13.1", "13.2"] },
    { "id": 18, "tasks": ["13.3"] },
    { "id": 19, "tasks": ["14"] },
    { "id": 20, "tasks": ["15.1", "15.2"] },
    { "id": 21, "tasks": ["15.3"] },
    { "id": 22, "tasks": ["16"] },
    { "id": 23, "tasks": ["17.1"] },
    { "id": 24, "tasks": ["17.2"] },
    { "id": 25, "tasks": ["18.1", "18.2"] },
    { "id": 26, "tasks": ["18.3"] },
    { "id": 27, "tasks": ["19"] },
    { "id": 28, "tasks": ["20.1"] },
    { "id": 29, "tasks": ["20.2", "21.1"] },
    { "id": 30, "tasks": ["26"] },
    { "id": 31, "tasks": ["27", "28", "29", "30"] },
    { "id": 32, "tasks": ["31"] },
    { "id": 33, "tasks": ["32.1", "32.2"] },
    { "id": 34, "tasks": ["33"] },
    { "id": 35, "tasks": ["34"] }
  ]
}
```
