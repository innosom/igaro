'use client';

import { useState } from 'react';
import { api } from '@/lib/api';
import type { HolderGroup } from '@/lib/dash-types';
import {
  GROUP_COLOURS,
  GROUP_PRIVACY_NOTE,
  SUGGESTED_SETS,
  deleteGroupText,
  holderErrorText,
  moveId,
  validateGroupName,
} from '@/lib/holders';
import { Btn } from '@/components/dash';
import { Alert } from '@/components/ui';
import { Dialog } from './dialog';
import { GroupTag } from './group-tag';

const COLOUR_LABEL: Record<string, string> = {
  slate: 'Slate',
  blue: 'Blue',
  teal: 'Teal',
  green: 'Green',
  amber: 'Amber',
  orange: 'Orange',
  red: 'Red',
  violet: 'Violet',
};

function ColourSelect(props: { id: string; label: string; value: string; onChange: (v: string) => void }) {
  return (
    <select
      id={props.id}
      aria-label={props.label}
      value={props.value}
      onChange={(e) => props.onChange(e.target.value)}
      className="rounded-md border border-line-strong bg-panel px-2 py-2 text-sm text-ink"
    >
      {GROUP_COLOURS.map((c) => (
        <option key={c} value={c}>
          {COLOUR_LABEL[c]}
        </option>
      ))}
    </select>
  );
}

function GroupRow(props: {
  g: HolderGroup;
  index: number;
  count: number;
  busy: boolean;
  onSave: (g: HolderGroup, name: string, colour: string) => void;
  onMove: (g: HolderGroup, dir: -1 | 1) => void;
  onDelete: (g: HolderGroup) => void;
}) {
  const { g } = props;
  const [name, setName] = useState(g.name);
  const [colour, setColour] = useState(g.colour);
  const dirty = name.trim() !== g.name || colour !== g.colour;
  const nameError = validateGroupName(name);
  return (
    <li className="mb-3 rounded-md border border-line p-2">
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <label htmlFor={`gn-${g.id}`} className="sr-only">
          Name of group {g.name}
        </label>
        <input
          id={`gn-${g.id}`}
          value={name}
          maxLength={60}
          onChange={(e) => setName(e.target.value)}
          aria-invalid={nameError ? true : undefined}
          className="min-w-0 flex-1 rounded-md border border-line-strong bg-panel px-2 py-2 text-base text-ink"
        />
        <ColourSelect id={`gc-${g.id}`} label={`Colour of group ${g.name}`} value={colour} onChange={setColour} />
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <GroupTag group={{ name: name.trim() || g.name, colour }} />
        <span className="text-xs text-muted">
          {g.holderCount} {g.holderCount === 1 ? 'holder' : 'holders'}
        </span>
        <span className="ml-auto flex flex-wrap gap-2">
          <button
            type="button"
            aria-label={`Move ${g.name} up`}
            disabled={props.busy || props.index === 0}
            onClick={() => props.onMove(g, -1)}
            className="rounded-md border border-line-strong px-2 py-1 text-sm text-ink hover:bg-subtle disabled:opacity-60"
          >
            Up
          </button>
          <button
            type="button"
            aria-label={`Move ${g.name} down`}
            disabled={props.busy || props.index === props.count - 1}
            onClick={() => props.onMove(g, 1)}
            className="rounded-md border border-line-strong px-2 py-1 text-sm text-ink hover:bg-subtle disabled:opacity-60"
          >
            Down
          </button>
          <Btn disabled={props.busy || !dirty || !!nameError} onClick={() => props.onSave(g, name.trim(), colour)}>
            Save
          </Btn>
          <Btn kind="danger" disabled={props.busy} onClick={() => props.onDelete(g)}>
            Delete
          </Btn>
        </span>
      </div>
      {nameError && <p className="mt-1 text-sm font-medium text-bad">! {nameError}</p>}
    </li>
  );
}

