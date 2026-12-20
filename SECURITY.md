# Security Policy

## Reporting a Vulnerability

If you discover a security issue in Revive, please report it privately to the maintainer (or via GitHub Security Advisories) rather than opening a public issue.

## Built-In Hardening

- Passwords hashed with `scrypt` (`N=16384, r=8, p=1`) and timing-safe comparisons.
- Stateless HMAC-SHA256 `HttpOnly; SameSite=Lax` session cookies with `sessionVersion` revocation.
- Bounded LRU+TTL rate-limiting map with both per-`(IP, username)` and global per-IP throttling.
- Origin header validation on mutating API routes and strict CSP/framing/MIME headers.
- Owner-scoped preview paths (`/previews/<ownerId>/<previewId>/<file>`) and optional `STRICT_PRIVACY=1` (prevents admins from browsing other users' private media).
- SSRF protection on user webhooks with **DNS-pinned IP HTTPS requests** (blocks DNS-rebinding TOCTOU) and optional `BLOCK_PRIVATE_WORKERS=1`.
- Certificate-fingerprint-pinned TLS between Revive and remote GPU workers.
- EXIF/GPS/text metadata stripped from restored photos on upload.

## Production SaaS Checklist (Before Opening to the Public)

- Set `TRUST_PROXY=1`, `STRICT_PRIVACY=1`, `BLOCK_PRIVATE_WORKERS=1`, `RETENTION_DAYS=7` (or `30`), and `QUOTA_GB_PER_USER`.
- Put object storage (Cloudflare R2 / S3), managed PostgreSQL, Redis, automated content safety screening (CSAM/NSFW), DMCA intake, and billing in place — see [docs/CLOUD_ARCHITECTURE.md](docs/CLOUD_ARCHITECTURE.md).
