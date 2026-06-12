# AI Chroney — AI Workspace Platform

AI Chroney is an AI-powered customer engagement platform for jewelry businesses, offering an AI chatbot widget, multi-channel support, visual product search, and CRM integration.

## Run & Operate

```bash
npm run dev       # Start development server (port 5000)
npm run build     # Production build
npm run db:push   # Push schema changes to database
```

**Required Environment Variables:**
- `DATABASE_URL`
- `ENCRYPTION_KEY` (32+ char)
- `COOKIE_SECRET` (required in production)
- `APP_DOMAIN` (required for AWS/custom servers)
- Third-party API keys (e.g., `OPENAI_API_KEY`, `WHATSAPP_*`)

**Health Checks:**
- `GET /health` — liveness only, always 200 if process is up. Use for AWS load-balancer health checks.
- `GET /health/ready` — readiness, runs subsystem self-tests (PDF rasterizer). Returns 503 if degraded. Use for deploy gating, not LB liveness.

## Stack

- **Frontend**: React 18, Vite, TypeScript, TailwindCSS, Radix UI, Wouter
- **Backend**: Node.js, Express, TypeScript (tsx)
- **Database**: PostgreSQL (Neon, pgvector), Drizzle ORM
- **AI**: OpenAI, Google Gemini
- **Storage**: Cloudflare R2 / AWS S3 compatible

## Where things live

- `client/`: React frontend source. `client/src/App.tsx` (main app), `client/src/pages/` (page components).
- `server/`: Express backend source. `server/index.ts` (entrypoint), `server/routes/` (API routes), `server/services/` (business logic), `server/db.ts` (DB connection).
- `shared/`: Shared code. `shared/schema.ts` (Drizzle DB schema), `shared/dto/` (Data Transfer Objects).
- `public/`: Static assets.
- **DB Schema**: `shared/schema.ts`
- **API Contracts**: Defined within `server/routes/`
- **Configurable Document Types**: Schema in `shared/schema.ts`, API at `/api/whatsapp/document-types`, Admin UI at `/admin/document-type-editor`.
- **Custom CRM Integration**: Schema in `shared/schema.ts` (`crm_store_credentials`), Admin UI at `/custom-crm-settings`.
- **Per-business OTP / MSG91 Settings**: Schema in `shared/schema.ts` (`messaging_credentials`, auth key AES-256-GCM encrypted), routes in `server/routes.ts` (`/api/admin/otp-settings` GET/PUT + `/test-send`), Admin UI at `/admin/otp-settings`. The Smart Lead Training card deep-links to it and disables "Verify with OTP" until MSG91 is configured.
- **K12 Education Mode**: Schema in `shared/schema.ts`, Routes in `server/routes/k12.ts`, Frontend at `client/src/pages/K12Content.tsx`.
- **Job Portal**: Schema in `shared/schema.ts`, Routes in `server/routes/jobPortal.ts`, Frontend at `client/src/pages/JobPortalJobs.tsx`.

## Architecture decisions

