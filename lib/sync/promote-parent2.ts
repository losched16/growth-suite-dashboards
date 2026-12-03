// One-shot migration: promote each family's Parent 2 into a standalone
// GHL contact and link them to Parent 1 via the GHL Associations API.
//
// Idempotent. Safe to re-run. Per family:
//   - Skip if Parent 2 row doesn't exist (single-parent family) or has no email
//   - Skip if Parent 2 row already has ghl_contact_id (already promoted)
//   - Skip if Parent 1 doesn't have a ghl_contact_id (can't link to anything)
//   - Otherwise:
//       1. Upsert by email → returns existing P2 contact if one was made
//          manually, else creates a new one
//       2. Link P1 ↔ P2 via "co_parent" GHL Association
//       3. Update family-graph parents row with the new ghl_contact_id
//       4. Insert family_relationships row with the GHL association/relation ids
//
// Returns a result summary per family for the operator UI.

import { query } from '@/lib/db';
import { loadGhlClient, type GhlClient } from '@/lib/ghl/client';
import { upsertContactByEmail } from '@/lib/ghl/contacts';
import { linkContacts } from '@/lib/ghl/associations';
import { loadSchoolSettings } from '@/lib/school-settings';

// Schools opt into the automatic promote-parent2 pass via
// settings.promote_parent2 (school Settings page); the cron filters on it.
// Any school can still trigger a run on demand from the admin UI.

// Email-marketing tags applied to each parent contact during promotion.
// Just the role markers. The plain 'Parent' tag was ALSO stamped here
// until Aug 2026 — the office deleted those tags and the promotion (and
// the tag mirror) kept resurrecting them. Sonia's call: no plain tag.
const P1_TAGS = ['Parent 1'];
const P2_TAGS = ['Parent 2'];

// Append tags to a GHL contact (does NOT clobber existing tags).
async function addContactTags(client: GhlClient, contactId: string, tags: string[]): Promise<void> {
  await client.axios.post(`/contacts/${contactId}/tags`, { tags });
}

// Co-parent identity fields stamped onto the P2 contact (Clint 8/28:
// "the other parent also needs to be in the contact record, not just
// the association"). Parent CONTACT info only — the no-student-data
// policy for P2 contacts is unchanged. Field keys are GHL's slugs for
// "Co-Parent Name" / "Co-Parent Email"; schools without those fields
// simply skip (ids resolve to nothing).
const COPARENT_NAME_KEY = 'coparent_name';
const COPARENT_EMAIL_KEY = 'coparent_email';

async function loadCoParentFieldIds(
  client: GhlClient,
): Promise<{ nameId: string | null; emailId: string | null }> {
  try {
    const { data } = await client.axios.get<{ customFields?: Array<{ id: string; fieldKey?: string }> }>(
      `/locations/${client.locationId}/customFields`,
    );
    let nameId: string | null = null;
    let emailId: string | null = null;
    for (const f of data.customFields ?? []) {
      const k = (f.fieldKey ?? '').replace(/^contact\./, '');
      if (k === COPARENT_NAME_KEY) nameId = f.id;
      if (k === COPARENT_EMAIL_KEY) emailId = f.id;
    }
    return { nameId, emailId };
  } catch {
    return { nameId: null, emailId: null };
  }
}

async function stampCoParentFields(
  client: GhlClient,
  ids: { nameId: string | null; emailId: string | null },
  p2ContactId: string,
  p1Name: string,
  p1Email: string | null,
): Promise<void> {
  const customFields: Array<{ id: string; field_value: string }> = [];
  if (ids.nameId && p1Name.trim()) customFields.push({ id: ids.nameId, field_value: p1Name.trim() });
  if (ids.emailId && p1Email?.trim()) customFields.push({ id: ids.emailId, field_value: p1Email.trim() });
  if (customFields.length === 0) return;
  await client.axios.put(`/contacts/${p2ContactId}`, { customFields });
}

