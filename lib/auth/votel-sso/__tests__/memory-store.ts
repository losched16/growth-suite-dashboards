import crypto from 'node:crypto';
import type { SchoolRef, SsoStore } from '../types.ts';

export class MemoryStore implements SsoStore {
  jtis = new Set<string>();
  companies: Array<{ issuer: string; companyId: string; schoolId: string; status: 'active' | 'revoked'; subaccount: string | null }> = [];
  members: Array<{ issuer: string; sub: string; schoolId: string; role: 'staff' | 'admin'; status: 'active' | 'revoked' }> = [];
  schools = new Map<string, { name: string; loc: string }>();
  codes = new Map<string, { kind: 'session' | 'selection'; issuer: string; sub: string; schoolId: string | null; allowed: string[]; binding: string | null; exp: number; used: boolean }>();
  events: Array<{ event: string; outcome: string; subHash?: string | null; ip?: string | null }> = [];
  now = () => Date.now();
  private ref(m: { schoolId: string; role: 'staff' | 'admin' }, issuer: string, subaccount: string | null): SchoolRef {
    const s = this.schools.get(m.schoolId)!;
    return { id: m.schoolId, name: s.name, ghlLocationId: s.loc, role: m.role, votelSubaccountId: subaccount };
  }
  async claimJti(issuer: string, jti: string) { const k = issuer + '|' + jti; if (this.jtis.has(k)) return false; this.jtis.add(k); return true; }
  async authorizedSchools(issuer: string, sub: string, companyIds: string[]) {
    const out: SchoolRef[] = [];
    for (const m of this.members.filter((x) => x.issuer === issuer && x.sub === sub && x.status === 'active')) {
      const c = this.companies.find((x) => x.issuer === issuer && x.schoolId === m.schoolId && x.status === 'active' && companyIds.includes(x.companyId));
      if (c) out.push(this.ref(m, issuer, c.subaccount));
    }
    return out;
  }
  async stillAuthorized(issuer: string, sub: string, schoolId: string) {
    const m = this.members.find((x) => x.issuer === issuer && x.sub === sub && x.schoolId === schoolId && x.status === 'active');
    const c = this.companies.find((x) => x.issuer === issuer && x.schoolId === schoolId && x.status === 'active');
    return m && c ? this.ref(m, issuer, c.subaccount) : null;
  }
  async issueCode(c: { kind: 'session' | 'selection'; issuer: string; sub: string; schoolId: string | null; allowedSchoolIds: string[]; bindingHash: string | null; ttlS: number }) {
    const raw = crypto.randomBytes(32).toString('base64url');
    this.codes.set(raw, { kind: c.kind, issuer: c.issuer, sub: c.sub, schoolId: c.schoolId, allowed: c.allowedSchoolIds, binding: c.bindingHash, exp: this.now() + c.ttlS * 1000, used: false });
    return raw;
  }
  async redeemCode(code: string, bindingHash: string | null) {
    const c = this.codes.get(code);
    if (!c || c.used || c.exp <= this.now() || (c.binding && c.binding !== bindingHash)) return null;
    c.used = true;
    return { kind: c.kind, issuer: c.issuer, sub: c.sub, schoolId: c.schoolId, allowedSchoolIds: c.allowed };
  }
  async recordEvent(e: { event: string; outcome: string; subHash?: string | null; ip?: string | null }) { this.events.push(e); }
  async countEvents(by: { ip?: string; subHash?: string }, event: string) {
    return this.events.filter((e) => e.event === event && (!by.ip || e.ip === by.ip) && (!by.subHash || e.subHash === by.subHash)).length;
  }
}
