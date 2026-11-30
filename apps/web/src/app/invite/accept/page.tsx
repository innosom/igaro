import type { Metadata } from 'next';
import { ThemeScope } from '@/components/theme-scope';
import { AcceptInviteForm } from './accept-form';

export const metadata: Metadata = {
  title: 'Accept invitation',
  robots: { index: false, follow: false },
  referrer: 'no-referrer',
};

export default function AcceptInvitePage() {
  return (
    <ThemeScope>
      <AcceptInviteForm />
    </ThemeScope>
  );
}
