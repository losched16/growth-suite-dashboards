// Additive GHL attribute sync — the data layer behind self-serve
// filters. Pulls every contact's tags + custom-field values + all
// opportunities from GHL and refreshes four derived tables:
//
//   ghl_contact_tags          (contact → tag)
//   ghl_contact_field_values  (contact → field_key → value)
//   ghl_opportunities         (contact → pipeline/stage/status/value)
//   school_filter_catalog     (every filterable attribute + samples)
//
// NEVER touches families/students/parents/enrollments — safe for
// schools whose roster is DB-managed (sync_mode='attributes_only').
// Runs for every school from the 6-hour cron regardless of sync_mode
// (except 'off'), since the attribute layer is read-model only.

import { assertNotVotelSchool } from '@/lib/votel/school-guard';
import { query, withTransaction } from '@/lib/db';
import { loadGhlClient, type GhlClient } from '@/lib/ghl/client';
import { searchContacts, type GhlContact } from '@/lib/ghl/contacts';
import { fetchPipelines, fetchAllOpportunities, buildStageLookup } from '@/lib/ghl/pipelines';
import { refreshStudentMetadataFromGhl } from './ghl-student-metadata';

export interface AttributeSyncResult {
  contacts: number;
  tag_rows: number;
  field_value_rows: number;
  opportunities: number;
  catalog_attributes: number;
  student_metadata_updated: number;
}

interface CfDef { key: string; label: string; dataType: string }

function valToStr(v: unknown): string {
  if (v == null) return '';
  if (Array.isArray(v)) return v.map(valToStr).filter(Boolean).join(', ');
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v).trim();
}

function inferType(def: CfDef, values: Set<string>): string {
  const dt = (def.dataType || '').toUpperCase();
  if (dt.includes('OPTION') || dt.includes('CHECKBOX') || dt.includes('RADIO')) return 'select';
  if (dt.includes('NUMER') || dt.includes('MONET')) return 'number';
  if (dt.includes('DATE')) return 'date';
  const arr = [...values];
  if (arr.length && arr.every((v) => /^-?\d+(\.\d+)?$/.test(v))) return 'number';
  if (arr.length && arr.length <= 40) return 'select';
  return 'text';
}

