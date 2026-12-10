// Credential row actions (pure). There is deliberately no delete action: credentials are never deleted.

export type RowActionId = 'view' | 'download' | 'suspend' | 'reinstate' | 'reissue' | 'revoke' | 'more';

export interface RowAction {
  id: RowActionId;
  label: string;
  /** Only Revoke is coloured (red). */
  danger?: boolean;
}

const LABEL: Record<RowActionId, string> = {
  view: 'View',
  download: 'Download card',
  suspend: 'Suspend',
  reinstate: 'Reinstate',
  reissue: 'Reissue',
  revoke: 'Revoke',
  more: 'More actions',
};

/** Actions offered for a stored status. The server enforces the lifecycle; this only hides what cannot work. */
export function rowActionsFor(status: string, erased = false): RowAction[] {
  const ids: RowActionId[] = ['view'];
  // An erased credential is frozen (ADR 0069): the API answers 409 to every lifecycle action, so only View is offered.
  if (erased) return [{ id: 'view', label: LABEL.view }];
  if (status === 'ACTIVE') ids.push('download', 'suspend', 'reissue', 'revoke');
  else if (status === 'SUSPENDED') ids.push('reinstate');
  else if (status === 'REVOKED') ids.push('reissue');
  ids.push('more');
  return ids.map((id) => ({ id, label: LABEL[id], ...(id === 'revoke' ? { danger: true } : {}) }));
}
