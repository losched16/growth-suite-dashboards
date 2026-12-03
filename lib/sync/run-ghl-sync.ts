// One-shot sync: pulls all of a school's GHL contacts (one per family),
// maps them into family-graph rows (families, parents, students,
// enrollments, classrooms), and writes them in a single transaction.
//
// Snapshot semantics: the school's existing family-graph rows are deleted
// first (cascade through the FK chain), then re-inserted from GHL. This
// means the GHL data is treated as the source of truth — any direct edits
// in family-graph that aren't represented in GHL will be lost on the next
// sync. That tradeoff is correct for v1: GHL is where the operator
// edits, family-graph is the read model the platform queries.
//
// Idempotent. Re-runnable. Single SQL transaction so partial failures
// don't leave the school in a half-synced state.

import { assertNotVotelSchool } from '@/lib/votel/school-guard';
import { withTransaction, query } from '@/lib/db';
import { loadGhlClient, type GhlClient } from '@/lib/ghl/client';
import { searchContacts, type GhlContact } from '@/lib/ghl/contacts';
import {
  fetchPipelines,
  fetchAllOpportunities,
  buildStageLookup,
  indexOpportunitiesByContact,
  pickPrimaryOpportunity,
  type StageInfo,
  type Opportunity,
} from '@/lib/ghl/pipelines';
import { pipelineStageToFunnelStatus } from './pipeline-stage-map';
import { loadSchoolFieldSchema, type SchoolFieldSchema } from './schema-loader';
import { studentFieldKey, STUDENT_FIELDS as CANONICAL_STUDENT } from './desert-garden-config';
import { parseStudentSlotKey, studentSlotKeyCandidates } from './slot-keys';
import { derivedScheduleTimes } from './schedule-times';

// ----- GHL field-schema helpers ---------------------------------------------

interface GhlFieldDef {
  id: string;
  name?: string;
  fieldKey?: string;
  key?: string;
}

export type FieldSchema = Map<string, string>; // normalized fieldKey → field id

export async function fetchFieldSchema(client: GhlClient): Promise<FieldSchema> {
  const { data } = await client.axios.get<{ customFields?: GhlFieldDef[] }>(
    `/locations/${client.locationId}/customFields`
  );
  const map: FieldSchema = new Map();
  for (const f of data.customFields ?? []) {
    const raw = f.fieldKey ?? f.key;
    if (!raw || !f.id) continue;
    const normalized = raw.startsWith('contact.') ? raw.slice('contact.'.length) : raw;
    map.set(normalized, f.id);
  }
  return map;
}

function getField(contact: GhlContact, key: string, schema: FieldSchema): string {
  const id = schema.get(key);
  if (!id) return '';
  const f = contact.customFields?.find((cf) => cf.id === id);
  if (!f || f.value === null || f.value === undefined) return '';
  if (Array.isArray(f.value)) return f.value.length > 0 ? f.value.join(', ') : '';
  return String(f.value).trim();
}

function getStudentField(
  contact: GhlContact,
  schema: FieldSchema,
  slot: number,
  base: string,
): string {
  // Try every key form this slot could use (slot 1 may be `student_<base>`
  // OR `student_1_<base>` depending on the school) — a location only uses
  // one, so this stays school-agnostic.
  for (const key of studentSlotKeyCandidates(slot, base)) {
    const v = getField(contact, key, schema);
    if (v) return v;
  }
  // Slot 1 only: an UN-prefixed custom field is slot 1 by convention (same
  // rule captureAllContactFieldsForSlot applies) — but only when the
  // location has NO prefixed variant of this base, so a school that keys
  // students as student_<base> can never accidentally read a parent-level
  // field. Wooster's `select_the_program_this_child_will_attend` (slot 1)
  // vs `student_2_select_the_program…` (slots 2+) is the motivating case.
  if (slot === 1 && !/^(parent|household|parents_combined)/.test(base)
      && !schema.has(`student_${base}`) && !schema.has(`student_1_${base}`)) {
    const v = getField(contact, base, schema);
    if (v) return v;
  }
  return '';
}

// Capture every non-empty custom field on the contact that's scoped to a
// given student slot, regardless of whether it's in the school's
// configured STUDENT_FIELDS. This is the school-agnostic catch-all so
// schools with naming that doesn't match our DG-derived template (e.g.
// Arbor's `student_1_date_of_birth`, `intended_start_date`, `age`) still
// get their data into the dashboard. The accordion's "Other" bucket
// renders anything we don't have a curated label for.
//
// Slot scoping is based on what we can detect in the field key:
//   - `student_<N>_<rest>`  → slot N (so `student_1_date_of_birth` is slot 1,
//                             `student_2_age` is slot 2)
//   - `student_<rest>`      → slot 1 (DG-style: name has no slot number)
//   - everything else       → slot 1 only (contact-level / unprefixed)
//
// We also skip parent / family-level fields, since they belong to the
// parent row not the student. Stripped-of-prefix keys are used so the
// downstream bucket logic in the widget is uniform across schools.
function captureAllContactFieldsForSlot(
  contact: GhlContact,
  schema: FieldSchema,
  slot: number,
): Record<string, string> {
  const out: Record<string, string> = {};
  const idToKey = new Map<string, string>();
  for (const [key, id] of schema.entries()) idToKey.set(id, key);

  for (const cf of contact.customFields ?? []) {
    const key = idToKey.get(cf.id);
    if (!key) continue;
    // Normalize value to non-empty string
    let value: string;
    if (cf.value === null || cf.value === undefined) continue;
    if (Array.isArray(cf.value)) {
      if (cf.value.length === 0) continue;
      value = cf.value.join(', ');
    } else {
      value = String(cf.value).trim();
    }
    if (!value) continue;

    // Parent / family-level fields don't belong on the student
    if (key.startsWith('parent_') || key.startsWith('parent2_')) continue;
    if (key === 'household_id' || key === 'household_phone' || key === 'parents_combined') continue;

    // Determine which slot this field belongs to (and what its bare name
    // is) via the shared school-agnostic parser. Unprefixed contact-level
    // fields are slot-1 by convention.
    const parsed = parseStudentSlotKey(key);
    const belongsToSlot = parsed ? parsed.slot : 1;
    const display = parsed ? parsed.base : key;
    if (belongsToSlot !== slot) continue;
    if (!display || display in out) continue;
    out[display] = value;
  }
  return out;
}

// Strip empty / null / undefined values from a metadata object. Avoids
// polluting student.metadata with 40+ empty DG-template keys for
// schools that don't have most of those fields populated. Preserves
// nested objects (e.g. form_completion) as-is.
function pruneEmptyMetadata<T extends Record<string, unknown>>(md: T): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(md)) {
    if (v === null || v === undefined) continue;
    if (typeof v === 'string' && v.trim() === '') continue;
    out[k] = v;
  }
  return out as T;
}

// Map GHL's free-text enrollment status strings to family-graph's
// constrained enum (inquiry, tour_scheduled, application_submitted,
// accepted, enrolled, waitlisted, withdrawn, declined).
//
// STRICT: the enrollment status comes purely from the GHL contact record.
// A blank or unrecognized value returns null → NO enrollment row is created,
// so the student can never show as "enrolled" (or anything else) by
// assumption. The fix for a missing status is to set it on the GHL contact —
// the next sync then picks it up. (Previously blanks defaulted to 'enrolled',
// which mis-listed admissions-pipeline kids whose student fields were filled
// in before they actually enrolled.)
export function normalizeEnrollmentStatus(raw: string, warnings: string[]): string | null {
  const v = raw.trim().toLowerCase();
  if (!v) return null; // blank on the contact → no enrollment status, period
  // Direct match (already normalized)
  const allowed = new Set([
    'inquiry', 'tour_scheduled', 'application_submitted',
    'accepted', 'pending', 'enrolled', 'waitlisted', 'withdrawn', 'declined', 'on_hold', 'alumni',
  ]);
  if (allowed.has(v)) return v;
  // GHL freetext variants
  const collapsed = v.replace(/[\s_-]+/g, ' ');
  if (collapsed === 'enrolled' || collapsed === 'enrolled not started' || collapsed === 'currently enrolled') return 'enrolled';
  // "Pre-Enrolled" — a prospect with an open admissions card (set by the
  // pre-enroll step or by hand). Same effect as a blank status: no enrollment
  // row and not counted in any roster until the school sets Pending/Enrolled —
  // but it's a known value, so no "unrecognized status" warning.
  if (collapsed === 'pre enrolled' || collapsed === 'preenrolled') return null;
  // "Pending" — sent the enrollment agreement, awaiting completion/signature.
  if (collapsed === 'pending' || collapsed === 'pending enrollment' || collapsed === 'enrollment pending' || collapsed === 'pending opportunities') return 'pending';
  if (collapsed === 'accepted' || collapsed === 'admitted') return 'accepted';
  if (collapsed === 'waitlist' || collapsed === 'waitlisted') return 'waitlisted';
  if (collapsed === 'withdrawn' || collapsed === 'withdrew' || collapsed === 'graduated') return 'withdrawn';
  // "Hold" — enrolled family pausing (medical leave, travel, unresolved
  // re-enrollment). Not attending: excluded from enrolled/pending views,
  // surfaced under the roster's Withdrawn scope alongside withdrawn.
  if (collapsed === 'hold' || collapsed === 'on hold' || collapsed === 'enrollment hold') return 'on_hold';
  // "Alumni" — graduated / moved on. Kept addressable, never active.
  if (collapsed === 'alumni' || collapsed === 'alum' || collapsed === 'alumnus' || collapsed === 'alumna') return 'alumni';
  if (collapsed === 'inquiry' || collapsed === 'inquired' || collapsed === 'lead') return 'inquiry';
  if (collapsed === 'tour scheduled' || collapsed === 'tour') return 'tour_scheduled';
  if (collapsed === 'application submitted' || collapsed === 'applied') return 'application_submitted';
  if (collapsed === 'declined' || collapsed === 'rejected' || collapsed === 'denied') return 'declined';
  warnings.push(`unrecognized enrollment status "${raw}" — no enrollment row created (fix the value on the GHL contact)`);
  return null;
}

// Date normalization: GHL stores dates as ISO strings or ms epochs;
// Postgres `date` accepts YYYY-MM-DD. Returns null on anything unparseable.
function normalizeDate(raw: string): string | null {
  if (!raw) return null;
  // Pure number → epoch ms
  if (/^-?\d+$/.test(raw)) {
    const d = new Date(Number(raw));
    return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
  }
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString().slice(0, 10);
}

// ----- Mapper ---------------------------------------------------------------

export interface MappedFamily {
  display_name: string;
  notes: string | null;
  status: string;
  parents: MappedParent[];
  students: MappedStudent[];
  // Explicit co-parent linkage key (settings.coparent_household_field). Two
  // families sharing the same non-empty value are collapsed into one. Set in
  // runGhlSync from the primary contact; undefined when the school hasn't
  // opted in. Not persisted — purely a sync-time grouping hint.
  household_link_id?: string;
}

// Options for mapContactToFamily. Defaults preserve the snapshot-sync
// behavior; the enrollment trigger (createFamilyFromContact) overrides them.
export interface MapContactOpts {
  // Require a household_id custom field to treat the contact as a family.
  // Default true (snapshot sync skips non-roster contacts). The enroll
  // trigger sets false — a freshly-enrolled prospect may not have one yet.
  requireHousehold?: boolean;
  // Force every student's enrollment to 'enrolled' and allow a
  // parent-only family (so the parent can log in immediately). Used by the
  // enroll trigger.
  forceEnrolled?: boolean;
}

interface MappedParent {
  ghl_contact_id: string | null;
  first_name: string;
  last_name: string;
  email: string | null;
  phone: string | null;
  is_primary: boolean;
  role: string;
}

interface MappedStudent {
  first_name: string;
  last_name: string;
  preferred_name: string | null;
  date_of_birth: string | null;
  gender: string | null;
  enrollment_status: string;
  classroom_name: string | null;
  grade_level: string | null;
  lead_teacher_name: string | null;
  schedule: string | null;
  academic_year: string;
  enrolled_at: string | null;
  metadata: Record<string, unknown>;
}

interface SchoolFormDef {
  completion_field_key: string;
  per_student: boolean;
}

// Placeholder text some imports stuff into the Parent 2 fields when a
// family has a single parent ("ONLY ONE PARENT", "N/A", "NONE"). Treat
// those as "no second parent" — otherwise every such family gets a fake
// active parent record (DGM had 15 of them).
function isPlaceholderParent2(first: string, last: string, email: string): boolean {
  const PLACEHOLDER = /^(only\s*one\s*parent|none|n\/?a|no\s*(second\s*)?parent|same)$/i;
  const name = `${first} ${last}`.replace(/\s+/g, ' ').trim();
  if (name && PLACEHOLDER.test(name)) return true;
  if (first && PLACEHOLDER.test(first.trim()) && (!last || PLACEHOLDER.test(last.trim()))) return true;
  const e = email.trim();
  if (e && !e.includes('@') && PLACEHOLDER.test(e.replace(/\s+/g, ' '))) return true;
  return false;
}