export interface PromoteResult {
  total_families: number;
  already_promoted: number;
  promoted_now: number;
  skipped_no_p2: number;
  skipped_no_p2_email: number;
  skipped_no_p1_contact: number;
  skipped_stage: number;
  p1_tagged_now: number;   // families whose Parent 1 contact got the "Parent 1" tag this run (no Parent 2 needed)
  errors: number;
  details: Array<{
    family_id: string;
    family_display_name: string;
    status: 'promoted' | 'already' | 'skipped_no_p2' | 'skipped_no_p2_email' | 'skipped_no_p1_contact' | 'skipped_stage' | 'error';
    p2_contact_id?: string;
    p2_email?: string;
    p1_email?: string;
    note?: string;
    error?: string;
  }>;
}

interface FamilyParents {
  family_id: string;
  family_display_name: string | null;
  p1_parent_id: string | null;
  p1_ghl_contact_id: string | null;
  p1_first_name: string | null;
  p1_last_name: string | null;
  p1_email: string | null;
  p1_phone: string | null;
  p2_parent_id: string | null;
  p2_ghl_contact_id: string | null;
  p2_first_name: string | null;
  p2_last_name: string | null;
  p2_email: string | null;
  p2_phone: string | null;
  students: Array<{ slot: number; first: string | null; last: string | null }>;
}

