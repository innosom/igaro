// Safety guard (T-101, ADR 0068): the E2E run must target a database whose name contains "e2e", never the demo database.
// Used by global-setup.ts. scripts/setup-db.mjs applies the same rule before it creates or migrates anything.

/** The database name in a Postgres connection URL, or null if the URL cannot be parsed. Never returns credentials. */
export function databaseName(url: string): string | null {
  try {
    const name = decodeURIComponent(new URL(url).pathname.replace(/^\/+/, ''));
    return name === '' ? null : name;
  } catch {
    return null;
  }
}

/** Throws (without echoing the URL, which holds a password) unless the URL points at a database with "e2e" in its name. */
export function assertE2eDatabase(url: string | undefined, variable = 'E2E_DATABASE_URL'): string {
  if (!url) {
    throw new Error(
      `${variable} is required: the E2E run must declare its own database (for example .../igaro_e2e). See tools/e2e/README.md.`,
    );
  }
  const name = databaseName(url);
  if (!name) throw new Error(`${variable} is not a valid Postgres URL with a database name.`);
  if (!/e2e/i.test(name)) {
    throw new Error(
      `${variable} points at database "${name}", whose name does not contain "e2e". Refusing to run: E2E creates institutions that cannot be deleted, so it must never use the demo database. Run "pnpm --filter @igaro/e2e e2e:db" and use the igaro_e2e URL.`,
    );
  }
  return name;
}
