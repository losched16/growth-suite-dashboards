// Per-school settings (schools.settings jsonb, migration 071) — the
// data-driven replacement for what used to be hardcoded school-id sets
// sprinkled through the code. Absent keys fall back to the platform
// defaults below, so a brand-new school needs zero setup to behave sanely
// and every behavior is opt-in from the school Settings page.

import { query } from '@/lib/db';

export interface SchoolSettings {
  // Active academic year, e.g. '2026-27'. Drives enrollment rows, payment
  // plans, and the year the portal stamps on submissions.
  academic_year: string;
  // Pipeline stage that unlocks parent-portal account creation. null = any
  // active parent can create a login (ungated).
  portal_gate_stage: string | null;
  // Auto-assign a random 8-digit Student ID to active students missing one
  // (written to the contact first, then mirrored).
  auto_student_ids: boolean;
  // Nightly Parent-2 → own-contact promotion for email marketing.
  promote_parent2: boolean;
  // When non-empty: the promotion (Parent 2 contact + "Parent 1"/"Parent 2"
  // tags) only runs for families with an open/won opportunity in one of
  // these pipeline stages (case-insensitive name match) or a currently
  // enrolled student. List every qualifying stage — "Offer Accepted and
  // later" is spelled out because stage order also holds negative stages
  // (rescinded, declined, wait list). Empty = every family (original
  // behavior). Forward-only: already-promoted families are left as they are.
  promote_parent2_stages: string[];
  // true = tag/promote parents ONLY once a child is Enrolled; pipeline stages
  // (even Pending / Offer Accepted) and Pre-Enrolled children don't qualify.
  // Overrides promote_parent2_stages. Default false.
  promote_parent2_enrolled_only: boolean;
  // Label new prospects "Pre-Enrolled": a blank student status becomes
  // Pre-Enrolled while the child's card sits before the portal gate stage
  // (see lib/sync/pre-enroll-prospects.ts). Stage names to leave alone
  // (cancelled, no-show, declined, wait list…) go in pre_enroll_exclude_stages.
  pre_enroll_prospects: boolean;
  pre_enroll_exclude_stages: string[];
  // Copy the application survey's generic "Requested Start Date" onto Student 1's Initial Start
  // Date for Pre-Enrolled / Pending children whose date is still blank
  // (see lib/sync/application-start-date.ts). Default off.
  copy_requested_start_date: boolean;
  // When non-empty: only contacts carrying one of these tags become roster
  // families ("withdrawn" keeps the family but marks students withdrawn).
  roster_tag_filter: string[];
  // Per-student enrollment status for tag-filtered rosters (opt-in). When
  // true, each student's OWN "Student N Enrollment Status" field decides:
  // "Enrolled" -> enrolled, "Withdrawn" -> withdrawn, anything else (incl.
  // blank) -> not counted. Blank deliberately does NOT mean enrolled — the
  // office marks every student explicitly, so one child can withdraw while a
  // sibling stays enrolled. When false, the roster tag alone marks every
  // student on the contact enrolled (the original all-or-nothing behavior).
  per_student_enrollment_status: boolean;
  // CRM sidebar items to hide for this school's sub-account (GHL has no
  // native per-location menu toggle). Values are GHL sidebar element ids
  // without the "sb_" prefix (e.g. 'payments', 'opportunities'). Applied by
  // the agency Custom JS snippet, which fetches /api/ghl-menu-config/{loc}.
  ghl_hidden_menu: string[];
  // Collapse the same child across co-parent contacts into ONE student.
  // For schools whose GHL has each parent as a SEPARATE contact that both
  // list the family's children (no household link), the sync would otherwise
  // create a student row per parent → duplicates. When true, families that
  // share a student (same name + compatible DOB) are merged into one family
  // with both parents and one copy of each child. Default false — every
  // school that uses one-contact-per-family is unaffected (no shared students
  // → no-op). Name-collisions with DIFFERENT DOBs are left separate.
  merge_coparent_students: boolean;
  // EXPLICIT co-parent linkage: the GHL custom-field key holding a shared
  // "household id". When set, families whose PRIMARY contact carries the same
  // non-empty value in this field are collapsed into one family (both parents,
  // one copy of each child) — the source-of-truth alternative to inferring
  // co-parents from matching student names (merge_coparent_students). The
  // operator controls exactly which contacts pair up by writing the same id on
  // both. null/empty = off. Takes precedence over merge_coparent_students when
  // both are set. Does NOT gate the roster (unlike family_fields.householdId) —
  // a contact without a value simply stays its own family.
  coparent_household_field: string | null;
  // Poll GHL Documents & Contracts for completed (signed) documents each
  // sync cycle: flips the matching per-student tracking field (e.g. a
  // signed "AZ Emergency ... Card - S2" sets Student 2 AZ Card=Complete on
  // the primary contact) so the Portal Forms tracker greens automatically.
  // Opt-in per school.
  ghl_documents_sync: boolean;
  // Auto-fill Student N Program Name from the grade code when blank
  // (Leslie sets only Grade Level). Opt-in per school.
  derive_program_from_grade: boolean;
  // Office emails alerted when a student's enrollment status transitions
  // to Enrolled (lib/sync/enrollment-notifications). Empty = feature off
  // (the status ledger is still maintained so enabling later never
  // back-blasts old enrollments).
  enrollment_notification_emails: string[];
  // Student data mirrored onto the student's opportunity card each sync so
  // the pipeline can be filtered by it (lib/sync/opportunity-student-fields).
  // Map of student metadata key → opportunity custom field id, e.g.
  // { "grade_level": "<field id>" }. Empty = feature off.
  opportunity_student_fields: Record<string, string>;
  // Keep a frozen (attributes_only) family graph current WITHOUT a rebuild:
  // every cron tick, each open card at an Enrolled stage is checked against
  // the roster and the sync adds what's missing — a new family, a newly
  // enrolled sibling, a co-parent entered in the Parent 2 fields — and
  // upgrades a prospect whose card reached Enrolled. Insert/upgrade only;
  // nothing is ever deleted or rebuilt. Anything it can't resolve safely
  // (bad source data, ambiguous matches) is alerted, not guessed
  // (lib/sync/enrolled-family-sync). Off = the enrollment trigger runs only
  // for billing-active schools, as before.
  auto_create_enrolled_families: boolean;
  // Admissions schools that run their application + document collection in
  // the parent portal: lets the applicant-invite webhook (a GHL workflow on
  // the "ready to apply" stage) create a parent-only portal family for the
  // contact and email the invite. Off = the webhook does nothing for this
  // school (lib/sync/create-applicant-family, api/webhooks/ghl/applicant-invite).
  applicant_invites: boolean;
  // Show the "Edit layout" button on bare embeds (?chrome=none) too. Off by
  // default: no-sidebar links get shared with teachers, who shouldn't
  // rearrange the office's dashboards. Opt in when the links stay with
  // office staff (Wooster).
  edit_layout_in_embeds: boolean;
  // The school runs kiosk check-in/out (parent + pickup-person PINs). On by
  // default (existing behavior); off hides every PIN control in the office
  // views — the roster's family panel and the office pickups page.
  kiosk_enabled: boolean;
  // Build the roster's Allergy column (+ "Allergies only" filter and the
  // allergies-by-classroom view) from portal-form answers when the GHL
  // allergy field is empty (lib/forms/form-allergies). Off by default.
  roster_allergy_from_forms: boolean;
}

