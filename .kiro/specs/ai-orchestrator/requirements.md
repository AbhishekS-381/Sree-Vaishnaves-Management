# Requirements Document

## Introduction

This feature introduces an AI Orchestrator — a standalone Railway service separate from the management portal and the POS service. It automates and centralises the digital marketing and customer communication workload for Hotel Vaishnavi Classic and Hotel Sree Vaishnaves (Kannur, Kerala).

The orchestrator connects to the Gemini Developer API (free tier) for text generation and image generation, the Google Business Profile (GBP) API for review replies and post publishing, the Meta Graph API for Instagram and Facebook post publishing, and the WhatsApp Business Cloud API for inbound customer message handling. It also exposes an approval UI embedded in the existing management portal at `/management/ai-orchestrator`, giving operators a single queue to review, edit, approve, or reject every AI-generated action before anything is published.

The service starts in full human-approval mode. Auto-approve rules can be enabled per channel per content category by an admin, progressively increasing automation as operator confidence grows. All generated content, approval decisions, and publish outcomes are logged for audit.

The northstar deployment topology is three independent Railway services: (1) Management Portal, (2) POS Service, (3) AI Orchestrator. This spec covers service (3) only.

**Scope boundaries — this feature does NOT include:**
- Payment gateway or delivery platform integration.
- Customer-facing self-service or chatbot on the restaurant website.
- AI video generation (deferred to a later phase once image generation is stable).
- Twitter/X, YouTube, or any platform beyond GBP, Instagram, Facebook, and WhatsApp.
- Automatic posting without at least one human-approval gate being traversed first on any new channel.

---

## Glossary

- **AI_Orchestrator**: The standalone Railway Node.js service introduced by this spec. Hosts background jobs, webhook receivers, the Gemini client, and publishing adapters.
- **Management_Portal**: The existing Next.js Railway service at `/management/*`. Hosts the approval UI for the orchestrator via the `/management/ai-orchestrator` module.
- **Approval_Queue**: The list of AI_Tasks in `pending` state waiting for a human decision in the Management_Portal.
- **AI_Task**: A single unit of AI-generated work — one review reply, one social post, or one WhatsApp reply draft — with a lifecycle state: `pending` → `approved` → `published` / `failed`; or `pending` → `rejected`; or directly `generation_failed` (Gemini error), `rate_limited` (daily cap reached), `blocked` (missing Branch_Fact_Sheet), `expired` (WhatsApp 24-hour window closed), `cancelled` (channel disconnected). Auto-approved tasks skip `pending` and move directly from creation to `approved`.
- **Channel**: One of the four integration targets: `gbp_review`, `gbp_post`, `instagram`, `facebook`, `whatsapp`.
- **GBP**: Google Business Profile — the Google-managed listing for each branch.
- **GBP_Review**: A customer review submitted on Google Maps / Google Search for a branch.
- **GBP_Post**: A timed Update, Offer, or Event post published to the branch's GBP listing.
- **Social_Post**: A single post published to Instagram and/or Facebook containing a caption and an AI-generated image.
- **WhatsApp_Message**: An inbound customer message received via the WhatsApp Business Cloud API.
- **WhatsApp_Reply**: An outbound text message sent in response to a WhatsApp_Message, within the 24-hour customer service window.
- **Gemini_Client**: The module in the AI_Orchestrator that wraps the Google Gemini Developer API (`@google/generative-ai`), selecting the appropriate model (Flash for routine tasks, Pro for sensitive 1★–3★ replies) and injecting branch facts.
- **Branch_Fact_Sheet**: A per-branch structured document (address, phone, hours, menu highlights, parking, AC/Non-AC pricing note, event hall availability) used as context when generating AI content. Stored in the shared Postgres `json_store`.
- **Auto_Approve_Rule**: A configuration record per channel × content category that, when enabled, allows the AI_Orchestrator to publish an AI_Task without human review. Restricted to `admin` role to enable.
- **Content_Category**: The classification of an AI_Task used for auto-approve scoping: `positive_review_reply` (4★–5★), `negative_review_reply` (1★–3★), `social_image_post`, `whatsapp_service_reply`.
- **Publish_Adapter**: A module in the AI_Orchestrator responsible for calling one external API (GBP, Instagram, Facebook, or WhatsApp) to deliver an approved AI_Task.
- **Review_Poller**: The background job in the AI_Orchestrator that periodically fetches new GBP reviews and creates AI_Tasks for unanswered ones.
- **Post_Scheduler**: The background job in the AI_Orchestrator that publishes approved GBP_Posts and Social_Posts at their scheduled time.
- **Webhook_Receiver**: The HTTP endpoint in the AI_Orchestrator that receives inbound WhatsApp messages from Meta and creates AI_Tasks for them.
- **Shared_DB**: The Railway Postgres instance shared between all three Railway services, accessed via `DATABASE_URL`. All inter-service state passes through this database — no direct HTTP calls between services.
- **Postgres_Advisory_Lock**: A session-level lock acquired via `SELECT pg_advisory_lock(key)` on the Shared_DB, used to serialise cross-service writes to `json_store` collections that both the AI_Orchestrator and Management_Portal may write concurrently.
- **GBP_Notifications**: The Google Cloud Pub/Sub-based push notification system provided by the GBP Notifications API, which delivers new review events in real time. Used as the preferred alternative to polling where available.
- **IST**: Indian Standard Time (Asia/Kolkata), used for all date/time display and scheduling logic.

