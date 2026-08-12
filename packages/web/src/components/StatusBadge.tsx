import type { RunStatus } from '../types';

const LABELS: Record<RunStatus, string> = {
  queued: 'Queued',
  running: 'Running',
  passed: 'Passed',
  failed: 'Failed',
  cancelled: 'Cancelled',
  error: 'Error',
};

export function StatusBadge({
  status,
  title,
}: {
  status: RunStatus | null | undefined;
  title?: string;
}) {
  if (!status) {
    return (
      <span className="badge badge-none" title={title ?? 'Never run'}>
        Never run
      </span>
    );
  }
  return (
    <span className={`badge badge-${status}`} title={title ?? LABELS[status]}>
      {LABELS[status]}
    </span>
  );
}
