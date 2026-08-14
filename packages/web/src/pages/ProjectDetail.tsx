import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link, useParams } from 'react-router-dom';
import {
  ApiError,
  cancelRun,
  errorMessage,
  getInventory,
  getPlan,
  getProfile,
  getProject,
  getSpecs,
  listRuns,
  reportUrl,
  startRun,
  subscribeToRun,
} from '../api';
import { useResource } from '../useResource';
import { StageBar, type StageView } from '../components/StageBar';
import { LogConsole } from '../components/LogConsole';
import { StatusBadge } from '../components/StatusBadge';
import { DataTable, type Column } from '../components/DataTable';
import type {
  ApiEndpoint,
  LogEvent,
  PageNode,
  ProjectConfig,
  RunRecord,
  RunStatus,
  SiteInventory,
  SiteProfile,
  SpecFile,
  StageName,
  TestCase,
  TestCategory,
  TestPlan,
} from '../types';
import { STAGE_NAMES, TEST_CATEGORIES } from '../types';

const STAGE_LABELS: Record<StageName, string> = {
  crawl: 'Crawl',
  profile: 'Profile',
  plan: 'Plan',
  data: 'Data',
  generate: 'Generate',
  test: 'Test',
};

const TABS = ['console', 'inventory', 'profile', 'plan', 'specs', 'report'] as const;
type Tab = (typeof TABS)[number];

const TAB_LABELS: Record<Tab, string> = {
  console: 'Console',
  inventory: 'Inventory',
  profile: 'Profile',
  plan: 'Plan',
  specs: 'Specs',
  report: 'Report',
};

const MAX_LOG_LINES = 2000;

function isActive(status: RunStatus): boolean {
  return status === 'queued' || status === 'running';
}

/** Newest first. A run that has not started yet is treated as the newest. */
function runOrder(run: RunRecord): number {
  if (!run.startedAt) return Number.POSITIVE_INFINITY;
  const parsed = Date.parse(run.startedAt);
  return Number.isNaN(parsed) ? 0 : parsed;
}

/** 404 from an artefact endpoint means "this stage has not produced output yet". */
async function optional<T>(promise: Promise<T>): Promise<T | null> {
  try {
    return await promise;
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return null;
    throw err;
  }
}

