// T-136: the dashboard shows one plain notice when the institution has left. The shell reuses the shared Alert
// (full width, wrapping text, no fixed widths), so it needs no sideways scroll at 375 px (no browser is run here).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const shell = readFileSync(join(__dirname, 'components/dashboard-shell.tsx'), 'utf8');
const ui = readFileSync(join(__dirname, 'components/ui.tsx'), 'utf8');

describe('institution-left notice (T-136)', () => {
  it('shows the exact notice only for an institution admin whose institution has left', () => {
    expect(shell).toContain('me.institution?.left === true');
    expect(shell).toContain('Your institution has left iGARO. Your data is read-only.');
    expect(shell).toMatch(/!isPlatform && me\.institution\?\.left === true/);
  });
  it('uses the shared Alert, which has no fixed width', () => {
    expect(ui).toMatch(/export function Alert/);
    const alert = ui.slice(ui.indexOf('export function Alert'), ui.indexOf('export function Alert') + 900);
    expect(alert).not.toMatch(/\bw-\[\d+px\]|min-w-\[/);
  });
});