- **Frontend/Backend Co-location**: Frontend and backend are served together on port 5000, with Express serving the Vite dev server in development.
- **Expand-Only Database Schema**: New columns must be nullable or have a server-side default. Columns are logically deprecated, not physically removed, to ensure backward compatibility for database restores.
- **Hybrid CRM Field Mapping**: Utilizes `default_crm_field_key` in lead field definitions as a suggestion, with `custom_crm_field_mappings` as the execution source of truth, enabling multi-CRM support.
- **K12 Content Resolver Abstraction**: `K12ContentResolver` interface allows swapping between internal and external curriculum content sources.
- **Voice Mode Context Continuity**: Prior text conversation history is injected into inline voice sessions for full context retention, validating `textConversationId` for security.
- **Per-business OTP credentials with env fallback**: The OTP service first looks up `messaging_credentials` for the business; if present and complete, it instantiates a `Msg91OtpProvider` from those (decrypted) creds. Otherwise it falls back to the platform-level env provider. Per-business creds are NOT cached — admins can rotate at any time and provider instantiation is cheap.
- **Pre-chat OTP gate (Task #23)**: When `mobile.enabled` + `captureStrategy='start'` + `mobile.otpEnabled` are all true AND MSG91 is configured (per-biz or env), the widget renders a phone-entry modal before any chat. The flow is: phone modal → `POST /api/chat/widget/otp/start` (creates conversation with `awaiting_verification=true`, opens a per-(business+visitor+phone) `pg_advisory_xact_lock` for race safety, issues OTP) → OTP modal → unlock. The gate predicate is centralised in `derivePreChatOtpGate(businessAccountId)` in `server/services/otp/index.ts` and surfaced as `requirePreChatOtp` + `phoneValidation` on `/api/widget-settings/public`. Server-side, the SSE stream refuses to invoke the model whenever `awaiting_verification=true` (emits `conversation_id` + `otp_state` + `done` and returns). When a visitor types a phone mid-chat (bypassing the modal), `autoDetectAndCaptureLead` issues `OtpService.issueChallenge` directly so the "all required fields collected" lead-override never causes the OTP to be silently skipped.

## Product

- AI Chatbot widget for e-commerce with multi-channel support (WhatsApp, Instagram, Facebook).
- Visual product search.
- Customer journey management.
- CRM integration with configurable field mappings and per-store authentication.
- Configurable document extraction and validation (Aadhaar, PAN, etc.).
- K12 Education Mode: AI tutor with curriculum content (subjects, chapters, topics, notes, videos, questions) and image upload for questions.
- Job Portal Mode: Job listings, applicant tracking, AI recruitment chatbot with resume parsing, job matching, and external job import.
- ElevenLabs TTS Voice Integration for premium voice experiences.

## User preferences

- _Populate as you build_

## PDF rasterization

PDFs uploaded by WhatsApp customers (bank statements, Aadhaar, PAN, combined multi-doc PDFs) are rasterized to JPEGs via `server/services/pdfRenderer.ts` using **mupdf** (pure WASM — no system binaries, no native deps, AWS-portable). Each page is sent to gpt-4o-mini for classification + extraction. Guardrails: 15MB file cap, 6-page cap, 8MP per-page cap, 20s soft timeout, configurable `PDF_RENDER_CONCURRENCY` env (default 3). On infra failure the customer sees an honest *"having trouble processing your PDF"* message rather than a misleading content-rejection.

## Gotchas

- **First Startup Credentials**: On first startup, a default superadmin is created. Check startup logs for the password or set `SUPERADMIN_USERNAME`/`SUPERADMIN_PASSWORD` env vars.
- **ElevenLabs Fallback**: If an ElevenLabs voice is selected but the API key is missing, the system falls back to OpenAI's shimmer voice.
- **K12 AI Tooling**: When `k12EducationEnabled` is true, AI tools for K12 content are *always* included, and the AI is instructed to *always* call `fetch_k12_topic` before answering academic questions.
- **MSG91 OTP Template Body Is Preview-Only**: The actual SMS body sent to visitors is whatever MSG91 renders for the configured DLT `templateId`. The `otpTemplateBody` field in `messaging_credentials` is shown in the admin settings as a preview so admins can see what their visitors should receive — it does NOT override what MSG91 sends. Keep this field in sync with your DLT-approved template body.

## Pointers

- **Drizzle ORM Documentation**: [https://orm.drizzle.team/docs/overview](https://orm.drizzle.team/docs/overview)
- **OpenAI API Documentation**: [https://platform.openai.com/docs/overview](https://platform.openai.com/docs/overview)
- **ElevenLabs API Documentation**: [https://elevenlabs.io/docs](https://elevenlabs.io/docs)
- **Neon PostgreSQL**: [https://neon.tech/docs/](https://neon.tech/docs/)
- **TailwindCSS Documentation**: [https://tailwindcss.com/docs](https://tailwindcss.com/docs)