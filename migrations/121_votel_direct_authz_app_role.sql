-- Least-privilege grants for the application role (gs_app) on the direct-SSO tables (applied to staging as migrations 121 + 122).
-- The app can READ the registry/mappings/grants (admins change them with an owner/migration role) and write only sessions, identity cache and audit.
grant select on votel_integration, votel_integration_secret, votel_tenant_school, votel_local_feature_grant to gs_app;
grant select, insert, update on votel_direct_session, votel_staff_identity to gs_app;
grant insert on votel_authz_audit to gs_app;
grant usage, select on sequence votel_authz_audit_id_seq to gs_app;
create policy gs_app_read on votel_integration for select to gs_app using (true);
create policy gs_app_read on votel_integration_secret for select to gs_app using (true);
create policy gs_app_read on votel_tenant_school for select to gs_app using (true);
create policy gs_app_read on votel_local_feature_grant for select to gs_app using (true);
create policy gs_app_all on votel_direct_session for all to gs_app using (true) with check (true);
create policy gs_app_all on votel_staff_identity for all to gs_app using (true) with check (true);
create policy gs_app_insert on votel_authz_audit for insert to gs_app with check (true);
grant select, insert, delete on votel_menu_sso_seen_jti, votel_menu_sso_events to gs_app;
