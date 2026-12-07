// Live re-authorization of a Votel-SSO school session. Server-only.
import { loadVotelSsoConfig } from './config';
import { pgSsoStore } from './pg-store';

export async function votelSessionStillValid(c: { via?: string; school_id: string; sso_iss?: string; sso_sub?: string }): Promise<boolean> {
  try {
    if (c.via !== 'votel' || !c.sso_iss || !c.sso_sub || !c.school_id) return false;
    const cfg = loadVotelSsoConfig();
    if (!cfg.ok || cfg.config.issuer !== c.sso_iss) return false; // bridge disabled / reconfigured / different issuer
    return (await pgSsoStore.stillAuthorized(c.sso_iss, c.sso_sub, c.school_id)) !== null;
  } catch {
    return false;
  }
}
