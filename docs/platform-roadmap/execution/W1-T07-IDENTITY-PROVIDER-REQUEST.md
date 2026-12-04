# W1-T07 — Production identity provider adapter — authorization request

> **Status: Production activation BLOCKED — nonproduction OIDC path implemented.** IAM-01 added provider-neutral discovery, JWKS retrieval and per-request token introspection in `apps/platform-reference/src/oidc-provider-client.ts`; `PLATFORM_AUTH_MODE=oidc` uses the `ProductionOidcAuthenticationAdapter`, explicit `(issuer, subject) → principal_id` records from migration 0072, and the existing `PlatformMembershipResolver`. No email/username matching or implicit identity creation is used. Production-shaped processes still refuse both authentication modes pending production IdP approval and configuration.
>
> **Runtime evidence:** `scripts/test-platform-oidc-keycloak-integration.mjs` starts pinned Keycloak 26.3.5 and PostgreSQL 16 containers on loopback, performs browser authorization-code + PKCE login, validates signed access tokens, resolves an explicitly linked existing principal and multiple enrolled tenants through a dedicated least-privilege DB reader, rotates a real Keycloak RSA signing key, tests membership/permission changes, revokes the token through Keycloak logout/introspection, and refuses when the provider becomes unavailable. This is nonproduction evidence, not production authorization or independent certification.
>
> **Production conditions still open:** an IdP administrator/security owner must approve issuer/client/claims and revocation semantics; secret delivery, operations and production deployment wiring remain unapproved.

## Current state (measured)

- `apps/platform-reference/src/token-directory.ts` maps operator-supplied
  bearer tokens to a server-resolved principal. Tokens are compared by SHA-256
  digest with `timingSafeEqual`; the principal is not trusted from the token
  payload.
- `apps/platform-reference/src/server.ts` retains the reference token mode and
  also accepts the provider-neutral OIDC adapter when explicitly configured in
  nonproduction. Production-shaped startup remains fail-closed.
- The directory is loaded from `PLATFORM_REFERENCE_TOKENS` at boot; rotation
  requires a restart, and there is no revocation API.
- Membership and permissions are already resolved server-side
  (`PlatformMembershipResolver` and the tenancy policy engine), which is the
  correct shape for an IdP adapter.

## Requested authorization

| Item | Request |
| --- | --- |
| IdP | A non-production tenant in the organization's identity provider (or a disposable local provider) with OIDC discovery |
| Client registration | One confidential client with a fixed audience for the platform reference application, plus a test public client if a browser cookie flow is required |
| Claims | Issuer, audience, `sub`, `exp`, `nbf`, `iat`, `kid`, and an application/installation binding claim agreed by the security owner (for example `vib_application_id`) |
| Revocation | Either an introspection endpoint or an agreed short access-token TTL plus a revocation signal; the decision is the security owner's |
| Test principals | Three test users: member of test tenant A, member of test tenant B, and a user with no membership |
| Secrets | Client secret and any introspection credential delivered out-of-band, never committed; a `.env` name will be agreed before use |
| Owners | Project Owner authorized disposable local provider testing for IAM-01; production issuer/client/revocation activation still requires IdP administrator and security review owner approval |

## Implemented nonproduction contract

1. **`OidcPrincipalVerifier`** in `apps/platform-reference/src/`:
   - fetch and cache JWKS from the issuer with a bounded TTL and `kid` lookup;
   - accept only the configured algorithms (RS256/ES256); reject `none`, HMAC
     and unknown keys;
   - verify signature, `iss`, `aud`, `exp`, `nbf` and `iat` with a small clock
     skew;
   - require the application binding claim to equal the application id and the
     installation binding claim to equal `PLATFORM_INSTALLATION_ID`;
   - derive the principal id from `sub` only after verification; never from a
     caller-supplied body or header.
2. **Principal resolution** stays server-side: membership is read through the
   membership reader for `(application, principal)`; disabled membership yields
   401/403; permissions come from the policy engine and the membership record,
   not from token claims.