export async function syncGhlAttributes(schoolId: string): Promise<AttributeSyncResult> {
  await assertNotVotelSchool(schoolId, 'attribute sync');
  const client: GhlClient = await loadGhlClient(schoolId);

  // 1. Custom-field definitions: id → { key, label, dataType }
  const { data: cfData } = await client.axios.get<{ customFields?: Array<{ id: string; fieldKey?: string; name?: string; dataType?: string }> }>(
    `/locations/${client.locationId}/customFields`,
  );
  const cfDefs = new Map<string, CfDef>();
  for (const f of cfData.customFields ?? []) {
    const key = (f.fieldKey ?? '').replace(/^contact\./, '');
    if (key) cfDefs.set(f.id, { key, label: f.name ?? key, dataType: f.dataType ?? 'TEXT' });
  }

  // 2. All contacts (tags + custom field values come along)
  const contacts: GhlContact[] = await searchContacts({ client });

  // 3. Pipelines + opportunities (best-effort — some locations have none)
  let stageLookup = new Map<string, { stageName: string; pipelineName: string; pipelineId: string }>();
  let opps: Awaited<ReturnType<typeof fetchAllOpportunities>> = [];
  try {
    const pipelines = await fetchPipelines(client);
    stageLookup = buildStageLookup(pipelines);
    opps = await fetchAllOpportunities(client);
  } catch (err) {
    console.warn('[ghl-attributes] pipelines/opps fetch failed:', err instanceof Error ? err.message : String(err));
  }

  // 4. Build rows in memory
  const tagRows: Array<[string, string]> = [];           // [contact_id, tag]
  const cfvRows: Array<[string, string, string]> = [];   // [contact_id, key, value]
  const tagSet = new Set<string>();
  const cfAgg = new Map<string, { def: CfDef; values: Set<string>; count: number }>();
  for (const ct of contacts) {
    for (const tg of ct.tags ?? []) {
      const t = valToStr(tg);
      if (!t) continue;
      tagRows.push([ct.id, t]);
      tagSet.add(t);
    }
    for (const cf of ct.customFields ?? []) {
      const def = cfDefs.get(cf.id);
      if (!def) continue;
      const v = valToStr(cf.value);
      if (!v) continue;
      cfvRows.push([ct.id, def.key, v.slice(0, 2000)]);
      let agg = cfAgg.get(def.key);
      if (!agg) { agg = { def, values: new Set(), count: 0 }; cfAgg.set(def.key, agg); }
      agg.count++;
      if (agg.values.size < 200) agg.values.add(v);
    }
  }
  const stageSet = new Set<string>();
  const statusSet = new Set<string>();
  const pipeSet = new Set<string>();
  for (const o of opps) {
    const info = stageLookup.get(o.pipelineStageId);
    if (info) { stageSet.add(info.stageName); pipeSet.add(info.pipelineName); }
    if (o.status) statusSet.add(o.status);
  }

  // 5. Catalog
  const catalog: Array<[string, string, string, string | null, string, string, number]> = [];
  if (tagSet.size) catalog.push(['tag', 'tag', 'Tags', null, 'multi', JSON.stringify([...tagSet].sort()), tagRows.length]);
  for (const [key, agg] of cfAgg) {
    const type = inferType(agg.def, agg.values);
    const samples = type === 'select' ? [...agg.values].sort() : [...agg.values].slice(0, 20);
    catalog.push([`cf:${key}`, 'custom_field', agg.def.label, null, type, JSON.stringify(samples), agg.count]);
  }
  if (stageSet.size) catalog.push(['opp_stage', 'opportunity_stage', 'Opportunity stage', null, 'select', JSON.stringify([...stageSet].sort()), opps.length]);
  if (statusSet.size) catalog.push(['opp_status', 'opportunity_status', 'Opportunity status', null, 'select', JSON.stringify([...statusSet].sort()), opps.length]);
  if (pipeSet.size) catalog.push(['pipeline', 'pipeline', 'Pipeline', null, 'select', JSON.stringify([...pipeSet].sort()), opps.length]);

  // FACTS billing attributes — per-student ledger figures imported into
  // facts_transactions (charges/credits by category + totals). Registered
  // in the same catalog so the customizer offers them as filters/columns
  // next to the GHL fields. Only categories with at least one non-zero
  // value for this school appear.
  try {
    const { rows: factsRows } = await query<{
      charges: Record<string, number> | null;
      credits: Record<string, number> | null;
      total_charges_cents: number; total_credits_cents: number;
      net_charges_cents: number; payments_cents: number;
      credits_applied_cents: number; remaining_balance_cents: number;
    }>(
      `SELECT charges, credits, total_charges_cents, total_credits_cents,
              net_charges_cents, payments_cents, credits_applied_cents, remaining_balance_cents
         FROM facts_transactions
        WHERE school_id = $1 AND student_id IS NOT NULL`,
      [schoolId],
    );
    if (factsRows.length > 0) {
      const counts = new Map<string, number>();
      const bump = (k: string, v: unknown) => {
        if (Number(v)) counts.set(k, (counts.get(k) ?? 0) + 1);
      };
      for (const r of factsRows) {
        for (const [k, v] of Object.entries(r.charges ?? {})) bump(k, v);
        for (const [k, v] of Object.entries(r.credits ?? {})) bump(k, v);
        bump('total_charges', r.total_charges_cents);
        bump('total_credits', r.total_credits_cents);
        bump('net_charges', r.net_charges_cents);
        bump('payments', r.payments_cents);
        bump('credits_applied', r.credits_applied_cents);
        bump('remaining_balance', r.remaining_balance_cents);
      }
      const human = (k: string) => {
        const t = k.replace(/_/g, ' ');
        return t.charAt(0).toUpperCase() + t.slice(1);
      };
      for (const [k, n] of [...counts.entries()].sort((a, b) => b[1] - a[1])) {
        catalog.push([`facts:${k}`, 'facts', `${human(k)} (FACTS)`, null, 'number', JSON.stringify([]), n]);
      }
    }
  } catch (err) {
    // facts_transactions may not exist on fresh databases — the GHL
    // catalog must still refresh.
    console.warn('[ghl-attributes] facts catalog skipped:', err instanceof Error ? err.message : String(err));
  }

  // 6. Persist — full refresh of the derived tables in one transaction.
  //
  // Before wiping the tag snapshot, diff it against the incoming one and
  // record every add/removal in ghl_tag_changes. The snapshot alone can't
  // answer "when did this contact lose the pending tag?" — this can.
  // Skipped when the old snapshot is empty (first sync would log every
  // tag as "added" — noise, not history).
  const { rows: oldTagRows } = await query<{ ghl_contact_id: string; tag: string }>(
    `SELECT ghl_contact_id, tag FROM ghl_contact_tags WHERE school_id = $1`,
    [schoolId],
  );
  const tagKey = (id: string, tag: string) => id + '|' + tag.toLowerCase();
  const oldTagSet = new Set(oldTagRows.map((r) => tagKey(r.ghl_contact_id, r.tag)));
  const newTagSet = new Set(tagRows.map(([id, t]) => tagKey(id, t)));
  const tagChanges: Array<[string, string, string]> = [];  // [contact, tag, change]
  if (oldTagSet.size > 0) {
    for (const [id, t] of tagRows) {
      if (!oldTagSet.has(tagKey(id, t))) tagChanges.push([id, t, 'added']);
    }
    const seenNew = newTagSet;
    for (const r of oldTagRows) {
      if (!seenNew.has(tagKey(r.ghl_contact_id, r.tag))) tagChanges.push([r.ghl_contact_id, r.tag, 'removed']);
    }
  }

  // Same idea for pipeline stages: capture the old opportunity snapshot so
  // stage moves can be logged after the refresh (see step 6b).
  const { rows: oldOppRows } = await query<{ id: string; stage_name: string | null }>(
    `SELECT id, stage_name FROM ghl_opportunities WHERE school_id = $1`,
    [schoolId],
  );

  await withTransaction(async (q) => {
    for (let i = 0; i < tagChanges.length; i += 300) {
      const chunk = tagChanges.slice(i, i + 300);
      const placeholders = chunk.map((_, j) => `($1, $${j * 3 + 2}, $${j * 3 + 3}, $${j * 3 + 4})`).join(',');
      await q(
        `INSERT INTO ghl_tag_changes (school_id, ghl_contact_id, tag, change) VALUES ${placeholders}`,
        [schoolId, ...chunk.flat()],
      );
    }
    await q(`DELETE FROM ghl_contact_tags WHERE school_id = $1`, [schoolId]);
    await q(`DELETE FROM ghl_contact_field_values WHERE school_id = $1`, [schoolId]);
    await q(`DELETE FROM ghl_opportunities WHERE school_id = $1`, [schoolId]);
    await q(`DELETE FROM school_filter_catalog WHERE school_id = $1`, [schoolId]);

    for (let i = 0; i < tagRows.length; i += 500) {
      const chunk = tagRows.slice(i, i + 500);
      const placeholders = chunk.map((_, j) => `($1, $${j * 2 + 2}, $${j * 2 + 3})`).join(',');
      await q(
        `INSERT INTO ghl_contact_tags (school_id, ghl_contact_id, tag) VALUES ${placeholders} ON CONFLICT DO NOTHING`,
        [schoolId, ...chunk.flat()],
      );
    }
    for (let i = 0; i < cfvRows.length; i += 300) {
      const chunk = cfvRows.slice(i, i + 300);
      const placeholders = chunk.map((_, j) => `($1, $${j * 3 + 2}, $${j * 3 + 3}, $${j * 3 + 4})`).join(',');
      await q(
        `INSERT INTO ghl_contact_field_values (school_id, ghl_contact_id, field_key, value) VALUES ${placeholders}
         ON CONFLICT (school_id, ghl_contact_id, field_key) DO UPDATE SET value = EXCLUDED.value, synced_at = now()`,
        [schoolId, ...chunk.flat()],
      );
    }
    for (const o of opps) {
      const info = stageLookup.get(o.pipelineStageId);
      await q(
        `INSERT INTO ghl_opportunities (id, school_id, ghl_contact_id, pipeline_id, pipeline_name, stage_id, stage_name, status, monetary_value, last_stage_change_at, name)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
         ON CONFLICT (id) DO UPDATE SET stage_name = EXCLUDED.stage_name, status = EXCLUDED.status,
           monetary_value = EXCLUDED.monetary_value, name = EXCLUDED.name, synced_at = now()`,
        [o.id, schoolId, o.contactId ?? null, o.pipelineId ?? null, info?.pipelineName ?? null,
         o.pipelineStageId ?? null, info?.stageName ?? null, o.status ?? null,
         o.monetaryValue ?? null, o.lastStageChangeAt ?? null, o.name ?? null],
      );
    }
    for (const row of catalog) {
      await q(
        `INSERT INTO school_filter_catalog (school_id, attr_key, attr_type, label, ghl_field_id, data_type, sample_values, value_count)
         VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8)`,
        [schoolId, ...row],
      );
    }
  });

  // 6b. Contact-record mirror + opportunity stage-change log (admissions
  // analytics). Best-effort and outside the main transaction: a failure
  // here must never fail the attribute sync itself.
  try {
    await persistContactsAndStageChanges(schoolId, contacts, opps, stageLookup, oldOppRows);
  } catch (err) {
    console.warn('[ghl-attributes] contact mirror / stage log failed:', err instanceof Error ? err.message : String(err));
  }

  // 7. Propagate per-student slot fields (student_<base> /
  // student_<2-4>_<base>) from the freshly synced field values into
  // students.metadata — the read-model the roster/finance widgets use.
  // GHL contact edits reach every dashboard, not just the contact-attr
  // panels. No-op for students without metadata.ghl_slot. Best-effort:
  // a propagation failure must not fail the attribute sync itself.
  let metadataUpdated = 0;
  try {
    const r = await refreshStudentMetadataFromGhl(schoolId);
    metadataUpdated = r.students_updated;
  } catch (err) {
    console.warn('[ghl-attributes] student metadata propagation failed:', err instanceof Error ? err.message : String(err));
  }

  return {
    contacts: contacts.length,
    tag_rows: tagRows.length,
    field_value_rows: cfvRows.length,
    opportunities: opps.length,
    catalog_attributes: catalog.length,
    student_metadata_updated: metadataUpdated,
  };
}

