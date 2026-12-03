'use client';

import { useCallback } from 'react';
import { api } from '@/lib/api';
import type { HolderGroup } from '@/lib/dash-types';
import { useLoad } from '@/components/dash';

interface GroupList {
  items: HolderGroup[];
  noGroupCount: number;
}

/** Loads the institution's holder groups (ordered by the API). */
export function useGroups() {
  const load = useCallback(() => api.get<GroupList>('/holder-groups'), []);
  const r = useLoad(load);
  return { groups: r.data?.items ?? [], noGroupCount: r.data?.noGroupCount ?? 0, error: r.error, loading: r.loading, reload: r.reload };
}