// GHL sidebar items the Custom JS snippet can hide (docs/ghl-menu-snippet.js).
// `key` = the element id without the `sb_` prefix. Community-stable ids.
export const GHL_MENU_ITEMS: Array<{ key: string; label: string }> = [
  { key: 'launchpad', label: 'Launch Pad' },
  { key: 'dashboard', label: 'Dashboard' },
  { key: 'conversations', label: 'Conversations' },
  { key: 'calendars', label: 'Calendars' },
  { key: 'contacts', label: 'Contacts' },
  { key: 'opportunities', label: 'Opportunities' },
  { key: 'payments', label: 'Payments' },
  { key: 'email-marketing', label: 'Marketing' },
  { key: 'automation', label: 'Automation' },
  { key: 'sites', label: 'Sites' },
  { key: 'memberships', label: 'Memberships' },
  { key: 'app-media', label: 'Media Storage' },
  { key: 'reputation', label: 'Reputation' },
  { key: 'reporting', label: 'Reporting' },
  { key: 'app-marketplace', label: 'App Marketplace' },
];

export const SCHOOL_SETTINGS_DEFAULTS: SchoolSettings = {
  academic_year: '2026-27',
  portal_gate_stage: null,
  auto_student_ids: false,
  promote_parent2: false,
  promote_parent2_stages: [],
  promote_parent2_enrolled_only: false,
  pre_enroll_prospects: false,
  pre_enroll_exclude_stages: [],
  copy_requested_start_date: false,
  roster_tag_filter: [],
  per_student_enrollment_status: false,
  ghl_hidden_menu: [],
  merge_coparent_students: false,
  coparent_household_field: null,
  ghl_documents_sync: false,
  derive_program_from_grade: false,
  enrollment_notification_emails: [],
  opportunity_student_fields: {},
  auto_create_enrolled_families: false,
  applicant_invites: false,
  edit_layout_in_embeds: false,
  kiosk_enabled: true,
  roster_allergy_from_forms: false,
};

