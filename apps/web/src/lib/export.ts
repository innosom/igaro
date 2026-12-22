// T-127: full institution export (ADR 0075 D2, ADR 0080, ADR 0082). Platform Admin only. Pure helpers plus the three API calls,
// written so they can be tested with a fake client. The signed download URL is a bearer credential: it is handed straight to
// the browser's download and is never stored in state, rendered, logged or put in an error message.
import { ApiError } from './api';

export type ExportState = 'QUEUED' | 'READY' | 'FAILED' | 'EXPIRED';

export const EXPORT_FAIL_CODES = ['EXPORT_TOO_LARGE', 'EXPORT_INVALID_DATA', 'EXPORT_NOT_FOUND', 'EXPORT_FAILED'] as const;
export type ExportFailCode = (typeof EXPORT_FAIL_CODES)[number];

export interface ExportStatus {
  exportId: string;
  status: ExportState;
  fileName?: string;
  bytes?: number;
  sha256?: string;
  counts?: Record<string, number>;
  generatedAt?: string;
  expiresAt?: string;
  code?: string;
}

export const EXPORT_CONFIRM_TEXT =
  'The export is a ZIP file with personal data: holders, credentials, history and public keys. It never contains private signing keys or passwords. It goes only to the institution’s named contact, under the Data Processing Agreement. The download link lasts 5 minutes and the file expires after 7 days.';

export const EXPORT_NOTE_FOR_INSTITUTIONS = 'Need a full copy of your data? Ask iGARO and we will send an export to your named contact.';

export const FAIL_TEXT: Record<ExportFailCode, string> = {
  EXPORT_TOO_LARGE: 'This institution holds more data than one export file can carry. Nothing was produced. Ask the engineering team for a larger export.',
  EXPORT_INVALID_DATA: 'The export stopped because some stored data did not look right. Nothing was produced. Ask the engineering team to check it.',
  EXPORT_NOT_FOUND: 'The export could not find this institution’s data. Nothing was produced. Reload the page and try again.',
  EXPORT_FAILED: 'The export did not finish. Nothing was produced. You can start a new export.',
};

