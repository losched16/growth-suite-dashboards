# School dashboards — feature inventory and Growth Suite sidebar

Source of truth: `app/` in this repo (87 pages, 196 API routes) on branch `claude/zen-archimedes-uy1uw4`. **Nothing was removed.**
Categories: **RETAIN** (custom school-management feature) · **NATIVE** (candidate to replace with Votel functionality — *Votel capability not verified unless stated*) · **VOTEL-CHANGE** (works today only through GHL/GHL-shaped data; needs a Votel integration change before GHL is retired) · **OBSOLETE** (redundant/dev-only).

All school routes are `https://<dashboards-host>/school/{locationId}/<path>?chrome=embed` when embedded (see EMBEDDING.md). `{locationId}` is today's `schools.ghl_location_id`.

## School-facing pages

| Area | Route (`/school/{locationId}/…`) | What it is | Category | Notes |
|---|---|---|---|---|
| Home | `` (index), `dashboard/{id}`, `{dashboardSlug}`, `{dashboardSlug}/{familyId}` | Configurable dashboard home + widget dashboards (document-tracker, family-hub, student-roster, rosters-hub, enrollment-hub, admissions-tracker, tuition-dashboard, finance, marketing-dashboard, donors, financial-aid, attendance, immunization) | RETAIN (shell) | Individual widgets are classified below |
| Families | `{family-hub}` widget, `families/{id}/forms`, `families/{id}/pickups`, `families/{id}/statement`, `family-hub-settings` | Family 360, forms, authorized pickups, statements | RETAIN; reads contacts via GHL → **VOTEL-CHANGE** | Contact source of truth moves to Votel |
| Students | `{student-roster}` widget, `roster-import`, `roster-settings`, `lunch-roster`, `rosters-hub` | Rosters, CSV import, lunch roster | RETAIN; `roster-import` writes contacts → **VOTEL-CHANGE** | |
| Enrollment | `enrollments/start`, `{enrollment-hub}`, `{admissions-tracker}`, `onboarding` | Start enrollment, enrollment pipeline, onboarding | **VOTEL-CHANGE** (pipelines/opportunities are GHL objects) / **NATIVE** candidate for the pipeline board | Confirm Votel pipeline + API parity first |
| Parent Portal | `votel-forms` | **Parent Portal Forms** (this sprint: one-click publish + tracking) | RETAIN (new) | Flag `VOTEL_FORMS_ADMIN_ENABLED` |
| Parent Portal | `forms`, `forms/new`, `forms/{id}`, `/builder`, `/preview`, `/send`, `/print-all`, `/submissions` | Legacy in-house form builder + submissions | Transitional: **RETAIN until each form is rebuilt natively in Growth Suite**, then **OBSOLETE** | "Do not build another form editor" — this is the old one; do not extend |
| Parent Portal | `teacher-forms` | Staff-facing forms | RETAIN | |
| Parent Portal | `notifications`, `resources` (Important Documents), `website-documents`, `gallery`, `menus`, `menus/edit`, `settings` (Portal settings) | Parent-facing content and branding | RETAIN | |
| Attendance | `attendance-history`, `{attendance}` widget, `{immunization}` widget | Check-in history, compliance | RETAIN | |
| Billing | `payments`, `payments/invoices*`, `payments/products*`, `payments/plans/{id}`, `payments/bulk-tuition`, `{tuition-dashboard}`, `{finance}`, `{financial-aid}` | Tuition, invoices, plans, aid | RETAIN — **no expansion** (out of scope) | Stripe stays as is |
| Staff | `staff-directory`, `staff-requests/*` (inbox, calendar, mine, `{slug}`) | Staff requests workflow | RETAIN | Staff identity: see AUTH-FINDINGS.md |
| Marketing | `{marketing-dashboard}`, `{donors}` widgets | Marketing / donor views | **NATIVE** candidate (Votel CRM) | Votel equivalence unverified |
| Tools | `data-catalog`, `data-migration*`, `dashboards/new` | Data catalog, migration, dashboard builder | RETAIN (operator-ish); `data-migration` **VOTEL-CHANGE** | |
| Auth | `/staff` (sign-in) | Staff magic link | RETAIN | |

## Operator (cross-tenant) pages — never embedded (`frame-ancestors 'none'`)
`/admin`, `/admin/{schoolId}/*` (forms, payments, staff, uploads, roster-import, field-audit, menu-editors, dashboard editor, financial-aid settings), `/admin/onboarding*`, `/admin/schools/new`, `/admin/billing-status`, `/admin/webhook-log` (GHL), `/admin/widget-test` (**OBSOLETE**, dev test page). Category: RETAIN as operator tooling; GHL-specific ones are **VOTEL-CHANGE**.

## API groups
| Group | Category |
|---|---|
| `/api/webhooks/ghl/*` (contact, enroll, deposit, applicant-invite, portal-welcome) | **VOTEL-CHANGE** (replace with Votel webhooks; none verified) |
| `/api/auth/ghl-exchange`, `/api/ghl-menu-config` | **VOTEL-CHANGE** / disabled by `STRICT_STAFF_AUTH` |
| `/api/admin/schools/*/ghl/contact-search`, `sync-from-ghl`, `provision-fields`, `provision-defaults`, `/api/school/ghl-sync`, `donor-ghl-notes`, `/api/admin/enrolled-family-sync`, `/api/cron/sync-all`, `promote-parent2`, `pre-enroll-prospects`, `dedupe-opportunities` | **VOTEL-CHANGE** |
| `/api/export/*` (14 CSV/XLSX exports) | RETAIN |
| `/api/school/*` (attendance, documents, gallery, menus, resources, family, parent admin) | RETAIN |
| `/api/admin/schools/*/payments/*`, `/api/stripe-connect`, `/api/cron/reconcile-payments` | RETAIN, unchanged |
| `/api/quiz-lead`, `/api/website/*` | RETAIN (public site helpers) — owner to confirm |

## Recommended Growth Suite sidebar (Votel custom menu links → one entry per row)
Group labels are Growth Suite navigation; each link is the embedded route.

1. **School Home** — `/school/{id}?chrome=embed`
2. **Families & Students** — Family Hub `/family-hub` · Student Roster `/student-roster` · Rosters `/rosters-hub` · Lunch Roster `/lunch-roster` · Import Roster `/roster-import`
3. **Enrollment** — Enrollment Hub `/enrollment-hub` · Admissions `/admissions-tracker` · Start Enrollment `/enrollments/start`
4. **Parent Portal** — **Parent Portal Forms `/votel-forms`** · Notifications `/notifications` · Important Documents `/resources` · Gallery `/gallery` · Menus `/menus` · Portal Settings `/settings` · Legacy Forms `/forms` *(transitional)*
5. **Attendance & Health** — Attendance `/attendance` · History `/attendance-history` · Immunizations `/immunization`
6. **Tuition & Payments** — Payments `/payments` · Invoices `/payments/invoices` · Plans · Financial Aid `/financial-aid` · Finance `/finance`
7. **Staff** — Directory `/staff-directory` · Requests `/staff-requests/inbox`
8. **Settings** — Family Hub Settings `/family-hub-settings` · Roster Settings `/roster-settings` · Data Migration `/data-migration`

Dashboard slug routes (`/{slug}`) resolve through the existing `{dashboardSlug}` route.
