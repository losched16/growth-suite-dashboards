export interface SchoolRef { id: string; name: string; ghlLocationId: string; role: 'staff' | 'admin'; votelSubaccountId: string | null }

export interface SsoStore {
  /** true if this (issuer, jti) was not seen before (and is now recorded); false => replay. */
  claimJti(issuer: string, jti: string, expiresAtS: number): Promise<boolean>;
  /** Schools where: active membership(issuer, sub, school) AND an ACTIVE company->school mapping exists for one of `companyIds`. */
  authorizedSchools(issuer: string, sub: string, companyIds: string[]): Promise<SchoolRef[]>;
  /** Live re-check used on every protected request: active membership AND any active company mapping for that school+issuer. */
  stillAuthorized(issuer: string, sub: string, schoolId: string): Promise<SchoolRef | null>;
  issueCode(c: { kind: 'session' | 'selection'; issuer: string; sub: string; schoolId: string | null; allowedSchoolIds: string[]; bindingHash: string | null; ttlS: number }): Promise<string>;
  /** Atomic single-use redemption; null if unknown/used/expired/binding mismatch. */
  redeemCode(code: string, bindingHash: string | null): Promise<{ kind: 'session' | 'selection'; issuer: string; sub: string; schoolId: string | null; allowedSchoolIds: string[] } | null>;
  recordEvent(e: { event: string; outcome: string; subHash?: string | null; ip?: string | null; detail?: string | null }): Promise<void>;
  countEvents(by: { ip?: string; subHash?: string }, event: string, windowS: number): Promise<number>;
}
