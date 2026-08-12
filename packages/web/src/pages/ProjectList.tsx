import { useCallback, useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { createProject, deleteProject, errorMessage, listProjects } from '../api';
import { useResource } from '../useResource';
import { DataTable, type Column } from '../components/DataTable';
import { StatusBadge } from '../components/StatusBadge';
import type { AuthConfig, AuthMode, BrowserName, NewProjectInput, ProjectSummary } from '../types';

const ALL_BROWSERS: readonly BrowserName[] = ['chromium', 'firefox', 'webkit'];

const AUTH_MODES: ReadonlyArray<{ value: AuthMode; label: string; hint: string }> = [
  { value: 'none', label: 'None', hint: 'Public site — the crawler signs in to nothing.' },
  {
    value: 'storageState',
    label: 'Storage state',
    hint: 'Log in once in a headed browser and point at the saved session file. Required for MFA sites.',
  },
  {
    value: 'scripted',
    label: 'Scripted login',
    hint: 'Fills a login form each run. Credentials are read from env vars, never stored.',
  },
];

function formatDate(iso: string): string {
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return iso;
  return new Date(parsed).toLocaleString();
}

interface FormState {
  name: string;
  targetUrl: string;
  maxDepth: string;
  maxPages: string;
  allowWrites: boolean;
  healEnabled: boolean;
  browsers: BrowserName[];
  authMode: AuthMode;
  storageStatePath: string;
  loginUrl: string;
  usernameSelector: string;
  passwordSelector: string;
  submitSelector: string;
  successSelector: string;
  usernameEnv: string;
  passwordEnv: string;
}

const INITIAL_FORM: FormState = {
  name: '',
  targetUrl: '',
  maxDepth: '3',
  maxPages: '100',
  allowWrites: false,
  healEnabled: false,
  browsers: ['chromium'],
  authMode: 'none',
  storageStatePath: 'storageState.json',
  loginUrl: '',
  usernameSelector: '',
  passwordSelector: '',
  submitSelector: '',
  successSelector: '',
  usernameEnv: 'TARGET_USERNAME',
  passwordEnv: 'TARGET_PASSWORD',
};

function isValidUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

function buildInput(form: FormState): { input: NewProjectInput } | { error: string } {
  const name = form.name.trim();
  const targetUrl = form.targetUrl.trim();

  if (name.length === 0) return { error: 'Name is required.' };
  if (!isValidUrl(targetUrl)) return { error: 'Target URL must be an absolute http(s) URL.' };

  const maxDepth = Number.parseInt(form.maxDepth, 10);
  if (!Number.isInteger(maxDepth) || maxDepth < 0) return { error: 'Crawl depth must be 0 or more.' };

  const maxPages = Number.parseInt(form.maxPages, 10);
  if (!Number.isInteger(maxPages) || maxPages < 1) return { error: 'Max pages must be at least 1.' };

  if (form.browsers.length === 0) return { error: 'Pick at least one browser.' };

  let auth: AuthConfig;
  if (form.authMode === 'none') {
    auth = { mode: 'none' };
  } else if (form.authMode === 'storageState') {
    const path = form.storageStatePath.trim();
    if (path.length === 0) return { error: 'Storage state path is required.' };
    auth = { mode: 'storageState', path };
  } else {
    const loginUrl = form.loginUrl.trim();
    if (!isValidUrl(loginUrl)) return { error: 'Login URL must be an absolute http(s) URL.' };
    const required: Array<[string, string]> = [
      ['Username selector', form.usernameSelector],
      ['Password selector', form.passwordSelector],
      ['Submit selector', form.submitSelector],
      ['Success selector', form.successSelector],
    ];
    for (const [label, value] of required) {
      if (value.trim().length === 0) return { error: `${label} is required for scripted login.` };
    }
    auth = {
      mode: 'scripted',
      loginUrl,
      usernameSelector: form.usernameSelector.trim(),
      passwordSelector: form.passwordSelector.trim(),
      submitSelector: form.submitSelector.trim(),
      successSelector: form.successSelector.trim(),
      usernameEnv: form.usernameEnv.trim() || 'TARGET_USERNAME',
      passwordEnv: form.passwordEnv.trim() || 'TARGET_PASSWORD',
    };
  }

  return {
    input: {
      name,
      targetUrl,
      crawl: { maxDepth, maxPages },
      auth,
      allowWrites: form.allowWrites,
      healEnabled: form.healEnabled,
      browsers: form.browsers,
    },
  };
}

export function ProjectList() {
  const navigate = useNavigate();
  const projects = useResource<ProjectSummary[]>((signal) => listProjects(signal), []);

  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState<FormState>(INITIAL_FORM);
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const patch = useCallback((next: Partial<FormState>) => {
    setForm((current) => ({ ...current, ...next }));
  }, []);

  const toggleBrowser = (browser: BrowserName): void => {
    setForm((current) => ({
      ...current,
      browsers: current.browsers.includes(browser)
        ? current.browsers.filter((b) => b !== browser)
        : [...current.browsers, browser],
    }));
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    setFormError(null);

    const built = buildInput(form);
    if ('error' in built) {
      setFormError(built.error);
      return;
    }

    setSubmitting(true);
    try {
      const created = await createProject(built.input);
      setForm(INITIAL_FORM);
      setShowForm(false);
      navigate(`/projects/${created.id}`);
    } catch (err) {
      setFormError(errorMessage(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleDelete = async (project: ProjectSummary): Promise<void> => {
    const confirmed = window.confirm(
      `Delete "${project.name}"? Generated specs and artefacts on disk are removed with it.`,
    );
    if (!confirmed) return;
    try {
      await deleteProject(project.id);
      projects.reload();
    } catch (err) {
      window.alert(`Could not delete project: ${errorMessage(err)}`);
    }
  };

  const columns: ReadonlyArray<Column<ProjectSummary>> = [
    {
      key: 'name',
      header: 'Name',
      render: (project) => (
        <Link className="link" to={`/projects/${project.id}`}>
          {project.name}
        </Link>
      ),
    },
    {
      key: 'targetUrl',
      header: 'Target URL',
      className: 'mono',
      render: (project) => project.targetUrl,
    },
    {
      key: 'lastRun',
      header: 'Last run',
      render: (project) =>
        project.lastRun ? (
          <span className="cell-inline">
            <StatusBadge status={project.lastRun.status} />
            <span className="muted">{project.lastRun.stage}</span>
          </span>
        ) : (
          <StatusBadge status={null} />
        ),
    },
    {
      key: 'createdAt',
      header: 'Created',
      className: 'nowrap',
      render: (project) => formatDate(project.createdAt),
    },
    {
      key: 'actions',
      header: '',
      className: 'nowrap',
      render: (project) => (
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => void handleDelete(project)}>
          Delete
        </button>
      ),
    },
  ];

  return (
    <main className="page">
      <div className="page-head">
        <h1>Projects</h1>
        <button type="button" className="btn btn-primary" onClick={() => setShowForm((open) => !open)}>
          {showForm ? 'Close' : 'New project'}
        </button>
      </div>

      {showForm ? (
        <form className="panel form" onSubmit={(event) => void handleSubmit(event)}>
          <h2>New project</h2>

          <div className="form-grid">
            <label className="field">
              <span>Name</span>
              <input
                type="text"
                value={form.name}
                onChange={(event) => patch({ name: event.target.value })}
                placeholder="Acme staging"
                required
              />
            </label>

            <label className="field">
              <span>Target URL</span>
              <input
                type="url"
                className="mono"
                value={form.targetUrl}
                onChange={(event) => patch({ targetUrl: event.target.value })}
                placeholder="https://staging.example.com"
                required
              />
            </label>

            <label className="field">
              <span>Crawl depth</span>
              <input
                type="number"
                min={0}
                value={form.maxDepth}
                onChange={(event) => patch({ maxDepth: event.target.value })}
              />
            </label>

            <label className="field">
              <span>Max pages</span>
              <input
                type="number"
                min={1}
                value={form.maxPages}
                onChange={(event) => patch({ maxPages: event.target.value })}
              />
            </label>
          </div>

          <div className="form-grid">
            <fieldset className="field">
              <legend>Browsers</legend>
              <div className="checkrow">
                {ALL_BROWSERS.map((browser) => (
                  <label key={browser} className="check">
                    <input
                      type="checkbox"
                      checked={form.browsers.includes(browser)}
                      onChange={() => toggleBrowser(browser)}
                    />
                    <span>{browser}</span>
                  </label>
                ))}
              </div>
            </fieldset>

            <fieldset className="field">
              <legend>Safety</legend>
              <div className="checkrow checkrow-column">
                <label className="check">
                  <input
                    type="checkbox"
                    checked={form.allowWrites}
                    onChange={(event) => patch({ allowWrites: event.target.checked })}
                  />
                  <span>
                    Allow writes
                    <em className="hint">Generated tests may submit forms and issue non-GET requests.</em>
                  </span>
                </label>
                <label className="check">
                  <input
                    type="checkbox"
                    checked={form.healEnabled}
                    onChange={(event) => patch({ healEnabled: event.target.checked })}
                  />
                  <span>
                    Self-heal selectors
                    <em className="hint">Ask the LLM to repair a locator when it fails at run time.</em>
                  </span>
                </label>
              </div>
            </fieldset>
          </div>

          <fieldset className="field">
            <legend>Authentication</legend>
            <div className="checkrow">
              {AUTH_MODES.map((mode) => (
                <label key={mode.value} className="check">
                  <input
                    type="radio"
                    name="authMode"
                    checked={form.authMode === mode.value}
                    onChange={() => patch({ authMode: mode.value })}
                  />
                  <span>{mode.label}</span>
                </label>
              ))}
            </div>
            <p className="hint">{AUTH_MODES.find((mode) => mode.value === form.authMode)?.hint}</p>

            {form.authMode === 'storageState' ? (
              <label className="field">
                <span>Storage state path (relative to the project directory)</span>
                <input
                  type="text"
                  className="mono"
                  value={form.storageStatePath}
                  onChange={(event) => patch({ storageStatePath: event.target.value })}
                />
              </label>
            ) : null}

            {form.authMode === 'scripted' ? (
              <div className="form-grid">
                <label className="field">
                  <span>Login URL</span>
                  <input
                    type="url"
                    className="mono"
                    value={form.loginUrl}
                    onChange={(event) => patch({ loginUrl: event.target.value })}
                    placeholder="https://staging.example.com/login"
                  />
                </label>
                <label className="field">
                  <span>Username selector</span>
                  <input
                    type="text"
                    className="mono"
                    value={form.usernameSelector}
                    onChange={(event) => patch({ usernameSelector: event.target.value })}
                    placeholder="#email"
                  />
                </label>
                <label className="field">
                  <span>Password selector</span>
                  <input
                    type="text"
                    className="mono"
                    value={form.passwordSelector}
                    onChange={(event) => patch({ passwordSelector: event.target.value })}
                    placeholder="#password"
                  />
                </label>
                <label className="field">
                  <span>Submit selector</span>
                  <input
                    type="text"
                    className="mono"
                    value={form.submitSelector}
                    onChange={(event) => patch({ submitSelector: event.target.value })}
                    placeholder="button[type=submit]"
                  />
                </label>
                <label className="field">
                  <span>Success selector</span>
                  <input
                    type="text"
                    className="mono"
                    value={form.successSelector}
                    onChange={(event) => patch({ successSelector: event.target.value })}
                    placeholder="[data-testid=user-menu]"
                  />
                </label>
                <label className="field">
                  <span>Username env var</span>
                  <input
                    type="text"
                    className="mono"
                    value={form.usernameEnv}
                    onChange={(event) => patch({ usernameEnv: event.target.value })}
                  />
                </label>
                <label className="field">
                  <span>Password env var</span>
                  <input
                    type="text"
                    className="mono"
                    value={form.passwordEnv}
                    onChange={(event) => patch({ passwordEnv: event.target.value })}
                  />
                </label>
              </div>
            ) : null}
          </fieldset>

          {formError ? <p className="error">{formError}</p> : null}

          <div className="form-actions">
            <button type="submit" className="btn btn-primary" disabled={submitting}>
              {submitting ? 'Creating…' : 'Create project'}
            </button>
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => {
                setForm(INITIAL_FORM);
                setFormError(null);
                setShowForm(false);
              }}
              disabled={submitting}
            >
              Cancel
            </button>
          </div>
        </form>
      ) : null}

      <section className="panel">
        {projects.loading && projects.data === null ? <p className="loading">Loading projects…</p> : null}

        {projects.error ? (
          <div className="error-box">
            <p className="error">Could not load projects: {projects.error}</p>
            <button type="button" className="btn" onClick={projects.reload}>
              Retry
            </button>
          </div>
        ) : null}

        {projects.data !== null && projects.data.length === 0 ? (
          <p className="empty">
            No projects yet. Create one with <strong>New project</strong> — point it at a URL and run
            the Crawl stage.
          </p>
        ) : null}

        {projects.data !== null && projects.data.length > 0 ? (
          <DataTable
            columns={columns}
            rows={projects.data}
            rowKey={(project) => project.id}
            empty="No projects yet."
          />
        ) : null}
      </section>
    </main>
  );
}
