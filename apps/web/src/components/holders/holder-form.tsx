'use client';

import { useState, type FormEvent } from 'react';
import { api } from '@/lib/api';
import { diffPatch, emptyToNull } from '@/lib/dashboard';
import type { Holder, HolderGroup } from '@/lib/dash-types';
import { GROUP_PRIVACY_NOTE, holderErrorText, validateGroupName } from '@/lib/holders';
import { Btn, Card, FilePicker } from '@/components/dash';
import { Alert, Field } from '@/components/ui';

const NEW_GROUP = '__new__';

/** New / edit holder form with the Group select and the privacy note. Used by the list and by the profile page. */
export function HolderForm(props: {
  holder: Holder | null;
  groups: HolderGroup[];
  /** Group preselected for a new holder (the tab the admin is on). */
  initialGroupId?: string;
  onSaved: (message: string) => void;
  onCancel: () => void;
  onGroupsChanged: () => void;
}) {
  const h = props.holder;
  const [fullName, setFullName] = useState(h?.fullName ?? '');
  const [externalId, setExternalId] = useState(h?.externalId ?? '');
  const [email, setEmail] = useState(h?.email ?? '');
  const [group, setGroup] = useState(h?.groupId ?? props.initialGroupId ?? '');
  const [newGroup, setNewGroup] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [nameError, setNameError] = useState<string | undefined>();
  const [groupError, setGroupError] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);

  async function save(e: FormEvent) {
    e.preventDefault();
    setFormError(null);
    const ne = fullName.trim() ? undefined : 'Full name is required.';
    const ge = group === NEW_GROUP ? validateGroupName(newGroup) : undefined;
    setNameError(ne);
    setGroupError(ge);
    if (ne || ge) return;
    setBusy(true);
    try {
      let groupId: string | null = group === '' ? null : group;
      if (group === NEW_GROUP) {
        const g = await api.post<HolderGroup>('/holder-groups', { name: newGroup.trim() });
        groupId = g.id;
        props.onGroupsChanged();
      }
      if (!h) {
        await api.post('/holders', {
          fullName: fullName.trim(),
          ...(externalId.trim() ? { externalId: externalId.trim() } : {}),
          ...(email.trim() ? { email: email.trim() } : {}),
          ...(groupId ? { groupId } : {}),
        });
        props.onSaved(`Holder ${fullName.trim()} was added.`);
      } else {
        const patch = diffPatch(
          { fullName: h.fullName, externalId: h.externalId, email: h.email, groupId: h.groupId ?? null },
          { fullName: fullName.trim(), externalId: emptyToNull(externalId), email: emptyToNull(email), groupId },
        );
        if (Object.keys(patch).length) await api.patch(`/holders/${h.id}`, patch);
        props.onSaved(`Holder ${fullName.trim()} was saved.`);
      }
    } catch (err) {
      setFormError(holderErrorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function uploadPhoto(file: File) {
    if (!h) return;
    setBusy(true);
    setFormError(null);
    try {
      const form = new FormData();
      form.append('file', file);
      await api.upload(`/holders/${h.id}/photo`, form);
      props.onSaved(`Photo saved for ${h.fullName}.`);
    } catch (err) {
      setFormError(holderErrorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card title={h ? `Edit ${h.fullName}` : 'New holder'}>
      <form onSubmit={save} noValidate>
        {formError && <Alert kind="error">{formError}</Alert>}
        <Field id="fullName" label="Full name" value={fullName} onChange={setFullName} error={nameError} />
        <Field id="externalId" label="External ID (optional)" value={externalId} onChange={setExternalId} />
        <Field id="hemail" label="Email (optional)" type="email" value={email} onChange={setEmail} />
        <div className="mb-4">
          <label htmlFor="hgroup" className="mb-1 block text-sm font-medium text-ink">
            Group (optional)
          </label>
          <select
            id="hgroup"
            value={group}
            onChange={(e) => setGroup(e.target.value)}
            aria-describedby="hgroup-note"
            className="block w-full rounded-md border border-line-strong bg-panel px-3 py-2 text-base text-ink"
          >
            <option value="">No group</option>
            {props.groups.map((g) => (
              <option key={g.id} value={g.id}>
                {g.name}
              </option>
            ))}
            <option value={NEW_GROUP}>+ New group...</option>
          </select>
          <p id="hgroup-note" className="mt-1 text-sm text-muted">
            {GROUP_PRIVACY_NOTE}
          </p>
        </div>
        {group === NEW_GROUP && (
          <Field id="newGroupName" label="New group name" value={newGroup} onChange={setNewGroup} error={groupError} />
        )}
        <div className="flex gap-2">
          <Btn type="submit" kind="primary" disabled={busy}>
            Save
          </Btn>
          <Btn onClick={props.onCancel}>Cancel</Btn>
        </div>
      </form>
      {h && (
        <div className="mt-4 border-t border-line pt-4">
          <FilePicker
            id="photo"
            label={h.hasPhoto ? 'Replace photo (PNG or JPEG, max 2 MB)' : 'Upload photo (PNG or JPEG, max 2 MB)'}
            disabled={busy}
            onFile={(f) => void uploadPhoto(f)}
          />
        </div>
      )}
    </Card>
  );
}
