import type { Metadata } from 'next';
import { cookies } from 'next/headers';
import type { ReactNode } from 'react';
import { BrandLogo, linkClass } from '@/components/ui';
import { LegalLinks } from '@/components/legal-links';
import { ThemeProvider } from '@/components/theme';
import { THEME_COOKIE, parseTheme } from '@/lib/theme';
import {
  CLI_COMMAND,
  CLI_INSTALL,
  CREDENTIAL_JSON_FIELDS,
  ERASED_SCHEMA_VERSION,
  ERRORS_DOC,
  EXIT_CODES_DOC,
  KEY_FIELDS,
  PAYLOAD_FIELDS,
  PAYLOAD_HOLDER_FIELDS,
  RATE_LIMITS_DOC,
  RESULTS_DOC,
  PLATFORM_KEYS_PATH,
  SCHEMA_VERSION,
  SIGNATURE_PREFIX,
  SNAPSHOT_CLI_COMMAND,
  SNAPSHOT_OPTIONS,
  SNAPSHOT_SCHEMA_VERSION,
  VERIFY_CLI_HREF,
  VERIFY_FIELDS,
  type Row,
} from '@/lib/developers';

// Fixed public documentation: no API, no data, no key. Read the theme cookie only so light and dark match the visitor's choice.
export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Developers',
  referrer: 'no-referrer',
};

const code = 'break-all rounded bg-igaro-sand px-1 font-mono text-sm text-igaro-ink';

function Code({ children }: { children: ReactNode }) {
  return <code className={code}>{children}</code>;
}

function Block({ children, label }: { children: string; label: string }) {
  return (
    <pre
      aria-label={label}
      tabIndex={0}
      className="mt-2 whitespace-pre-wrap break-all rounded-lg border border-line bg-panel p-3 font-mono text-sm text-ink"
    >
      {children}
    </pre>
  );
}

function Section({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section aria-labelledby={id} data-dev-section={id} className="mt-8">
      <h2 id={id} className="text-xl font-bold">
        {title}
      </h2>
      {children}
    </section>
  );
}

/** One card per row at every width: no table, so nothing can push the page sideways at 375 px. */
function RowList({ rows, label }: { rows: Row[]; label: string }) {
  return (
    <ul aria-label={label} className="mt-2 space-y-2">
      {rows.map((r) => (
        <li key={r.name} className="rounded-lg border border-line bg-panel p-3">
          <p className="break-all font-mono text-sm font-bold">{r.name}</p>
          <p className="mt-1 text-base">{r.text}</p>
        </li>
      ))}
    </ul>
  );
}

