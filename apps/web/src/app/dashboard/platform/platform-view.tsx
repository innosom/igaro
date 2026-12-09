'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api, describeError } from '@/lib/api';
import { buildQuery } from '@/lib/dashboard';
import {
  validateInstitutionDraft,
  type PlatformAlert,
  type PlatformInstitution,
  type PlatformStats,
} from '@/lib/platform';
import { Btn, Card, EmptyState, PageTitle, Select, useLoad } from '@/components/dash';
import { Alert, Field } from '@/components/ui';
import { InstitutionCards, InstitutionTable } from './institution-cards';
import { AlertsList, AlertsStrip, PlatformStatTiles } from './platform-parts';

interface Page {
  items: PlatformInstitution[];
  nextCursor: string | null;
}

const STATUS_OPTIONS = [
  { value: '', label: 'All statuses' },
  { value: 'ACTIVE', label: 'Active' },
  { value: 'SUSPENDED', label: 'Suspended' },
];

export function PlatformView() {
  const [items, setItems] = useState<PlatformInstitution[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // search (debounced) and status filter
  const [search, setSearch] = useState('');
  const [q, setQ] = useState('');
  const [status, setStatus] = useState('');
  useEffect(() => {
    const t = setTimeout(() => setQ(search.trim()), 300);
    return () => clearTimeout(t);
  }, [search]);

  const statsLoad = useCallback(() => api.get<PlatformStats>('/platform/stats'), []);
  const stats = useLoad(statsLoad);
  const alertsLoad = useCallback(() => api.get<{ items: PlatformAlert[] }>('/platform/alerts?limit=50'), []);
  const alerts = useLoad(alertsLoad);
  const [alertsOpen, setAlertsOpen] = useState(false);

  const loadPage = useCallback(
    async (cursor: string | null) => {
      setLoading(true);
      setError(null);
      try {
        const p = await api.get<Page>(`/institutions${buildQuery({ limit: 50, cursor, q, status })}`);
        setItems((prev) => (cursor ? [...prev, ...p.items] : p.items));
        setNextCursor(p.nextCursor);
      } catch (e) {
        setError(describeError(e));
      } finally {
        setLoading(false);
      }
    },
    [q, status],
  );

  useEffect(() => {
    void loadPage(null);
  }, [loadPage]);

  // create form
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [adminEmail, setAdminEmail] = useState('');
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function create(e: FormEvent) {
    e.preventDefault();
    const draft = { name: name.trim(), slug: slug.trim(), adminEmail: adminEmail.trim() };
    const errs = validateInstitutionDraft(draft);
    setFieldErrors(errs);
    if (Object.keys(errs).length) return;
    setBusy(true);
    setFormError(null);
    try {
      const res = await api.post<{ institution: PlatformInstitution; inviteQueued: boolean }>('/institutions', draft);
      setNotice(
        res.inviteQueued
          ? `Institution ${res.institution.name} created. An invite was sent to its admin.`
          : `Institution ${res.institution.name} created, but the invite email is not queued yet.`,
      );
      setCreating(false);
      setName('');
      setSlug('');
      setAdminEmail('');
      void loadPage(null);
      stats.reload();
    } catch (err) {
      setFormError(describeError(err));
    } finally {
      setBusy(false);
    }
  }

  const filtered = q !== '' || status !== '';

  return (
    <>
      <PageTitle>Institutions</PageTitle>
      {stats.data ? <PlatformStatTiles stats={stats.data} /> : stats.error ? <Alert kind="error">{stats.error}</Alert> : null}
      {alerts.data && <AlertsStrip alerts={alerts.data.items} open={alertsOpen} onToggle={() => setAlertsOpen((o) => !o)} />}
      {alerts.data && alertsOpen && alerts.data.items.length > 0 && <AlertsList alerts={alerts.data.items} />}

      <div className="mb-4">
        <Btn
          kind="primary"
          onClick={() => {
            setCreating(true);
            setNotice(null);
            setFormError(null);
            setFieldErrors({});
          }}
        >
          New institution
        </Btn>
      </div>
      {notice && <Alert kind="success">{notice}</Alert>}
      {error && <Alert kind="error">{error}</Alert>}

      {creating && (
        <Card title="New institution">
          <form onSubmit={create} noValidate>
            {formError && <Alert kind="error">{formError}</Alert>}
            <Field id="inst-name" label="Name" value={name} onChange={setName} error={fieldErrors.name} />
            <Field
              id="inst-slug"
              label="Slug"
              value={slug}
              onChange={(v) => setSlug(v.toLowerCase())}
              error={fieldErrors.slug}
              hint="3-40 characters: lower-case letters, digits and hyphens, not starting or ending with a hyphen. Used in the public keys URL."
            />
            <Field
              id="inst-admin"
              label="First admin email"
              type="email"
              autoComplete="off"
              value={adminEmail}
              onChange={setAdminEmail}
              error={fieldErrors.adminEmail}
              hint="An invite to set a password is sent to this address."
            />
            <div className="flex gap-2">
              <Btn type="submit" kind="primary" disabled={busy}>
                Create and invite
              </Btn>
              <Btn onClick={() => setCreating(false)}>Cancel</Btn>
            </div>
          </form>
        </Card>
      )}

      <div className="mb-4 grid gap-x-3 sm:grid-cols-[2fr_1fr]">
        <Field id="inst-search" label="Search institutions" type="search" autoComplete="off" value={search} onChange={setSearch} hint="Name or slug." />
        <Select id="inst-status" label="Status" value={status} onChange={setStatus} options={STATUS_OPTIONS} />
      </div>

      <InstitutionCards items={items} />
      <InstitutionTable items={items} />
      {loading && <p className="mt-3 text-sm">Loading...</p>}
      {!loading && items.length === 0 && !error && (
        <EmptyState>{filtered ? 'No institutions match your search.' : 'No institutions yet.'}</EmptyState>
      )}
      {nextCursor && !loading && (
        <div className="mt-3">
          <Btn onClick={() => void loadPage(nextCursor)}>Load more</Btn>
        </div>
      )}
    </>
  );
}
