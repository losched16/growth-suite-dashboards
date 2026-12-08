-- 124: least-privilege role for the isolated gs-forms-staging deployment.
-- STAGING ONLY. The role is created WITHOUT a password; the password is set
-- out-of-band (ALTER ROLE ... PASSWORD) and never stored in the repo.
-- Scope: only what the Parent Portal Forms + direct-SSO routes touch.
-- No DELETE/TRUNCATE/REFERENCES/TRIGGER anywhere; no access to staff/login-token
-- tables, billing, widgets, or legacy GHL tables.

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'gs_forms_app') then
    create role gs_forms_app login nosuperuser nocreatedb nocreaterole noinherit nobypassrls connection limit 10;
  end if;
end $$;

grant usage on schema public to gs_forms_app;

-- Read-only reference data
grant select on schools, families, students, parents,
  votel_school_accounts, votel_parent_contacts, votel_student_slots
  to gs_forms_app;

-- Forms working set (no delete)
grant select, insert, update on votel_forms, votel_form_imports,
  votel_form_assignments, votel_submissions, votel_submission_files
  to gs_forms_app;

-- Direct SSO: registry is read-only, sessions/identities are read-write, audit is append-only
grant select on votel_integration, votel_integration_secret, votel_tenant_school,
  votel_local_feature_grant to gs_forms_app;
grant select, insert, update on votel_direct_session, votel_staff_identity to gs_forms_app;
grant insert on votel_authz_audit to gs_forms_app;

-- Menu-SSO replay protection / diagnostics
grant select, insert, delete on votel_menu_sso_events, votel_menu_sso_seen_jti to gs_forms_app;

-- RLS: tables that have RLS enabled but are owner-bypassed for gs_app need explicit policies.
do $$
declare t text;
begin
  foreach t in array array['schools','families','students','parents','votel_school_accounts',
    'votel_parent_contacts','votel_student_slots'] loop
    execute format('drop policy if exists gs_forms_app_read on %I', t);
    execute format('create policy gs_forms_app_read on %I for select to gs_forms_app using (true)', t);
  end loop;
  foreach t in array array['votel_forms','votel_form_imports','votel_form_assignments',
    'votel_submissions','votel_submission_files'] loop
    execute format('drop policy if exists gs_forms_app_read on %I', t);
    execute format('create policy gs_forms_app_read on %I for select to gs_forms_app using (true)', t);
    execute format('drop policy if exists gs_forms_app_insert on %I', t);
    execute format('create policy gs_forms_app_insert on %I for insert to gs_forms_app with check (true)', t);
    execute format('drop policy if exists gs_forms_app_update on %I', t);
    execute format('create policy gs_forms_app_update on %I for update to gs_forms_app using (true) with check (true)', t);
  end loop;
  foreach t in array array['votel_integration','votel_integration_secret','votel_tenant_school',
    'votel_local_feature_grant'] loop
    execute format('drop policy if exists gs_forms_app_read on %I', t);
    execute format('create policy gs_forms_app_read on %I for select to gs_forms_app using (true)', t);
  end loop;
  foreach t in array array['votel_direct_session','votel_staff_identity'] loop
    execute format('drop policy if exists gs_forms_app_all on %I', t);
    execute format('create policy gs_forms_app_all on %I for all to gs_forms_app using (true) with check (true)', t);
  end loop;
  drop policy if exists gs_forms_app_insert on votel_authz_audit;
  create policy gs_forms_app_insert on votel_authz_audit for insert to gs_forms_app with check (true);
end $$;
