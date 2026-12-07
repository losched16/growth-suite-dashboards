-- Staging-only, operator-run. Fill the <PLACEHOLDERS> with values reported by the native Growth Suite Connect app.
-- Do NOT invent ids. Company ids are NOT Votel subaccount ids.  Run against the staging database only.
\set issuer 'https://app.votel.ai/api/app-backend/cjqj4Xv6a_-qMraFGEWSnA'

-- 1) company -> school (explicit, revocable)
INSERT INTO votel_sso_company_schools (issuer, company_id, votel_subaccount_id, school_id)
SELECT :'issuer', '<MAPLE_COMPANY_ID>', NULL, id FROM schools WHERE ghl_location_id = 'LOC-MAPLE';
INSERT INTO votel_sso_company_schools (issuer, company_id, votel_subaccount_id, school_id)
SELECT :'issuer', '<OAK_COMPANY_ID>',   NULL, id FROM schools WHERE ghl_location_id = 'LOC-HARBOR';   -- fictional "Oak Test School" => Harbor Light

-- 2) user -> school membership (role 'staff'; 'admin' only by deliberate decision)
INSERT INTO votel_sso_memberships (issuer, sub, school_id, role, granted_by)
SELECT :'issuer', '<SINGLE_SCHOOL_USER_SUB>', id, 'staff', 'operator' FROM schools WHERE ghl_location_id = 'LOC-MAPLE';
INSERT INTO votel_sso_memberships (issuer, sub, school_id, role, granted_by)
SELECT :'issuer', '<MULTI_SCHOOL_USER_SUB>', id, 'staff', 'operator' FROM schools WHERE ghl_location_id IN ('LOC-MAPLE','LOC-HARBOR');
-- the NO-SCHOOL user gets no rows (expected: 403 no_school_access).

-- Revoke: UPDATE votel_sso_memberships SET status='revoked', revoked_at=now() WHERE issuer=:'issuer' AND sub='<SUB>';
