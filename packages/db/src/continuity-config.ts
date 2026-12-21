// T-121 (ADR 0075 D3, D12): how many years the continuity promise holds. Configurable, never below the minimum.
export const CONTINUITY_KEY_YEARS_DEFAULT = 10;
export const CONTINUITY_KEY_YEARS_MIN = 5;

/** Reads CONTINUITY_KEY_YEARS: unset or empty gives 10; anything that is not a whole number of at least 5 throws. */
export function continuityKeyYears(env: Record<string, string | undefined> = process.env): number {
  const raw = env.CONTINUITY_KEY_YEARS?.trim();
  if (raw === undefined || raw === '') return CONTINUITY_KEY_YEARS_DEFAULT;
  if (!/^[0-9]{1,3}$/.test(raw)) throw new Error('CONTINUITY_KEY_YEARS must be a whole number of years');
  const n = Number(raw);
  if (n < CONTINUITY_KEY_YEARS_MIN) {
    throw new Error(`CONTINUITY_KEY_YEARS must be at least ${CONTINUITY_KEY_YEARS_MIN}`);
  }
  return n;
}