---

## Requirements

### Requirement 1: Standalone AI Orchestrator Service

**User Story:** As a developer, I want the AI Orchestrator to run as an independent Railway service so that it can be deployed, scaled, and maintained without affecting the Management Portal or the POS service.

#### Acceptance Criteria

1. THE AI_Orchestrator SHALL be a standalone Node.js (Express or Hono) service deployable to Railway independently of the Management_Portal and POS services.
2. THE AI_Orchestrator SHALL connect to the Shared_DB using the same `DATABASE_URL` environment variable and the same `drizzle-orm/postgres-js` driver used by the Management_Portal.
3. THE AI_Orchestrator SHALL NOT expose any routes that duplicate Management_Portal functionality — all operator-facing UI remains in the Management_Portal at `/management/ai-orchestrator`.
4. THE AI_Orchestrator SHALL start and remain healthy when only `DATABASE_URL`, `GEMINI_API_KEY`, and at least one channel credential are present; missing optional channel credentials SHALL disable that channel gracefully with a startup log warning rather than crashing.
5. IF `DATABASE_URL` or `GEMINI_API_KEY` are absent at startup, THEN THE AI_Orchestrator SHALL exit with a non-zero code and a clear error message.
6. THE AI_Orchestrator SHALL expose a `GET /health` endpoint returning `{ status: "ok", channels: { gbp, instagram, facebook, whatsapp } }` where each channel value is `"connected"`, `"disabled"`, or `"error"`.

---

### Requirement 2: Shared Database Contract

**User Story:** As a developer, I want the Management Portal and AI Orchestrator to coordinate through the shared Postgres database so that no direct HTTP coupling exists between services.

#### Acceptance Criteria

1. THE AI_Orchestrator SHALL read and write AI_Tasks using three new `json_store` collections: `ai_tasks.json`, `ai_channels.json`, and `ai_auto_approve_rules.json`.
2. THE AI_Orchestrator SHALL use Postgres_Advisory_Lock (`pg_advisory_lock`) on a deterministic integer key per collection before performing any read-modify-write operation on `ai_tasks.json`, `ai_channels.json`, or `ai_auto_approve_rules.json`, ensuring cross-service write safety between the AI_Orchestrator and Management_Portal processes. The in-process `withTransaction` mutex SHALL additionally be used within each service to serialise concurrent requests inside that process.
3. THE Management_Portal SHALL read AI_Task state from the Shared_DB directly and SHALL NOT make HTTP calls to the AI_Orchestrator to render the approval UI.
4. WHEN the Management_Portal writes an approval or rejection decision to `ai_tasks.json`, THE AI_Orchestrator SHALL detect the state change on its next polling cycle (maximum 60-second lag) and act on it.
5. THE AI_Orchestrator SHALL record a `publishedAt` timestamp and `publishResult` (success payload or error message) on each AI_Task after a publish attempt, readable by the Management_Portal without additional API calls.

---

### Requirement 3: Approval Queue UI in the Management Portal

