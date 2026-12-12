'use client';

import { canSuspend, validateInstitutionName } from '@/lib/platform';
import { ConfirmDialog } from '@/components/studio/modal';
import { Field } from '@/components/ui';
import { REASON_HINT } from '@/lib/erasure';

/** Suspend: says what happens, needs a reason (saved in the audit log) and the typed slug. The button stays disabled until both are valid. */
export function SuspendDialog(props: {
  open: boolean;
  name: string;
  slug: string;
  reason: string;
  typed: string;
  reasonError?: string;
  busy?: boolean;
  onReason: (v: string) => void;
  onTyped: (v: string) => void;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const ok = canSuspend(props.slug, props.typed, props.reason);
  return (
    <ConfirmDialog
      open={props.open}
      title={`Suspend ${props.name}?`}
      confirmLabel="Suspend institution"
      danger
      busy={props.busy || !ok}
      onConfirm={() => ok && props.onConfirm()}
      onCancel={props.onCancel}
    >
      <p className="mb-3 text-sm">
        Its admins will not be able to sign in, and every scan of its credentials will show &ldquo;valid, with warning&rdquo;. You can reactivate it
        at any time.
      </p>
      <Field id="suspend-reason" label="Reason (saved in the audit log)" value={props.reason} onChange={props.onReason} error={props.reasonError} hint={REASON_HINT} />
      <Field
        id="suspend-slug"
        label={`Type ${props.slug} to confirm`}
        value={props.typed}
        onChange={props.onTyped}
        autoComplete="off"
      />
    </ConfirmDialog>
  );
}

/** Rename: shows the old name, takes the new one (1-120 chars, trimmed) and says cards are redrawn. Confirm stays disabled until valid. */
export function RenameDialog(props: {
  open: boolean;
  oldName: string;
  value: string;
  busy?: boolean;
  onValue: (v: string) => void;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const problem = validateInstitutionName(props.value, props.oldName);
  const showError = props.value.length > 0 ? problem : undefined;
  return (
    <ConfirmDialog
      open={props.open}
      title="Rename institution"
      confirmLabel="Rename"
      busy={props.busy || !!problem}
      onConfirm={() => !problem && props.onConfirm()}
      onCancel={props.onCancel}
    >
      <p className="mb-1 text-sm text-muted">Current name</p>
      <p className="mb-3 break-words text-sm font-semibold text-ink" data-testid="rename-old">{props.oldName}</p>
      <Field id="rename-name" label="New name" value={props.value} onChange={props.onValue} error={showError} hint="1 to 120 characters." autoComplete="off" />
      <p className="text-sm">
        The slug and the verification links stay the same. Every active credential&apos;s card is redrawn with the new name, which can take a few
        minutes. Signed credentials are not changed and still verify.
      </p>
    </ConfirmDialog>
  );
}

export function ReactivateDialog(props: { open: boolean; name: string; busy?: boolean; onConfirm: () => void; onCancel: () => void }) {
  return (
    <ConfirmDialog open={props.open} title={`Reactivate ${props.name}?`} confirmLabel="Reactivate" busy={props.busy} onConfirm={props.onConfirm} onCancel={props.onCancel}>
      <p className="text-sm">Its admins can sign in again and scans return to the normal result.</p>
    </ConfirmDialog>
  );
}