export function mapContactToFamily(
  contact: GhlContact,
  schema: FieldSchema,
  config: SchoolFieldSchema,
  forms: SchoolFormDef[] = [],
  opts: MapContactOpts = {},
): MappedFamily | null {
  // A promoted Parent-2 contact exists only for email marketing — we gave it
  // the family's student names for context, but it must NOT spawn its own
  // family/student rows or the roster double-counts every enrolled child.
  //
  // CRITICAL nuance: skip ONLY contacts tagged "parent 2" WITHOUT "parent 1".
  // Split-household families have two REAL contacts — each parent is the
  // primary of their own record (tagged "parent 1") and the co-parent on the
  // other's (so they ALSO carry "parent 2"). Skipping on the bare "parent 2"
  // tag silently dropped 14 such families (17 enrolled students) from the
  // roster. Marketing-only contacts never carry "parent 1", so requiring its
  // absence keeps them out while every real family stays.
  const tagsLower = (contact.tags ?? []).map((t) => String(t).trim().toLowerCase());
  if (tagsLower.includes('parent 2') && !tagsLower.includes('parent 1')) {
    return null;
  }

  const FAMILY = config.family_fields;
  const PARENT2 = config.parent2_fields;
  const STUDENT = config.student_fields;

  // Skip contacts without the configured household-id field — they're not
  // family-roster contacts. (Field key configurable per school.) The enroll
  // trigger passes requireHousehold:false so a just-enrolled contact that
  // hasn't been assigned a household_id yet still becomes a family.
  const requireHousehold = opts.requireHousehold !== false;
  const householdIdKey = FAMILY.householdId;
  if (requireHousehold && !householdIdKey) return null;
  const householdId = householdIdKey ? getField(contact, householdIdKey, schema) : '';
  if (requireHousehold && !householdId) return null;

  const parent1FirstName = (contact.firstName ?? '').trim();
  const parent1LastName = (contact.lastName ?? '').trim();

  const parents: MappedParent[] = [
    {
      ghl_contact_id: contact.id,
      first_name: parent1FirstName,
      last_name: parent1LastName,
      email: contact.email?.trim() || null,
      phone: contact.phone?.trim() || null,
      is_primary: true,
      role: 'parent',
    },
  ];

  // Parent 2 — only if at least one P2 field is populated AND configured.
  const p2First = PARENT2.firstName ? getField(contact, PARENT2.firstName, schema) : '';
  const p2Last = PARENT2.lastName ? getField(contact, PARENT2.lastName, schema) : '';
  const p2Email = PARENT2.email ? getField(contact, PARENT2.email, schema) : '';
  // Phone falls back to the homePhone role — several schools (Wooster)
  // collect the co-parent's CELL in a separate field, and a cell-only
  // Parent 2 was syncing in phoneless.
  const p2Phone = (PARENT2.phone ? getField(contact, PARENT2.phone, schema) : '')
    || (PARENT2.homePhone ? getField(contact, PARENT2.homePhone, schema) : '');
  if ((p2First || p2Last || p2Email || p2Phone) && !isPlaceholderParent2(p2First, p2Last, p2Email)) {
    parents.push({
      ghl_contact_id: null,
      first_name: p2First,
      last_name: p2Last,
      email: p2Email || null,
      phone: p2Phone || null,
      is_primary: false,
      role: 'parent',
    });
  }

  // Students: scan up to max_student_slots, include any with a non-empty
  // first name. All field references go through the per-school config.
  const students: MappedStudent[] = [];
  for (let slot = 1; slot <= config.max_student_slots; slot++) {
    if (!STUDENT.firstName) break; // schema didn't configure students at all
    const firstName = getStudentField(contact, schema, slot, STUDENT.firstName);
    if (!firstName) continue;
    const lastName = (STUDENT.lastName ? getStudentField(contact, schema, slot, STUDENT.lastName) : '') || parent1LastName;
    const preferredName = STUDENT.preferredName ? getStudentField(contact, schema, slot, STUDENT.preferredName) : '';
    const dob = STUDENT.birthDate ? normalizeDate(getStudentField(contact, schema, slot, STUDENT.birthDate)) : null;
    const gender = STUDENT.gender ? getStudentField(contact, schema, slot, STUDENT.gender) : '';
    const program = STUDENT.program ? getStudentField(contact, schema, slot, STUDENT.program) : '';
    const homeroom = STUDENT.homeroom ? getStudentField(contact, schema, slot, STUDENT.homeroom) : '';
    const gradeLevel = STUDENT.gradeLevel ? getStudentField(contact, schema, slot, STUDENT.gradeLevel) : '';
    const enrollmentStatus = STUDENT.enrollmentStatus ? getStudentField(contact, schema, slot, STUDENT.enrollmentStatus) : '';
    const initialStart = STUDENT.initialStartDate
      ? normalizeDate(getStudentField(contact, schema, slot, STUDENT.initialStartDate))
      : null;
    const currentStart = STUDENT.currentYearStartDate
      ? normalizeDate(getStudentField(contact, schema, slot, STUDENT.currentYearStartDate))
      : null;
    const iep = STUDENT.iep ? getStudentField(contact, schema, slot, STUDENT.iep) : '';
    const five04 = STUDENT.fivelOFourPlan ? getStudentField(contact, schema, slot, STUDENT.fivelOFourPlan) : '';
    const dailySchedule = STUDENT.dailySchedule ? getStudentField(contact, schema, slot, STUDENT.dailySchedule) : '';
    const leadTeacher = STUDENT.leadTeacher ? getStudentField(contact, schema, slot, STUDENT.leadTeacher) : '';
    const allergy = STUDENT.allergy ? getStudentField(contact, schema, slot, STUDENT.allergy) : '';

    // School-configured form completion fields. Per-student forms use the
    // slot prefix; family-level forms read the same key for every slot.
    const formCompletion: Record<string, string> = {};
    for (const form of forms) {
      const key = form.per_student
        ? studentFieldKey(slot, form.completion_field_key)
        : form.completion_field_key;
      const value = getField(contact, key, schema);
      formCompletion[form.completion_field_key] = value;
    }

    // Capture EVERY student-scoped field configured for this school into
    // metadata, keyed by the snake_case GHL field key. Downstream widgets
    // (FinanceDashboard, RostersHub) read from here without needing to
    // know which fields exist per school.
    const rawStudentFields: Record<string, string> = {};
    for (const [role, baseKey] of Object.entries(STUDENT)) {
      if (!baseKey) continue;
      const v = getStudentField(contact, schema, slot, baseKey);
      rawStudentFields[baseKey] = v;
      // Also write under the canonical role key so school-agnostic widgets
      // (FinanceDashboard etc.) find the value regardless of what this
      // location named the field — e.g. a school that calls tuition
      // `annual_tuition` still populates metadata.tuition_fee.
      const canonical = CANONICAL_STUDENT[role as keyof typeof CANONICAL_STUDENT];
      if (canonical && canonical !== baseKey) rawStudentFields[canonical] = v;
    }
    // Plus EVERY non-empty custom field on the contact that belongs to
    // this slot — picks up school-specific fields not in our DG template.
    const allContactFields = captureAllContactFieldsForSlot(contact, schema, slot);

    const classroomName = (homeroom || program || '').trim() || null;

    students.push({
      first_name: firstName,
      last_name: lastName,
      preferred_name: preferredName || null,
      date_of_birth: dob,
      gender: gender || null,
      enrollment_status: opts.forceEnrolled ? 'enrolled' : (enrollmentStatus || 'unknown'),
      classroom_name: classroomName,
      grade_level: gradeLevel || null,
      lead_teacher_name: leadTeacher || null,
      schedule: dailySchedule || null,
      academic_year: config.default_academic_year,
      enrolled_at: currentStart ?? initialStart,
      metadata: pruneEmptyMetadata({
        // Derived arrival/departure from a combined "schedule times" field,
        // spread FIRST (lowest precedence) so an explicit synced value wins.
        ...derivedScheduleTimes(rawStudentFields, allContactFields),
        // Catch-all underneath: school-agnostic capture of every
        // populated custom field. Curated/templated keys above can
        // override since they come last in the spread.
        ...allContactFields,
        ...rawStudentFields,
        ghl_slot: slot,
        ghl_contact_id: contact.id,
        program,
        homeroom,
        iep,
        five04_plan: five04,
        initial_start_date: initialStart,
        household_id: householdId,
        allergy,
        form_completion: formCompletion,
        // Address fallback: when the per-student Street fields are blank,
        // use the contact card's standard address so the office only has
        // to enter the address ONCE (feeds roster + enrollment prefill).
        // GHL's contact SEARCH returns the street as `address` (address1 only on single GET), so read both;
        // reading address1 alone left the street blank for every family.
        student_street: rawStudentFields.student_street ?? contact.address1 ?? contact.address ?? undefined,
        student_city: rawStudentFields.student_city ?? contact.city ?? undefined,
        student_state: rawStudentFields.student_state ?? contact.state ?? undefined,
        student_zip: rawStudentFields.student_zip ?? contact.postalCode ?? undefined,
      }),
    });
  }

  if (students.length === 0) {
    // Family has no students. Default behavior is to skip — inquiry-stage
    // families belong in the inquiry pipeline, not the family graph. But
    // schools that import a roster of parents-only (no student data yet)
    // can flip the allow_parent_only_families flag on their
    // school_field_schemas row, and we keep the family as a
    // parent-and-household record. Dashboards will show 0 students until
    // the school backfills student data on the contact.
    // The enroll trigger (forceEnrolled) also allows parent-only so the
    // parent can log in the moment they're enrolled — student rows backfill
    // from GHL afterward.
    if (!config.allow_parent_only_families && !opts.forceEnrolled) return null;
  }

  const displayName = (() => {
    // Per-family override: the "Family Display Name" custom field on the
    // primary contact wins when set. Exists for compound-surname
    // households where neither parent's last name is the family's name —
    // e.g. dad Lastra Rodriguez + mom Sicardi Sanchez → the family goes
    // by the child's surname "Lastra Sicardi". Office sets it once in
    // the CRM; every rebuild honors it.
    const override = getField(contact, 'family_display_name', schema);
    if (override) return /family/i.test(override) ? override : `${override} Family`;
    const lastName = parent1LastName || students[0]?.last_name;
    return lastName ? `${lastName} Family` : `${parent1FirstName} ${parent1LastName}`.trim() || 'Unnamed';
  })();

  return {
    display_name: displayName,
    notes: null,
    status: 'active',
    parents,
    students,
  };
}

// ----- Phase 2: pipeline opportunities → prospective families ---------------
//
// For each pipeline opportunity attached to a contact that DIDN'T have
// household_id (i.e. wasn't synced as an enrolled family in Phase 1),
// build a "prospective" family with one placeholder student and an
// enrollment row at the mapped pipeline stage. This is what makes the
// admissions funnel show inquiry/tour/application/accepted counts —
// without it, the funnel only shows already-enrolled families.

interface ProspectiveFamilyInput {
  contact: GhlContact;
  opp: Opportunity;
  stage: StageInfo;
  funnelStatus: string;
}

function buildProspectiveFamily(
  input: ProspectiveFamilyInput,
  warnings: string[],
  config: SchoolFieldSchema,
  schema: FieldSchema,
): MappedFamily {
  const { contact, opp, stage, funnelStatus } = input;
  const parentFirstName = (contact.firstName ?? '').trim();
  const parentLastName = (contact.lastName ?? '').trim();

  // Parent 2 — pipeline-prospective contacts often still have P2 fields
  // populated (the contact represents the family, and the school filled in
  // both parents during inquiry). Extract using the same field-key lookup
  // Phase 1 uses, so schools without a household_id field still get P2s.
  const PARENT2 = config.parent2_fields;
  const p2First = PARENT2.firstName ? getField(contact, PARENT2.firstName, schema) : '';
  const p2Last = PARENT2.lastName ? getField(contact, PARENT2.lastName, schema) : '';
  const p2Email = PARENT2.email ? getField(contact, PARENT2.email, schema) : '';
  const p2Phone = (PARENT2.phone ? getField(contact, PARENT2.phone, schema) : '')
    || (PARENT2.homePhone ? getField(contact, PARENT2.homePhone, schema) : '');

  // Best-effort student name extraction. Many schools name the opportunity
  // after the prospective student ("Jane Smith - Fall 2026") — try to
  // strip the trailing year/term and use the rest. Fallback: parent's
  // last name + "(prospective)".
  let studentFirstName = '';
  let studentLastName = parentLastName;
  if (opp.name) {
    // Strip common suffixes like " - 2026", " Fall 2026", " (Inquiry)"
    const cleaned = opp.name
      .replace(/\s*[-–—]\s*(fall|spring|summer|winter)?\s*\d{4}([-/]\d{2,4})?\s*$/i, '')
      .replace(/\s*\((inquiry|tour|application|prospective).*\)\s*$/i, '')
      .trim();
    const parts = cleaned.split(/\s+/);
    if (parts.length >= 2) {
      studentFirstName = parts[0];
      studentLastName = parts.slice(1).join(' ');
    } else if (parts.length === 1 && parts[0]) {
      studentFirstName = parts[0];
    }
  }
  if (!studentFirstName) {
    studentFirstName = `${parentFirstName} (prospective)`.trim() || 'Prospective';
  }

  // Pick the best last name we can find so the family is recognizable in
  // the Family Hub. Priority: parent last → student last (from opp name) →
  // parent first → student first → 'Prospective'. Without this, schools
  // with sparse parent data ended up with display_name = "(prospective)"
  // (operator-precedence bug — the expression
  // `${parentFirstName} (prospective)`.trim() always resolves truthy).
  const displayName = (() => {
    const surname = parentLastName || studentLastName || '';
    if (surname) return `${surname} Family (prospective)`;
    const givenName = parentFirstName || studentFirstName || '';
    if (givenName) return `${givenName} (prospective)`;
    return 'Prospective Family';
  })();

  return {
    display_name: displayName,
    notes: null,
    status: 'active', // family.status enum doesn't include 'prospective'
    parents: [
      {
        ghl_contact_id: contact.id,
        first_name: parentFirstName,
        last_name: parentLastName,
        email: contact.email?.trim() || null,
        phone: contact.phone?.trim() || null,
        is_primary: true,
        role: 'parent',
      },
      ...((p2First || p2Last || p2Email || p2Phone) && !isPlaceholderParent2(p2First, p2Last, p2Email)
        ? [{
            ghl_contact_id: null,
            first_name: p2First,
            last_name: p2Last,
            email: p2Email || null,
            phone: p2Phone || null,
            is_primary: false,
            role: 'parent',
          } as MappedParent]
        : []),
    ],
    students: buildProspectiveStudents({
      contact, opp, stage, funnelStatus, config, schema,
      fallbackFirstName: studentFirstName,
      fallbackLastName: studentLastName,
    }),
  };
  void warnings; // reserved for future per-opp warnings
}