export function ProjectDetail() {
  const params = useParams<{ id: string }>();
  const projectId = params.id ?? '';

  const project = useResource<ProjectConfig>((signal) => getProject(projectId, signal), [projectId]);

  const [runs, setRuns] = useState<RunRecord[] | null>(null);
  const [runsError, setRunsError] = useState<string | null>(null);
  const [activeRunId, setActiveRunId] = useState<string | null>(null);
  const [logs, setLogs] = useState<LogEvent[]>([]);
  const [streamNote, setStreamNote] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>('console');

  /* ------------------------------------------------------------- run list */

  const refreshRuns = useCallback(
    async (signal?: AbortSignal): Promise<void> => {
      if (!projectId) return;
      try {
        const loaded = await listRuns(projectId, signal);
        setRuns(loaded);
        setRunsError(null);
        const running = loaded.find((run) => isActive(run.status));
        setActiveRunId((current) => current ?? running?.id ?? null);
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        setRunsError(errorMessage(err));
      }
    },
    [projectId],
  );

  useEffect(() => {
    const controller = new AbortController();
    setRuns(null);
    setRunsError(null);
    setActiveRunId(null);
    setLogs([]);
    void refreshRuns(controller.signal);
    return () => controller.abort();
  }, [refreshRuns]);

  const upsertRun = useCallback((record: RunRecord): void => {
    setRuns((current) => {
      if (!current) return [record];
      const index = current.findIndex((run) => run.id === record.id);
      if (index === -1) return [record, ...current];
      const next = current.slice();
      next[index] = record;
      return next;
    });
  }, []);

  /* ----------------------------------------------------------- log stream */

  useEffect(() => {
    if (!activeRunId) return;
    setStreamNote(null);

    const unsubscribe = subscribeToRun(activeRunId, {
      onOpen: () => setStreamNote(null),
      onLog: (event) =>
        setLogs((current) => {
          const next = current.length >= MAX_LOG_LINES ? current.slice(-(MAX_LOG_LINES - 1)) : current.slice();
          next.push(event);
          return next;
        }),
      onStatus: (record) => {
        upsertRun(record);
        if (!isActive(record.status)) {
          setActiveRunId(null);
          void refreshRuns();
        }
      },
      onError: (message) => setStreamNote(message),
    });

    return unsubscribe;
  }, [activeRunId, upsertRun, refreshRuns]);

  /* --------------------------------------------------------------- stages */

  const stageViews = useMemo<StageView[]>(() => {
    const list = runs ?? [];
    const latest = new Map<StageName, RunRecord>();
    const passed = new Set<StageName>();

    for (const run of list) {
      if (run.status === 'passed') passed.add(run.stage);
      const current = latest.get(run.stage);
      if (!current || runOrder(run) >= runOrder(current)) latest.set(run.stage, run);
    }

    return STAGE_NAMES.map((stage, index) => {
      const previous = index === 0 ? null : (STAGE_NAMES[index - 1] ?? null);
      const unlocked = previous === null || passed.has(previous);
      return {
        stage,
        label: STAGE_LABELS[stage],
        lastRun: latest.get(stage) ?? null,
        everPassed: passed.has(stage),
        unlocked,
        lockedReason: unlocked
          ? null
          : `Run ${previous ? STAGE_LABELS[previous] : ''} successfully first.`,
      };
    });
  }, [runs]);

  const activeRun = useMemo(
    () => (activeRunId ? (runs ?? []).find((run) => run.id === activeRunId) ?? null : null),
    [activeRunId, runs],
  );

  const handleRun = async (stage: StageName): Promise<void> => {
    setActionError(null);
    try {
      const record = await startRun(projectId, stage);
      setLogs([]);
      upsertRun(record);
      setActiveRunId(record.id);
      setTab('console');
    } catch (err) {
      setActionError(errorMessage(err));
    }
  };

  const handleCancel = async (): Promise<void> => {
    if (!activeRunId) return;
    setActionError(null);
    try {
      await cancelRun(activeRunId);
      await refreshRuns();
    } catch (err) {
      setActionError(errorMessage(err));
    }
  };

  /* ---------------------------------------------------------------- render */

  if (!projectId) {
    return (
      <main className="page">
        <p className="error">No project id in the URL.</p>
      </main>
    );
  }

  if (project.error) {
    return (
      <main className="page">
        <div className="error-box">
          <p className="error">Could not load project: {project.error}</p>
          <button type="button" className="btn" onClick={project.reload}>
            Retry
          </button>
          <Link className="btn btn-ghost" to="/">
            Back to projects
          </Link>
        </div>
      </main>
    );
  }

  if (!project.data) {
    return (
      <main className="page">
        <p className="loading">Loading project…</p>
      </main>
    );
  }

  const config = project.data;

  return (
    <main className="page">
      <div className="page-head">
        <div>
          <Link className="crumb" to="/">
            ← Projects
          </Link>
          <h1>{config.name}</h1>
          <p className="subhead mono">{config.targetUrl}</p>
        </div>
        <div className="project-flags">
          <span className={config.allowWrites ? 'flag flag-on' : 'flag'}>
            writes {config.allowWrites ? 'allowed' : 'blocked'}
          </span>
          <span className={config.healEnabled ? 'flag flag-on' : 'flag'}>
            heal {config.healEnabled ? 'on' : 'off'}
          </span>
          <span className="flag">auth: {config.auth.mode}</span>
          <span className="flag">{config.browsers.join(', ')}</span>
          <span className="flag">
            depth {config.crawl.maxDepth} · {config.crawl.maxPages} pages
          </span>
        </div>
      </div>

      {runsError ? (
        <div className="error-box">
          <p className="error">Could not load run history: {runsError}</p>
          <button type="button" className="btn" onClick={() => void refreshRuns()}>
            Retry
          </button>
        </div>
      ) : null}

      {actionError ? <p className="error">{actionError}</p> : null}

      <section className="panel">
        {runs === null && !runsError ? (
          <p className="loading">Loading pipeline…</p>
        ) : (
          <StageBar stages={stageViews} busy={activeRunId !== null} onRun={(stage) => void handleRun(stage)} />
        )}
        {activeRun ? (
          <p className="running-note">
            {STAGE_LABELS[activeRun.stage]} is {activeRun.status}. Stage buttons are held until it finishes.
          </p>
        ) : null}
      </section>

      <nav className="tabs" role="tablist">
        {TABS.map((name) => (
          <button
            key={name}
            type="button"
            role="tab"
            aria-selected={tab === name}
            className={tab === name ? 'tab tab-active' : 'tab'}
            onClick={() => setTab(name)}
          >
            {TAB_LABELS[name]}
          </button>
        ))}
      </nav>

      <section className="panel tab-panel" role="tabpanel">
        {tab === 'console' ? (
          <LogConsole
            lines={logs}
            running={activeRunId !== null}
            connectionNote={streamNote}
            onCancel={() => void handleCancel()}
            onClear={() => setLogs([])}
          />
        ) : null}
        {tab === 'inventory' ? <InventoryTab projectId={projectId} /> : null}
        {tab === 'profile' ? <ProfileTab projectId={projectId} /> : null}
        {tab === 'plan' ? <PlanTab projectId={projectId} /> : null}
        {tab === 'specs' ? <SpecsTab projectId={projectId} /> : null}
        {tab === 'report' ? <ReportTab projectId={projectId} stages={stageViews} /> : null}
      </section>

      <section className="panel">
        <h2>Run history</h2>
        {runs === null ? (
          <p className="loading">Loading…</p>
        ) : (
          <DataTable
            columns={RUN_COLUMNS}
            rows={[...runs].sort((a, b) => runOrder(b) - runOrder(a))}
            rowKey={(run) => run.id}
            empty="No runs yet. Start with Crawl."
          />
        )}
      </section>
    </main>
  );
}

