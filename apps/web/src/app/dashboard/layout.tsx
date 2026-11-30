import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { DashboardShell } from '@/components/dashboard-shell';
import { ThemeScope } from '@/components/theme-scope';

export const metadata: Metadata = { title: 'Dashboard' };

export default async function DashboardLayout({ children }: { children: ReactNode }) {
  return (
    <ThemeScope>
      <DashboardShell>{children}</DashboardShell>
    </ThemeScope>
  );
}
