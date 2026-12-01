// Fixed sample data for previews (ADR 0052 "Preview"): never real holder data, and a QR that verifies as NOT_FOUND.
export const SAMPLE_HOLDER_NAME = 'Alex Sample';
export const SAMPLE_CREDENTIAL_NUMBER = 'SAMPLE-0000';
/** 22 base64url characters (128 bits) that no real token will ever equal: the preview QR is NOT_FOUND. */
export const SAMPLE_VERIFICATION_TOKEN = 'AAAAAAAAAAAAAAAAAAAAAA';
export const PREVIEW_WATERMARK = 'SAMPLE - NOT VALID';

export const sampleVerifyUrl = (verifyBaseUrl: string): string =>
  `${verifyBaseUrl.replace(/\/+$/, '')}/v/${SAMPLE_VERIFICATION_TOKEN}`;

/** Sample value per attribute definition of the credential type. */
export function sampleAttributes(
  defs: readonly { key: string; label: string; type: 'string' | 'date' | 'number' }[],
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const d of defs) out[d.key] = d.type === 'date' ? '2026-01-15' : d.type === 'number' ? '12' : `Sample ${d.label}`;
  return out;
}
