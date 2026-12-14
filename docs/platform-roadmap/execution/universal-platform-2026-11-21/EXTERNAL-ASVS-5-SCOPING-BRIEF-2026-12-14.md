# External OWASP ASVS 5.0.0 Level 2 Assessment — Scoping Brief & RFP

**Target:** Vibress Core CMS & Code-First Application Platform (`M00–M08`, `1.2.0-rc.1`)  
**Repository:** `vibress/vibress` (self-hostable TypeScript/Node 24 monorepo: Fastify API, Next.js Web, Vite Admin/Portal SPAs, BullMQ Worker, PostgreSQL 16 + FORCE RLS, Redis 7, S3/MinIO)  
**Spend Status:** **NO SPEND AUTHORIZED** — Request for competitive binding quotations only.

## 1. Engagement Scope
- **Standard:** OWASP ASVS 5.0.0 Level 2 (grey-box / white-box with full repository access, OpenAPI contracts, and disposable non-owner PG16 staging deployment).
- **In-Scope Surfaces (Core M00–M08):**
  1. Staff/Admin authentication, Argon2id/session cookies, CSRF/Origin enforcement (`requireStaffSession`, `requirePermission`, `validateOrigin`), OIDC/JWKS integration.
  2. Multi-tenant & multi-publication isolation: PostgreSQL 16 `FORCE ROW LEVEL SECURITY` (`0064`), non-owner runtime role (`NOSUPERUSER NOBYPASSRLS`), `FUNCTION EXECUTE` allowlist (`R26`), `security_invoker = true` views (`R35`), legacy CMS dual-identity (`0061` immutable).
  3. Public content, Portal member auth (magic-link/session), Studio collaborative editor (Lexical/Yjs), media upload & S3 signed URLs, webhook HMAC verification.
  4. Tier-1/Tier-2 plugin sandbox boundary (`@vibress/plugin-sdk` + Bubblewrap IPC/quotas) and tenant offboarding/legal-hold orchestrator (`M02-E11`).
  5. Release supply chain: Cosign OCI signatures, CycloneDX SBOMs, SLSA build provenance, `scripts/install.sh`.
- **Out of Scope:** `M09–M12` (frozen/disabled), `M04 Batch 03 Runtime` (disabled, HTTP 503), `DELTA-08` (disabled), `P07-RC-C` (disabled).

## 2. Mandatory Deliverables
1. ASVS 5.0.0 Level 2 requirement-by-requirement verification matrix (Pass / Fail / N/A with evidence).
2. Prioritized finding report (CVSS v4.0 + reproduction steps + exact code/config references).
3. One (1) remediation verification retest included in fixed-fee quote.
4. Executive summary & signed Letter of Attestation suitable for `M08-E01` archival.

## 3. Quotation Requirements (Vendor Response)
Please provide a binding fixed-fee quotation covering: (a) total fee + retest inclusion, (b) timeline & start availability, (c) assessor qualifications & methodology (manual vs. automated split), (d) staging environment prerequisites, and (e) NDA/confidentiality terms.
