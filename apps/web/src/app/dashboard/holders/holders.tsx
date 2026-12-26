'use client';

import Link from 'next/link';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '@/lib/api';
import type { Holder } from '@/lib/dash-types';
import {
  DEFAULT_FILTERS,
  PAGE_SIZE,
  SORT_LABEL,
  ariaSort,
  buildTabs,
  downloadExport,
  fetchMatchingIds,
  holderErrorText,
  listQuery,
  nextSort,
  pageCount,
  pageSelection,
  rangeText,
  rtBody,
  rtCell,
  rtHead,
  rtRow,
  rtTable,
  selectAllOffer,
  swatchClass,
  togglePage,
  toggleOne,
  type GroupCounts,
  type HolderFilters,
  type SortKey,
} from '@/lib/holders';
import { holderLabel } from '@/lib/erasure';
import { Btn, EmptyState, Loading, PageTitle, Select, thCls, useLoad } from '@/components/dash';
import { Alert, Field, btnBase, btnKind, linkClass } from '@/components/ui';
import { BulkBar, BulkIssueDialog, BulkLinksDialog, BulkMoveDialog } from '@/components/holders/bulk';
import { GroupTag } from '@/components/holders/group-tag';
import { TapCheckbox } from '@/components/holders/tap-checkbox';
import { HolderForm } from '@/components/holders/holder-form';
import { ManageGroupsDialog } from '@/components/holders/manage-groups';
import { useGroups } from '@/components/holders/use-groups';
import { Icon } from '@/components/icons';
import { WriteOnly, useInstitutionLeft } from '@/components/institution-left';

interface HolderList {
  items: Holder[];
  total: number;
  limit: number;
  offset: number;
  groupCounts?: GroupCounts;
}

type Dialogs = null | 'groups' | 'issue' | 'move' | 'links';

