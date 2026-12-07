# Native School Management Experience — Acceptance (staging)

Branch `claude/zen-archimedes-uy1uw4` in both repos. Staging only, fictional data only. No PR, no merge, no production change, no DNS change, GHL untouched.

## Capability matrix

| Capability | Status |
|---|---|
| Feature inventory, recommended sidebar, direct routes | Done — `FEATURE-INVENTORY.md` |
| Embedded layout (`?chrome=embed`, persisted by partitioned cookie) | Works today; verified hosted at 1280px and 390px, no horizontal overflow |
| Embedding restricted to authorized origins (CSP `frame-ancestors`) | Works today; allowed origin renders, other origin blocked; `/admin` and `/login` are `'none'` |
| Strict staff auth (`STRICT_STAFF_AUTH=true`): no location-ID session minting, `ghl-exchange` → 410, forged `embed_token` → redirect to `/staff` | Works today (hosted) |
| Cross-school denial (Maple session on LOC-HARBOR in embed) | Works today (hosted) |
| "Log in once" from Growth Suite sidebar | **Depends on unverified Votel functionality** (signed user identity). Today's Lax staff cookie is not sent in a cross-site iframe, so staff sign in once inside the frame. See `AUTH-FINDINGS.md` (Options A/B/C, questions for Votel). Option B (partitioned persistent session) is designed, not built |
| Parent Portal Forms: discovery → compatibility → safe defaults → publish in one click | Works today (hosted); incompatible form shows explanation and no publish button |
| Version-change review gate | Unit-tested; hosted simulation not run |
| Enrollment tracker uses latest submission per assignment/family/student | Unit-tested (8 regression tests); history untouched; hosted tracker re-screenshot not repeated after the final build |
| Duplicate submission protection (hosted, Sarah sandbox contact) | Passed — see below |

## Hosted duplicate-submission test (sandbox contact only)
1. Sarah changed allergy "Peanuts" → "Peanuts, dup-test"; the exact multipart POST was replayed 3× concurrently with the same idempotency key. Result: exactly **one** new `votel_submissions` row (`synced`), one Votel write, only that field changed.
2. Fresh render, identical value (new idempotency key): new row resolved to `no_changes`; no Votel write; 3 concurrent replays added no rows.
3. Restored to "Peanuts"; Sarah's and Michael's Votel contacts are identical to the pre-test snapshots.

Write safeguards stayed on (allowlist limited to the two sandbox contacts).

## Hosted publish test (fixed build)
Republishing the Johnson family created no new assignment; Smith per-student republish reused the existing assignment; no stray rows. Test assignments were set back to `unpublished` (history kept); only the original Johnson assignment is published.

## Acceptance steps (protected staging; Vercel login required)
1. Staff: request a magic link at `/staff` for the fictional Maple admin; open `/school/LOC-MAPLE/votel-forms`.
2. Open a form card → choose family, scope, year, deadline, required → **Publish to Parent Portal**; repeat to see "already published".
3. Embedded: `…/school/LOC-MAPLE/staff-directory?chrome=embed` inside a frame from an origin in `GROWTH_SUITE_FRAME_ANCESTORS`.
4. Parent: sign in to the portal as the fictional Johnson parent, submit the form, confirm the dashboard Tracking row reflects the latest submission.

## Production owner actions (not done here)
- Set `STRICT_STAFF_AUTH=true`.
- Set `GROWTH_SUITE_FRAME_ANCESTORS` to the exact Growth Suite origins (no wildcards).
- Obtain Votel answers on signed-identity/SSO (`AUTH-FINDINGS.md`) before relying on single sign-on.
