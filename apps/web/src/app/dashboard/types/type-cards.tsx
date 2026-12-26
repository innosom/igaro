import type { CredentialType } from '@/lib/dash-types';
import { tapButtonFull, tapSelect } from '@/lib/phone';
import { useInstitutionLeft } from '@/components/institution-left';
import { btnBase, btnKind } from '@/components/ui';

/** Below 640 px credential types are cards, not a table (T-089). The table shows from 640 px up. */
export function TypeCards(props: {
  items: CredentialType[];
  groupOptions: { value: string; label: string }[];
  onDefaultGroup: (t: CredentialType, groupId: string) => void;
  onDelete: (t: CredentialType) => void;
}) {
  const left = useInstitutionLeft();
  return (
    <ul aria-label="Credential types" className="space-y-3 sm:hidden">
      {props.items.map((t) => (
        <li key={t.id} className="rounded-lg border border-line bg-panel p-3">
          <p className="break-words font-semibold text-ink">{t.name}</p>
          <p className="text-xs text-muted">
            <span className="break-all">{t.code}</span> · {t.kind === 'ID_CARD' ? 'ID card' : 'Certificate'} · {t.credentialCount} issued
          </p>
          {t.attributes.length > 0 && (
            <ul aria-label={`Attributes of ${t.name}`} className="mt-2 flex flex-wrap gap-1.5">
              {t.attributes.map((a) => (
                <li key={a.key} className="rounded-full border border-line-strong bg-subtle px-2 py-0.5 text-xs text-ink">
                  {a.label}
                </li>
              ))}
            </ul>
          )}
          <label htmlFor={`dgc-${t.id}`} className="mt-3 block text-xs font-medium text-muted">
            Default group for {t.name}
          </label>
          <select
            id={`dgc-${t.id}`}
            value={t.defaultGroupId ?? ''}
            disabled={left}
            onChange={(e) => props.onDefaultGroup(t, e.target.value)}
            className={`mt-1 block w-full rounded-md border border-line-strong bg-panel px-3 py-2 text-base text-ink ${tapSelect}`}
          >
            {props.groupOptions.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
          {!left && t.credentialCount === 0 && (
            <button type="button" onClick={() => props.onDelete(t)} className={`${btnBase} ${btnKind.secondary} mt-3 ${tapButtonFull}`}>
              Delete
            </button>
          )}
        </li>
      ))}
    </ul>
  );
}