export function failText(code: string | undefined): string {
  return FAIL_TEXT[(code as ExportFailCode) ?? 'EXPORT_FAILED'] ?? FAIL_TEXT.EXPORT_FAILED;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Accepts only the documented shape; anything else is null (the card then shows a neutral error). */
export function parseExportStatus(v: unknown): ExportStatus | null {
  if (!isObj(v) || typeof v.exportId !== 'string') return null;
  if (v.status !== 'QUEUED' && v.status !== 'READY' && v.status !== 'FAILED' && v.status !== 'EXPIRED') return null;
  const out: ExportStatus = { exportId: v.exportId, status: v.status };
  if (typeof v.fileName === 'string') out.fileName = v.fileName;
  if (typeof v.bytes === 'number' && Number.isFinite(v.bytes)) out.bytes = v.bytes;
  if (typeof v.sha256 === 'string') out.sha256 = v.sha256;
  if (typeof v.generatedAt === 'string') out.generatedAt = v.generatedAt;
  if (typeof v.expiresAt === 'string') out.expiresAt = v.expiresAt;
  if (typeof v.code === 'string') out.code = v.code;
  if (isObj(v.counts)) {
    const c: Record<string, number> = {};
    for (const [k, n] of Object.entries(v.counts)) if (typeof n === 'number' && Number.isFinite(n)) c[k] = n;
    out.counts = c;
  }
  return out;
}

export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return 'Unknown size';
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 10 ? Math.round(v) : Math.round(v * 10) / 10} ${units[i]}`;
}

const TRAILING_MODIFIERS = new Set(['missing', 'pending', 'failed', 'skipped']);

function singular(w: string): string {
  if (/[^aeiou]ies$/.test(w)) return `${w.slice(0, -3)}y`;
  if (/(ss|us|is)$/.test(w)) return w;
  if (/(sses|xes|ches|shes|zes)$/.test(w)) return w.slice(0, -2);
  return w.endsWith('s') ? w.slice(0, -1) : w;
}

function plural(w: string): string {
  if (/[^aeiou]y$/.test(w)) return `${w.slice(0, -1)}ies`;
  if (/(s|x|z|ch|sh)$/.test(w)) return w;
  return `${w}s`;
}

/** "credentialTypes" with 1 gives "1 credential type"; "photosMissing" with 0 gives "0 photos missing" (plain English plural rules). */
export function countLabel(key: string, n: number): string {
  const words = key.replace(/([A-Z])/g, ' $1').toLowerCase().trim().split(/\s+/);
  let i = words.length - 1;
  while (i > 0 && TRAILING_MODIFIERS.has(words[i]!)) i -= 1;
  words[i] = n === 1 ? singular(words[i]!) : plural(words[i]!);
  return `${n.toLocaleString('en-GB')} ${words.join(' ')}`;
}

export function countsText(counts: Record<string, number> | undefined): string {
  return Object.entries(counts ?? {})
    .map(([k, n]) => countLabel(k, n))
    .join(', ');
}

export type ExportProblem = { kind: 'rate-limited' | 'unavailable' | 'not-queued' | 'error'; text: string };

/** Plain sentence for a failed request. Never includes a URL. */
export function exportProblem(err: unknown): ExportProblem {
  if (err instanceof ApiError) {
    if (err.status === 429) {
      const raw = (err.body as { error?: { retryAfterSeconds?: unknown } } | undefined)?.error?.retryAfterSeconds;
      const wait =
        typeof raw === 'number' && raw > 0
          ? raw < 90
            ? 'in about a minute'
            : raw < 5400
              ? `in about ${Math.ceil(raw / 60)} minutes`
              : 'in about an hour'
          : 'within the hour';
      return { kind: 'rate-limited', text: `Too many exports were requested for this institution (5 per hour). Try again ${wait}.` };
    }
    if (err.status === 503 && err.code === 'EXPORT_UNAVAILABLE') {
      return { kind: 'unavailable', text: 'Export is not available right now: the queue or file storage is not set up. Nothing was changed. Try again later or ask the engineering team.' };
    }
    if (err.status === 404) return { kind: 'error', text: 'That export no longer exists. You can start a new one.' };
  }
  return { kind: 'error', text: 'Something went wrong. Please try again.' };
}

interface Client {
  post: <T>(path: string, body?: unknown) => Promise<T>;
  get: <T>(path: string) => Promise<T>;
}

const base = (institutionId: string) => `/institutions/${encodeURIComponent(institutionId)}/export`;

export async function requestExport(api: Client, institutionId: string): Promise<{ exportId: string; queued: boolean }> {
  const r = await api.post<{ exportId?: unknown; queued?: unknown }>(base(institutionId), {});
  if (typeof r?.exportId !== 'string') throw new ApiError(502, 'BAD_RESPONSE', 'Unexpected answer');
  return { exportId: r.exportId, queued: r.queued !== false };
}

export async function fetchExportStatus(api: Client, institutionId: string, exportId: string): Promise<ExportStatus> {
  const s = parseExportStatus(await api.get<unknown>(`${base(institutionId)}/${encodeURIComponent(exportId)}`));
  if (!s) throw new ApiError(502, 'BAD_RESPONSE', 'Unexpected answer');
  return s;
}

/** Asks the API for the short-lived signed URL and hands it to `save` (the browser download). The URL goes nowhere else. */
export async function downloadExport(
  api: Client,
  institutionId: string,
  exportId: string,
  save: (url: string, fileName: string) => void,
): Promise<void> {
  const r = await api.post<{ url?: unknown; fileName?: unknown }>(`${base(institutionId)}/${encodeURIComponent(exportId)}/download`, {});
  if (typeof r?.url !== 'string' || !/^https?:\/\//i.test(r.url)) throw new ApiError(502, 'BAD_RESPONSE', 'Unexpected answer');
  save(r.url, typeof r.fileName === 'string' && r.fileName ? r.fileName : 'igaro-export.zip');
}

/** Browser side of `save`: a temporary link click. The URL is not kept in the DOM afterwards. */
export function saveViaLink(url: string, fileName: string): void {
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.rel = 'noreferrer noopener';
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

export const POLL_MS = 3000;
export const POLL_MAX = 200;