async function persistContactsAndStageChanges(
  schoolId: string,
  contacts: GhlContact[],
  opps: Awaited<ReturnType<typeof fetchAllOpportunities>>,
  stageLookup: Map<string, { stageName: string; pipelineName: string; pipelineId: string }>,
  oldOppRows: Array<{ id: string; stage_name: string | null }>,
): Promise<void> {
  const ts = (v?: string | null) => (v && !Number.isNaN(Date.parse(v)) ? v : null);
  const contactRows = contacts.map((c) => [
    c.id, c.firstName ?? null, c.lastName ?? null, c.email ?? null, c.phone ?? null,
    c.source ?? null, c.type ?? null, ts(c.dateAdded), ts(c.dateUpdated),
  ]);

  // Stage moves since the last snapshot. Skipped when the old snapshot is
  // empty (first sync would log every card as "moved" — noise, not history).
  const oldStage = new Map(oldOppRows.map((r) => [r.id, r.stage_name]));
  const stageChanges: unknown[][] = [];
  if (oldOppRows.length > 0) {
    for (const o of opps) {
      const info = stageLookup.get(o.pipelineStageId);
      const to = info?.stageName ?? null;
      const known = oldStage.has(o.id);
      if (known && oldStage.get(o.id) === to) continue;
      stageChanges.push([
        o.id, o.contactId ?? null, info?.pipelineName ?? null,
        known ? oldStage.get(o.id) ?? null : null, to,
        ts(o.lastStageChangeAt) ?? ts(o.createdAt),
      ]);
    }
  }

  await withTransaction(async (q) => {
    await q(`DELETE FROM ghl_contacts WHERE school_id = $1`, [schoolId]);
    for (let i = 0; i < contactRows.length; i += 200) {
      const chunk = contactRows.slice(i, i + 200);
      const placeholders = chunk
        .map((_, j) => `($1, ${Array.from({ length: 9 }, (__, k) => `$${j * 9 + k + 2}`).join(', ')})`)
        .join(',');
      await q(
        `INSERT INTO ghl_contacts (school_id, ghl_contact_id, first_name, last_name, email, phone, source,
                                   contact_type, date_added, date_updated)
         VALUES ${placeholders} ON CONFLICT DO NOTHING`,
        [schoolId, ...chunk.flat()],
      );
    }
    for (let i = 0; i < stageChanges.length; i += 200) {
      const chunk = stageChanges.slice(i, i + 200);
      const placeholders = chunk
        .map((_, j) => `($1, ${Array.from({ length: 6 }, (__, k) => `$${j * 6 + k + 2}`).join(', ')})`)
        .join(',');
      await q(
        `INSERT INTO ghl_opportunity_stage_changes
           (school_id, opportunity_id, ghl_contact_id, pipeline_name, from_stage, to_stage, stage_changed_at)
         VALUES ${placeholders}`,
        [schoolId, ...chunk.flat()],
      );
    }
  });
}
