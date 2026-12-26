'use client';

import { useCallback, useState, type FormEvent } from 'react';
import { api, describeError } from '@/lib/api';
import { validateTypeDraft, type AttributeDef } from '@/lib/dashboard';
import type { CredentialType } from '@/lib/dash-types';
import { GROUP_PRIVACY_NOTE, holderErrorText } from '@/lib/holders';
import { useGroups } from '@/components/holders/use-groups';
import { Btn, Card, Loading, PageTitle, Select, tableCls, tdCls, thCls, useLoad } from '@/components/dash';
import { WriteOnly, useInstitutionLeft } from '@/components/institution-left';
import { Alert, Field } from '@/components/ui';
import { TypeCards } from './type-cards';

const emptyAttr = (): AttributeDef => ({ key: '', label: '', type: 'string', required: false });

export function TypesView() {
  const load = useCallback(() => api.get<{ items: CredentialType[] }>('/credential-types'), []);
  const { data, error, loading, reload } = useLoad(load);
  const left = useInstitutionLeft();
  const [creating, setCreating] = useState(false);
  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const [kind, setKind] = useState('ID_CARD');
  const [validity, setValidity] = useState('');
  const groups = useGroups();
  const [defaultGroup, setDefaultGroup] = useState('');
  const groupOptions = [{ value: '', label: 'No default group' }, ...groups.groups.map((g) => ({ value: g.id, label: g.name }))];

  async function changeDefault(t: CredentialType, groupId: string) {
    setFormError(null);
    try {
      await api.patch(`/credential-types/${t.id}`, { defaultGroupId: groupId === '' ? null : groupId });
      reload();
    } catch (err) {
      setFormError(holderErrorText(err));
    }
  }
  const [attrs, setAttrs] = useState<AttributeDef[]>([emptyAttr()]);
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  function setAttr(i: number, patch: Partial<AttributeDef>) {
    setAttrs((a) => a.map((x, j) => (j === i ? { ...x, ...patch } : x)));
  }

  async function save(e: FormEvent) {
    e.preventDefault();
    const cleaned = attrs.filter((a) => a.key || a.label);
    const days = validity.trim() ? Number(validity) : null;
    const problem =
      validateTypeDraft({ code, name, attributes: cleaned }) ??
      (days !== null && (!Number.isInteger(days) || days < 1) ? 'Validity must be a whole number of days.' : undefined);
    if (problem) {
      setFormError(problem);
      return;
    }
    setBusy(true);
    setFormError(null);
    try {
      await api.post('/credential-types', { code, name: name.trim(), kind, attributes: cleaned, defaultValidityDays: days,
        ...(defaultGroup ? { defaultGroupId: defaultGroup } : {}),
      });
      setCreating(false);
      reload();
    } catch (err) {
      setFormError(describeError(err));
    } finally {
      setBusy(false);
    }
  }

  async function remove(t: CredentialType) {
    if (!window.confirm(`Delete credential type ${t.name}?`)) return;
    try {
      await api.del(`/credential-types/${t.id}`);
      reload();
    } catch (err) {
      setFormError(describeError(err));
    }
  }

  return (
    <>
      <PageTitle>Credential types</PageTitle>
      <WriteOnly>
        <p className="mb-3">
          <Btn
            kind="primary"
            onClick={() => {
              setCreating(true);
              setFormError(null);
            }}
          >
            New type
          </Btn>
        </p>
      </WriteOnly>
      {!creating && formError && <Alert kind="error">{formError}</Alert>}
      {creating && (
        <Card title="New credential type">
          <form onSubmit={save} noValidate>
            {formError && <Alert kind="error">{formError}</Alert>}
            <Field id="code" label="Code" value={code} onChange={(v) => setCode(v.toUpperCase())} hint="For example STUDENT_ID. Cannot be changed later." />
            <Field id="tname" label="Name" value={name} onChange={setName} />
            <Select
              id="kind"
              label="Kind"
              value={kind}
              onChange={setKind}
              options={[
                { value: 'ID_CARD', label: 'ID card' },
                { value: 'CERTIFICATE', label: 'Certificate' },
              ]}
            />
            <Field id="validity" label="Default validity in days (optional)" value={validity} onChange={setValidity} />
            <Select id="defgroup" label="Default group (optional)" value={defaultGroup} onChange={setDefaultGroup} options={groupOptions} />
            <p className="-mt-3 mb-4 text-sm text-muted">
              Holders who get this credential and have no group join this group. {GROUP_PRIVACY_NOTE}
            </p>
            <fieldset className="mb-4">
              <legend className="mb-1 text-sm font-medium">Attributes</legend>
              {attrs.map((a, i) => (
                <div key={i} className="mb-3 grid gap-2 rounded border border-line p-2 sm:grid-cols-4">
                  <Field id={`ak${i}`} label="Key" value={a.key} onChange={(v) => setAttr(i, { key: v })} />
                  <Field id={`al${i}`} label="Label" value={a.label} onChange={(v) => setAttr(i, { label: v })} />
                  <Select
                    id={`at${i}`}
                    label="Type"
                    value={a.type}
                    onChange={(v) => setAttr(i, { type: v as AttributeDef['type'] })}
                    options={[
                      { value: 'string', label: 'Text' },
                      { value: 'date', label: 'Date' },
                      { value: 'number', label: 'Number' },
                    ]}
                  />
                  <label className="flex items-center gap-2 text-sm max-sm:min-h-11">
                    <input type="checkbox" checked={a.required} onChange={(e) => setAttr(i, { required: e.target.checked })} />
                    Required
                  </label>
                </div>
              ))}
              <Btn onClick={() => setAttrs((a) => [...a, emptyAttr()])}>Add attribute</Btn>
            </fieldset>
            <div className="flex gap-2">
              <Btn type="submit" kind="primary" disabled={busy}>
                Create type
              </Btn>
              <Btn onClick={() => setCreating(false)}>Cancel</Btn>
            </div>
          </form>
        </Card>
      )}
      <Loading error={error} loading={loading} />
      {data && (
        <>
        <TypeCards items={data.items} groupOptions={groupOptions} onDefaultGroup={(t, g) => void changeDefault(t, g)} onDelete={(t) => void remove(t)} />
        <div className="hidden overflow-x-auto sm:block">
          <table className={tableCls}>
            <caption className="sr-only">Credential types</caption>
            <thead>
              <tr>
                <th className={thCls}>Code</th>
                <th className={thCls}>Name</th>
                <th className={thCls}>Kind</th>
                <th className={thCls}>Attributes</th>
                <th className={thCls}>Default group</th>
                <th className={thCls}>Issued</th>
                <th className={thCls}>
                  <span className="sr-only">Delete</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {data.items.map((t) => (
                <tr key={t.id}>
                  <td className={tdCls}>{t.code}</td>
                  <td className={tdCls}>{t.name}</td>
                  <td className={tdCls}>{t.kind === 'ID_CARD' ? 'ID card' : 'Certificate'}</td>
                  <td className={tdCls}>{t.attributes.map((a) => a.label).join(', ')}</td>
                  <td className={tdCls}>
                    <label htmlFor={`dg-${t.id}`} className="sr-only">
                      Default group for {t.name}
                    </label>
                    <select
                      id={`dg-${t.id}`}
                      value={t.defaultGroupId ?? ''}
                      disabled={left}
                      onChange={(e) => void changeDefault(t, e.target.value)}
                      className="w-full min-w-32 rounded-md border border-line-strong bg-panel px-2 py-1 text-sm text-ink"
                    >
                      {groupOptions.map((o) => (
                        <option key={o.value} value={o.value}>
                          {o.label}
                        </option>
                      ))}
                    </select>
                  </td>
                  <td className={tdCls}>{t.credentialCount}</td>
                  <td className={tdCls}>
                    {!left && t.credentialCount === 0 && <Btn onClick={() => void remove(t)}>Delete</Btn>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {data.items.length === 0 && <p className="mt-3 text-sm">No credential types yet.</p>}
        </>
      )}
    </>
  );
}