export async function promoteParent2sForSchool(
  schoolId: string,
  opts?: { dryRun?: boolean; familyIds?: string[] },
): Promise<PromoteResult> {
  // Gather one row per family with both parents laterally joined.
  const familyFilter = opts?.familyIds?.length
    ? `AND f.id = ANY($2::uuid[])`
    : '';
  const params: unknown[] = opts?.familyIds?.length ? [schoolId, opts.familyIds] : [schoolId];

  // Lazily resolved once per run (see stampCoParentFields).
  let coParentIds: { nameId: string | null; emailId: string | null } | null = null;

  const { rows: families } = await query<FamilyParents>(
    `SELECT
       f.id AS family_id,
       f.display_name AS family_display_name,
       p1.id AS p1_parent_id,
       p1.ghl_contact_id AS p1_ghl_contact_id,
       p1.first_name AS p1_first_name,
       p1.last_name AS p1_last_name,
       p1.email AS p1_email,
       p1.phone AS p1_phone,
       p2.id AS p2_parent_id,
       p2.ghl_contact_id AS p2_ghl_contact_id,
       p2.first_name AS p2_first_name,
       p2.last_name AS p2_last_name,
       p2.email AS p2_email,
       p2.phone AS p2_phone,
       COALESCE((
         SELECT json_agg(json_build_object(
                  'slot', COALESCE((s.metadata->>'ghl_slot')::int, 1),
                  'first', s.first_name, 'last', s.last_name)
                ORDER BY COALESCE((s.metadata->>'ghl_slot')::int, 1))
           FROM students s WHERE s.family_id = f.id AND s.status = 'active'
       ), '[]'::json) AS students
     FROM families f
     LEFT JOIN LATERAL (
       SELECT id, ghl_contact_id, first_name, last_name, email, phone FROM parents
       WHERE family_id = f.id AND is_primary = true AND status = 'active'
       ORDER BY created_at LIMIT 1
     ) p1 ON true
     LEFT JOIN LATERAL (
       SELECT id, ghl_contact_id, first_name, last_name, email, phone FROM parents
       WHERE family_id = f.id AND is_primary = false AND status = 'active'
       ORDER BY created_at LIMIT 1
     ) p2 ON true
     WHERE f.school_id = $1 ${familyFilter}
     ORDER BY f.display_name`,
    params,
  );

  // Stage gate (settings.promote_parent2_stages): null = every family.
  // A family qualifies with an open/won card in a listed stage on any of
  // its parents' contacts, or a currently-enrolled student (returning
  // families often have no admissions card at all).
  const gateSettings = await loadSchoolSettings(schoolId);
  // promote_parent2_enrolled_only: no pipeline stage qualifies a family — only a child
  // whose enrollment is actually Enrolled (Pre-Enrolled does not count).
  const gateStages = gateSettings.promote_parent2_enrolled_only ? [] : gateSettings.promote_parent2_stages;
  let stageQualified: Set<string> | null = null;
  if (gateStages.length > 0 || gateSettings.promote_parent2_enrolled_only) {
    const { rows: q } = await query<{ id: string }>(
      `SELECT f.id FROM families f
        WHERE f.school_id = $1
          AND (EXISTS (
                 SELECT 1 FROM parents p
                   JOIN ghl_opportunities o
                     ON o.ghl_contact_id = p.ghl_contact_id AND o.school_id = f.school_id
                  WHERE p.family_id = f.id AND p.status = 'active'
                    AND lower(btrim(o.stage_name)) = ANY($2::text[])
                    AND lower(coalesce(o.status, 'open')) NOT IN ('lost', 'abandoned'))
               OR EXISTS (
                 SELECT 1 FROM students s
                   JOIN enrollments e ON e.student_id = s.id
                  WHERE s.family_id = f.id AND s.status = 'active' AND e.status = 'enrolled'
                    AND (s.metadata->>'is_demo') IS DISTINCT FROM 'true'))`,
      [schoolId, gateStages.map((s) => s.toLowerCase())],
    );
    stageQualified = new Set(q.map((r) => r.id));
  }

  const result: PromoteResult = {
    total_families: families.length,
    already_promoted: 0,
    promoted_now: 0,
    skipped_no_p2: 0,
    skipped_no_p2_email: 0,
    skipped_no_p1_contact: 0,
    skipped_stage: 0,
    p1_tagged_now: 0,
    errors: 0,
    details: [],
  };

  // Only need one GHL client per school
  const client = await loadGhlClient(schoolId);

  // Custom-field key → id map, so we can write family data (student names +
  // Parent 1 info) onto each promoted Parent 2 contact.
  const fieldMap = new Map<string, string>();
  try {
    const cfData = (await client.axios.get<{ customFields?: Array<{ id: string; fieldKey?: string }> }>(
      `/locations/${client.locationId}/customFields`)).data?.customFields ?? [];
    for (const f of cfData) if (f.fieldKey) fieldMap.set(f.fieldKey.replace(/^contact\./, ''), f.id);
  } catch { /* carry-over is skipped if we can't resolve field ids */ }

  // Parent 1 contacts that already carry the tag (from the synced tag mirror), so we only
  // call GHL for the ones that are missing it.
  const { rows: p1TaggedRows } = await query<{ ghl_contact_id: string }>(
    `SELECT DISTINCT ghl_contact_id FROM ghl_contact_tags WHERE school_id = $1 AND lower(tag) = 'parent 1'`,
    [schoolId],
  );
  const p1Tagged = new Set(p1TaggedRows.map((r) => r.ghl_contact_id));

  for (const fam of families) {
    // Every family that qualifies (stage gate / enrolled) gets "Parent 1" on its primary
    // contact, with or without a second parent. Idempotent: skipped when already tagged.
    if (
      fam.p1_ghl_contact_id
      && (!stageQualified || stageQualified.has(fam.family_id))
      && !p1Tagged.has(fam.p1_ghl_contact_id)
    ) {
      if (opts?.dryRun) {
        result.p1_tagged_now++;
      } else {
        try {
          await addContactTags(client, fam.p1_ghl_contact_id, P1_TAGS);
          p1Tagged.add(fam.p1_ghl_contact_id);
          result.p1_tagged_now++;
        } catch (tagErr) {
          console.warn('[promote-p2] Parent 1 tag failed for', fam.family_display_name, tagErr instanceof Error ? tagErr.message : String(tagErr));
        }
      }
    }
    const famName = fam.family_display_name ?? `${fam.p1_last_name ?? '(unnamed)'} Family`;

    // No Parent 2 row at all — single-parent family
    if (!fam.p2_parent_id) {
      result.skipped_no_p2++;
      result.details.push({
        family_id: fam.family_id,
        family_display_name: famName,
        status: 'skipped_no_p2',
        p1_email: fam.p1_email ?? undefined,
      });
      continue;
    }

    // Already promoted
    if (fam.p2_ghl_contact_id) {
      result.already_promoted++;
      result.details.push({
        family_id: fam.family_id,
        family_display_name: famName,
        status: 'already',
        p2_contact_id: fam.p2_ghl_contact_id,
        p2_email: fam.p2_email ?? undefined,
      });
      continue;
    }

    // Family hasn't reached a qualifying pipeline stage yet — the nightly
    // run picks it up once it does.
    if (stageQualified && !stageQualified.has(fam.family_id)) {
      result.skipped_stage++;
      result.details.push({
        family_id: fam.family_id,
        family_display_name: famName,
        status: 'skipped_stage',
        note: `Not yet at ${gateStages.join(' / ')} (and no enrolled student).`,
      });
      continue;
    }

    // P2 has no email → can't dedupe by email AND probably can't reach them
    // via campaigns either. Skip and let operator decide whether to backfill
    // the email and re-run. (If we wanted to push harder we could create a
    // contact with phone-only, but GHL often requires email — punting.)
    if (!fam.p2_email) {
      result.skipped_no_p2_email++;
      result.details.push({
        family_id: fam.family_id,
        family_display_name: famName,
        status: 'skipped_no_p2_email',
        note: 'Parent 2 has no email — add one in GHL and re-run.',
      });
      continue;
    }

    // P1 has no GHL contact — can't create a relation pointing nowhere
    if (!fam.p1_ghl_contact_id) {
      result.skipped_no_p1_contact++;
      result.details.push({
        family_id: fam.family_id,
        family_display_name: famName,
        status: 'skipped_no_p1_contact',
        note: 'Primary parent has no GHL contact id — sync first.',
      });
      continue;
    }

    if (opts?.dryRun) {
      result.promoted_now++;
      result.details.push({
        family_id: fam.family_id,
        family_display_name: famName,
        status: 'promoted',
        p2_email: fam.p2_email,
        note: '(dry run — no changes made)',
      });
      continue;
    }

    try {
      // 1. Upsert P2 contact in GHL (will return existing if email matches)
      const { contact: p2, created } = await upsertContactByEmail(client, {
        firstName: fam.p2_first_name ?? '',
        lastName: fam.p2_last_name ?? fam.p1_last_name ?? '',
        email: fam.p2_email,
        phone: fam.p2_phone,
      }, { excludeContactId: fam.p1_ghl_contact_id });

      // Safety: if upsert returned P1's own contact (because someone set
      // parent_2_email = parent_1_email), bail out so we don't link a
      // contact to itself.
      if (p2.id === fam.p1_ghl_contact_id) {
        throw new Error(
          'Parent 2 email matches Parent 1 — refusing to create a self-link. Fix the email in GHL.',
        );
      }

      // 2. Link P1 ↔ P2 in GHL as co-parents
      const link = await linkContacts(client, {
        relationship: 'co_parent',
        label: 'Co-Parent',
        firstContactId: fam.p1_ghl_contact_id,
        secondContactId: p2.id,
      });

      // 3. Update P2's family-graph row with the contact id
      await query(
        `UPDATE parents SET ghl_contact_id = $1, updated_at = now() WHERE id = $2`,
        [p2.id, fam.p2_parent_id],
      );

      // 4. Audit row in family_relationships (best-effort — table may not
      // have a unique constraint, so use ON CONFLICT DO NOTHING when possible)
      await query(
        `INSERT INTO family_relationships
           (family_id, school_id, from_parent_id, to_parent_id, relationship, ghl_association_id)
         VALUES ($1, $2, $3, $4, 'co_parent', $5)
         ON CONFLICT DO NOTHING`,
        [fam.family_id, schoolId, fam.p1_parent_id, fam.p2_parent_id, link.relationId],
      ).catch(() => undefined);

      // Role tags only. The old "carry-over" block that copied student
      // names + parent_2_* fields onto the P2 contact is GONE: it broke
      // the P2-contacts-are-communication-only policy, confused the
      // office ("why are fields being filled in for parent 2?"), and one
      // student-name-bearing P2 contact re-anchored a family's P1 via
      // the co-parent merge (Dan Wang/Zhang, Aug 2026). Family data
      // lives on the P1 contact, full stop.
      try {
        await addContactTags(client, fam.p1_ghl_contact_id, P1_TAGS);
        await addContactTags(client, p2.id, P2_TAGS);
      } catch (coErr) {
        console.warn(`[promote-p2] ${famName} tagging failed:`, coErr instanceof Error ? coErr.message : String(coErr));
      }

      // Who-is-Parent-1 fields on the new P2 contact (see helpers above).
      try {
        coParentIds ??= await loadCoParentFieldIds(client);
        await stampCoParentFields(
          client, coParentIds, p2.id,
          `${fam.p1_first_name ?? ''} ${fam.p1_last_name ?? ''}`.trim(),
          fam.p1_email,
        );
      } catch (cfErr) {
        console.warn(`[promote-p2] ${famName} co-parent field stamp failed:`, cfErr instanceof Error ? cfErr.message : String(cfErr));
      }

      result.promoted_now++;
      const noteParts: string[] = [];
      noteParts.push(created ? 'created new contact' : 'reused existing contact');
      if (link.alreadyLinked) noteParts.push('association already existed');
      result.details.push({
        family_id: fam.family_id,
        family_display_name: famName,
        status: 'promoted',
        p2_contact_id: p2.id,
        p2_email: fam.p2_email,
        note: noteParts.join('; '),
      });
    } catch (err) {
      // Surface axios response body when present — that's where GHL's
      // actual error text lives (e.g. "This location does not allow
      // duplicated contacts").
      let msg: string;
      if (err && typeof err === 'object' && 'response' in err) {
        const e = err as { response?: { status?: number; data?: unknown }; message?: string };
        const body = e.response?.data;
        const summary = typeof body === 'string'
          ? body
          : body && typeof body === 'object' && 'message' in body
            ? String((body as { message: unknown }).message)
            : JSON.stringify(body ?? null);
        msg = `${e.message ?? 'request error'} (${e.response?.status}): ${summary}`;
      } else {
        msg = err instanceof Error ? err.message : String(err);
      }
      result.errors++;
      result.details.push({
        family_id: fam.family_id,
        family_display_name: famName,
        status: 'error',
        p2_email: fam.p2_email ?? undefined,
        error: msg,
      });
      console.error(`[promote-p2] ${famName} failed:`, msg);
    }
  }

  // ── Daily co-parent field refresh ────────────────────────────────
  // Re-stamp Parent 1's name/email onto EVERY promoted P2 contact so
  // renames, email changes, and hand-edits self-heal within a day.
  // Idempotent PUTs (~200 for DGM), skipped on dry runs. Split-household
  // contacts (primary anywhere) are excluded — they're real family
  // records, not shells.
  if (!opts?.dryRun && !opts?.familyIds?.length) {
    try {
      const { rows: pairs } = await query<{
        p2_cid: string; p1_name: string; p1_email: string | null;
      }>(
        `SELECT p2.ghl_contact_id AS p2_cid,
                TRIM(p1.first_name || ' ' || p1.last_name) AS p1_name,
                p1.email AS p1_email
           FROM families f
           JOIN parents p1 ON p1.family_id = f.id AND p1.is_primary AND p1.status = 'active' AND p1.ghl_contact_id IS NOT NULL
           JOIN parents p2 ON p2.family_id = f.id AND NOT p2.is_primary AND p2.status = 'active' AND p2.ghl_contact_id IS NOT NULL
          WHERE f.school_id = $1 AND p2.ghl_contact_id <> p1.ghl_contact_id
            AND NOT EXISTS (SELECT 1 FROM parents px
                             WHERE px.ghl_contact_id = p2.ghl_contact_id
                               AND px.school_id = p2.school_id AND px.is_primary)`,
        [schoolId],
      );
      if (pairs.length > 0) {
        const client = await loadGhlClient(schoolId);
        coParentIds ??= await loadCoParentFieldIds(client);
        if (coParentIds.nameId || coParentIds.emailId) {
          for (const p of pairs) {
            try {
              await stampCoParentFields(client, coParentIds, p.p2_cid, p.p1_name, p.p1_email);
            } catch {
              // individual failures are non-fatal; next daily pass retries
            }
            await new Promise((r) => setTimeout(r, 120));
          }
        }
      }
    } catch (refreshErr) {
      console.warn('[promote-p2] co-parent field refresh failed:', refreshErr instanceof Error ? refreshErr.message : String(refreshErr));
    }
  }

  return result;
}