export function HoldersView() {
  const left = useInstitutionLeft();
  const [filters, setFilters] = useState<HolderFilters>(DEFAULT_FILTERS);
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(0);
  // The Overview links here with ?photo=missing (T-094).
  useEffect(() => {
    if (new URLSearchParams(window.location.search).get('photo') === 'missing') {
      setFilters((f) => ({ ...f, photo: 'missing' }));
    }
  }, []);
  const groupsState = useGroups();
  const { groups } = groupsState;

  const load = useCallback(() => api.get<HolderList>(`/holders${listQuery(filters, page)}`), [filters, page]);
  const { data, error, loading, reload } = useLoad(load);

  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [editing, setEditing] = useState<Holder | 'new' | null>(null);
  const [dialog, setDialog] = useState<Dialogs>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const items = useMemo(() => data?.items ?? [], [data]);
  const pageIds = useMemo(() => items.map((h) => h.id), [items]);
  const total = data?.total ?? 0;
  const tabs = buildTabs(groups, data?.groupCounts);
  const offer = selectAllOffer(selected, pageIds, total);
  const ps = pageSelection(selected, pageIds);
  const selectAllRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (selectAllRef.current) selectAllRef.current.indeterminate = ps === 'some';
  }, [ps]);

  function change(patch: Partial<HolderFilters>) {
    setFilters((f) => ({ ...f, ...patch }));
    setPage(0);
    setSelected(new Set());
  }
  /** POST /holders/export, saved from a blob. Not a link: the export is audit-logged and needs the CSRF header. */
  async function exportCsv() {
    setBusy(true);
    setActionError(null);
    try {
      const { blob, filename } = await downloadExport(api, filters);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (e) {
      setActionError(holderErrorText(e));
    } finally {
      setBusy(false);
    }
  }
  function refreshAll() {
    reload();
    groupsState.reload();
  }

  async function selectAllMatching() {
    setBusy(true);
    setActionError(null);
    try {
      setSelected(new Set(await fetchMatchingIds(api, filters, total)));
    } catch (e) {
      setActionError(e instanceof Error && !('code' in e) ? e.message : holderErrorText(e));
    } finally {
      setBusy(false);
    }
  }

  const chosen = [...selected];

  return (
    <>
      <PageTitle>Holders</PageTitle>
      <div className="mb-4 flex flex-wrap gap-2">
        <WriteOnly>
          <Btn
            kind="primary"
            onClick={() => {
              setEditing('new');
              setNotice(null);
            }}
          >
            <Icon name="holders" size={16} className="mr-1.5" />
            New holder
          </Btn>
          <Btn onClick={() => setDialog('groups')}>Manage groups</Btn>
        </WriteOnly>
        <button type="button" disabled={busy} onClick={() => void exportCsv()} className={`${btnBase} ${btnKind.secondary}`}>
          <Icon name="download" size={16} className="mr-1.5" />
          Export CSV
        </button>
      </div>

      <div role="group" aria-label="Filter by group" className="mb-4 flex flex-wrap gap-2">
        {tabs.map((t) => {
          const on = filters.group === t.value;
          return (
            <button
              key={t.value || 'all'}
              type="button"
              aria-pressed={on}
              onClick={() => change({ group: t.value })}
              className={`inline-flex max-w-full items-center gap-1.5 rounded-full border px-3 py-1.5 text-sm font-semibold ${
                on ? 'border-ink bg-igaro-amber text-igaro-ink' : 'border-line-strong bg-panel text-ink hover:bg-subtle'
              }`}
            >
              {t.colour && <GroupDot colour={t.colour} />}
              <span className="truncate">{t.label}</span>
              <span className={on ? 'font-bold' : 'text-muted'}>({t.count})</span>
            </button>
          );
        })}
      </div>

      <section aria-label="Search and filters" className="mb-4 rounded-lg border border-line bg-panel p-3">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            change({ q: search });
          }}
          className="flex flex-wrap items-end gap-3"
        >
          <div className="min-w-48 flex-1">
            <Field id="hsearch" label="Search name, ID or email" value={search} onChange={setSearch} />
          </div>
          <div className="mb-4 flex gap-2">
            <Btn type="submit">Search</Btn>
          </div>
        </form>
        <div className="flex flex-wrap items-end gap-x-3">
          <div className="min-w-36 flex-1">
            <Select
              id="f-photo"
              label="Photo"
              value={filters.photo}
              onChange={(v) => change({ photo: v as HolderFilters['photo'] })}
              options={[
                { value: '', label: 'Any' },
                { value: 'present', label: 'Has photo' },
                { value: 'missing', label: 'No photo' },
              ]}
            />
          </div>
          <div className="min-w-36 flex-1">
            <Select
              id="f-creds"
              label="Credentials"
              value={filters.credentials}
              onChange={(v) => change({ credentials: v as HolderFilters['credentials'] })}
              options={[
                { value: '', label: 'Any' },
                { value: 'any', label: 'Has credentials' },
                { value: 'none', label: 'None yet' },
                { value: 'problem', label: 'Suspended or revoked' },
              ]}
            />
          </div>
          <div className="min-w-36 flex-1">
            <Select
              id="f-sort"
              label="Sort by"
              value={filters.sort}
              onChange={(v) => change({ sort: v as SortKey })}
              options={(Object.keys(SORT_LABEL) as SortKey[]).map((k) => ({ value: k, label: SORT_LABEL[k] }))}
            />
          </div>
          <div className="min-w-28 flex-1">
            <Select
              id="f-order"
              label="Order"
              value={filters.order}
              onChange={(v) => change({ order: v as HolderFilters['order'] })}
              options={[
                { value: 'asc', label: 'Ascending' },
                { value: 'desc', label: 'Descending' },
              ]}
            />
          </div>
          <label className="mb-4 flex min-h-11 items-center gap-2 text-sm font-medium text-ink">
            <input type="checkbox" checked={filters.archived} onChange={(e) => change({ archived: e.target.checked })} />
            Show archived
          </label>
        </div>
      </section>

      {notice && <Alert kind="success">{notice}</Alert>}
      {actionError && <Alert kind="error">{actionError}</Alert>}
      {groupsState.error && <Alert kind="error">{groupsState.error}</Alert>}

      {editing && (
        <HolderForm
          holder={editing === 'new' ? null : editing}
          groups={groups}
          initialGroupId={filters.group && filters.group !== 'none' ? filters.group : undefined}
          onGroupsChanged={groupsState.reload}
          onCancel={() => setEditing(null)}
          onSaved={(m) => {
            setNotice(m);
            setEditing(null);
            refreshAll();
          }}
        />
      )}

      <Loading error={error} loading={loading} />
      {data && (
        <div className={selected.size > 0 ? 'pb-24' : undefined}>
          <p className="mb-2 text-sm text-muted" aria-live="polite">
            {rangeText(total, items.length, page)}
            {filters.archived ? ' (archived)' : ''}
          </p>
          {offer.show && (
            <div className="mb-2 rounded-md border border-line-strong bg-subtle p-2 text-sm text-ink">
              {offer.tooMany ? (
                <>All {items.length} on this page are selected. {total} holders match, which is more than the 1000 limit for one action. Narrow the filter to act on all of them.</>
              ) : (
                <>
                  All {items.length} on this page are selected.{' '}
                  <button type="button" disabled={busy} onClick={() => void selectAllMatching()} className={linkClass}>
                    Select all {total} matching
                  </button>
                </>
              )}
            </div>
          )}
          <table className={rtTable}>
            <caption className="sr-only">Holders</caption>
            <thead className={rtHead}>
              <tr>
                <th className={`${thCls} w-8`}>
                  <TapCheckbox
                    inputRef={selectAllRef}
                    label="Select all holders on this page"
                    checked={ps === 'all'}
                    disabled={left || items.length === 0}
                    onChange={() => setSelected((s) => togglePage(s, pageIds))}
                  />
                </th>
                <SortTh label="Name" k="name" filters={filters} onSort={(s) => change(s)} />
                <SortTh label="External ID" k="externalId" filters={filters} onSort={(s) => change(s)} />
                <th className={thCls}>Group</th>
                <th className={thCls}>Email</th>
                <th className={thCls}>Photo</th>
                <SortTh label="Credentials" k="credentialCount" filters={filters} onSort={(s) => change(s)} />
              </tr>
            </thead>
            <tbody className={rtBody}>
              {items.map((h) => (
                <tr key={h.id} className={rtRow}>
                  <td className={rtCell}>
                    <TapCheckbox
                      label={`Select ${holderLabel(h)}`}
                      disabled={left || Boolean(h.erasedAt)}
                      checked={selected.has(h.id)}
                      onChange={() => setSelected((s) => toggleOne(s, h.id))}
                    />
                  </td>
                  <td className={`${rtCell} font-semibold`} data-label="">
                    <Link className={linkClass} href={`/dashboard/holders/${encodeURIComponent(h.id)}`}>
                      {holderLabel(h)}
                    </Link>
                    {h.erasedAt ? (
                      <span className="ml-2 rounded border border-line-strong bg-subtle px-1.5 py-0.5 text-xs font-bold text-ink">Erased</span>
                    ) : (
                      h.archivedAt && (
                        <span className="ml-2 rounded border border-line-strong bg-subtle px-1.5 py-0.5 text-xs font-bold text-ink">Archived</span>
                      )
                    )}
                  </td>
                  <td className={rtCell} data-label="ID">
                    {h.externalId ?? ''}
                  </td>
                  <td className={rtCell} data-label="Group">
                    <GroupTag group={h.group} />
                  </td>
                  <td className={`${rtCell} break-all`} data-label="Email">
                    {h.email ?? ''}
                  </td>
                  <td className={rtCell} data-label="Photo">
                    {h.hasPhoto ? 'Yes' : 'No'}
                  </td>
                  <td className={rtCell} data-label="Credentials">
                    {h.credentialCount}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {items.length === 0 && <EmptyState>No holders found.</EmptyState>}
          {total > PAGE_SIZE && (
            <nav aria-label="Pages" className="mt-3 flex flex-wrap items-center gap-2">
              <Btn disabled={page === 0} onClick={() => setPage((p) => Math.max(0, p - 1))}>
                Previous
              </Btn>
              <span className="text-sm text-ink">
                Page {page + 1} of {pageCount(total)}
              </span>
              <Btn disabled={page + 1 >= pageCount(total)} onClick={() => setPage((p) => p + 1)}>
                Next
              </Btn>
            </nav>
          )}
        </div>
      )}

      <BulkBar
        count={left ? 0 : selected.size}
        archivedView={filters.archived}
        onIssue={() => setDialog('issue')}
        onMove={() => setDialog('move')}
        onLinks={() => setDialog('links')}
        onClear={() => setSelected(new Set())}
      />

      {dialog === 'groups' && (
        <ManageGroupsDialog
          groups={groups}
          onClose={() => {
            setDialog(null);
            refreshAll();
          }}
          onChanged={refreshAll}
        />
      )}
      {dialog === 'issue' && (
        <BulkIssueDialog
          holderIds={chosen}
          onClose={() => setDialog(null)}
          onFinished={() => {
            setDialog(null);
            refreshAll();
          }}
        />
      )}
      {dialog === 'links' && (
        <BulkLinksDialog
          holderIds={chosen}
          onClose={() => setDialog(null)}
          onFinished={() => {
            setDialog(null);
            refreshAll();
          }}
        />
      )}
      {dialog === 'move' && (
        <BulkMoveDialog
          holderIds={chosen}
          groups={groups}
          onClose={() => setDialog(null)}
          onMoved={(m) => {
            setDialog(null);
            setNotice(m);
            setSelected(new Set());
            refreshAll();
          }}
        />
      )}
    </>
  );
}

function GroupDot({ colour }: { colour: string }) {
  return <span aria-hidden="true" className={`inline-block h-2.5 w-2.5 shrink-0 rounded-full ${swatchClass(colour)}`} />;
}

function SortTh(props: { label: string; k: SortKey; filters: HolderFilters; onSort: (s: Partial<HolderFilters>) => void }) {
  const s = ariaSort(props.filters, props.k);
  return (
    <th className={thCls} aria-sort={s}>
      <button type="button" onClick={() => props.onSort(nextSort(props.filters, props.k))} className="inline-flex items-center gap-1 font-semibold text-ink hover:underline">
        {props.label}
        <span aria-hidden="true">{s === 'ascending' ? '↑' : s === 'descending' ? '↓' : ''}</span>
      </button>
    </th>
  );
}