**User Story:** As an owner or admin, I want a single screen in the management portal where I can see all pending AI-generated actions, review them, edit if needed, and approve or reject before anything is published.

#### Acceptance Criteria

1. THE Management_Portal SHALL provide an `/management/ai-orchestrator` module visible in the navigation to `admin`, `owner`, and `manager` roles, with a badge showing the count of `pending` AI_Tasks relevant to the user's scope. `admin` and `owner` see tasks across all branches; `manager` sees only tasks for their assigned branch.
2. THE Management_Portal SHALL display each pending AI_Task with: channel name, content category, branch name, the full generated content (reply text, post caption, image preview, or WhatsApp message), the source that triggered it (review snippet, incoming WhatsApp message text, or scheduled post prompt), and the time it was generated.
3. WHEN a Session_User approves an AI_Task, THE Management_Portal SHALL update `AI_Task.state` to `approved` in the Shared_DB; the AI_Orchestrator SHALL then publish it via the appropriate Publish_Adapter within 60 seconds.
4. WHEN a Session_User rejects an AI_Task, THE Management_Portal SHALL update `AI_Task.state` to `rejected` and record the rejecting user's ID and a mandatory rejection reason of at least 5 characters.
5. THE Management_Portal SHALL allow a Session_User to edit the generated content of a `pending` AI_Task before approving it, with the edit recorded as `humanEdited: true` on the task.
6. THE Management_Portal SHALL display AI_Tasks grouped by channel with sub-tabs: Pending, Approved (last 7 days), Rejected (last 7 days), Published (last 7 days).
7. WHILE an AI_Task is in `published` state, THE Management_Portal SHALL show the external platform link (GBP review URL, Instagram post URL, or Facebook post URL) where available.
8. THE Management_Portal SHALL restrict the ability to enable or disable Auto_Approve_Rules to `admin` role only; `owner` and `manager` roles may approve and reject tasks but cannot change auto-approve settings.
9. THE Management_Portal SHALL render the Approval_Queue in a mobile-first layout — each pending AI_Task SHALL be actionable (approve, reject, edit) with no horizontal scrolling required on a 375px viewport, as the primary operator reviews tasks on a phone.

---

### Requirement 4: Google Business Profile — Review Reply Automation

**User Story:** As an owner, I want the system to automatically draft replies to new Google reviews and queue them for my approval so that every review gets a timely, personalised response without me having to monitor Google Maps manually.

#### Acceptance Criteria

1. THE Review_Poller SHALL check for new unanswered GBP reviews for each connected branch at a configurable interval (default 15 minutes, minimum 5 minutes) using the GBP Reviews API; WHERE the GBP Notifications API (Pub/Sub) is configured for the account, THE AI_Orchestrator SHALL prefer push notifications over polling to reduce API quota usage.
2. WHEN a new unanswered GBP_Review is detected, THE AI_Orchestrator SHALL generate a reply draft using the Gemini_Client, injecting the Branch_Fact_Sheet, the review text, and the star rating as context.
3. THE Gemini_Client SHALL use `gemini-2.0-flash` for 4★–5★ reviews and `gemini-1.5-pro` for 1★–3★ reviews.
4. THE AI_Orchestrator SHALL create an AI_Task with `channel: gbp_review`, assign the appropriate Content_Category (`positive_review_reply` or `negative_review_reply`), and set state to `pending`.
5. IF an Auto_Approve_Rule exists and is enabled for the matching Content_Category, THEN THE AI_Orchestrator SHALL set state directly to `approved` and publish without entering the Approval_Queue, except that `negative_review_reply` auto-approve SHALL NOT be enabled by default and SHALL require explicit admin confirmation to activate.
6. THE Gemini_Client SHALL generate review replies that: cite one specific detail from the review text, stay under 200 words, do not repeat the reviewer's name more than once, and include the branch WhatsApp number sourced from the Branch_Fact_Sheet as a contact option.
7. IF the GBP API returns an error when posting a reply, THEN THE AI_Orchestrator SHALL mark the AI_Task as `failed`, record the error, and retry up to 3 times with exponential backoff before stopping.
8. THE AI_Orchestrator SHALL not create duplicate AI_Tasks for the same GBP review — if an AI_Task already exists for a given `reviewId`, it SHALL skip that review.
9. THE Management_Portal SHALL surface a GBP API access status indicator in the Channels settings panel; IF the GBP Cloud project has not yet been approved by Google (quota = 0 QPM), THEN the indicator SHALL display a pending-approval notice with a link to the GBP API contact form, and the GBP channel SHALL remain in `disabled` state until approval is confirmed.

