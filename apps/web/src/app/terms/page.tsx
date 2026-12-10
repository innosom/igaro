import type { Metadata } from 'next';
import { LegalPage } from '@/components/legal-page';
import { ThemeScope } from '@/components/theme-scope';
import { loadLegal } from '@/lib/legal';

export const metadata: Metadata = { title: 'Terms of Service' };

export default async function TermsPage() {
  return (
    <ThemeScope>
      <LegalPage source={await loadLegal('terms')} />
    </ThemeScope>
  );
}
