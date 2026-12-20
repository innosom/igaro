import { PHOTO_LINE, SAFE_PATH } from '@/lib/safety';

/**
 * T-119: the verifier safety note on /v/:token and /h/:token. Fixed palette, never themed (ADR 0052 R5): a result page
 * must look the same whatever an institution or a visitor's theme chooses, so there are no theme tokens here.
 * `host` is the public host only (see publicHost); null falls back to wording that names no address.
 * This is the one place the "verify only at this address" advice appears on those pages.
 */
export function SafetyNote({ host }: { host: string | null }) {
  return (
    <section
      aria-label="Verifier safety note"
      data-safety-note
      className="mt-4 rounded-lg border-2 border-igaro-ink bg-white p-3 text-base text-black"
    >
      {host ? (
        <p className="text-lg font-bold">
          Only trust this result at <span data-safety-host className="break-all">{host}</span>
        </p>
      ) : (
        <p data-safety-host-missing className="text-lg font-bold">
          Only trust this result at the official iGARO address you reached by scanning the card&apos;s QR code yourself
        </p>
      )}
      <p className="mt-1">
        Verify only at this iGARO address. A credential number printed on a card is never a way to look it up.
      </p>
      <p>
        <a
          data-safety-link
          href={SAFE_PATH}
          className="inline-flex min-h-11 items-center font-medium text-igaro-ink underline underline-offset-2"
        >
          How to check safely
        </a>
      </p>
    </section>
  );
}

/** The line shown next to a displayed photo. */
export function PhotoLine() {
  return (
    <p data-photo-line className="mb-3 text-base font-semibold text-slate-950">
      {PHOTO_LINE}
    </p>
  );
}
