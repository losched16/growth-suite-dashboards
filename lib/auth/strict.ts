// Strict staff authentication (Votel architecture).
//
// When STRICT_STAFF_AUTH=true the only way into /school/* is a verified staff session (magic-link today;
// Votel-signed identity if/when verified) or an operator session. The legacy "trust the unguessable
// location id" paths are OFF:
//   - proxy auto-mint of a school session from /school/{locationId} alone
//   - ?embed_token=… anonymous per-school sessions
//   - ?dev_token=… bypass
//   - /api/auth/ghl-exchange (GHL-signed menu-link JWT)
// A location id, subaccount id, e-mail address or iframe origin never establishes identity.
export function strictStaffAuth(env: Record<string, string | undefined> = process.env): boolean {
  return env.STRICT_STAFF_AUTH === 'true';
}