/* ---------------------------------------------------------------- run table */

function formatTimestamp(iso: string | null): string {
  if (!iso) return '—';
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return iso;
  return new Date(parsed).toLocaleString();
}

function duration(run: RunRecord): string {
  if (!run.startedAt || !run.finishedAt) return '—';
  const start = Date.parse(run.startedAt);
  const end = Date.parse(run.finishedAt);
  if (Number.isNaN(start) || Number.isNaN(end)) return '—';
  const seconds = Math.max(0, Math.round((end - start) / 1000));
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

const RUN_COLUMNS: ReadonlyArray<Column<RunRecord>> = [
  { key: 'stage', header: 'Stage', render: (run) => STAGE_LABELS[run.stage] },
  { key: 'status', header: 'Status', render: (run) => <StatusBadge status={run.status} /> },
  { key: 'started', header: 'Started', className: 'nowrap', render: (run) => formatTimestamp(run.startedAt) },
  { key: 'duration', header: 'Duration', className: 'nowrap', render: (run) => duration(run) },
  {
    key: 'exit',
    header: 'Exit',
    render: (run) => (run.exitCode === null ? '—' : String(run.exitCode)),
  },
  { key: 'summary', header: 'Summary', render: (run) => run.summary ?? '—' },
];

/* -------------------------------------------------------------- tab helpers */

function TabState({
  loading,
  error,
  onRetry,
  emptyHint,
  isEmpty,
  children,
}: {
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  emptyHint: string;
  isEmpty: boolean;
  children: ReactNode;
}) {
  if (loading) return <p className="loading">Loading…</p>;
  if (error) {
    return (
      <div className="error-box">
        <p className="error">{error}</p>
        <button type="button" className="btn" onClick={onRetry}>
          Retry
        </button>
      </div>
    );
  }
  if (isEmpty) return <p className="empty">{emptyHint}</p>;
  return <>{children}</>;
}

/* ------------------------------------------------------------ inventory tab */

const PAGE_COLUMNS: ReadonlyArray<Column<PageNode>> = [
  { key: 'route', header: 'Route pattern', className: 'mono', render: (page) => page.routePattern },
  { key: 'title', header: 'Title', render: (page) => page.title || <span className="muted">untitled</span> },
  {
    key: 'status',
    header: 'Status',
    render: (page) => (
      <span className={page.statusCode >= 400 ? 'num bad' : 'num'}>{page.statusCode}</span>
    ),
  },
  { key: 'depth', header: 'Depth', render: (page) => <span className="num">{page.depth}</span> },
  { key: 'forms', header: 'Forms', render: (page) => <span className="num">{page.forms.length}</span> },
  {
    key: 'errors',
    header: 'Console errors',
    render: (page) =>
      page.consoleErrors.length > 0 ? (
        <span className="num bad" title={page.consoleErrors.join('\n')}>
          {page.consoleErrors.length}
        </span>
      ) : (
        <span className="num muted">0</span>
      ),
  },
];

const ENDPOINT_COLUMNS: ReadonlyArray<Column<ApiEndpoint>> = [
  { key: 'method', header: 'Method', render: (endpoint) => <span className="method">{endpoint.method}</span> },
  { key: 'url', header: 'URL pattern', className: 'mono', render: (endpoint) => endpoint.urlPattern },
  {
    key: 'status',
    header: 'Response',
    render: (endpoint) => (endpoint.responseStatus === null ? '—' : String(endpoint.responseStatus)),
  },
  { key: 'source', header: 'Source', render: (endpoint) => endpoint.source },
  { key: 'auth', header: 'Auth', render: (endpoint) => (endpoint.requiresAuth ? 'required' : '—') },
  {
    key: 'mutating',
    header: '',
    render: (endpoint) => (endpoint.mutating ? <span className="badge badge-mutating">mutating</span> : null),
  },
];

function InventoryTab({ projectId }: { projectId: string }) {
  const inventory = useResource<SiteInventory | null>(
    (signal) => optional(getInventory(projectId, signal)),
    [projectId],
  );

  return (
    <TabState
      loading={inventory.loading}
      error={inventory.error}
      onRetry={inventory.reload}
      isEmpty={inventory.data === null}
      emptyHint="No inventory yet. Run the Crawl stage to discover pages and endpoints."
    >
      {inventory.data ? (
        <div className="stack">
          <div className="stat-row">
            <Stat label="Pages" value={String(inventory.data.pages.length)} />
            <Stat label="Endpoints" value={String(inventory.data.endpoints.length)} />
            <Stat label="Visited" value={String(inventory.data.stats.pagesVisited)} />
            <Stat label="Skipped" value={String(inventory.data.stats.pagesSkipped)} />
            <Stat label="Duration" value={`${Math.round(inventory.data.stats.durationMs / 1000)}s`} />
            <Stat label="Crawled" value={formatTimestamp(inventory.data.crawledAt)} />
          </div>

          {inventory.data.techSignals.length > 0 ? (
            <p className="chips">
              {inventory.data.techSignals.map((signal) => (
                <span key={signal} className="chip">
                  {signal}
                </span>
              ))}
            </p>
          ) : null}

          <h3>Pages</h3>
          <DataTable
            columns={PAGE_COLUMNS}
            rows={inventory.data.pages}
            rowKey={(page, index) => `${page.url}-${index}`}
            empty="The crawl found no pages."
          />

          <h3>API endpoints</h3>
          <DataTable
            columns={ENDPOINT_COLUMNS}
            rows={inventory.data.endpoints}
            rowKey={(endpoint, index) => `${endpoint.method}-${endpoint.urlPattern}-${index}`}
            empty="No API traffic was captured during the crawl."
          />
        </div>
      ) : null}
    </TabState>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="stat">
      <span className="stat-label">{label}</span>
      <span className="stat-value">{value}</span>
    </div>
  );
}

/* -------------------------------------------------------------- profile tab */

function ProfileTab({ projectId }: { projectId: string }) {
  const profile = useResource<SiteProfile | null>(
    (signal) => optional(getProfile(projectId, signal)),
    [projectId],
  );

  return (
    <TabState
      loading={profile.loading}
      error={profile.error}
      onRetry={profile.reload}
      isEmpty={profile.data === null}
      emptyHint="No profile yet. Run the Profile stage after a successful crawl."
    >
      {profile.data ? (
        <div className="stack">
          <div className="stat-row">
            <Stat label="Site type" value={profile.data.siteType} />
            <Stat label="Domain" value={profile.data.domain} />
            <Stat label="Auth model" value={profile.data.authModel} />
          </div>

          <p className="prose">{profile.data.summary}</p>

          {profile.data.detectedStack.length > 0 ? (
            <p className="chips">
              {profile.data.detectedStack.map((item) => (
                <span key={item} className="chip">
                  {item}
                </span>
              ))}
            </p>
          ) : null}

          <h3>Primary user journeys</h3>
          {profile.data.primaryUserJourneys.length === 0 ? (
            <p className="empty">No journeys were identified.</p>
          ) : (
            <ul className="cards">
              {profile.data.primaryUserJourneys.map((journey) => (
                <li key={journey.name} className="card">
                  <div className="card-head">
                    <strong>{journey.name}</strong>
                    <span className={`badge badge-prio-${journey.importance}`}>{journey.importance}</span>
                  </div>
                  <p className="prose">{journey.description}</p>
                  <p className="mono path">
                    {journey.pages.length > 0 ? journey.pages.join('  →  ') : 'no pages listed'}
                  </p>
                </li>
              ))}
            </ul>
          )}

          <h3>Critical pages</h3>
          <DataTable
            columns={[
              {
                key: 'route',
                header: 'Route pattern',
                className: 'mono',
                render: (row: { routePattern: string; reason: string }) => row.routePattern,
              },
              {
                key: 'reason',
                header: 'Why',
                render: (row: { routePattern: string; reason: string }) => row.reason,
              },
            ]}
            rows={profile.data.criticalPages}
            rowKey={(row, index) => `${row.routePattern}-${index}`}
            empty="No pages were flagged as critical."
          />

          <h3>Risk areas</h3>
          {profile.data.riskAreas.length === 0 ? (
            <p className="empty">No risk areas were flagged.</p>
          ) : (
            <ul className="bullets">
              {profile.data.riskAreas.map((risk, index) => (
                <li key={`${risk}-${index}`}>{risk}</li>
              ))}
            </ul>
          )}
        </div>
      ) : null}
    </TabState>
  );
}

/* ----------------------------------------------------------------- plan tab */

function groupByCategory(cases: readonly TestCase[]): Array<[TestCategory, TestCase[]]> {
  const groups = new Map<TestCategory, TestCase[]>();
  for (const testCase of cases) {
    const existing = groups.get(testCase.category);
    if (existing) existing.push(testCase);
    else groups.set(testCase.category, [testCase]);
  }
  const ordered: Array<[TestCategory, TestCase[]]> = [];
  for (const category of TEST_CATEGORIES) {
    const list = groups.get(category);
    if (list && list.length > 0) ordered.push([category, list]);
  }
  return ordered;
}

function PlanTab({ projectId }: { projectId: string }) {
  const plan = useResource<TestPlan | null>((signal) => optional(getPlan(projectId, signal)), [projectId]);
  const grouped = useMemo(() => groupByCategory(plan.data?.cases ?? []), [plan.data]);

  return (
    <TabState
      loading={plan.loading}
      error={plan.error}
      onRetry={plan.reload}
      isEmpty={plan.data === null}
      emptyHint="No test plan yet. Run the Plan stage after profiling the site."
    >
      {plan.data ? (
        <div className="stack">
          <div className="stat-row">
            <Stat label="Cases" value={String(plan.data.cases.length)} />
            <Stat label="Model" value={plan.data.model} />
            <Stat label="Generated" value={formatTimestamp(plan.data.generatedAt)} />
          </div>

          {grouped.length === 0 ? <p className="empty">The plan contains no cases.</p> : null}

          {grouped.map(([category, cases]) => (
            <section key={category} className="stack">
              <h3>
                {category} <span className="muted">({cases.length})</span>
              </h3>
              <ul className="cards">
                {cases.map((testCase) => (
                  <li key={testCase.id} className="card">
                    <div className="card-head">
                      <strong>{testCase.title}</strong>
                      <span className={`badge badge-prio-${testCase.priority}`}>{testCase.priority}</span>
                      {testCase.mutating ? <span className="badge badge-mutating">mutating</span> : null}
                      <span className="mono muted">{testCase.targetPage}</span>
                    </div>
                    <div className="card-cols">
                      <div>
                        <h4>Steps</h4>
                        <ol className="steps">
                          {testCase.steps.map((step, index) => (
                            <li key={`${testCase.id}-step-${index}`}>{step}</li>
                          ))}
                        </ol>
                      </div>
                      <div>
                        <h4>Assertions</h4>
                        <ul className="bullets">
                          {testCase.assertions.map((assertion, index) => (
                            <li key={`${testCase.id}-assert-${index}`}>{assertion}</li>
                          ))}
                        </ul>
                      </div>
                    </div>
                    {testCase.dataRefs.length > 0 ? (
                      <p className="chips">
                        {testCase.dataRefs.map((ref) => (
                          <span key={ref} className="chip mono">
                            {ref}
                          </span>
                        ))}
                      </p>
                    ) : null}
                    <p className="rationale">{testCase.rationale}</p>
                  </li>
                ))}
              </ul>
            </section>
          ))}

          {plan.data.outOfScope.length > 0 ? (
            <section className="stack">
              <h3>Out of scope</h3>
              <DataTable
                columns={[
                  {
                    key: 'item',
                    header: 'Item',
                    render: (row: { item: string; reason: string }) => row.item,
                  },
                  {
                    key: 'reason',
                    header: 'Reason',
                    render: (row: { item: string; reason: string }) => row.reason,
                  },
                ]}
                rows={plan.data.outOfScope}
                rowKey={(row, index) => `${row.item}-${index}`}
                empty="—"
              />
            </section>
          ) : null}
        </div>
      ) : null}
    </TabState>
  );
}

/* ---------------------------------------------------------------- specs tab */

function SpecsTab({ projectId }: { projectId: string }) {
  const specs = useResource<SpecFile[] | null>(
    (signal) => optional(getSpecs(projectId, signal)),
    [projectId],
  );
  const [selectedPath, setSelectedPath] = useState<string | null>(null);

  const files = specs.data ?? [];
  const selected = files.find((file) => file.path === selectedPath) ?? files[0] ?? null;

  return (
    <TabState
      loading={specs.loading}
      error={specs.error}
      onRetry={specs.reload}
      isEmpty={specs.data === null || files.length === 0}
      emptyHint="No specs yet. Run the Generate stage to write Playwright tests."
    >
      <div className="stack">
        <p className="note">
          Specs are read-only here. Edit them in your IDE at{' '}
          <code className="mono">./data/projects/{projectId}/tests/</code> — the Generate stage rewrites
          this directory, so commit or move anything you want to keep.{' '}
          <code className="mono">features/*.feature</code> is a Given/When/Then reading of{' '}
          <code className="mono">plan.json</code>, rewritten every Plan run — read it there to see what
          the LLM planned before any Playwright code exists.
        </p>
        <div className="specs">
          <ul className="file-list">
            {files.map((file) => (
              <li key={file.path}>
                <button
                  type="button"
                  className={selected && selected.path === file.path ? 'file file-active' : 'file'}
                  onClick={() => setSelectedPath(file.path)}
                >
                  <span className="mono">{file.path}</span>
                  {file.bytes !== null ? <span className="muted">{file.bytes} B</span> : null}
                </button>
              </li>
            ))}
          </ul>
          <div className="code-pane">
            {selected ? (
              selected.content.length > 0 ? (
                <pre className="code">
                  <code>{selected.content}</code>
                </pre>
              ) : (
                <p className="empty">This file is empty.</p>
              )
            ) : (
              <p className="empty">Select a file.</p>
            )}
          </div>
        </div>
      </div>
    </TabState>
  );
}

/* --------------------------------------------------------------- report tab */

function ReportTab({ projectId, stages }: { projectId: string; stages: readonly StageView[] }) {
  const testStage = stages.find((stage) => stage.stage === 'test') ?? null;
  const hasReport = testStage !== null && testStage.lastRun !== null;

  return (
    <div className="stack">
      <h3>Playwright HTML report</h3>
      {hasReport ? (
        <p className="prose">
          The report from the most recent Test run opens in a new tab.
          {testStage?.lastRun?.status === 'failed'
            ? ' The last run failed — the report lists the failing tests with traces.'
            : ''}
        </p>
      ) : (
        <p className="empty">
          No report yet. Run the Test stage — Playwright writes its HTML report at the end of the run.
        </p>
      )}
      <p>
        <a
          className={hasReport ? 'btn btn-primary' : 'btn btn-primary disabled'}
          href={reportUrl(projectId)}
          target="_blank"
          rel="noreferrer"
          aria-disabled={!hasReport}
          onClick={(event) => {
            if (!hasReport) event.preventDefault();
          }}
        >
          Open report ↗
        </a>
      </p>
    </div>
  );
}