export default async function DevelopersPage() {
  const theme = parseTheme((await cookies()).get(THEME_COOKIE)?.value);
  return (
    <ThemeProvider initial={theme}>
      <div className="min-h-screen bg-page text-ink">
        <header className="border-b-4 border-[#F5A524] bg-[#17181C] px-4 py-3 text-white">
          <div className="mx-auto flex w-full max-w-2xl items-center gap-3">
            <a href="/" aria-label="iGARO home" className="inline-flex min-h-11 items-center">
              <img src="/brand/logo/igaro-horizontal-reversed.svg" alt="iGARO" width={424} height={100} className="h-7 w-auto" />
            </a>
            <p className="text-sm font-semibold tracking-widest">Developers</p>
          </div>
        </header>
        <main data-developers-page className="mx-auto w-full max-w-2xl px-4 pb-10 pt-6">
          <h1 className="break-words text-3xl font-extrabold">Check iGARO credentials in your own software</h1>
          <p className="mt-3 text-base">
            Everything on this page is public and read-only. There are no API keys and no sign-up. Responses are JSON and are
            never cached, so a revocation or a key change reaches you at once. Paths start with <Code>/api/v1</Code> unless
            stated.
          </p>
          <nav aria-label="On this page" className="mt-3 flex flex-wrap gap-x-4">
            {[
              ['verify', 'Verify API'],
              ['credential', 'credential.json'],
              ['signing', 'Signing'],
              ['keys', 'keys.json'],
              ['limits', 'Rate limits'],
              ['cli', 'Offline CLI'],
              ['snapshot', 'Final status list'],
            ].map(([id, text]) => (
              <a key={id} href={`#${id}`} className={`${linkClass} inline-flex min-h-11 items-center`}>
                {text}
              </a>
            ))}
          </nav>

          <Section id="verify" title="GET /api/v1/verify/:token">
            <p className="mt-2 text-base">
              <Code>:token</Code> is the 22-character verification token from the credential&apos;s QR code or link. The
              credential number is not an identifier for lookup and is never accepted. The answer is HTTP 200 for every result,
              including NOT_FOUND, so read <Code>result</Code>, not the status code.
            </p>
            <Block label="Example request">{'curl https://YOUR-HOST/api/v1/verify/TOKEN'}</Block>
            <h3 className="mt-4 text-lg font-bold">Response members</h3>
            <RowList rows={VERIFY_FIELDS} label="Verify response members" />
            <p className="mt-2 text-base">
              The institution&apos;s public-field settings decide what is in <Code>holder</Code>. If a member is absent, the
              institution does not publish it.
            </p>
            <h3 className="mt-4 text-lg font-bold">Results</h3>
            <p className="mt-1 text-base">
              Integrity is always checked before status, in the order listed: the first rule that applies wins. Show the
              word, not only a colour.
            </p>
            <ul aria-label="Verify results" className="mt-2 space-y-2">
              {RESULTS_DOC.map((r) => (
                <li key={r.code} className="rounded-lg border border-line bg-panel p-3">
                  <p className="break-all font-mono text-sm font-bold" data-result={r.code}>
                    {r.code}
                  </p>
                  <p className="text-sm">Shown to people as: {r.label}</p>
                  <p className="mt-1 text-base">{r.text}</p>
                </li>
              ))}
            </ul>
            <p className="mt-2 text-base">
              A credential that was erased at the holder&apos;s request answers REVOKED or SUPERSEDED with{' '}
              <Code>holder</Code> null and <Code>proof.payloadErased</Code> true. It is never VERIFIED, EXPIRED or VALID_WITH_WARNING.
            </p>
            <h3 className="mt-4 text-lg font-bold">Errors</h3>
            <p className="mt-1 text-base">
              Errors use one envelope: <Code>{'{"error":{"code":"...","message":"..."}}'}</Code>. Match on <Code>code</Code>,
              not on the message.
            </p>
            <ul aria-label="Error codes" className="mt-2 space-y-2">
              {ERRORS_DOC.map((e) => (
                <li key={e.code} className="rounded-lg border border-line bg-panel p-3">
                  <p className="font-mono text-sm font-bold">
                    {e.status} <span data-error-code={e.code}>{e.code}</span>
                  </p>
                  <p className="mt-1 text-base">{e.text}</p>
                </li>
              ))}
            </ul>
          </Section>

          <Section id="credential" title="credential.json (the holder’s file)">
            <p className="mt-2 text-base">
              The signed credential file, for independent checking. Only the holder can download it, from their private
              page. A verifier gets it from the holder, who can share it for an offline check. There is no public iGARO
              address for it: a verification token or QR code never returns it. It holds the whole signed payload, not only
              the public fields, so treat it as personal data.
            </p>
            <RowList rows={CREDENTIAL_JSON_FIELDS} label="credential.json members" />
            <h3 className="mt-4 text-lg font-bold">
              Payload <Code>{SCHEMA_VERSION}</Code>
            </h3>
            <p className="mt-1 break-words text-base" data-payload-fields>
              Members: {PAYLOAD_FIELDS.map((f, i) => (i ? ', ' : '') + f).join('')}. <Code>holder</Code> holds{' '}
              {PAYLOAD_HOLDER_FIELDS.join(', ')}. <Code>attributes</Code> is an object of strings. Times are ISO 8601 UTC. The{' '}
              <Code>salt</Code> is 256 random bits. Unknown or missing members make the payload invalid. For an erased
              credential <Code>payload</Code> is a <Code>{ERASED_SCHEMA_VERSION}</Code> record instead.
            </p>
          </Section>

          <Section id="signing" title="How a credential is signed">
            <ol className="mt-2 list-decimal space-y-2 pl-6 text-base">
              <li>
                Canonicalise the payload with RFC 8785 (JSON Canonicalization Scheme, JCS).
              </li>
              <li>
                <Code>dataHash = SHA-256(JCS(payload))</Code>, written as 64 lowercase hex characters.
              </li>
              <li>
                <Code>{`signature = Ed25519(key, "${SIGNATURE_PREFIX}" + dataHash)`}</Code>, written as base64url. The text{' '}
                <Code>{SIGNATURE_PREFIX}</Code> is a fixed prefix, then the hex hash as text.
              </li>
              <li>
                Take the public key whose <Code>kid</Code> equals the credential&apos;s <Code>kid</Code> from keys.json and verify.
                Refuse a key marked COMPROMISED.
              </li>
            </ol>
            <p className="mt-2 text-base">
              Status, tokens and branding are outside the payload. A valid signature proves the data is unaltered and was signed
              by the institution; it does not say whether the credential has since been suspended or revoked. Ask the verify
              endpoint for that.
            </p>
          </Section>

          <Section id="keys" title="GET /i/:slug/keys.json">
            <p className="mt-2 text-base">
              At the site root, not under <Code>/api/v1</Code>. <Code>:slug</Code> is the institution&apos;s slug (lower-case
              letters, digits and hyphens, 3 to 40 characters). It lists every key the institution has had. Private key material
              is never published. An unknown slug answers 404 NOT_FOUND. The body is <Code>{'{"keys":[...]}'}</Code>, oldest first:
            </p>
            <RowList rows={KEY_FIELDS} label="keys.json entry members" />
            <p className="mt-2 text-base">
              Each institution also has a human page at <Code>/i/:slug</Code>.
            </p>
          </Section>

          <Section id="limits" title="Rate limits">
            <ul className="mt-2 list-disc space-y-2 pl-6 text-base" data-rate-limits>
              <li>
                Per visitor address: {RATE_LIMITS_DOC.ipMax} requests per {RATE_LIMITS_DOC.windowSeconds} seconds on the verify
                endpoint (<Code>verify/:token</Code>).
              </li>
              <li>
                Per token: {RATE_LIMITS_DOC.tokenMax} misses per {RATE_LIMITS_DOC.windowSeconds} seconds. Only lookups that
                find nothing or fail count, so checking a real credential repeatedly never locks it out.
              </li>
              <li>
                keys.json and <Code>/i/:slug</Code> share one count of {RATE_LIMITS_DOC.ipMax} per{' '}
                {RATE_LIMITS_DOC.windowSeconds} seconds per visitor address.
              </li>
              <li>
                Over the limit: HTTP 429, code RATE_LIMITED, and a <Code>Retry-After</Code> header in seconds. Wait that long.
              </li>
            </ul>
            <p className="mt-2 text-sm">
              These are the defaults. The operator of an installation can change them, so read <Code>Retry-After</Code> rather
              than hard-coding numbers. Cache nothing for longer than you can accept being out of date.
            </p>
          </Section>

          <Section id="cli" title="Check a credential offline">
            <p className="mt-2 text-base">
              The open-source verify CLI checks a <Code>credential.json</Code> file that the holder gave you against a saved <Code>keys.json</Code>. It
              makes no call to iGARO. Source:{' '}
              <a className={`${linkClass} inline-flex min-h-11 items-center break-all`} href={VERIFY_CLI_HREF} rel="noreferrer">
                tools/verify-cli
              </a>
              . It needs Node.js 20 or later and pnpm.
            </p>
            <h3 className="mt-3 text-lg font-bold">Install</h3>
            <Block label="Install commands">{CLI_INSTALL}</Block>
            <h3 className="mt-3 text-lg font-bold">Run</h3>
            <Block label="Verify command">{CLI_COMMAND}</Block>
            <p className="mt-2 text-sm">
              Options: <Code>--keys FILE</Code>, <Code>--keys-url URL</Code>, <Code>--json</Code>, <Code>--now ISO</Code>.
              Without a status list it cannot see suspension or revocation: use the verify endpoint for current status, or the
              final status list below.
            </p>
            <h3 className="mt-3 text-lg font-bold">Exit codes</h3>
            <ul aria-label="Exit codes" className="mt-2 space-y-2">
              {EXIT_CODES_DOC.map((e) => (
                <li key={e.code} className="rounded-lg border border-line bg-panel p-3">
                  <p className="font-mono text-sm font-bold">
                    <span data-exit-code={e.code}>{e.code}</span> <span data-exit-name={e.name}>{e.name}</span>
                  </p>
                  <p className="mt-1 text-base">{e.text}</p>
                </li>
              ))}
            </ul>
          </Section>

          <Section id="snapshot" title="Final status list (after iGARO)">
            <p className="mt-2 text-base">
              When an institution leaves, or iGARO shuts down, one final status list is published per institution. It is a
              canonical (RFC 8785) JSON file with <Code>schemaVersion</Code> <Code>{SNAPSHOT_SCHEMA_VERSION}</Code>, signed by
              a platform key, never by an institution. It holds credential numbers, statuses, dates and data hashes, and no
              personal data. See the{' '}
              <a className={`${linkClass} inline-flex min-h-11 items-center`} href="/continuity">
                continuity page
              </a>{' '}
              for the plain-English promise.
            </p>
            <h3 className="mt-3 text-lg font-bold">Files</h3>
            <ul className="mt-2 list-disc space-y-2 pl-6 text-base">
              <li>
                <Code>igaro-status-SLUG-TIME.json</Code>: the list.
              </li>
              <li>
                <Code>igaro-status-SLUG-TIME.sig.json</Code>: the signature file, with the key id of the platform key.
              </li>
              <li>
                <Code>igaro-status-SLUG-TIME.json.ots</Code>: an OpenTimestamps proof. Check it with the standard{' '}
                <Code>ots verify</Code> tool; the CLI does not check Bitcoin itself.
              </li>
            </ul>
            <h3 className="mt-3 text-lg font-bold">
              GET <Code>{PLATFORM_KEYS_PATH}</Code>
            </h3>
            <p className="mt-1 text-base" data-platform-keys>
              At the site root, not under <Code>/api/v1</Code>. The platform&apos;s public signing keys, in the same shape as
              keys.json: <Code>{'{"keys":[...]}'}</Code> sorted by <Code>kid</Code>, each with the members listed under keys.json
              above. Never cached. 404 when no key is configured; rate limited per visitor address like keys.json. Save it as{' '}
              <Code>platform-keys.json</Code>. A copy will be committed to the source repository (folder continuity/) before any final status list is published, so it can be read after iGARO is gone.
            </p>
            <h3 className="mt-3 text-lg font-bold">Check with the CLI</h3>
            <Block label="Status list command">{SNAPSHOT_CLI_COMMAND}</Block>
            <RowList rows={SNAPSHOT_OPTIONS} label="Status list options" />
            <p className="mt-2 text-sm">
              Also <Code>--snapshot-sig FILE</Code> if the signature file is not beside the list. Add <Code>--keys keys.json</Code>{' '}
              to notice a key marked compromised after the list was made. The tool stops at the first problem; exit codes 6 to
              8 (listed under Exit codes above) are only used with a status list.
            </p>
            <p className="mt-2 text-sm">
              In <Code>GET /api/v1/verify/:token</Code>, once an institution has left, <Code>institutionLeft</Code> is set and
              the status shown is its frozen final status.
            </p>
          </Section>
        </main>
        <footer className="mx-auto w-full max-w-2xl border-t border-line px-4 py-4 text-sm">
          <BrandLogo variant="auto" className="mb-2 h-6 w-auto" />
          <LegalLinks withDevelopers />
        </footer>
      </div>
    </ThemeProvider>
  );
}