// Build the student rows for a Phase-2 prospective family. Phase 1 reads
// every configured student field per slot; Phase 2 used to just create a
// single placeholder with no detail. This unifies the two — if the
// contact has student custom fields filled in (Shrewsbury, Arbor, etc.
// schools that DON'T use household_id but DO use slotted student
// fields), we get the same student data Phase 1 would have captured.
//
// Slot 1 is always emitted (using the opp-name fallback when slot 1
// fields are empty). Slots 2+ are emitted only when the slot has at
// least one populated field (first_name + last_name + DOB) so we don't
// create empty placeholders.
function buildProspectiveStudents(args: {
  contact: GhlContact;
  opp: Opportunity;
  stage: StageInfo;
  funnelStatus: string;
  config: SchoolFieldSchema;
  schema: FieldSchema;
  fallbackFirstName: string;
  fallbackLastName: string;
}): MappedStudent[] {
  const { contact, opp, stage, funnelStatus, config, schema, fallbackFirstName, fallbackLastName } = args;
  const STUDENT = config.student_fields;
  const out: MappedStudent[] = [];
  for (let slot = 1; slot <= config.max_student_slots; slot++) {
    const firstName = STUDENT.firstName
      ? getStudentField(contact, schema, slot, STUDENT.firstName)
      : '';
    const lastName = STUDENT.lastName
      ? getStudentField(contact, schema, slot, STUDENT.lastName)
      : '';
    // Capture every populated field on the contact scoped to this slot.
    // We do this BEFORE the templated DOB read so we can use the
    // catch-all as a fallback when the school's field name doesn't
    // match the DG template (e.g. Arbor's `student_1_date_of_birth`).
    const allContactFields = captureAllContactFieldsForSlot(contact, schema, slot);
    const dobTemplated = STUDENT.birthDate
      ? normalizeDate(getStudentField(contact, schema, slot, STUDENT.birthDate))
      : null;
    const dobCatchall = allContactFields.date_of_birth || allContactFields.birth_date || '';
    const dob = dobTemplated ?? (dobCatchall ? normalizeDate(dobCatchall) : null);
    // Slot 1: always include (use opp-name fallback if blank).
    // Slots 2+: skip unless something is populated.
    const hasData = !!(firstName || lastName || dob || Object.keys(allContactFields).length > 0);
    if (slot > 1 && !hasData) continue;

    const effectiveFirst = firstName || (slot === 1 ? fallbackFirstName : '');
    const effectiveLast = lastName || (slot === 1 ? fallbackLastName : '');
    if (!effectiveFirst && !effectiveLast) continue; // nothing usable

    // Pull every student field configured for this school into metadata,
    // same as Phase 1 — downstream widgets read by snake_case key.
    const rawStudentFields: Record<string, string> = {};
    for (const [role, baseKey] of Object.entries(STUDENT)) {
      if (!baseKey) continue;
      const v = getStudentField(contact, schema, slot, baseKey);
      rawStudentFields[baseKey] = v;
      // Also write under the canonical role key so school-agnostic widgets
      // (FinanceDashboard etc.) find the value regardless of what this
      // location named the field — e.g. a school that calls tuition
      // `annual_tuition` still populates metadata.tuition_fee.
      const canonical = CANONICAL_STUDENT[role as keyof typeof CANONICAL_STUDENT];
      if (canonical && canonical !== baseKey) rawStudentFields[canonical] = v;
    }

    const program = STUDENT.program ? getStudentField(contact, schema, slot, STUDENT.program) : '';
    const homeroom = STUDENT.homeroom ? getStudentField(contact, schema, slot, STUDENT.homeroom) : '';
    const gradeLevel = STUDENT.gradeLevel ? getStudentField(contact, schema, slot, STUDENT.gradeLevel) : '';
    const enrollmentStatus = STUDENT.enrollmentStatus ? getStudentField(contact, schema, slot, STUDENT.enrollmentStatus) : '';
    const dailySchedule = STUDENT.dailySchedule ? getStudentField(contact, schema, slot, STUDENT.dailySchedule) : '';
    const leadTeacher = STUDENT.leadTeacher ? getStudentField(contact, schema, slot, STUDENT.leadTeacher) : '';
    const initialStart = STUDENT.initialStartDate
      ? normalizeDate(getStudentField(contact, schema, slot, STUDENT.initialStartDate))
      : null;
    const currentStart = STUDENT.currentYearStartDate
      ? normalizeDate(getStudentField(contact, schema, slot, STUDENT.currentYearStartDate))
      : null;
    const classroomName = (homeroom || program || '').trim() || null;

    out.push({
      first_name: effectiveFirst,
      last_name: effectiveLast,
      preferred_name: null,
      date_of_birth: dob,
      gender: STUDENT.gender ? getStudentField(contact, schema, slot, STUDENT.gender) || null : null,
      // If the contact's own status field has a value, prefer it; else use the funnel status.
      enrollment_status: enrollmentStatus || funnelStatus,
      classroom_name: classroomName,
      grade_level: gradeLevel || null,
      lead_teacher_name: leadTeacher || null,
      schedule: dailySchedule || null,
      academic_year: config.default_academic_year,
      enrolled_at: currentStart ?? initialStart,
      metadata: pruneEmptyMetadata({
        // Derived arrival/departure from a combined "schedule times" field,
        // spread FIRST (lowest precedence) so an explicit synced value wins.
        ...derivedScheduleTimes(rawStudentFields, allContactFields),
        // Catch-all underneath; curated/templated values above can
        // override since they come last in the spread.
        ...allContactFields,
        ...rawStudentFields,
        prospective: true,
        ghl_slot: slot,
        ghl_contact_id: contact.id,
        ghl_opportunity_id: opp.id,
        ghl_pipeline_id: opp.pipelineId,
        ghl_pipeline_name: stage.pipelineName,
        ghl_stage_id: opp.pipelineStageId,
        ghl_stage_name: stage.stageName,
        opp_status: opp.status,
        opp_value: opp.monetaryValue ?? null,
        last_stage_change: opp.lastStageChangeAt ?? null,
        program,
        homeroom,
        initial_start_date: initialStart,
      }),
    });
  }
  return out;
}

// ----- Co-parent duplicate merge (opt-in per school) ------------------------
//
// Some schools' GHL has each parent of a two-parent family as a SEPARATE
// contact, and BOTH contacts list the family's children. With no household
// link, the mapper produces one family per contact, so every child ends up
// duplicated (one student row per parent). This collapses those: families
// that share a student (same normalized name + COMPATIBLE date of birth —
// equal, or one side blank) are merged into a single family carrying both
// parents and one copy of each child.
//
// Safety:
//   - Gated behind settings.merge_coparent_students (default false), so any
//     school with one-contact-per-family is a strict no-op (no shared
//     students → nothing merges).
//   - A shared NAME with DIFFERENT non-null DOBs is treated as two different
//     children and left separate (surfaced in `conflicts`), so we never fuse
//     two genuinely distinct students that happen to share a name.
//   - Deterministic: the surviving family/primary is chosen by sorted GHL
//     contact id, so ids stay stable sync-to-sync (portal references hold).

function normStudentName(first: string, last: string): string {
  return `${first ?? ''} ${last ?? ''}`
    .toLowerCase().replace(/[^a-z ]/g, '').replace(/\s+/g, ' ').trim();
}

const _STATUS_RANK: Record<string, number> = {
  enrolled: 5, accepted: 4, pending: 3, application_submitted: 2,
  tour_scheduled: 1, inquiry: 0, waitlisted: -1, on_hold: -1.5, withdrawn: -2, alumni: -2.5, declined: -3,
};
function _statusRank(s: string): number {
  return _STATUS_RANK[String(s ?? '').toLowerCase().replace(/[\s-]+/g, '_')] ?? -5;
}
// Choose the record to keep when the same child appears on two contacts:
// most-progressed enrollment wins; tie → the one with a DOB; then richer
// metadata. Backfill DOB/gender from the loser so no detail is lost.
function pickRicherStudent(a: MappedStudent, b: MappedStudent): MappedStudent {
  let win = a, lose = b;
  const ra = _statusRank(a.enrollment_status), rb = _statusRank(b.enrollment_status);
  if (rb > ra) { win = b; lose = a; }
  else if (rb === ra) {
    if (!a.date_of_birth && b.date_of_birth) { win = b; lose = a; }
    else if (Object.keys(b.metadata).length > Object.keys(a.metadata).length) { win = b; lose = a; }
  }
  const merged = { ...win };
  if (!merged.date_of_birth && lose.date_of_birth) merged.date_of_birth = lose.date_of_birth;
  if (!merged.gender && lose.gender) merged.gender = lose.gender;
  return merged;
}

export function mergeCoparentFamilies(
  families: MappedFamily[],
): { merged: MappedFamily[]; mergedGroups: number; conflicts: string[] } {
  const n = families.length;
  const uf = Array.from({ length: n }, (_, i) => i);
  const find = (x: number): number => { while (uf[x] !== x) { uf[x] = uf[uf[x]]; x = uf[x]; } return x; };
  const union = (a: number, b: number) => { const ra = find(a), rb = find(b); if (ra !== rb) uf[ra] = rb; };

  // name → [{ fam, dob }]
  const byName = new Map<string, Array<{ fam: number; dob: string | null }>>();
  families.forEach((f, i) => {
    for (const s of f.students) {
      const k = normStudentName(s.first_name, s.last_name);
      if (!k) continue;
      (byName.get(k) ?? byName.set(k, []).get(k)!).push({ fam: i, dob: s.date_of_birth ?? null });
    }
  });

  const conflicts: string[] = [];
  for (const [name, recs] of byName) {
    const distinctDobs = new Set(recs.map((r) => r.dob).filter(Boolean));
    if (distinctDobs.size >= 2) { conflicts.push(name); continue; } // ambiguous → don't merge
    const fams = [...new Set(recs.map((r) => r.fam))];
    for (let j = 1; j < fams.length; j++) union(fams[0], fams[j]);
  }

  const groups = new Map<number, number[]>();
  for (let i = 0; i < n; i++) { const r = find(i); (groups.get(r) ?? groups.set(r, []).get(r)!).push(i); }

  let mergedGroups = 0;
  const out: MappedFamily[] = [];
  for (const idxs of groups.values()) {
    if (idxs.length === 1) { out.push(families[idxs[0]]); continue; }
    mergedGroups++;
    out.push(combineFamilyGroup(idxs.map((i) => families[i])));
  }
  return { merged: out, mergedGroups, conflicts };
}