---

### Requirement 5: Google Business Profile — Post Publishing

**User Story:** As an owner, I want to schedule and publish weekly GBP posts from the management portal so that the listing stays active without manually logging into Google Business Profile each week.

#### Acceptance Criteria

1. THE Management_Portal SHALL allow an `admin` or `owner` to compose a GBP_Post with a caption (max 1,500 characters), a post type (`update`, `offer`, or `event`), a scheduled publish time in IST, and an optional AI-generated image.
2. WHEN an `owner` or `admin` requests an AI-generated image for a GBP_Post, THE AI_Orchestrator SHALL generate it using the Gemini Imagen 3 model with a prompt derived from the post caption and Branch_Fact_Sheet.
3. THE AI_Orchestrator SHALL add the composed GBP_Post as an AI_Task with state `pending`, requiring approval before scheduling.
4. WHEN an approved GBP_Post reaches its scheduled publish time, THE Post_Scheduler SHALL publish it to the GBP listing via the Business Profile API and update the AI_Task state to `published`.
5. IF a GBP_Post publish fails, THEN THE AI_Orchestrator SHALL mark the task `failed`, log the error, and notify via the Approval_Queue UI with a retry option.
6. THE AI_Orchestrator SHALL enforce the GBP limit of one active post at a time per listing by checking for an existing active post before publishing and warning the operator if one is already live.

---

### Requirement 6: Instagram and Facebook Post Publishing

**User Story:** As an owner, I want to publish AI-generated image posts to Instagram and Facebook from the management portal so that both social profiles stay visually active with minimal effort.

#### Acceptance Criteria

1. THE Management_Portal SHALL allow an `admin` or `owner` to compose a Social_Post with a caption, one or both target platforms (Instagram, Facebook), a scheduled publish time in IST, and an AI-generated or manually uploaded image.
2. WHEN an AI-generated image is requested for a Social_Post, THE AI_Orchestrator SHALL use Gemini Imagen 3 with a food-photography style prompt appropriate to the branch and caption context.
3. THE AI_Orchestrator SHALL create one AI_Task per platform selected (e.g. composing for both Instagram and Facebook creates two linked AI_Tasks sharing the same image asset).
4. WHEN an AI_Task for a Social_Post is approved and its scheduled time is reached, THE Post_Scheduler SHALL publish it to the target platform via the Meta Graph API.
5. THE AI_Orchestrator SHALL upload generated images to Railway Object Storage and use the resulting public URL when calling the Meta Graph API — image data SHALL NOT be held in memory at publish time.
6. THE AI_Orchestrator SHALL delete images from Railway Object Storage for AI_Tasks that are `rejected` or `failed` after a 7-day grace period, and SHALL delete images for `published` tasks after 90 days to prevent unbounded storage growth.
7. IF the Meta Graph API returns an authorisation error, THEN THE AI_Orchestrator SHALL mark the task `failed`, log the error with the full API response, and surface a re-authentication prompt in the Management_Portal settings for that channel.
8. THE AI_Orchestrator SHALL respect Instagram's requirement that the connected account is a Business or Creator account and SHALL surface a clear error if the account type check fails.
9. THE Management_Portal SHALL provide a Settings tab within `/management/ai-orchestrator` where an `admin` can connect or disconnect each Meta channel by initiating the OAuth flow and storing the resulting long-lived page access token.

---

### Requirement 7: WhatsApp Business — Inbound Message Handling

**User Story:** As an owner, I want the system to receive WhatsApp messages from customers, draft a contextual reply using AI, and queue it for my approval so that no customer inquiry goes unanswered.

#### Acceptance Criteria

