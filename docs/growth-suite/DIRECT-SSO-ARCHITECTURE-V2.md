# Direct Votel SSO — Votel-authoritative staff provisioning and multi-school integration registry (DESIGN ONLY)

Status: architecture only. **Nothing here is implemented or enabled.** Phase 2/3 stay blocked until (a) the live bindings test passes (menu item UUID configured) and (b) the Votel user, role and permission APIs below are verified against real, fictional-tenant responses. Supersedes the staff-membership parts of `DIRECT-SSO-PHASE2-3.md` §2 (that document's token contract §1 and session design §3 still stand). Staging/fictional data only; production, DNS, GHL and live schools untouched.

All Votel API facts below are **reported, unverified** and are marked `[V?]`. Every `[V?]` becomes a test in §9 before use.

## 1. Principles
1. **Votel decides who the person is, whether the account is active, and what they may do; the Growth Suite decides which school a tenant maps to and enforces everything server-side.** Local data is a *cache plus explicit mapping*, never a second hand-maintained membership list.
2. A signature proves only "Votel says user U launched item I for tenant T". Access additionally requires a **fresh, independently fetched** Votel answer (API, not the token) that U is an active member of T with a known permission.
3. **Fail closed.** Unknown permission, unknown role, inactive/unverified staff, API error/timeout/schema drift, stale cache beyond TTL, or ambiguous mapping ⇒ deny (and audit). Never "allow because we couldn't check".
4. **Never link or trust by email.** Email/name are display only.
5. **Tenant-scoped identity**: the identity key is `(tenant_id, user_id)` until cross-account `user_id` stability is verified (§9-T2). No cross-school inference from a shared `user_id`.
6. Unverified JWT claims may only *select a candidate verification configuration* (§6); they never grant anything.

## 2. Data model (local; all server-side)
```
votel_integration            registry of trusted embeds (§6)
votel_integration_secret     versioned signing secrets (secret-store refs, never plaintext in DB)
votel_tenant_school          tenant_id (PK) -> school_id, status(active|suspended|pending), mapped_by, mapped_at, source(admin|import)
votel_staff_identity         (tenant_id, user_id) PK -> status mirror, role_key, perms_hash, perms_checked_at, last_event_at, source(webhook|reconcile|live)
votel_role_policy            role_key -> local_ceiling (permission set the Growth Suite will ever honor), reviewed_by, reviewed_at
votel_permission_map         votel_permission_key -> local_capability, reviewed (unknown keys = no capability)
votel_sync_state             per-tenant cursors, last_full_reconcile_at, last_error, circuit state
votel_auth_audit             every decision: verified ids (fingerprinted), decision, reason code, snapshot age
```
There is **no per-school staff grant table to maintain.** The only manual/explicit artifacts are: tenant→school mapping (§4), role/permission→capability policy (reviewed once, versioned, global), and the integration registry (§6). `votel_staff_identity` rows are created and updated only from Votel (webhook/reconcile/live), never typed by an admin. A pending "agency" cross-school access (support staff of the parent tenant) is a separate, explicit policy: `parent_tenant` may be granted access to child tenants only through an allowlisted mapping row, never inferred from `parent_tenant_id` in a token.

## 3. Authorization decision (every launch and every session refresh)
Inputs: verified `tenant_id, user_id, item_id, aud, user_role` (from the verified token).
1. Resolve integration/secret and verify the token (§6); bind item/aud/tenant to that configuration.
2. `votel_tenant_school[tenant_id]` must be `active` and unique → `school_id`. Else deny.
3. Obtain a **staff status snapshot** for `(tenant_id, user_id)`:
   * fresh cache (age ≤ T_fresh, default 5 min) updated by webhook/reconcile, **or**
   * live `GET /api/users` lookup `[V?]` — mandatory when the cache is older than T_fresh or for *sensitive* operations (§5).
4. Require: Votel status = active/joined (not invited, deactivated, removed, unknown), role in `votel_role_policy`, and the token's `user_role` equals the API role (a mismatch ⇒ deny + reconcile; the API wins, the token is only a hint).
5. Compute **effective capabilities** = intersection of (Votel effective permissions mapped via `votel_permission_map`) and (role local ceiling). Unmapped permission keys contribute nothing. Empty set ⇒ deny.
6. The school is always the mapped `school_id`; never accepted from query/body. Result: `{school_id, capabilities, snapshot_age}`. Cache only the *decision inputs*, not a decision.

`owner`/`super_admin` get a role ceiling like any other role; they **do not** gain other schools or unmapped permissions. `team_member`, `viewer` and **custom roles** are denied until a `votel_role_policy` row exists (unknown role ⇒ fail closed).

## 4. Provisioning model (automated, no per-school manual staff approval)
* **School onboarding is the only human step:** map `tenant_id → school_id` once (bulk import of Votel sub-accounts into `pending`, an admin reviews/activates in bulk, comparing tenant name only as a display aid). This is explicit mapping and already exists conceptually (`votel-sso-seed.sql`).
* **Staff appear automatically** the first time Votel reports them as active for a mapped tenant (via webhook or live lookup). No approval queue per school: the Votel side (who is invited/active/role/permissions) is the approval. What the Growth Suite still controls globally: the role policy and permission map. A new permission or custom role that nobody has mapped yields *no access* and is surfaced on an admin "unmapped permissions" report.
* **Deprovisioning is automatic**: `team_member_removed|deactivated` (webhook), a reconcile that no longer lists the user, or a failed live check ⇒ access ends on the next request (§7).
* Local sessions never outlive Votel status: a session re-validates membership at most every T_session_recheck (default 5 min) and on every sensitive operation.

## 5. Sensitive operations — live check required
Operations that change money, records, or other staff (publish to portal, form version change, bulk send, data export, family record edit, any permission-affecting action) require a **live Votel verification inside the request** (status + effective permission), with a hard timeout (e.g. 2 s). Timeout/5xx/schema error ⇒ deny the sensitive action (read-only low-risk views may continue on a cache ≤ T_stale_max, default 15 min, only if the integration policy allows). Capability→sensitivity classes live in the local capability table, not in Votel.

## 6. Multi-school integration registry and secret rotation
```
votel_integration:   id, label, environment(staging|prod), audience(origin), allowed_item_ids[], tenant_scope(any|list|parent+children),
                     status(active|disabled), created_at
votel_integration_secret: integration_id, version, secret_ref, state(active|next|retiring|revoked), not_before, not_after, secret_encoding(utf8)
```
Verification algorithm (no claim is trusted before the signature check):
1. Parse the **unverified** header/payload *only* to read `item_id` (and `aud`) as a **lookup key**. Look up candidate integrations where `item_id ∈ allowed_item_ids` (exact match) and `audience` equals our own origin for this deployment. No candidate ⇒ reject (same generic response as a bad signature; rate-limited by IP).
2. Collect candidate secrets (state `active|next|retiring`, within validity window), bounded (e.g. ≤4). Try HS256 verification with each, constant-time, no early logging of which.
3. After a valid signature, **re-bind**: `payload.aud == integration.audience`, `payload.item_id ∈ integration.allowed_item_ids`, `payload.iss == expected`, and `tenant_id` allowed by `tenant_scope` *and* mapped in `votel_tenant_school`. A valid signature from the wrong item/audience/tenant is rejected.
4. Replay (`jti`, per integration), lifetime, impersonation, rate limits as in Phase 1.
Rotation: add `next`, switch Votel, observe successful verification with `next`, mark old `retiring` with `not_after`, then `revoked`. Overlap is bounded; a revoked secret is never tried. Because a template may or may not mint per-item secrets, **we make no assumption**: the registry supports one secret shared by many item ids *or* one per item/tenant, decided by test (§9-T3). Secrets live only in the secret store/sensitive env; the DB holds references; reports show fingerprints only.

## 7. Webhooks + reconciliation + live checks (three layers)
* **Webhooks** `[V?]` (`team_member_invited|joined|removed|role_changed|deactivated|reactivated|sign_in_changed`, `role_permission_changed`): receiver is unauthenticated-by-session, so it must verify Votel's webhook authenticity (signature/secret per Votel docs — to be confirmed; if no signature exists, treat the webhook as a *hint only* that triggers an authenticated API re-fetch and never trusts the payload). Idempotent by event id; out-of-order tolerant (use event timestamp, then re-fetch). `role_permission_changed` invalidates all snapshots for that role. Deactivation/removal events immediately mark identities inactive (fail-closed direction is safe to apply from a hint).
* **Reconciliation:** scheduled per mapped tenant (e.g. every 15–60 min, staggered; full nightly): pages `GET /api/users`, `GET /api/roles`, `GET /api/permissions/catalog` `[V?]`, diffs against `votel_staff_identity`, fixes drift, alerts on unknown roles/permissions, rate-limit aware (backoff, circuit breaker per tenant). Missed webhooks are therefore bounded by the reconcile interval.
* **Live checks** at launch refresh, when cache is stale, and for sensitive operations (§5).
Failure policy: any layer failing never *grants* access; only a successful fresh read can. Safe direction is always deny.

## 8. Threats considered
Forged/expired token; wrong-item/audience token (registry re-bind); email-spoof linking (no email linking); stale membership (webhook+reconcile+live); webhook spoof/replay (verify or hint-only + idempotency); API outage (fail closed, sensitive ops denied); custom-role/permission drift (unknown ⇒ no access + report); cross-school via shared `user_id` (tenant-scoped identity); parent-tenant overreach (explicit allowlist only); secret leak/rotation (versioned, overlap-bounded, fingerprints only); enumeration (generic errors, rate limits); audit evasion (every decision logged with reason + snapshot age).

## 9. Verification plan before any implementation (fictional tenants only; read-only calls, no paid resources)
| # | Test | Pass criteria |
|---|---|---|
| T1 | Live bindings test with the real item UUID | all bindings pass, `access_granted=false` |
| T2 | `user_id` stability: same person in two tenants | decides tenant-scoped (assume NOT stable until proven) vs global |
| T3 | Secrets per template/item/tenant | same vs distinct secret across inherited items/tenants (registry design handles both) |
| U1 | `GET /api/users`: auth method, tenant scoping (does it need a tenant/location header or a per-tenant key?), pagination, fields (id, status, role, permissions?), filtering by id | deterministic, per-tenant, status values enumerated |
| U2 | Can it answer "is user X active in tenant T" cheaply and authoritatively? | single-user lookup or filterable list; latency measured |
| U3 | Status vocabulary (invited/joined/deactivated/removed) vs webhook events | mapping documented; unknown ⇒ deny |
| R1 | `GET /api/roles`: built-in vs custom; are effective permissions per role returned? | role→permissions resolvable |
| P1 | `GET /api/permissions/catalog`: stable permission keys; granularity vs our capabilities | `votel_permission_map` drafted |
| P2 | Per-user *effective* permissions (role + overrides)? Is there an endpoint, or is it role-only? | known; if role-only, overrides cannot be honored ⇒ ceiling by role |
| W1 | Webhook delivery: signature/secret scheme, retries, ordering, event ids, payload content | verified-authentic or hint-only decided |
| W2 | Latency from Votel change → webhook → local deny | measured; sets T_fresh |
| A1 | API key scope: one agency key for all child tenants vs per-tenant keys; rate limits | decides reconcile scheduling and secret handling |
| S1 | Does the staff `user_id` in the SSO token equal `users[].id` in the API? | must be true to bind identity; otherwise no API-backed authorization |
Open question for Votel (blocking S1/U2/P2/W1/A1): documentation or sample responses for the endpoints and webhooks above, the webhook signing scheme, and whether the existing API key can read users/roles/permissions of child tenants.

## 10. Preserved and unchanged
Existing dashboards, embedded layouts, strict staff authentication, parent portal publishing/custom domains/credentials/records, native Votel form integration, enrollment tracking, verified writeback, standalone staff authentication fallback and the Growth Suite Connect bridge code all remain. This design replaces *manual* staff membership maintenance only after §9 passes; until then local `school_staff` remains authoritative and no new access path is enabled.

## 11. Implementation status (staging, deny-by-default) — see also `DIRECT-SSO-VOTEL-STAFF-API.md`
Implemented as library code + tests (no route wired, flags off, migration `120_votel_direct_authz.sql` written but **not applied**): registry candidate/secret selection with rotation states, post-verification tenant/item/audience binding, Votel staff directory (live `/users` + `/roles`), feature-level authorization with explicit local grants, sensitive-live-check rule, opaque partitioned sessions with idle/absolute expiry, periodic membership recheck, revocation, session cap and cross-school isolation. Real-API findings change §3/§9: **no per-user effective permissions endpoint; owner has no role permission map; credentials appear tenant-scoped** (one credential per integration). Automatic staff provisioning, webhook receiver and reconcile job remain unbuilt.
