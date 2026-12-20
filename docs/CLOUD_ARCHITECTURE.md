# Cloud SaaS Architecture Blueprint

The repository runs cleanly **self-hosted on a single machine or VPS** out of the box (zero npm dependencies, per-job atomic JSON files, local disk, optional self-hosted GPU workers).

When transitioning Revive into a **public multi-tenant SaaS**, swap these four external-infrastructure layers (each requires cloud credentials/accounts not bundled here):

1. **Object Storage (Zero Egress): Cloudflare R2 / Backblaze B2 / S3**
   - Replace VPS chunk staging (`lib/uploads.js`) with **presigned multipart uploads** directly from the browser to R2.
   - Store FFV1/restored intermediates and final 4K/8K outputs in R2 with lifecycle TTL rules (auto-delete after 7–30 days).
   - Never relay 100–300 GB of FFV1 segments through the web server; let GPU workers read and write directly via presigned URLs.

2. **Database & Queue: PostgreSQL + Redis (BullMQ / Temporal)**
   - Replace per-job files (`data/jobs/*.json`) and `users.json` with PostgreSQL tables: `users`, `uploads`, `jobs`, `segments`, `shots`, `color_pins`, `credit_ledger`.
   - Use Redis/BullMQ for distributed segment fan-out, fair-share scheduling across multiple API replicas, and WebSocket/SSE pub-sub.

3. **Autoscaling Serverless GPU Fleet (Modal / RunPod Serverless)**
   - Package `gpu-worker/` as a pre-warmed container image (with model weights cached on network volume or baked into the image) so cold starts drop below ~10 seconds.
   - Keep `SeedVR2` / `FlashVSR` / `DDColor` / `SAM 2` resident in VRAM.
   - Retain manual cert-pinned workers as an optional **Bring Your Own GPU** pro feature.

4. **SaaS Trust, Billing & Growth**
   - **Auth:** Google OAuth, email verification, forgot-password tokens, optional 2FA (`ALLOW_SIGNUP=1` is already available for basic self-hosted signup).
   - **Billing:** Stripe (global) / Razorpay (India) credit packs (estimate → reserve → charge actual frames → auto-refund on failure). Avoid unlimited monthly plans for 2-hour movies.
   - **Safety & Legal:** Automated CSAM/NSFW screening before processing, DMCA takedown contact, legal entity details in Terms/Privacy, Sentry error tracking, and OpenTelemetry cost-per-minute metrics.
