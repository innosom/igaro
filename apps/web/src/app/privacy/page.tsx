import type { Metadata } from 'next';
import { LegalPage } from '@/components/legal-page';
import { ThemeScope } from '@/components/theme-scope';
import { loadLegal } from '@/lib/legal';

export const metadata: Metadata = { title: 'Privacy Policy' };

export default async function PrivacyPage() {
  return (
    <ThemeScope>
      <LegalPage source={await loadLegal('privacy')} />
    </ThemeScope>
  );
}
