import { cookies } from 'next/headers';
import type { ReactNode } from 'react';
import { THEME_COOKIE, parseTheme } from '@/lib/theme';
import { ThemeProvider } from './theme';

/** Server component: reads the theme cookie per request so the right palette is in the first HTML (no script, no flash). */
export async function ThemeScope({ children }: { children: ReactNode }) {
  const jar = await cookies();
  return <ThemeProvider initial={parseTheme(jar.get(THEME_COOKIE)?.value)}>{children}</ThemeProvider>;
}