// Combine a set of families known to belong to the same household into one
// (both parents, one copy of each child). Extracted from mergeCoparentFamilies
// so the explicit household-id linkage below can reuse the exact same, tested
// merge behavior — only the criterion for WHICH families group differs.
function combineFamilyGroup(group: MappedFamily[]): MappedFamily {
  const gcOf = (f: MappedFamily) => f.parents.find((p) => p.is_primary)?.ghl_contact_id ?? '';
  // Anchor on the FULLER household: the family with more students wins
  // P1 (a co-parent contact carrying only the shared child must never
  // take over as the family's primary — Ian Walker briefly became P1
  // of the Friend family because his contact id sorted first, which
  // demoted the real household and churned their credentials). Ties
  // (full split duplicates like Bates) keep the stable contact-id sort.
  const grp = group.slice().sort((a, b) =>
    (b.students.length - a.students.length)
    || (gcOf(a) < gcOf(b) ? -1 : gcOf(a) > gcOf(b) ? 1 : 0));

  // Merge parents — FOLD copies of the same human into one row that keeps the
  // most complete fields. Within a household, the same email, the same contact
  // id, or (absent a distinguishing email) the same name means the same person
  // — couples have different names. The old single-key dedupe kept whichever
  // copy sorted first, so a demoted co-parent could end up sourced from the
  // OTHER parent's "parent 2" mirror (no contact id → their own-contact edits
  // stopped flowing), and a name-only mirror alongside a contact-bearing copy
  // survived as a phantom duplicate parent. Folding fixes both.
  const parents: MappedParent[] = [];
  const parentByKey = new Map<string, MappedParent>();
  const keysOf = (p: MappedParent): string[] => {
    const ks: string[] = [];
    const em = p.email?.trim().toLowerCase(); if (em) ks.push('e:' + em);
    if (p.ghl_contact_id) ks.push('c:' + p.ghl_contact_id);
    const nm = `${p.first_name} ${p.last_name}`.trim().toLowerCase(); if (nm) ks.push('n:' + nm);
    return ks;
  };
  for (const f of grp) for (const p of f.parents) {
    // Match an existing fold by a STRONG id first (email, then contact), then
    // by name only when the emails don't positively disagree.
    let fold: MappedParent | undefined;
    const em = p.email?.trim().toLowerCase();
    if (em) fold = parentByKey.get('e:' + em);
    if (!fold && p.ghl_contact_id) fold = parentByKey.get('c:' + p.ghl_contact_id);
    if (!fold) {
      const nm = `${p.first_name} ${p.last_name}`.trim().toLowerCase();
      const cand = nm ? parentByKey.get('n:' + nm) : undefined;
      if (cand) {
        const cem = cand.email?.trim().toLowerCase();
        if (!em || !cem || em === cem) fold = cand;
      }
    }
    if (!fold) { fold = { ...p }; parents.push(fold); }
    else {
      if (!fold.ghl_contact_id && p.ghl_contact_id) fold.ghl_contact_id = p.ghl_contact_id;
      if (!(fold.email && fold.email.trim()) && p.email) fold.email = p.email;
      if (!(fold.phone && fold.phone.trim()) && p.phone) fold.phone = p.phone;
      if (p.is_primary) fold.is_primary = true;
    }
    for (const k of keysOf(fold)) parentByKey.set(k, fold);
  }
  let hasPrimary = false;
  for (const p of parents) { if (p.is_primary && !hasPrimary) hasPrimary = true; else p.is_primary = false; }
  if (!hasPrimary && parents[0]) parents[0].is_primary = true;

  // Merge students — one per normalized name (richer row wins; DOB conflicts
  // are screened out before a group is ever formed).
  const byKey = new Map<string, MappedStudent>();
  for (const f of grp) for (const s of f.students) {
    const k = normStudentName(s.first_name, s.last_name) || `${s.first_name}|${s.last_name}`;
    const ex = byKey.get(k);
    byKey.set(k, ex ? pickRicherStudent(ex, s) : s);
  }
  const students = [...byKey.values()];
  const primary = parents.find((p) => p.is_primary) ?? parents[0];
  const lastName = primary?.last_name || students[0]?.last_name || '';
  return {
    display_name: lastName ? `${lastName} Family` : grp[0].display_name,
    notes: grp[0].notes,
    status: 'active',
    parents,
    students,
  };
}

// Explicit household-id linkage (settings.coparent_household_field): collapse
// families whose primary contact carries the same non-empty household id into
// one. The source-of-truth alternative to mergeCoparentFamilies' name
// inference — the operator decides which contacts pair by writing the same id
// on both, so coincidental same-name/DOB children in unrelated families can
// never be wrongly merged, and there is no per-name DOB-conflict ambiguity.
export function mergeFamiliesByHousehold(
  families: MappedFamily[],
): { merged: MappedFamily[]; mergedGroups: number; skipped: string[]; warned: string[] } {
  // A real co-parent household is 2 contacts, occasionally 3. A group far
  // larger than that means the field was pointed at a low-cardinality value
  // (a "Yes" checkbox, an enrollment-year or program dropdown) — collapsing on
  // it would fuse unrelated families and silently drop students. Refuse and
  // leave the group intact instead.
  const MAX_HOUSEHOLD = 4;
  const byHousehold = new Map<string, MappedFamily[]>();
  const out: MappedFamily[] = [];
  for (const f of families) {
    const hid = (f.household_link_id ?? '').trim();
    if (!hid) { out.push(f); continue; } // no linkage value → stays its own family
    (byHousehold.get(hid) ?? byHousehold.set(hid, []).get(hid)!).push(f);
  }
  let mergedGroups = 0;
  const skipped: string[] = [];
  const warned: string[] = [];
  for (const [hid, grp] of byHousehold) {
    if (grp.length === 1) { out.push(grp[0]); continue; }
    if (grp.length > MAX_HOUSEHOLD) {
      skipped.push(`household id "${hid}" groups ${grp.length} families (> ${MAX_HOUSEHOLD}) — left unmerged (mis-pointed field?)`);
      for (const f of grp) out.push(f);
      continue;
    }
    // DOB reconciliation. The household id is operator-set and authoritative,
    // so we always TRUST the link and merge — a shared-name child with
    // different DOBs across the two contacts is a data-entry discrepancy for
    // the same child (parents entered it differently), not a signal to unlink.
    // (Mass mis-pointing is already caught by the cardinality guard above.) We
    // keep one copy and warn — loudly for a large gap so the office fixes the
    // record or unlinks if the id really was set wrong.
    const dobIssue = householdDobIssue(grp);
    if (dobIssue === 'conflict') {
      warned.push(`household id "${hid}": a shared-name child has DOBs over a year apart across the two contacts — merged (trusting the household link); VERIFY in GHL (bad typo, or two children linked by mistake?)`);
    } else if (dobIssue === 'typo') {
      warned.push(`household id "${hid}": a shared-name child has slightly different DOBs across the two contacts — merged, keeping one; verify the DOB in GHL`);
    }
    mergedGroups++;
    out.push(combineFamilyGroup(grp));
  }
  return { merged: out, mergedGroups, skipped, warned };
}

// Classify a same-name-child DOB discrepancy inside an (operator-linked)
// household: 'conflict' = DOBs more than a year apart (probably different
// children — don't merge); 'typo' = a smaller discrepancy (same child, data
// slip — merge but warn); null = no discrepancy.
function householdDobIssue(grp: MappedFamily[]): 'conflict' | 'typo' | null {
  const dobsByName = new Map<string, Set<string>>();
  for (const f of grp) for (const s of f.students) {
    const k = normStudentName(s.first_name, s.last_name);
    if (!k || !s.date_of_birth) continue;
    (dobsByName.get(k) ?? dobsByName.set(k, new Set<string>()).get(k)!).add(s.date_of_birth);
  }
  let result: 'conflict' | 'typo' | null = null;
  for (const set of dobsByName.values()) {
    if (set.size < 2) continue;
    const ms = [...set].map((d) => Date.parse(d)).filter((n) => !Number.isNaN(n));
    if (ms.length < 2) { result = result ?? 'typo'; continue; }
    const spreadDays = (Math.max(...ms) - Math.min(...ms)) / 86_400_000;
    if (spreadDays > 366) return 'conflict';
    result = 'typo';
  }
  return result;
}

// ----- Orchestrator ---------------------------------------------------------

// Tables preserved verbatim across the snapshot rebuild (see the
// preserve/restore blocks inside runGhlSync). `nullFks` are nullable
// references nulled when their target genuinely left GHL; `requireFks`
// are NOT NULL anchors — rows whose anchor vanished are dropped (same
// outcome the cascade used to produce, but ONLY for real departures).
// Array order = restore order (parents before children).
const DATA_PRESERVE: Array<{
  table: string;
  temp: string;
  snapshot?: string; // default: SELECT * FROM <table> WHERE school_id = $1
  nullFks?: Array<{ col: string; ref: string }>;
  requireFks: Array<{ col: string; ref: string }>;
  // Tables that carry file bytes stay in place instead of being copied out
  // and back (migration 110 made their FKs to students/parents/families
  // DEFERRABLE INITIALLY DEFERRED with NO ACTION, so the rebuild's deletes
  // neither cascade into them nor null their links; the check runs at
  // COMMIT, after every surviving anchor is re-inserted under its old id).
  // nullFks / requireFks are then applied to the LIVE rows before commit —
  // same outcome as the old restore for anchors that genuinely left the CRM.
  // Honored only when the runtime FK check below confirms migration 110 is
  // in place; until then the table takes the legacy round-trip.
  keepInPlace?: boolean;
}> = [
  { table: 'student_documents', temp: '_docs_preserve', keepInPlace: true,
    requireFks: [{ col: 'student_id', ref: 'students' }] },
  { table: 'student_pickup_restrictions', temp: '_restr_preserve',
    requireFks: [{ col: 'student_id', ref: 'students' }] },
  { table: 'student_health_profiles', temp: '_health_preserve',
    nullFks: [{ col: 'reviewed_by_parent_id', ref: 'parents' }],
    requireFks: [{ col: 'student_id', ref: 'students' }] },
  { table: 'parent_uploads', temp: '_puploads_preserve', keepInPlace: true,
    nullFks: [{ col: 'parent_id', ref: 'parents' }, { col: 'student_id', ref: 'students' }],
    requireFks: [{ col: 'family_id', ref: 'families' }] },
  { table: 'enrollment_invites', temp: '_einv_preserve',
    nullFks: [{ col: 'student_id', ref: 'students' }],
    requireFks: [{ col: 'family_id', ref: 'families' }] },
  // payment_methods BEFORE invoices — invoices.autopay_payment_method_id
  // references it.
  { table: 'payment_methods', temp: '_paym_preserve',
    nullFks: [{ col: 'added_by_parent_id', ref: 'parents' }],
    requireFks: [{ col: 'family_id', ref: 'families' }] },
  { table: 'invoices', temp: '_inv_preserve',
    nullFks: [
      { col: 'student_id', ref: 'students' },
      { col: 'responsible_parent_id', ref: 'parents' },
      { col: 'autopay_payment_method_id', ref: 'payment_methods' },
    ],
    requireFks: [{ col: 'family_id', ref: 'families' }] },
  { table: 'invoice_line_items', temp: '_invli_preserve',
    snapshot: `SELECT li.* FROM invoice_line_items li JOIN invoices i ON i.id = li.invoice_id WHERE i.school_id = $1`,
    nullFks: [{ col: 'student_id', ref: 'students' }],
    requireFks: [{ col: 'invoice_id', ref: 'invoices' }] },
  { table: 'payments', temp: '_pay_preserve',
    nullFks: [{ col: 'invoice_id', ref: 'invoices' }, { col: 'paid_by_parent_id', ref: 'parents' }],
    requireFks: [{ col: 'family_id', ref: 'families' }] },
  { table: 'family_credits', temp: '_fcred_preserve',
    nullFks: [{ col: 'student_id', ref: 'students' }],
    requireFks: [{ col: 'family_id', ref: 'families' }] },
  { table: 'discount_applications', temp: '_disc_preserve',
    requireFks: [{ col: 'family_id', ref: 'families' }, { col: 'invoice_id', ref: 'invoices' }] },
  { table: 'family_tuition_enrollments', temp: '_fte_preserve',
    nullFks: [{ col: 'student_id', ref: 'students' }],
    requireFks: [{ col: 'family_id', ref: 'families' }] },
  { table: 'portal_migration_flags', temp: '_mflags_preserve',
    nullFks: [{ col: 'student_id', ref: 'students' }, { col: 'resolved_by_parent_id', ref: 'parents' }],
    requireFks: [{ col: 'family_id', ref: 'families' }] },
  { table: 'parent_magic_link_tokens', temp: '_mlt_preserve',
    nullFks: [{ col: 'parent_id', ref: 'parents' }],
    requireFks: [] },
  { table: 'parent_password_reset_tokens', temp: '_prt_preserve',
    requireFks: [{ col: 'parent_id', ref: 'parents' }] },
  { table: 'parent_sessions', temp: '_psess_preserve',
    requireFks: [{ col: 'parent_id', ref: 'parents' }] },
  { table: 'pickup_person_students', temp: '_pps_preserve',
    snapshot: `SELECT pps.* FROM pickup_person_students pps JOIN pickup_persons pp ON pp.id = pps.pickup_person_id WHERE pp.school_id = $1`,
    requireFks: [{ col: 'pickup_person_id', ref: 'pickup_persons' }, { col: 'student_id', ref: 'students' }] },
  // Per-parent student scoping (blended families: a co-parent restricted
  // to their own child across portal + kiosk). Office-set; must survive
  // rebuilds or the restriction silently vanishes every 15 minutes.
  { table: 'parent_student_assignments', temp: '_psa_preserve',
    requireFks: [{ col: 'parent_id', ref: 'parents' }, { col: 'student_id', ref: 'students' }] },
  { table: 'fa_applications', temp: '_faapp_preserve',
    nullFks: [{ col: 'student_id', ref: 'students' }],
    requireFks: [{ col: 'family_id', ref: 'families' }] },
  { table: 'fa_application_students', temp: '_faas_preserve',
    snapshot: `SELECT fas.* FROM fa_application_students fas JOIN fa_applications fa ON fa.id = fas.application_id WHERE fa.school_id = $1`,
    requireFks: [{ col: 'application_id', ref: 'fa_applications' }, { col: 'student_id', ref: 'students' }] },
];

export interface SyncResult {
  ghl_contacts_scanned: number;
  ghl_contacts_with_household_id: number;
  pipelines_scanned: number;
  opportunities_scanned: number;
  prospective_families_created: number;
  families_created: number;
  parents_created: number;
  students_created: number;
  enrollments_created: number;
  classrooms_created: number;
  p2_contact_ids_carried_forward: number;
  coparent_families_merged: number;
  warnings: string[];
}

