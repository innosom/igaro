import type { Metadata } from 'next';
import { ThemeScope } from '@/components/theme-scope';
import { PasswordResetForm } from './reset-form';

export const metadata: Metadata = {
  title: 'Reset password',
  robots: { index: false, follow: false },
  referrer: 'no-referrer',
};

export default function PasswordResetPage() {
  return (
    <ThemeScope>
      <PasswordResetForm />
    </ThemeScope>
  );
}