3. **Revocation:** configured OIDC introspection is checked on every request,
   bound to the verified issuer/subject-derived principal, and fails closed on
   provider outage. This is the nonproduction adapter contract only; production
   revocation selection remains an open owner/security decision.
4. **Cookie/session (only if the browser flow is in scope)**: an
   `HttpOnly`, `Secure`, `SameSite=Lax` cookie carrying an opaque session id,
   server-side session storage, CSRF token, and logout that revokes the session.
   No token is stored in `localStorage`.
5. **Mode/activation boundary:** `PLATFORM_AUTH_MODE=reference` remains
   reference-only; OIDC mode is available for nonproduction configuration only.
   Both modes are refused in production-shaped runs until production IdP
   configuration and owner/security gates are separately satisfied.

## Deny matrix to be proven

| Case | Expected |
| --- | --- |
| Valid token, membership in tenant A | 200, only tenant A rows |
| Valid token, membership in tenant B | 200, only tenant B rows |
| Valid token, no membership | 403 |
| Tampered signature / unknown `kid` | 401, no handler call |
| Wrong issuer | 401 |
| Wrong audience | 401 |
| Expired / `nbf` in the future | 401 |
| `alg: none` or HS256 token signed with the public key material | 401 |
| Application binding claim missing or different | 401 |
| Installation binding claim different | 401 |
| Membership disabled during the token lifetime | 403 |
| Revoked token (introspection or deny-list) | 401 |
| Revocation service unavailable | 503/401 fail closed, never allow |
| Cookie flow: missing CSRF token | 403 |
| Cross-tenant request with tenant A token | 403/404, no data disclosure |

## Remaining production work

The reference application can use a configured nonproduction OIDC issuer and
requires `PLATFORM_OIDC_IDENTITY_READER_DATABASE_URL` for the dedicated
read-only identity/scope resolver. Migration 0072 stores explicit, auditable
links to existing principal IDs; migration 0073 stores explicit, auditable
installation/application/tenant bindings. Both fail closed when absent, are
owner-provisioned, and support one-way revocation. Neither migration grants
runtime privileges; the dedicated reader role is provisioned separately with
SELECT on only these two tables. Exact recovery approval and transaction-bound
revalidation remain open D02-C02 work. Production remains refused pending
issuer/client registration, revocation semantics, secret delivery, operations,
and security review.

## Risks and limits

| Risk | Mitigation |
| --- | --- |
| JWT library/key-confusion bugs | Algorithm allowlist, explicit `kid` lookup, no `jwt.decode` trust, negative tests above |
| Token replay after revocation | Introspection or short TTL plus deny-list, decided by the security owner |
| Session fixation | Rotate session id on login, server-side storage, logout invalidation |
| IdP lock-out during tests | Separate test tenant and test client; production client untouched |
| Secret leakage | Out-of-band delivery, never committed; scanner check before push |
| The reference app is not the production gateway | This adapter proves the platform contract; the organization's gateway still needs its own review |

## Exit criteria

1. Adapter committed with the deny matrix above as executable tests against the
   approved IdP tenant (or a pinned local provider image). **Partially met:**
   the offline deny matrix runs with generated RSA/EC keys and a static JWKS;
   no live provider is exercised.
2. Revocation semantics accepted in writing by the security owner. **Open.**
3. Reference token mode cannot be enabled in a production-shaped configuration.
   **Met at boot:** `assertReferenceAuthenticationMode` refuses reference mode
   when `NODE_ENV=production` or `PLATFORM_ENVIRONMENT` is production-shaped,
   and refuses `PLATFORM_AUTH_MODE` values other than `reference`; a spawned
   process is proven to stop before reading any database URL.
4. No secret appears in git history or logs. **Met for this increment:** tests
   generate ephemeral keys in memory and commit no secret.

The adapter still cannot be certified until the IdP owner supplies the issuer,
client, claims, revocation choice and live test principals.

Until then W1-T07 remains **Pending — blocked by authorization**, and Wave 1
remains **NO-GO**.