1. THE AI_Orchestrator SHALL expose both a `GET /webhooks/whatsapp` endpoint (for Meta's one-time challenge-response verification handshake using `hub.mode`, `hub.verify_token`, and `hub.challenge` query parameters) and a `POST /webhooks/whatsapp` endpoint (for inbound message delivery), validating each POST request's `X-Hub-Signature-256` header using the `WHATSAPP_APP_SECRET` environment variable before processing its payload.
2. WHEN an inbound WhatsApp_Message is received, THE AI_Orchestrator SHALL create an AI_Task with `channel: whatsapp`, the message text, the sender's phone number (masked to last 4 digits in the UI), and state `pending`.
3. THE AI_Orchestrator SHALL generate a WhatsApp_Reply draft using the Gemini_Client with the Branch_Fact_Sheet injected, covering common inquiry topics: hours, location, menu highlights, AC/Non-AC pricing, parking, event hall availability, and parcel orders.
4. THE AI_Orchestrator SHALL only send WhatsApp_Replies within the 24-hour customer service window from the last customer message; IF the window has closed, THEN THE AI_Orchestrator SHALL mark the task `expired` and NOT attempt to send.
5. WHEN a WhatsApp_Reply AI_Task is approved within the 24-hour window, THE AI_Orchestrator SHALL send it via the WhatsApp Business Cloud API within 60 seconds of approval.
6. THE AI_Orchestrator SHALL deduplicate inbound messages — if a `wamid` (WhatsApp message ID) has already been processed, it SHALL acknowledge the webhook and take no further action.
7. THE Management_Portal SHALL display the full inbound message text and the AI-drafted reply side-by-side in the Approval_Queue, with the remaining time in the 24-hour window shown as a countdown.
8. IF an Auto_Approve_Rule is enabled for `whatsapp_service_reply`, THEN THE AI_Orchestrator SHALL send the reply without human review; this rule SHALL be disabled by default.

---

### Requirement 8: AI Content Generation with Gemini

**User Story:** As a system, I want all AI-generated content to be contextually accurate for the branch, within safe output boundaries, and cost-free within the Gemini Developer API free tier.

#### Acceptance Criteria

1. THE Gemini_Client SHALL inject the relevant Branch_Fact_Sheet into every prompt to ensure generated content references correct hours, address, phone, menu items, parking, and pricing.
2. THE AI_Orchestrator SHALL use only models available on the Gemini Developer API free tier (`gemini-2.0-flash`, `gemini-1.5-pro`, `imagen-3`) and SHALL log a warning if a model is unavailable on the free tier before falling back to the next available free-tier model.
3. THE AI_Orchestrator SHALL enforce a daily request cap of 1,400 Gemini API calls across all channels (staying below the 1,500/day free tier limit with a 100-request safety buffer) and SHALL pause new AI_Task generation with a `rate_limited` status when the cap is reached, resuming at midnight IST.
4. THE Gemini_Client SHALL apply output safety filters: generated text SHALL NOT contain competitor names, pricing claims not in the Branch_Fact_Sheet, promotional discount offers not approved by an admin, or content that could be construed as a complaint admission without management sign-off.
5. THE AI_Orchestrator SHALL store every Gemini prompt and raw response in the AI_Task record for audit and debugging, retaining this data for 90 days.
6. WHEN a Gemini API call fails due to a network error or rate limit, THE AI_Orchestrator SHALL retry up to 3 times with exponential backoff (2s, 4s, 8s) before marking the AI_Task as `generation_failed`.
7. THE AI_Orchestrator SHALL track cumulative Gemini API usage per day in the Shared_DB and expose the current day's count in the `GET /health` response.

---

### Requirement 9: Branch Fact Sheet Management

**User Story:** As an admin, I want to maintain an accurate fact sheet for each branch so that AI-generated content always reflects current hours, prices, and offerings.

#### Acceptance Criteria

1. THE Management_Portal SHALL provide a Branch Fact Sheet editor within `/management/ai-orchestrator` Settings, accessible to `admin` and `owner` roles, with fields for: opening hours, address, phone number, WhatsApp number, menu highlights (comma-separated), AC surcharge percentage, parking capacity, event hall availability (boolean), and a free-text notes field (max 500 characters).
2. THE Branch_Fact_Sheet SHALL be stored per branch in the Shared_DB `json_store` as `ai_branch_facts_<branchId>.json`.
3. WHEN a Branch_Fact_Sheet is saved, THE AI_Orchestrator SHALL use the updated values on all subsequent Gemini prompts without requiring a service restart.
4. THE Management_Portal SHALL validate that opening hours are in `HH:MM–HH:MM` IST format and that the AC surcharge is a positive integer between 1 and 50.
5. IF a Branch_Fact_Sheet does not exist for a branch when an AI_Task is created, THEN THE AI_Orchestrator SHALL mark the task `blocked` and surface a prompt in the Management_Portal to complete the fact sheet before proceeding.

---

### Requirement 10: Auto-Approve Rules

**User Story:** As an admin, I want to gradually enable automatic publishing for low-risk content categories so that routine tasks (like positive review replies) publish without daily manual intervention once I trust the output quality.

#### Acceptance Criteria

1. THE Management_Portal SHALL provide an Auto-Approve configuration panel in `/management/ai-orchestrator` Settings, accessible to `admin` role only, listing one toggle per Content_Category per channel.
2. ALL Auto_Approve_Rules SHALL default to disabled (off) at first setup.
3. WHEN an Auto_Approve_Rule is enabled for `positive_review_reply`, THE AI_Orchestrator SHALL automatically approve and publish replies to 4★–5★ GBP reviews without entering the Approval_Queue.
4. THE Management_Portal SHALL require a secondary confirmation step (a typed confirmation phrase) before enabling auto-approve for `negative_review_reply` or `whatsapp_service_reply`, given the higher risk of these categories.
5. WHEN an Auto_Approve_Rule is disabled, all in-flight `pending` AI_Tasks for that channel × category SHALL remain in the queue and require manual approval; they SHALL NOT be automatically published.
6. THE AI_Orchestrator SHALL log every auto-approved publish action to `audit_logs.json` with the auto-approve rule ID, task ID, channel, and timestamp.

---

### Requirement 11: Channel Configuration and Credentials

**User Story:** As an admin, I want to connect and disconnect each external channel from the management portal so that credentials are managed centrally and each channel can be toggled without code changes.

#### Acceptance Criteria

1. THE Management_Portal SHALL provide a Channels settings panel within `/management/ai-orchestrator` where an `admin` can view the connection status of each channel (GBP, Instagram, Facebook, WhatsApp) and initiate connection or disconnection.
2. THE AI_Orchestrator SHALL store channel credentials (OAuth tokens, access tokens, verify tokens) encrypted at rest in the Shared_DB `ai_channels.json` collection, never in environment variables alone after initial setup.
3. WHEN a GBP OAuth token is within 7 days of expiry, THE AI_Orchestrator SHALL surface a re-authentication warning in the Management_Portal navigation badge and in the Channels settings panel.
4. WHEN a channel is disconnected by an admin, THE AI_Orchestrator SHALL stop creating new AI_Tasks for that channel and SHALL mark all `pending` AI_Tasks for that channel as `cancelled`.
5. THE AI_Orchestrator SHALL validate each channel credential on startup and on a daily schedule, updating the channel status in the Shared_DB so the Management_Portal reflects current connectivity without polling the external APIs itself.
6. THE Management_Portal SHALL display the last successful publish timestamp per channel in the Channels settings panel.

---

### Requirement 12: Audit Logging and Observability

**User Story:** As an admin, I want a complete audit trail of every AI-generated action, approval decision, and publish outcome so that I can review what was sent in my business's name.

#### Acceptance Criteria

1. THE AI_Orchestrator SHALL write an audit entry to `audit_logs.json` for every state transition of an AI_Task: `created`, `approved`, `rejected`, `published`, `failed`, `expired`, `auto_approved`.
2. Each audit entry SHALL include: task ID, channel, content category, branch ID, actor (user ID for human actions, `"system"` for automated actions), previous state, new state, timestamp in IST, and a summary of the content (first 100 characters of generated text or image prompt).
3. THE Management_Portal SHALL display the audit log for AI_Tasks within the Published and Rejected sub-tabs, with the actor name resolved from the users collection.
4. THE AI_Orchestrator SHALL cap `audit_logs.json` at 3,000 entries (consistent with the existing audit log cap in the Management_Portal) and SHALL rotate the oldest entries when the cap is reached.
5. THE AI_Orchestrator SHALL emit structured JSON logs to stdout for Railway's log aggregation, including at minimum: timestamp, service name (`ai-orchestrator`), log level, channel, task ID (where applicable), and message.