// Thrown (and rolled back) when a rebuild for the same school is already in
// flight. Callers treat it as "skipped this cycle", not as a failure.
export class SyncSkippedError extends Error {
  constructor(message: string) { super(message); this.name = 'SyncSkippedError'; }
}

// Dry-run sentinel: thrown at the end of the rebuild transaction so
// withTransaction rolls everything back; carries the would-be result.
class DryRunRollback extends Error {
  constructor(public readonly inner: {
    familiesCreated: number; parentsCreated: number; studentsCreated: number;
    enrollmentsCreated: number; classroomsCreated: number; p2ContactIdCarriedForward: number;
  }) { super('dry run — rolled back'); this.name = 'DryRunRollback'; }
}

export interface RunGhlSyncOptions {
  // Run the whole rebuild, force the deferred FK checks, then ROLL BACK.
  // Nothing persists and no post-commit side effects fire. For rehearsing
  // changes to this file against production data.
  dryRun?: boolean;
  // Statements executed inside the rebuild transaction before anything
  // else — e.g. a pending migration, so a dry run tests the real end state.
  preSql?: string[];
}

export async function runGhlSync(schoolId: string, opts: RunGhlSyncOptions = {}): Promise<SyncResult> {
  await assertNotVotelSchool(schoolId, 'roster sync');
  const client = await loadGhlClient(schoolId);
  const config = await loadSchoolFieldSchema(schoolId);
  const schema = await fetchFieldSchema(client);
  const allContacts = await searchContacts({ client, pageLimit: 100, maxPages: 50 });

  // Load this school's configured forms so the sync can capture each
  // form's completion value into student.metadata.form_completion. The
  // DocumentTracker widget reads from there.
  const { rows: formRows } = await import('@/lib/db').then((m) => m.query<{
    completion_field_key: string;
    per_student: boolean;
  }>(
    `SELECT completion_field_key, per_student
     FROM school_forms WHERE school_id = $1 AND is_active = true`,
    [schoolId],
  ));
  const formDefs: SchoolFormDef[] = formRows;

  const mapped: MappedFamily[] = [];
  let withHouseholdId = 0;
  const enrolledContactIds = new Set<string>();
  // Only GATE on household_id for schools that actually use it to mark which
  // contacts are roster families. Schools with no household field model one
  // contact = one family (e.g. a fresh per-family import), so every contact
  // that carries student data becomes a family — driven purely by what the
  // location holds, nothing school-specific.
  //
  // A school opts OUT of household gating by storing an explicitly EMPTY
  // householdId in its schema row (the loader merges the DG preset underneath
  // saved configs, so absence alone gets resurrected — '' overrides it).
  // The create-school flow stores '' automatically when the location has no
  // household field, so kit-provisioned schools map one-contact-per-family.
  const requireHousehold = !!config.family_fields?.householdId;
  // Per-school ROSTER TAG FILTER (settings.roster_tag_filter): when set, ONLY
  // contacts carrying one of these tags become roster families (e.g. Spruce
  // Tree = the "2026-27 stms" enrolling class + withdrawn). Contacts tagged
  // "withdrawn" are kept but marked withdrawn. Empty = no filter (default).
  const schoolSettings = await import('@/lib/school-settings').then((m) => m.loadSchoolSettings(schoolId));
  const rosterTags = schoolSettings.roster_tag_filter.map((t) => t.toLowerCase());
  // Explicit co-parent linkage: the field key whose shared value pairs two
  // parents' contacts into one family (see mergeFamiliesByHousehold). null =
  // off, so household_link_id stays undefined and grouping is a no-op.
  const coparentHouseholdField = schoolSettings.coparent_household_field;
  const tagsLower = (c: GhlContact) => (c.tags ?? []).map((t) => String(t).trim().toLowerCase());
  const passesRosterFilter = (c: GhlContact) => rosterTags.length === 0 || rosterTags.some((rt) => tagsLower(c).includes(rt));
  const isWithdrawn = (c: GhlContact) => tagsLower(c).includes('withdrawn');
  for (const c of allContacts) {
    if (!passesRosterFilter(c)) continue;
    const family = mapContactToFamily(c, schema, config, formDefs, { requireHousehold });
    if (family) {
      if (isWithdrawn(c)) {
        for (const s of family.students) s.enrollment_status = 'withdrawn';
      } else if (rosterTags.length > 0) {
        if (schoolSettings.per_student_enrollment_status) {
          // Per-student status (settings.per_student_enrollment_status): each
          // student's OWN "Student N Enrollment Status" field decides —
          // "Enrolled" -> enrolled, "Withdrawn" -> withdrawn, anything else
          // (incl. blank) -> no enrollment row, so the student is NOT counted.
          // Blank deliberately does NOT default to enrolled: the office marks
          // every student explicitly, which is what lets one child withdraw
          // while a sibling on the same contact stays enrolled.
          for (const s of family.students) {
            const own = normalizeEnrollmentStatus(s.enrollment_status, []);
            s.enrollment_status = own === 'withdrawn' ? 'withdrawn' : own === 'enrolled' ? 'enrolled' : '';
          }
        } else {
          // Tag-filtered rosters (settings.roster_tag_filter): the roster tag
          // itself (e.g. "2026-27 stms") IS the enrolled-class marker — these
          // schools have no separate enrollment-status field to map, so each
          // student otherwise defaults to the placeholder "unknown" and never
          // gets an enrollment row. Force non-withdrawn tagged students to
          // enrolled so they land on the Student Roster / Family Hub, which
          // default to the enrolled-only scope.
          for (const s of family.students) s.enrollment_status = 'enrolled';
        }
      }
      if (coparentHouseholdField) family.household_link_id = getField(c, coparentHouseholdField, schema);
      withHouseholdId++;
      enrolledContactIds.add(c.id);
      mapped.push(family);
    }
  }

  const warnings: string[] = [];

  // PHASE 2: pipeline opportunities → prospective families.
  // Best-effort: pipeline fetch failures leave the funnel showing only
  // post-enrollment data, no hard error.
  let pipelines: Awaited<ReturnType<typeof fetchPipelines>> = [];
  let opps: Opportunity[] = [];
  try {
    pipelines = await fetchPipelines(client);
  } catch (err) {
    warnings.push(`fetchPipelines failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  try {
    opps = await fetchAllOpportunities(client);
  } catch (err) {
    warnings.push(`fetchAllOpportunities failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  const stageLookup = buildStageLookup(pipelines);
  const oppsByContact = indexOpportunitiesByContact(opps);
  const contactsById = new Map(allContacts.map((c) => [c.id, c]));

  let prospectiveCreated = 0;
  for (const [contactId, contactOpps] of oppsByContact) {
    if (enrolledContactIds.has(contactId)) continue; // Phase 1 already covered them
    const contact = contactsById.get(contactId);
    if (!contact) continue;
    if (!passesRosterFilter(contact)) continue; // roster tag gate applies to prospects too
    // Same rule as Phase 1: a co-parent mirror ("parent 2" without "parent 1")
    // is not a family record. Their pipeline cards belong to the family's
    // Parent 1 — building a prospective family here duplicates the child
    // (MCS: Tyler King's "Jace King" card vs Bianca King's roster row).
    {
      const ct = tagsLower(contact);
      if (ct.includes('parent 2') && !ct.includes('parent 1')) continue;
    }
    const primary = pickPrimaryOpportunity(contactOpps);
    if (!primary) continue;
    if (primary.status !== 'open') continue; // skip lost/won/abandoned for the funnel
    const stage = stageLookup.get(primary.pipelineStageId);
    if (!stage) {
      warnings.push(`opp ${primary.id}: unknown stageId ${primary.pipelineStageId}`);
      continue;
    }
    const funnelStatus = pipelineStageToFunnelStatus(stage.stageName);
    if (!funnelStatus) {
      warnings.push(`stage "${stage.stageName}" (pipeline "${stage.pipelineName}") didn't map to any funnel status`);
      continue;
    }
    const prospective = buildProspectiveFamily(
      { contact, opp: primary, stage, funnelStatus },
      warnings,
      config,
      schema,
    );
    if (coparentHouseholdField) prospective.household_link_id = getField(contact, coparentHouseholdField, schema);
    mapped.push(prospective);
    prospectiveCreated++;
  }

  // Co-parent duplicate collapse (opt-in per school). Runs on the fully-built
  // family set (Phase 1 + Phase 2) so a child listed on both parents'
  // contacts becomes ONE student in ONE family. Two mutually-exclusive modes,
  // both no-ops by default:
  //   • coparent_household_field — EXPLICIT: pair by a shared GHL household id
  //     the operator writes on both contacts (source of truth, no guessing).
  //   • merge_coparent_students — INFERRED: pair by matching student name+DOB.
  // The explicit field wins when both are set. Either way, credentials survive
  // the P1→P2 demotion via the contact-keyed id fallback in the rebuild below.
  let familiesToInsert = mapped;
  let coparentMerged = 0;
  if (coparentHouseholdField) {
    const { merged, mergedGroups, skipped, warned } = mergeFamiliesByHousehold(mapped);
    familiesToInsert = merged;
    coparentMerged = mergedGroups;
    if (mergedGroups > 0) {
      warnings.push(`Linked ${mergedGroups} co-parent household${mergedGroups === 1 ? '' : 's'} by shared household id (both parents on one family).`);
    }
    for (const s of skipped) warnings.push(`co-parent linkage skipped: ${s}`);
    for (const w of warned) warnings.push(`co-parent linkage: ${w}`);
  } else if (schoolSettings.merge_coparent_students) {
    const { merged, mergedGroups, conflicts } = mergeCoparentFamilies(mapped);
    familiesToInsert = merged;
    coparentMerged = mergedGroups;
    if (mergedGroups > 0) {
      warnings.push(`Merged ${mergedGroups} co-parent duplicate famil${mergedGroups === 1 ? 'y' : 'ies'} (same child listed on two contacts).`);
    }
    if (conflicts.length > 0) {
      warnings.push(`${conflicts.length} name(s) had conflicting DOBs across contacts and were left separate for review: ${conflicts.slice(0, 15).join(', ')}${conflicts.length > 15 ? '…' : ''}`);
    }
  }

  let result: DryRunRollback['inner'];
  try {
    result = await withTransaction(async (q) => {
    // One rebuild per school at a time. The 5-minute cron starts a new
    // fleet run while a slow school is still mid-rebuild, and two rebuilds
    // of the same school then double the I/O and contend for the same
    // rows (DGM, 2026-09-22: 17 straight statement timeouts). Transaction-
    // scoped, so it releases on COMMIT/ROLLBACK or if the function dies.
    const { rows: lockRows } = await q<{ locked: boolean }>(
      `SELECT pg_try_advisory_xact_lock(hashtext($1)) AS locked`, [schoolId]);
    if (!lockRows[0]?.locked) throw new SyncSkippedError('another sync for this school is still running');
    // The rebuild copies every preserved table out and back inside this
    // transaction; the largest (attendance_events, with signature PNGs in
    // TOAST) outgrew the DB-wide 2-minute statement timeout. Transaction-
    // local, so nothing outside the rebuild changes.
    await q(`SET LOCAL statement_timeout = '10min'`);
    // Rehearsal hook: statements (e.g. a pending migration) applied inside
    // this same transaction so a dry run exercises the exact end state.
    for (const sql of opts.preSql ?? []) await q(sql);

    // Are migration 110's deferred NO ACTION FKs in place? Only then can the
    // keepInPlace tables skip the round-trip (with the old CASCADE/SET NULL
    // FKs the students DELETE below would silently destroy their rows).
    const { rows: fkRows } = await q<{ ok: boolean }>(
      `SELECT bool_and(c.condeferrable AND c.condeferred AND c.confdeltype = 'a') AS ok
         FROM pg_constraint c
        WHERE c.contype = 'f'
          AND ((c.conrelid = 'student_documents'::regclass AND c.conname = 'student_documents_student_id_fkey')
            OR (c.conrelid = 'parent_uploads'::regclass AND c.conname IN
                ('parent_uploads_family_id_fkey', 'parent_uploads_parent_id_fkey', 'parent_uploads_student_id_fkey')))`,
    );
    const { rows: fkCount } = await q<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_constraint c
        WHERE c.contype = 'f' AND (
          (c.conrelid = 'student_documents'::regclass AND c.conname = 'student_documents_student_id_fkey')
          OR (c.conrelid = 'parent_uploads'::regclass AND c.conname IN
              ('parent_uploads_family_id_fkey', 'parent_uploads_parent_id_fkey', 'parent_uploads_student_id_fkey')))`,
    );
    const keepInPlaceReady = fkRows[0]?.ok === true && fkCount[0]?.n === 4;
    const keepsInPlace = (p: (typeof DATA_PRESERVE)[number]) => p.keepInPlace === true && keepInPlaceReady;

    // Carry forward P2 ghl_contact_id across the snapshot. Once Parent 2 is
    // promoted to a standalone GHL contact, we don't want a subsequent sync
    // to clear the link just because the snapshot rebuilds rows. Index by
    // (P1 ghl_contact_id, lowercased P2 email) since that's the stable
    // identity across snapshots — both come from GHL and don't change.
    const { rows: existingP2 } = await q<{
      p1_ghl_contact_id: string;
      p2_email_lower: string;
      p2_ghl_contact_id: string;
    }>(
      `SELECT
         p1.ghl_contact_id           AS p1_ghl_contact_id,
         LOWER(p2.email)             AS p2_email_lower,
         p2.ghl_contact_id           AS p2_ghl_contact_id
       FROM parents p2
       JOIN parents p1
         ON p1.family_id = p2.family_id
        AND p1.school_id = p2.school_id
        AND p1.is_primary = true
       WHERE p2.school_id = $1
         AND p2.is_primary = false
         AND p2.ghl_contact_id IS NOT NULL
         AND p2.email IS NOT NULL AND p2.email <> ''
         AND p1.ghl_contact_id IS NOT NULL`,
      [schoolId],
    );
    const p2ContactIdCarryover = new Map<string, string>();
    for (const row of existingP2) {
      p2ContactIdCarryover.set(
        `${row.p1_ghl_contact_id}|${row.p2_email_lower}`,
        row.p2_ghl_contact_id,
      );
    }

    // Preserve row ids across the snapshot rebuild. The parent portal holds
    // references to these ids — the login session's family_id, a form's
    // submitted student_id, a submission's parent_id — so a plain
    // delete+reinsert (new ids every 15-min sync) breaks portal actions
    // ("student not in family", FK violations on submit). Capture the current
    // id for each STABLE identity now (family = primary parent's GHL contact;
    // parent = contact / family+email; student = contact+slot) and reuse it on
    // reinsert below, so the same contact keeps the same id sync to sync.
    const parentKey = (isPrimary: boolean, gc: string | null, p1gc: string | null, email: string | null): string | null => {
      if (isPrimary && gc) return `p:${gc}`;
      if (!isPrimary && p1gc && email) return `s:${p1gc}|${email.toLowerCase()}`;
      return null;
    };
    const reuseFamilyId = new Map<string, string>();
    const reuseParentId = new Map<string, string>();
    // Role-INDEPENDENT parent-id index, keyed purely by GHL contact id. The
    // primary-vs-secondary parentKey above orphans a parent's id (and thus
    // their preserved password/PIN) the moment a household merge demotes them
    // P1→P2 — the historical co-parent password wipe. Looking the id up by
    // contact as a fallback carries it through the role change.
    const reuseParentIdByContact = new Map<string, string>();
    const reuseStudentId = new Map<string, string>();
    {
      const { rows: ef } = await q<{ family_id: string; gc: string | null }>(
        `SELECT family_id, ghl_contact_id AS gc FROM parents
          WHERE school_id = $1 AND is_primary = true AND ghl_contact_id IS NOT NULL`, [schoolId]);
      for (const r of ef) if (r.gc) reuseFamilyId.set(r.gc, r.family_id);
      const { rows: ep } = await q<{ id: string; gc: string | null; email: string | null; is_primary: boolean; p1gc: string | null }>(
        `SELECT pa.id, pa.ghl_contact_id AS gc, pa.email, pa.is_primary,
                (SELECT pp.ghl_contact_id FROM parents pp
                  WHERE pp.family_id = pa.family_id AND pp.is_primary = true LIMIT 1) AS p1gc
           FROM parents pa WHERE pa.school_id = $1`, [schoolId]);
      for (const r of ep) { const k = parentKey(r.is_primary, r.gc, r.p1gc, r.email); if (k) reuseParentId.set(k, r.id); }
      // Separate, dedicated pass for the contact-keyed fallback so the
      // reuseParentId population above stays byte-for-byte unchanged (zero
      // behavior change for schools that don't merge). Credential-bearing
      // rows first + first-wins: a contact with more than one row keeps the
      // id that owns the password/PIN.
      const { rows: epc } = await q<{ id: string; gc: string | null }>(
        `SELECT id, ghl_contact_id AS gc FROM parents
          WHERE school_id = $1 AND ghl_contact_id IS NOT NULL
          ORDER BY (password_hash IS NOT NULL OR pin_hash IS NOT NULL) DESC, is_primary DESC`, [schoolId]);
      for (const r of epc) if (r.gc && !reuseParentIdByContact.has(r.gc)) reuseParentIdByContact.set(r.gc, r.id);
      const { rows: es } = await q<{ id: string; gc: string | null; slot: string | null }>(
        `SELECT id, metadata->>'ghl_contact_id' AS gc, metadata->>'ghl_slot' AS slot
           FROM students WHERE school_id = $1`, [schoolId]);
      for (const r of es) if (r.gc && r.slot) reuseStudentId.set(`${r.gc}|${r.slot}`, r.id);
    }

    // Preserve parent portal credentials across the DELETE+INSERT rebuild.
    // The re-insert below only carries synced (GHL) fields, so without this a
    // parent who created a portal password would lose it on every sync. IDs
    // are preserved (reuse maps above), so we stash by id now and restore
    // after the rebuild. ON COMMIT DROP keeps it scoped to this transaction.
    await q(
      `CREATE TEMP TABLE _pw_preserve ON COMMIT DROP AS
         SELECT id, password_hash, password_set_at, pin_hash, pin_lookup, pin_set_at, pin_encrypted, pin_iv, pin_tag
           FROM parents
          WHERE school_id = $1 AND (password_hash IS NOT NULL OR pin_hash IS NOT NULL)`,
      [schoolId],
    );

    // Preserve Stripe customer mappings across the rebuild. The parent
    // portal caches each family's Stripe Customer id on
    // families.stripe_customer_ids; the re-insert below only carries
    // synced fields, so every rebuild wiped the cache — and the
    // payment_method.attached webhook then dropped the parent's saved
    // card/bank as "unknown customer" (Hope Mehlhoff's bank, 2026-08-31,
    // discovered the day before her autopay was due). Family ids are
    // preserved via reuseFamilyId, so stash-by-id + restore works.
    await q(
      `CREATE TEMP TABLE _cus_preserve ON COMMIT DROP AS
         SELECT id, stripe_customer_ids
           FROM families
          WHERE school_id = $1
            AND stripe_customer_ids IS NOT NULL
            AND stripe_customer_ids <> '{}'::jsonb`,
      [schoolId],
    );

    // Preserve immunization records across the snapshot rebuild. These
    // tables FK to students(id) ON DELETE CASCADE, so the DELETE below
    // wipes them — but student ids are preserved (reuseStudentId), so we
    // stash the rows now and re-insert them after the rebuild for every
    // student that still exists. Without this, every 15-min sync would
    // erase all the immunization data staff enter. Same pattern as the
    // password preservation above. ON COMMIT DROP scopes them to this txn.
    await q(`CREATE TEMP TABLE _imm_doses_preserve   ON COMMIT DROP AS SELECT * FROM student_immunization_doses   WHERE school_id = $1`, [schoolId]);
    await q(`CREATE TEMP TABLE _imm_profile_preserve ON COMMIT DROP AS SELECT * FROM student_immunization_profile WHERE school_id = $1`, [schoolId]);
    await q(`CREATE TEMP TABLE _imm_flags_preserve   ON COMMIT DROP AS SELECT * FROM student_vaccine_flags        WHERE school_id = $1`, [schoolId]);

    // Attendance events FK students with ON DELETE RESTRICT — the moment a
    // school starts using the kiosk, the rebuild's students DELETE violates
    // the constraint and the ENTIRE school stops syncing (DGM went 24h
    // stale the day curbside launched). Same preserve pattern: stash,
    // delete, restore for students that still exist. Pickup persons have
    // the inverse problem — family_id ON DELETE CASCADE silently wipes
    // them when families rebuild — so they're stashed + restored too.
    await q(`CREATE TEMP TABLE _att_preserve    ON COMMIT DROP AS SELECT * FROM attendance_events WHERE school_id = $1`, [schoolId]);
    await q(`CREATE TEMP TABLE _pickup_preserve ON COMMIT DROP AS SELECT * FROM pickup_persons    WHERE school_id = $1`, [schoolId]);
    // Office-set custom statuses (daily_attendance.custom_status, migration
    // 091). daily_attendance itself is regenerated from the restored events
    // by its trigger — which (correctly) nulls custom_status on every write —
    // so the labels must be stashed and re-applied after the events restore.
    // Rows with NO events (kid marked "Sick" before any check-in) have no
    // daily row after the rebuild at all; the restore below re-creates them.
    // admin_notes (096, office-only day notes) ride along in the same
    // stash — daily_attendance is trigger-regenerated, so they'd vanish
    // on every sync otherwise.
    await q(
      `CREATE TEMP TABLE _custom_status_preserve ON COMMIT DROP AS
       SELECT school_id, student_id, date, custom_status, custom_status_set_at,
              admin_notes, admin_notes_updated_at
         FROM daily_attendance
        WHERE school_id = $1 AND (custom_status IS NOT NULL OR admin_notes IS NOT NULL)`,
      [schoolId],
    );

    // ── Generic preserve: EVERY office/parent-created table that hangs
    // off families/parents/students via ON DELETE CASCADE and is NOT
    // rebuilt from GHL. Without this, the snapshot rebuild silently
    // destroyed all of it — student documents, invoices, pickup
    // restrictions, enrollment invites, login links — on every sync
    // (found Aug 3 2026 when Aarna Patel's uploaded document vanished).
    // Snapshot now, before the deletes; restored after the rebuild with
    // FK guards (see the restore loop below). Order matters on restore:
    // parents before their children (invoices → line items, etc.).
    for (const p of DATA_PRESERVE) {
      if (keepsInPlace(p)) continue; // stays put; cleaned in place after the rebuild
      await q(
        `CREATE TEMP TABLE ${p.temp} ON COMMIT DROP AS ${p.snapshot ?? `SELECT * FROM ${p.table} WHERE school_id = $1`}`,
        [schoolId],
      );
    }
    // Transaction-local bypass for the append-only guard (migration 085) —
    // evaporates at commit, so the guard stays enforced everywhere else.
    await q(`SET LOCAL app.attendance_rebuild = 'on'`);
    await q('DELETE FROM attendance_events WHERE school_id = $1', [schoolId]);

    // Before the rebuild, stamp submitter_email onto any submission missing it,
    // from its current parent. If that parent (or the whole family) is later
    // removed from GHL, we null the dangling parent_id/family_id below — and the
    // `real_has_family_parent` check constraint requires a real submission keep
    // EITHER a family+parent OR a submitter_email. Backfilling the email now
    // preserves "who submitted" and lets the orphan cleanup satisfy the check.
    await q(
      `UPDATE portal_form_submissions sub
          SET submitter_email = p.email
         FROM parents p
        WHERE sub.parent_id = p.id AND sub.school_id = $1
          AND sub.submitter_email IS NULL AND p.email IS NOT NULL`,
      [schoolId],
    );

    // Snapshot semantics: blow away existing rows for this school.
    // Cascade order matters; do it explicitly even though FKs would handle it.
    await q('DELETE FROM enrollments WHERE school_id = $1', [schoolId]);
    await q('DELETE FROM students WHERE school_id = $1', [schoolId]);
    await q('DELETE FROM family_relationships WHERE school_id = $1', [schoolId]);
    await q('DELETE FROM parents WHERE school_id = $1', [schoolId]);
    await q('DELETE FROM families WHERE school_id = $1', [schoolId]);
    await q('DELETE FROM classrooms WHERE school_id = $1', [schoolId]);

    let p2ContactIdCarriedForward = 0;

    // Classroom upsert cache: name+academic_year → id
    const classroomCache = new Map<string, string>();

    let familiesCreated = 0;
    let parentsCreated = 0;
    let studentsCreated = 0;
    let enrollmentsCreated = 0;
    let classroomsCreated = 0;

    // Track ids already consumed in this rebuild so a preserved id is never
    // inserted twice. The co-parent merge can route two parents (or students)
    // to the same reuse key — e.g. co-parents sharing an email address — and
    // reusing the id would violate the primary key.
    const usedParentIds = new Set<string>();
    const usedStudentIds = new Set<string>();
    for (const fam of familiesToInsert) {
      // P1 contact id from this family (used to look up carryover for the
      // family's P2, and to preserve ids across the rebuild). Phase-1 /
      // Phase-2 both put P1 first and only one P1 per family, so this is
      // well-defined.
      const p1ContactId = fam.parents.find((p) => p.is_primary)?.ghl_contact_id ?? null;
      const keepFamilyId = p1ContactId ? reuseFamilyId.get(p1ContactId) : undefined;
      const { rows: famRows } = keepFamilyId
        ? await q<{ id: string }>(
            `INSERT INTO families (id, school_id, display_name, notes, status)
             VALUES ($1, $2, $3, $4, $5) RETURNING id`,
            [keepFamilyId, schoolId, fam.display_name, fam.notes, fam.status])
        : await q<{ id: string }>(
            `INSERT INTO families (school_id, display_name, notes, status)
             VALUES ($1, $2, $3, $4) RETURNING id`,
            [schoolId, fam.display_name, fam.notes, fam.status]);
      const familyId = famRows[0].id;
      familiesCreated++;

      // One row per human: dedupe the family's parents by email (falling
      // back to contact id, then name). Split-family merges produced the
      // same person twice — once as their own P1 copy (with contact id)
      // and once as the co-parent's P2 mirror (often WITHOUT one) — and
      // the duplicate rows then fought over the same preserved id every
      // sync, silently dropping the loser's PIN/password (Nandwana,
      // Aug 2026: mom's kiosk PIN vanished this way).
      const seenParentKeys = new Set<string>();
      // Survivor preference: primary first, then contact-bearing — so
      // the dedupe keeps the row that carries the identity.
      const parentsOrdered = [...fam.parents].sort((a, b) =>
        (Number(b.is_primary) - Number(a.is_primary))
        || (Number(!!b.ghl_contact_id) - Number(!!a.ghl_contact_id)));
      for (const p of parentsOrdered) {
        const dedupeKey = (p.email?.trim().toLowerCase()
          || p.ghl_contact_id
          || `${p.first_name} ${p.last_name}`.trim().toLowerCase());
        if (dedupeKey && seenParentKeys.has(dedupeKey)) continue;
        if (dedupeKey) seenParentKeys.add(dedupeKey);
        let effectiveContactId = p.ghl_contact_id;
        // P2 with email + P1 known → check carryover map
        if (!effectiveContactId && !p.is_primary && p.email && p1ContactId) {
          const carryKey = `${p1ContactId}|${p.email.toLowerCase()}`;
          const carry = p2ContactIdCarryover.get(carryKey);
          if (carry) {
            effectiveContactId = carry;
            p2ContactIdCarriedForward++;
          }
        }
        const pk = parentKey(p.is_primary, p.ghl_contact_id, p1ContactId, p.email);
        let keepParentId = pk ? reuseParentId.get(pk) : undefined;
        // Role-independent fallback: if the role-key missed (e.g. a household
        // merge just demoted this parent P1→P2), recover their prior id by
        // contact so their preserved password/PIN still lands on this row.
        if (!keepParentId && p.ghl_contact_id) keepParentId = reuseParentIdByContact.get(p.ghl_contact_id);
        if (keepParentId && usedParentIds.has(keepParentId)) keepParentId = undefined; // don't reuse an id twice
        if (keepParentId) {
          usedParentIds.add(keepParentId);
          await q(
            `INSERT INTO parents
               (id, family_id, school_id, ghl_contact_id, first_name, last_name,
                email, phone, role, is_primary, status)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'active')`,
            [keepParentId, familyId, schoolId, effectiveContactId,
             p.first_name, p.last_name, p.email, p.phone, p.role, p.is_primary],
          );
        } else {
          await q(
            `INSERT INTO parents
               (family_id, school_id, ghl_contact_id, first_name, last_name,
                email, phone, role, is_primary, status)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'active')`,
            [familyId, schoolId, effectiveContactId,
             p.first_name, p.last_name, p.email, p.phone, p.role, p.is_primary],
          );
        }
        parentsCreated++;
      }

      for (const s of fam.students) {
        const sContact = String((s.metadata as Record<string, unknown>)?.ghl_contact_id ?? '') || p1ContactId || '';
        const sSlot = String((s.metadata as Record<string, unknown>)?.ghl_slot ?? '');
        let keepStudentId = (sContact && sSlot) ? reuseStudentId.get(`${sContact}|${sSlot}`) : undefined;
        if (keepStudentId && usedStudentIds.has(keepStudentId)) keepStudentId = undefined; // don't reuse an id twice
        if (keepStudentId) usedStudentIds.add(keepStudentId);
        const { rows: stuRows } = keepStudentId
          ? await q<{ id: string }>(
              `INSERT INTO students
                 (id, family_id, school_id, first_name, last_name, preferred_name,
                  date_of_birth, gender, status, metadata)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'active', $9::jsonb)
               RETURNING id`,
              [keepStudentId, familyId, schoolId,
               s.first_name, s.last_name, s.preferred_name,
               s.date_of_birth, s.gender, JSON.stringify(s.metadata)])
          : await q<{ id: string }>(
              `INSERT INTO students
                 (family_id, school_id, first_name, last_name, preferred_name,
                  date_of_birth, gender, status, metadata)
               VALUES ($1, $2, $3, $4, $5, $6, $7, 'active', $8::jsonb)
               RETURNING id`,
              [familyId, schoolId,
               s.first_name, s.last_name, s.preferred_name,
               s.date_of_birth, s.gender, JSON.stringify(s.metadata)]);
        const studentId = stuRows[0].id;
        studentsCreated++;

        // Resolve classroom (cache by name+year). Lead teacher comes from
        // the FIRST student we see in this classroom that has one set —
        // subsequent students in the same classroom don't overwrite it.
        // (For DG, every student in a classroom shares the same teacher;
        // for schools where they differ, "first wins" is good enough.)
        let classroomId: string | null = null;
        if (s.classroom_name) {
          const cacheKey = `${s.classroom_name}|${s.academic_year}`;
          classroomId = classroomCache.get(cacheKey) ?? null;
          if (!classroomId) {
            const { rows: cRows } = await q<{ id: string }>(
              `INSERT INTO classrooms (school_id, name, grade_level, academic_year, target_seats, lead_teacher_name)
               VALUES ($1, $2, $3, $4, 0, $5) RETURNING id`,
              [schoolId, s.classroom_name, s.grade_level, s.academic_year, s.lead_teacher_name],
            );
            classroomId = cRows[0].id;
            classroomCache.set(cacheKey, classroomId);
            classroomsCreated++;
          } else if (s.lead_teacher_name) {
            // Backfill teacher if classroom existed without one but this student has it
            await q(
              `UPDATE classrooms SET lead_teacher_name = $1
               WHERE id = $2 AND (lead_teacher_name IS NULL OR lead_teacher_name = '')`,
              [s.lead_teacher_name, classroomId],
            );
          }
        }

        const normalizedStatus = normalizeEnrollmentStatus(s.enrollment_status, warnings);
        if (normalizedStatus) {
          await q(
            `INSERT INTO enrollments
               (student_id, school_id, classroom_id, academic_year, status, enrolled_at, schedule)
             VALUES ($1, $2, $3, $4, $5, $6, $7)`,
            [studentId, schoolId, classroomId, s.academic_year, normalizedStatus, s.enrolled_at, s.schedule],
          );
          enrollmentsCreated++;
        } else if (!s.enrollment_status.trim()) {
          warnings.push(`no enrollment status on the GHL contact for ${s.first_name} ${s.last_name} — not counted in any roster until it's set`);
        }
      }
    }

    // Restore preserved portal credentials onto the rebuilt parent rows,
    // matched by their preserved id. No-op when no parent had a password.
    await q(
      `UPDATE parents p
          SET password_hash = t.password_hash,
              password_set_at = t.password_set_at,
              -- Kiosk check-in PINs live on the parent row too — without
              -- this every 15-min rebuild silently wiped every parent's
              -- PIN ("I set a pin but it got wiped").
              pin_hash = t.pin_hash,
              pin_encrypted = t.pin_encrypted,
              pin_iv = t.pin_iv,
              pin_tag = t.pin_tag,
              pin_lookup = t.pin_lookup,
              pin_set_at = t.pin_set_at
         FROM _pw_preserve t
        WHERE p.id = t.id`,
    );

    // Restore Stripe customer mappings onto the rebuilt family rows
    // (family ids preserved via reuseFamilyId). Merge under the existing
    // value so a mapping written mid-transaction is never clobbered.
    await q(
      `UPDATE families f
          SET stripe_customer_ids = t.stripe_customer_ids || coalesce(f.stripe_customer_ids, '{}'::jsonb)
         FROM _cus_preserve t
        WHERE f.id = t.id`,
    );

    // Restore preserved immunization records onto the rebuilt student
    // rows (student ids are preserved, so the FK is satisfied). We only
    // restore rows whose student still exists after the rebuild — a
    // child removed from GHL leaves no student to attach to. The temp
    // tables have identical columns to their source, so SELECT * lines up.
    let immRestored = 0;
    for (const tbl of [
      ['student_immunization_profile', '_imm_profile_preserve'],
      ['student_immunization_doses', '_imm_doses_preserve'],
      ['student_vaccine_flags', '_imm_flags_preserve'],
    ] as const) {
      const res = await q(
        `INSERT INTO ${tbl[0]} SELECT p.* FROM ${tbl[1]} p
          WHERE EXISTS (SELECT 1 FROM students s WHERE s.id = p.student_id)
          ON CONFLICT DO NOTHING`,
      );
      immRestored += res.rowCount ?? 0;
    }
    if (immRestored > 0) warnings.push(`Preserved ${immRestored} immunization record(s) across the sync.`);

    // Restore pickup persons first (attendance events reference them),
    // then attendance events. Family/parent/student ids are preserved
    // across the rebuild, so rows almost always reattach; references to
    // rows that genuinely left GHL are nulled (or the row skipped when
    // its student is gone — there is nothing to attach it to).
    const pickupsRestored = await q(
      `INSERT INTO pickup_persons
       SELECT * FROM _pickup_preserve p
        WHERE EXISTS (SELECT 1 FROM families f WHERE f.id = p.family_id)
          AND (p.added_by_parent_id IS NULL
               OR EXISTS (SELECT 1 FROM parents x WHERE x.id = p.added_by_parent_id))
       ON CONFLICT DO NOTHING`,
    );
    const attRestored = await q(
      `INSERT INTO attendance_events
         (id, school_id, student_id, event_type, performed_by_parent_id, performed_by_admin_email,
          picked_up_by_parent_id, picked_up_by_pickup_person_id, picked_up_by_name_snapshot,
          performed_at, curbside, notes, ip_address, user_agent, created_at,
          curbside_slot, pickup_time, source, performed_by_pickup_person_id, performed_by_name_snapshot,
          voided_at, voided_by_admin_email)
       SELECT p.id, p.school_id, p.student_id, p.event_type,
              CASE WHEN EXISTS (SELECT 1 FROM parents x WHERE x.id = p.performed_by_parent_id) THEN p.performed_by_parent_id END,
              p.performed_by_admin_email,
              CASE WHEN EXISTS (SELECT 1 FROM parents x WHERE x.id = p.picked_up_by_parent_id) THEN p.picked_up_by_parent_id END,
              CASE WHEN EXISTS (SELECT 1 FROM pickup_persons x WHERE x.id = p.picked_up_by_pickup_person_id) THEN p.picked_up_by_pickup_person_id END,
              p.picked_up_by_name_snapshot,
              p.performed_at, p.curbside, p.notes, p.ip_address, p.user_agent, p.created_at,
              p.curbside_slot, p.pickup_time, p.source,
              CASE WHEN EXISTS (SELECT 1 FROM pickup_persons x WHERE x.id = p.performed_by_pickup_person_id) THEN p.performed_by_pickup_person_id END,
              p.performed_by_name_snapshot,
              p.voided_at, p.voided_by_admin_email
         FROM _att_preserve p
        WHERE EXISTS (SELECT 1 FROM students s WHERE s.id = p.student_id)
       ON CONFLICT DO NOTHING`,
    );
    // Signatures live in attendance_signatures (migration 108) with no FK,
    // so the rebuild never moves them — the 382 MB of PNGs that used to be
    // copied out and back on every sync. Only orphans (events dropped above
    // because their student left GHL) are cleared.
    await q(
      `DELETE FROM attendance_signatures g
        WHERE g.school_id = $1
          AND NOT EXISTS (SELECT 1 FROM attendance_events e WHERE e.id = g.event_id)`,
      [schoolId],
    );
    const attKept = (attRestored.rowCount ?? 0) + (pickupsRestored.rowCount ?? 0);
    if (attKept > 0) warnings.push(`Preserved ${attRestored.rowCount ?? 0} attendance event(s) + ${pickupsRestored.rowCount ?? 0} pickup person(s) across the sync.`);

    // Re-apply office-set custom statuses on top of the trigger-rebuilt
    // daily rows. Safe to re-apply verbatim: the snapshot was taken under
    // the "newer event clears the label" rule, and the exact same events
    // were just restored, so no label can be stale.
    const customStatusRestored = await q(
      `INSERT INTO daily_attendance
         (school_id, student_id, date, status, custom_status, custom_status_set_at,
          admin_notes, admin_notes_updated_at, updated_at)
       SELECT p.school_id, p.student_id, p.date, 'not_yet', p.custom_status, p.custom_status_set_at,
              p.admin_notes, p.admin_notes_updated_at, now()
         FROM _custom_status_preserve p
        WHERE EXISTS (SELECT 1 FROM students s WHERE s.id = p.student_id)
       ON CONFLICT (school_id, student_id, date) DO UPDATE SET
         custom_status          = EXCLUDED.custom_status,
         custom_status_set_at   = EXCLUDED.custom_status_set_at,
         admin_notes            = EXCLUDED.admin_notes,
         admin_notes_updated_at = EXCLUDED.admin_notes_updated_at,
         updated_at             = now()`,
    );
    if ((customStatusRestored.rowCount ?? 0) > 0) {
      warnings.push(`Preserved ${customStatusRestored.rowCount} custom attendance status(es)/office note(s) across the sync.`);
    }

    // ── Generic restore of the preserved data tables (see DATA_PRESERVE).
    // For each: null out optional references whose target genuinely left
    // GHL, then re-insert rows whose required anchors still exist. The
    // NULL-tolerant require guard keeps rows whose optional anchor
    // column is simply empty.
    let dataKept = 0;
    let dataInPlace = 0;
    for (const p of DATA_PRESERVE) {
      if (keepsInPlace(p)) {
        // Rows never moved. Apply the same anchor rules to the live table
        // that the restore applies to the copy: null optional links whose
        // target left the CRM, drop rows whose required anchor did. The
        // deferred FKs then verify the remainder at COMMIT.
        for (const nf of p.nullFks ?? []) {
          await q(
            `UPDATE ${p.table} SET ${nf.col} = NULL
              WHERE school_id = $1 AND ${nf.col} IS NOT NULL
                AND NOT EXISTS (SELECT 1 FROM ${nf.ref} r WHERE r.id = ${p.table}.${nf.col})`,
            [schoolId],
          );
        }
        for (const rf of p.requireFks) {
          await q(
            `DELETE FROM ${p.table}
              WHERE school_id = $1 AND ${rf.col} IS NOT NULL
                AND NOT EXISTS (SELECT 1 FROM ${rf.ref} r WHERE r.id = ${p.table}.${rf.col})`,
            [schoolId],
          );
        }
        const { rows: cnt } = await q<{ n: number }>(`SELECT count(*)::int AS n FROM ${p.table} WHERE school_id = $1`, [schoolId]);
        dataInPlace += cnt[0]?.n ?? 0;
        continue;
      }
      for (const nf of p.nullFks ?? []) {
        await q(
          `UPDATE ${p.temp} SET ${nf.col} = NULL
            WHERE ${nf.col} IS NOT NULL
              AND NOT EXISTS (SELECT 1 FROM ${nf.ref} r WHERE r.id = ${p.temp}.${nf.col})`,
        );
      }
      const conds = p.requireFks.map(
        (rf) => `(t.${rf.col} IS NULL OR EXISTS (SELECT 1 FROM ${rf.ref} r WHERE r.id = t.${rf.col}))`,
      );
      const res = await q(
        `INSERT INTO ${p.table}
         SELECT t.* FROM ${p.temp} t
         ${conds.length ? `WHERE ${conds.join(' AND ')}` : ''}
         ON CONFLICT DO NOTHING`,
      );
      dataKept += res.rowCount ?? 0;
    }
    if (dataKept > 0) warnings.push(`Preserved ${dataKept} data row(s) (invoices, tokens, …) across the sync.`);
    if (dataInPlace > 0) warnings.push(`${dataInPlace} document/upload row(s) kept in place (not copied).`);

    // Classroom lead teacher by MAJORITY VOTE of its students' own teacher
    // fields. The insert loop above stamps whichever student creates the
    // classroom row first — one stale contact (Annabelle Losch's test
    // record said "Ms. Brittany Wall") mislabeled Classroom 1's teacher
    // for all 23 families in the portal. The per-student field on the
    // contact is the source of truth; the classroom row should reflect
    // what most of its students say.
    await q(
      `UPDATE classrooms c
          SET lead_teacher_name = pick.teacher
         FROM (
           SELECT s.metadata->>'homeroom' AS name,
                  mode() WITHIN GROUP (ORDER BY s.metadata->>'lead_teacher') AS teacher
             FROM students s
            WHERE s.school_id = $1 AND s.status = 'active'
              AND COALESCE(s.metadata->>'homeroom', '') <> ''
              AND COALESCE(s.metadata->>'lead_teacher', '') <> ''
            GROUP BY 1
         ) pick
        WHERE c.school_id = $1 AND c.name = pick.name
          AND pick.teacher IS NOT NULL
          AND c.lead_teacher_name IS DISTINCT FROM pick.teacher`,
      [schoolId],
    );

    // Robustness guard: a portal submission points at student / parent / family
    // rows by id. When one of those is removed from GHL (contact deleted, or a
    // slot's name fields cleared) the rebuild won't recreate that id — and the
    // DEFERRABLE-INITIALLY-DEFERRED FKs on portal_form_submissions would abort
    // the ENTIRE school's sync at COMMIT. Null the now-dangling links so a
    // single removed contact can't stall the whole sync. All three columns are
    // nullable; the submission's answers + signature stay intact, only the
    // pointer to the vanished row is cleared (correct — it no longer exists).
    // parent_uploads carries the same student FK, so guard it too.
    const nullOrphans = async (table: string, col: string, refTable: string) => {
      const res = await q(
        `UPDATE ${table} SET ${col} = NULL
          WHERE school_id = $1 AND ${col} IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM ${refTable} r WHERE r.id = ${table}.${col})`,
        [schoolId],
      );
      return res.rowCount ?? 0;
    };
    const cleared =
      (await nullOrphans('portal_form_submissions', 'student_id', 'students')) +
      (await nullOrphans('portal_form_submissions', 'parent_id', 'parents')) +
      (await nullOrphans('portal_form_submissions', 'family_id', 'families')) +
      (await nullOrphans('parent_uploads', 'student_id', 'students'));
    if (cleared > 0) warnings.push(`Cleared ${cleared} dangling portal link(s) whose contact left GHL.`);

    // Self-heal: relink submissions that lost their family/parent pointer in
    // an earlier rebuild (family id changes when the P1 contact changes —
    // e.g. a family restructure — and the guard above nulls the link, which
    // made submitted enrollment agreements vanish from the office tracker).
    // submitter_email is stamped before every rebuild exactly so identity
    // survives; match it back to an active parent, preferring the primary.
    const relinked = await q(
      `UPDATE portal_form_submissions sub
          SET parent_id = pick.id, family_id = pick.family_id
         FROM (SELECT DISTINCT ON (lower(email)) id, family_id, lower(email) AS em
                 FROM parents
                WHERE school_id = $1 AND status = 'active' AND email IS NOT NULL
                ORDER BY lower(email), is_primary DESC, created_at ASC) pick
        WHERE sub.school_id = $1 AND sub.family_id IS NULL
          AND sub.submitter_email IS NOT NULL
          AND lower(sub.submitter_email) = pick.em`,
      [schoolId],
    );
    if ((relinked.rowCount ?? 0) > 0) {
      warnings.push(`Relinked ${relinked.rowCount} portal submission(s) to their family by submitter email.`);
    }

    const inner = {
      familiesCreated, parentsCreated, studentsCreated,
      enrollmentsCreated, classroomsCreated,
      p2ContactIdCarriedForward,
    };
    if (opts.dryRun) {
      // Deferred constraints are only checked at COMMIT — which a rollback
      // never reaches. Force them now so a violation surfaces in rehearsal.
      await q('SET CONSTRAINTS ALL IMMEDIATE');
      throw new DryRunRollback(inner);
    }
    return inner;
    });
  } catch (err) {
    if (!(err instanceof DryRunRollback)) throw err;
    result = err.inner;
    warnings.push('DRY RUN: rebuild rolled back — nothing persisted, no notifications sent.');
  }

  // Self-adapting data layer, Phase 1: discover the location's fields + tags
  // into the per-school catalog. Best-effort — discovery must never fail the
  // sync. Runs after the rebuild commits so tag discovery sees the fresh
  // ghl_contact_tags. Reads GHL + writes only our catalog tables.
  if (!opts.dryRun) try {
    const { refreshFieldCatalog } = await import('./field-catalog');
    const cat = await refreshFieldCatalog(schoolId);
    for (const r of cat.renamedOptions) {
      warnings.push(`Option rename healed on ${r.field_key}: "${r.from}" -> "${r.to}" (${r.contacts_updated} contact(s) updated).`);
    }
    if (cat.newFields.length || cat.newTags.length || cat.missingFields.length || cat.newOptions.length) {
      warnings.push(
        `catalog: +${cat.newFields.length} field(s), +${cat.newTags.length} tag(s)` +
        `${cat.newOptions.length ? `, +${cat.newOptions.length} field(s) gained options` : ''}` +
        `${cat.missingFields.length ? `, ${cat.missingFields.length} field(s) went missing` : ''}`,
      );
    }
  } catch (err) {
    warnings.push(`field-catalog refresh failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  // "Moved to Enrolled" office notifications (migration 098 ledger).
  // Best-effort — must never fail the sync. Runs after the rebuild
  // commits so the diff sees the fresh roster.
  if (!opts.dryRun) try {
    const { fireEnrollmentNotifications } = await import('./enrollment-notifications');
    const en = await fireEnrollmentNotifications(schoolId);
    if (en.seeded) warnings.push('enrollment-status ledger seeded (baseline, no notifications).');
    if (en.notified > 0) warnings.push(`Sent ${en.notified} "moved to Enrolled" notification(s).`);
  } catch (err) {
    warnings.push(`enrollment notifications failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  return {
    ghl_contacts_scanned: allContacts.length,
    ghl_contacts_with_household_id: withHouseholdId,
    pipelines_scanned: pipelines.length,
    opportunities_scanned: opps.length,
    prospective_families_created: prospectiveCreated,
    families_created: result.familiesCreated,
    parents_created: result.parentsCreated,
    students_created: result.studentsCreated,
    enrollments_created: result.enrollmentsCreated,
    classrooms_created: result.classroomsCreated,
    p2_contact_ids_carried_forward: result.p2ContactIdCarriedForward,
    coparent_families_merged: coparentMerged,
    warnings,
  };
}

// ----- Single-family insert (non-destructive) --------------------------------
//
// Inserts ONE mapped family + its parents + students + enrollments, reusing
// an existing classroom (by name + academic year) rather than creating a
// duplicate. Unlike runGhlSync's loop, this does NOT delete anything — it's
// the additive path used by the enrollment trigger (createFamilyFromContact)
// to add a single newly-enrolled family without touching the rest of the
// import-managed roster. Caller is responsible for idempotency (don't call
// it twice for a contact that already has a parent row) and for wrapping it
// in a transaction.
type QueryFn = typeof query;

export async function insertOneFamily(
  q: QueryFn,
  schoolId: string,
  fam: MappedFamily,
): Promise<{ familyId: string; parentsCreated: number; studentsCreated: number; enrollmentsCreated: number }> {
  const warnings: string[] = [];
  const { rows: famRows } = await q<{ id: string }>(
    `INSERT INTO families (school_id, display_name, notes, status)
     VALUES ($1, $2, $3, $4) RETURNING id`,
    [schoolId, fam.display_name, fam.notes, fam.status],
  );
  const familyId = famRows[0].id;
  let parentsCreated = 0;
  let studentsCreated = 0;
  let enrollmentsCreated = 0;

  for (const p of fam.parents) {
    await q(
      `INSERT INTO parents
         (family_id, school_id, ghl_contact_id, first_name, last_name,
          email, phone, role, is_primary, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'active')`,
      [familyId, schoolId, p.ghl_contact_id, p.first_name, p.last_name, p.email, p.phone, p.role, p.is_primary],
    );
    parentsCreated++;
  }

  for (const s of fam.students) {
    const r = await insertStudentRow(q, schoolId, familyId, s, warnings);
    studentsCreated++;
    if (r.enrollmentCreated) enrollmentsCreated++;
  }

  return { familyId, parentsCreated, studentsCreated, enrollmentsCreated };
}

// One student + (non-destructively reused or created) classroom + enrollment,
// into an existing family. Shared by insertOneFamily and the enrolled-family
// sync's sibling adds so both write students identically.
export async function insertStudentRow(
  q: QueryFn,
  schoolId: string,
  familyId: string,
  s: MappedFamily['students'][number],
  warnings: string[],
): Promise<{ studentId: string; enrollmentCreated: boolean }> {
  const { rows: stuRows } = await q<{ id: string }>(
    `INSERT INTO students
       (family_id, school_id, first_name, last_name, preferred_name,
        date_of_birth, gender, status, metadata)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'active', $8::jsonb)
     RETURNING id`,
    [familyId, schoolId, s.first_name, s.last_name, s.preferred_name, s.date_of_birth, s.gender, JSON.stringify(s.metadata)],
  );
  const studentId = stuRows[0].id;

  // Reuse an existing classroom (non-destructive) or create it.
  let classroomId: string | null = null;
  if (s.classroom_name) {
    const { rows: ex } = await q<{ id: string }>(
      `SELECT id FROM classrooms WHERE school_id = $1 AND name = $2 AND academic_year = $3 LIMIT 1`,
      [schoolId, s.classroom_name, s.academic_year],
    );
    if (ex[0]) {
      classroomId = ex[0].id;
    } else {
      const { rows: cRows } = await q<{ id: string }>(
        `INSERT INTO classrooms (school_id, name, grade_level, academic_year, target_seats, lead_teacher_name)
         VALUES ($1, $2, $3, $4, 0, $5) RETURNING id`,
        [schoolId, s.classroom_name, s.grade_level, s.academic_year, s.lead_teacher_name],
      );
      classroomId = cRows[0].id;
    }
  }

  const normalizedStatus = normalizeEnrollmentStatus(s.enrollment_status, warnings);
  if (normalizedStatus) {
    await q(
      `INSERT INTO enrollments
         (student_id, school_id, classroom_id, academic_year, status, enrolled_at, schedule)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [studentId, schoolId, classroomId, s.academic_year, normalizedStatus, s.enrolled_at, s.schedule],
    );
    return { studentId, enrollmentCreated: true };
  }
  if (!s.enrollment_status.trim()) {
    warnings.push(`no enrollment status on the GHL contact for ${s.first_name} ${s.last_name} — not counted in any roster until it's set`);
  }
  return { studentId, enrollmentCreated: false };
}
