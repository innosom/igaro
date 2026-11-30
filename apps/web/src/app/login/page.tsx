import type { Metadata } from 'next';
import { ThemeScope } from '@/components/theme-scope';
import { LoginForm } from './login-form';

export const metadata: Metadata = { title: 'Sign in' };

export default function LoginPage() {
  return (
    <ThemeScope>
      <LoginForm />
    </ThemeScope>
  );
}
