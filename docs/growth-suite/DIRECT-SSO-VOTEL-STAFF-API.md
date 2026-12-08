# Votel staff APIs — actual read-only test results (sandbox, 2026-12-08)

GET requests only, through the sandbox's authorized API credential (injected by the agent proxy; never printed). Only response **structure** and enumerations were recorded; no names/emails/ids are stored here. Base: `https://app.votel.ai/api`.

| Endpoint | Result |
|---|---|
| `GET /api/users` | 200 JSON `{users[], total_count, can_add_users, available_roles[], current_role}` |
| `GET /api/roles` | 200 JSON `{roles[]}` — each role has `id, name, description, is_system, require_2fa, auto_logout_minutes, contacts_* / departments_member_only / bookings_assigned_only flags, user_count, timestamps` and `permissions` = flat map of **483** `"<section>:<verb>": bool` (verbs `create|view|update|delete`) |
| `GET /api/permissions/catalog` | 200 JSON `{sections[139], verbs[4]}`; each section `key,label,icon,parent,verbs,linked_to_parent,implies_parent,restricted_grant,caller_may_change` |
| `GET /api/users?status=… / ?role=… / ?id=…`, `?limit=2` | 200, but with one staff member in the sandbox it **cannot be shown whether filters or pagination are honored** |
| `/api/users/me`, `/api/me`, `/api/users/current`, `/api/users/permissions`, `/api/permissions/effective`, `/api/permissions/me` | **404** — no per-user effective-permissions endpoint found |

## What the APIs expose
| Need | Finding |
|---|---|
| Stable staff identity | `users[].id` is a UUID. **Verified:** its SHA-256-12 equals the `user_id` fingerprint in the real SSO token (and `sub`), so the SSO `user_id` is the API user id **within this tenant**. Cross-tenant stability: **not tested** (one tenant available) → keep identity tenant-scoped `(tenant_id, user_id)`. |
| Current tenant membership | The credential is scoped to **one** account: `/users` lists only that tenant's staff. There is no `tenant_id` field in a user object and no tenant selector observed. Membership of tenant T is therefore "listed by a credential belonging to T". Each school therefore needs **its own API credential** (or Votel must confirm an agency key can read sub-accounts) — `api_credential_ref` is per integration. |
| Active/deactivated | `users[].status` (sandbox value `active`), `sign_in_locked_reason`, `invitation_status`, `invitation_sent_at/expires_at`. Only `active` observed; the full status vocabulary is **unverified** → anything other than exactly `active` (and no lock reason, no pending invitation) is denied. |
| Current role | `users[].role` (`owner` for the account owner; `is_account_owner: true`). `available_roles` lists assignable roles (`admin`, `viewer` here). |
| Effective permissions | **Role-level only**: `roles[].permissions`. `GET /roles` in this account lists only system roles `admin` and `viewer` — **no `owner` role definition** (owner is a flag/role string with no permission map), so owner permissions cannot be resolved from the API → owner gets **no** Votel-sourced features. Per-user overrides: no endpoint found, so none can be honored. Custom roles: none present to observe; if returned by `/roles` they resolve the same way. |

## Verified limitations (exact)
1. No per-user effective-permissions endpoint (6 candidate paths 404).
2. Owner has no resolvable permission set.
3. Pagination, filtering and the status vocabulary cannot be confirmed with a single staff member; the implementation denies when the user is not in the returned page while `total_count > users.length`.
4. Credential scope for child/sub-accounts, rate limits and the webhook signing scheme are unverified (webhooks were not exercised).
5. Cross-tenant `user_id` stability is untested.

## Needed from you / Votel
A second fictional sub-account with its own sandbox API credential and at least 2–3 staff (one deactivated, one invited, one custom role, one viewer) so status values, filters/pagination, custom-role resolution and cross-tenant ids can be tested; Votel's webhook delivery/signature docs; confirmation whether one agency key may read child-account users/roles.