export function normalizeSchoolSettings(raw: unknown): SchoolSettings {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  return {
    academic_year: typeof r.academic_year === 'string' && r.academic_year.trim()
      ? r.academic_year.trim() : SCHOOL_SETTINGS_DEFAULTS.academic_year,
    portal_gate_stage: typeof r.portal_gate_stage === 'string' && r.portal_gate_stage.trim()
      ? r.portal_gate_stage.trim() : null,
    auto_student_ids: r.auto_student_ids === true,
    promote_parent2: r.promote_parent2 === true,
    pre_enroll_prospects: r.pre_enroll_prospects === true,
    copy_requested_start_date: r.copy_requested_start_date === true,
    pre_enroll_exclude_stages: Array.isArray(r.pre_enroll_exclude_stages)
      ? r.pre_enroll_exclude_stages.map((t) => String(t ?? '').trim()).filter(Boolean)
      : [],
    promote_parent2_stages: Array.isArray(r.promote_parent2_stages)
      ? r.promote_parent2_stages.map((t) => String(t ?? '').trim()).filter(Boolean)
      : [],
    promote_parent2_enrolled_only: r.promote_parent2_enrolled_only === true,
    roster_tag_filter: Array.isArray(r.roster_tag_filter)
      ? r.roster_tag_filter.map((t) => String(t ?? '').trim()).filter(Boolean)
      : [],
    per_student_enrollment_status: r.per_student_enrollment_status === true,
    ghl_hidden_menu: Array.isArray(r.ghl_hidden_menu)
      ? r.ghl_hidden_menu.map((t) => String(t ?? '').trim().toLowerCase()).filter(Boolean)
      : [],
    merge_coparent_students: r.merge_coparent_students === true,
    coparent_household_field: typeof r.coparent_household_field === 'string' && r.coparent_household_field.trim()
      ? r.coparent_household_field.trim() : null,
    ghl_documents_sync: r.ghl_documents_sync === true,
    derive_program_from_grade: r.derive_program_from_grade === true,
    enrollment_notification_emails: Array.isArray(r.enrollment_notification_emails)
      ? r.enrollment_notification_emails.map((e) => String(e ?? '').trim().toLowerCase()).filter(Boolean)
      : [],
    opportunity_student_fields:
      r.opportunity_student_fields && typeof r.opportunity_student_fields === 'object' && !Array.isArray(r.opportunity_student_fields)
        ? Object.fromEntries(
            Object.entries(r.opportunity_student_fields as Record<string, unknown>)
              .map(([k, v]) => [k.trim(), String(v ?? '').trim()] as [string, string])
              .filter(([k, v]) => k !== '' && v !== ''),
          )
        : {},
    auto_create_enrolled_families: r.auto_create_enrolled_families === true,
    applicant_invites: r.applicant_invites === true,
    edit_layout_in_embeds: r.edit_layout_in_embeds === true,
    kiosk_enabled: r.kiosk_enabled !== false,
    roster_allergy_from_forms: r.roster_allergy_from_forms === true,
  };
}

export async function loadSchoolSettings(schoolId: string): Promise<SchoolSettings> {
  const { rows } = await query<{ settings: unknown }>(
    `SELECT settings FROM schools WHERE id = $1`,
    [schoolId],
  );
  return normalizeSchoolSettings(rows[0]?.settings);
}
