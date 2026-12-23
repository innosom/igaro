import { describe, expect, it } from 'vitest';
import { ALLOWED_AFTER_EXIT, mutatingRouteAllowedAfterExit } from './left-guard.js';

describe('left-guard allow-list (T-136)', () => {
  it('lists only reviewed routes, each with a reason', () => {
    expect(ALLOWED_AFTER_EXIT.length).toBeLessThanOrEqual(4);
    for (const r of ALLOWED_AFTER_EXIT) expect(r.reason.length).toBeGreaterThan(10);
  });
  it('allows erasure and export, with or without the API prefix, and nothing else', () => {
    expect(mutatingRouteAllowedAfterExit('POST', '/api/v1/holders/:id/erase')).toBe(true);
    expect(mutatingRouteAllowedAfterExit('POST', '/holders/export')).toBe(true);
    expect(mutatingRouteAllowedAfterExit('POST', '/api/v1/holders')).toBe(false);
    expect(mutatingRouteAllowedAfterExit('PATCH', '/api/v1/holders/:id')).toBe(false);
    expect(mutatingRouteAllowedAfterExit('DELETE', '/api/v1/holders/:id/erase')).toBe(false);
    expect(mutatingRouteAllowedAfterExit('POST', '/api/v1/institution/keys/rotate')).toBe(false);
  });
});
