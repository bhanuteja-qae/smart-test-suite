import type { RunRecord, StageName } from '../types';
import { StatusBadge } from './StatusBadge';

export interface StageView {
  stage: StageName;
  label: string;
  /** Most recent run for this stage, if any. */
  lastRun: RunRecord | null;
  /** Whether this stage has ever finished with status "passed". */
  everPassed: boolean;
  /** False when the predecessor stage has never passed. */
  unlocked: boolean;
  /** Why the stage is locked, shown as a tooltip. */
  lockedReason: string | null;
}

function relative(iso: string | null): string {
  if (!iso) return '';
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return '';
  const seconds = Math.round((Date.now() - parsed) / 1000);
  if (seconds < 60) return `${Math.max(seconds, 0)}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86_400)}d ago`;
}

/** Horizontal Crawl → Profile → Plan → Data → Generate → Test pipeline. */
export function StageBar({
  stages,
  busy,
  onRun,
}: {
  stages: readonly StageView[];
  /** A run is in flight; every Run button is held down. */
  busy: boolean;
  onRun: (stage: StageName) => void;
}) {
  return (
    <ol className="stage-bar">
      {stages.map((view, index) => {
        const disabled = busy || !view.unlocked;
        const title = !view.unlocked && view.lockedReason ? view.lockedReason : undefined;
        const active = view.lastRun?.status === 'running' || view.lastRun?.status === 'queued';
        return (
          <li
            key={view.stage}
            className={[
              'stage',
              view.unlocked ? 'stage-unlocked' : 'stage-locked',
              active ? 'stage-active' : '',
            ]
              .filter(Boolean)
              .join(' ')}
            title={title}
          >
            <div className="stage-head">
              <span className="stage-index">{index + 1}</span>
              <span className="stage-label">{view.label}</span>
            </div>
            <StatusBadge status={view.lastRun?.status ?? null} />
            <div className="stage-meta">
              {view.lastRun ? relative(view.lastRun.finishedAt ?? view.lastRun.startedAt) : 'no runs'}
            </div>
            {view.lastRun?.summary ? (
              <div className="stage-summary" title={view.lastRun.summary}>
                {view.lastRun.summary}
              </div>
            ) : null}
            <button
              type="button"
              className="btn btn-run"
              disabled={disabled}
              onClick={() => onRun(view.stage)}
            >
              {view.everPassed ? 'Re-run' : 'Run'}
            </button>
          </li>
        );
      })}
    </ol>
  );
}
