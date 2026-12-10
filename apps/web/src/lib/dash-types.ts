// Response shapes of the institution-admin API (docs/api.md). Types only.
import type { AttributeDef } from './dashboard';

export interface Profile {
  id: string;
  name: string;
  slug: string;
  status: string;
  cardTitle: string | null;
  primaryColor: string | null;
  secondaryColor: string | null;
  publicFields: string[];
  hasLogo: boolean;
  updatedAt: string;
}

export interface SigningKey {
  kid: string;
  algorithm: string;
  publicKey: string;
  status: 'ACTIVE' | 'RETIRED' | 'COMPROMISED';
  createdAt: string;
  retiredAt: string | null;
}

export interface Holder {
  id: string;
  /** null for an erased holder (ADR 0069). */
  fullName: string | null;
  /** Set once the holder's personal data was erased; the holder then has no data and no edit actions. */
  erasedAt?: string | null;
  externalId: string | null;
  email: string | null;
  hasPhoto: boolean;
  photoSha256: string | null;
  credentialCount: number;
  /** T-082: the institution's own grouping; never on a card or public page. */
  groupId?: string | null;
  group?: GroupRef | null;
  archivedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface GroupRef {
  id: string;
  name: string;
  colour: string;
}

export interface HolderGroup extends GroupRef {
  sortOrder: number;
  holderCount: number;
  createdAt: string;
}

export interface HolderProfile extends Holder {
  photoUrl?: string;
  credentials: {
    id: string;
    credentialNumber: string;
    type: { code: string; name: string };
    status: string;
    storedStatus: string;
    issuedAt: string | null;
    expiresAt: string | null;
    supersededBy: string | null;
  }[];
  history: {
    at: string;
    action: string;
    targetType: string | null;
    targetId: string | null;
    actorName: string | null;
    details: Record<string, unknown> | null;
  }[];
}

export interface CredentialType {
  id: string;
  code: string;
  name: string;
  kind: 'ID_CARD' | 'CERTIFICATE';
  attributes: AttributeDef[];
  defaultValidityDays: number | null;
  defaultGroupId?: string | null;
  credentialCount: number;
}

export interface CredentialRow {
  id: string;
  credentialNumber: string;
  status: string;
  holder: { id: string; fullName: string | null; erased?: boolean };
  type: { code: string; name: string };
  issuedAt: string | null;
  expiresAt: string | null;
  supersededBy: string | null;
  createdAt: string;
}

export interface CredentialDetail extends CredentialRow {
  storedStatus: string;
  /** null for an erased credential. */
  attributes: Record<string, string> | null;
  erasedAt?: string | null;
  dataHash: string;
  signature: string;
  issuerKeyId: string;
  anchorStatus: string;
  events: { id: string; type: string; payload: Record<string, unknown>; createdAt: string }[];
}

export interface IssuedCredential {
  id: string;
  credentialNumber: string;
  verificationToken: string;
  holderToken: string;
}

export interface Stats {
  total: number;
  byStatus: Record<string, number>;
}

export interface AuditEntry {
  id: string;
  seq: number | string;
  actorId: string | null;
  action: string;
  targetType: string | null;
  targetId: string | null;
  metadata: Record<string, unknown> | null;
  createdAt: string;
  entryHash: string;
}

export interface ChainResult {
  valid: boolean;
  entries: number;
  head?: string;
  brokenAtSeq?: number | string;
  reason?: string;
  headsRecorded: boolean;
  signedHeads: { checked: number; matched: number; mismatchedDays: string[] };
}
