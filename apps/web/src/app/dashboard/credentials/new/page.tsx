import { Suspense } from 'react';
import { IssueForm } from './issue-form';

export default function IssuePage() {
  return (
    <Suspense fallback={<p className="text-sm">Loading...</p>}>
      <IssueForm />
    </Suspense>
  );
}