/** Create, rename, recolour, reorder and delete groups, and add a suggested starter set. */
export function ManageGroupsDialog(props: { groups: HolderGroup[]; onClose: () => void; onChanged: () => void }) {
  const { groups } = props;
  const [name, setName] = useState('');
  const [colour, setColour] = useState('slate');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState<HolderGroup | null>(null);

  async function run(fn: () => Promise<string | void>) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const msg = await fn();
      if (msg) setNotice(msg);
      props.onChanged();
    } catch (e) {
      setError(holderErrorText(e));
    } finally {
      setBusy(false);
    }
  }

  const create = () => {
    const bad = validateGroupName(name);
    if (bad) return setError(bad);
    void run(async () => {
      await api.post('/holder-groups', { name: name.trim(), colour });
      setName('');
      return 'Group added.';
    });
  };
  const suggested = (names: string[]) =>
    void run(async () => {
      const r = await api.post<{ created: unknown[]; skipped: string[] }>('/holder-groups/suggested', { names });
      return `${r.created.length} added${r.skipped.length ? `, ${r.skipped.length} already existed` : ''}.`;
    });
  const save = (g: HolderGroup, n: string, c: string) =>
    void run(async () => {
      await api.patch(`/holder-groups/${g.id}`, { ...(n !== g.name ? { name: n } : {}), ...(c !== g.colour ? { colour: c } : {}) });
      return 'Group saved.';
    });
  const move = (g: HolderGroup, dir: -1 | 1) =>
    void run(async () => {
      await api.put('/holder-groups/order', { ids: moveId(groups.map((x) => x.id), g.id, dir) });
    });
  const doDelete = (g: HolderGroup) =>
    void run(async () => {
      const r = await api.remove<{ name: string; holdersUngrouped: number }>(`/holder-groups/${g.id}`);
      setConfirmDelete(null);
      return `Deleted. ${r.holdersUngrouped} ${r.holdersUngrouped === 1 ? 'holder now has' : 'holders now have'} no group.`;
    });

  return (
    <Dialog title="Manage groups" wide onClose={props.onClose}>
      <p className="mb-3 text-sm text-muted">{GROUP_PRIVACY_NOTE}</p>
      {error && <Alert kind="error">{error}</Alert>}
      {notice && <Alert kind="success">{notice}</Alert>}

      <form
        className="mb-4 flex flex-wrap items-end gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          create();
        }}
      >
        <div className="min-w-40 flex-1">
          <label htmlFor="new-group" className="mb-1 block text-sm font-medium text-ink">
            New group
          </label>
          <input
            id="new-group"
            value={name}
            maxLength={60}
            onChange={(e) => setName(e.target.value)}
            className="block w-full rounded-md border border-line-strong bg-panel px-3 py-2 text-base text-ink"
          />
        </div>
        <ColourSelect id="new-group-colour" label="Colour of the new group" value={colour} onChange={setColour} />
        <Btn type="submit" kind="primary" disabled={busy}>
          Add group
        </Btn>
      </form>

      {groups.length === 0 && <p className="mb-3 text-sm">No groups yet.</p>}
      <ul className="mb-4">
        {groups.map((g, i) => (
          <GroupRow
            key={`${g.id}-${g.name}-${g.colour}`}
            g={g}
            index={i}
            count={groups.length}
            busy={busy}
            onSave={save}
            onMove={move}
            onDelete={setConfirmDelete}
          />
        ))}
      </ul>

      {confirmDelete && (
        <div role="alert" className="mb-4 rounded-md border-l-4 border-bad-line bg-bad-soft p-3 text-sm text-bad">
          <p className="mb-2">{deleteGroupText(confirmDelete.name, confirmDelete.holderCount)}</p>
          <div className="flex gap-2">
            <Btn kind="danger" disabled={busy} onClick={() => doDelete(confirmDelete)}>
              Delete group
            </Btn>
            <Btn onClick={() => setConfirmDelete(null)}>Keep group</Btn>
          </div>
        </div>
      )}

      <div className="border-t border-line pt-3">
        <h3 className="mb-2 text-sm font-semibold text-ink">Add suggested groups</h3>
        <div className="flex flex-wrap gap-2">
          {SUGGESTED_SETS.map((s) => (
            <Btn key={s.label} disabled={busy} onClick={() => suggested(s.names)}>
              {s.label}
            </Btn>
          ))}
        </div>
        <p className="mt-1 text-xs text-muted">Names that already exist are skipped.</p>
      </div>
    </Dialog>
  );
}
