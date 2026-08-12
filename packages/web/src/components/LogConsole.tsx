import { useEffect, useRef } from 'react';
import type { LogEvent } from '../types';

function formatTime(ts: string): string {
  const parsed = Date.parse(ts);
  if (Number.isNaN(parsed)) return '--:--:--';
  const date = new Date(parsed);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/**
 * Dumb log viewer. Auto-scrolls only while the user is already pinned to the
 * bottom, so scrolling up to read something does not get yanked away.
 */
export function LogConsole({
  lines,
  running,
  connectionNote,
  onCancel,
  onClear,
}: {
  lines: readonly LogEvent[];
  running: boolean;
  connectionNote?: string | null;
  onCancel?: () => void;
  onClear?: () => void;
}) {
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const pinnedRef = useRef(true);

  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller || !pinnedRef.current) return;
    scroller.scrollTop = scroller.scrollHeight;
  }, [lines]);

  const handleScroll = (): void => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    const distanceFromBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
    pinnedRef.current = distanceFromBottom < 40;
  };

  return (
    <div className="console">
      <div className="console-bar">
        <span className={running ? 'console-state running' : 'console-state idle'}>
          {running ? '● streaming' : '○ idle'}
        </span>
        {connectionNote ? <span className="console-note">{connectionNote}</span> : null}
        <span className="console-count">{lines.length} lines</span>
        <span className="spacer" />
        {onClear ? (
          <button type="button" className="btn btn-ghost" onClick={onClear} disabled={lines.length === 0}>
            Clear
          </button>
        ) : null}
        {onCancel ? (
          <button type="button" className="btn btn-danger" onClick={onCancel} disabled={!running}>
            Cancel run
          </button>
        ) : null}
      </div>
      <div className="console-body" ref={scrollerRef} onScroll={handleScroll} role="log" aria-live="polite">
        {lines.length === 0 ? (
          <p className="empty">
            No output yet. Start a stage above — logs stream here in real time.
          </p>
        ) : (
          lines.map((line, index) => (
            <div key={`${line.ts}-${index}`} className={`log-line log-${line.level}`}>
              <span className="log-ts">{formatTime(line.ts)}</span>
              <span className="log-level">{line.level.toUpperCase().padEnd(5, ' ')}</span>
              <span className="log-msg">{line.message}</span>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
