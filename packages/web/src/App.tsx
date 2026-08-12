import { Link, Navigate, Route, Routes } from 'react-router-dom';
import { ProjectList } from './pages/ProjectList';
import { ProjectDetail } from './pages/ProjectDetail';

function NotFound() {
  return (
    <main className="page">
      <h1>Not found</h1>
      <p className="empty">That page does not exist.</p>
      <Link className="btn" to="/">
        Back to projects
      </Link>
    </main>
  );
}

export function App() {
  return (
    <div className="app">
      <header className="app-bar">
        <Link to="/" className="brand">
          smart<span>-test-suite</span>
        </Link>
        <span className="app-bar-note">Point it at a URL, get a reviewable Playwright suite.</span>
      </header>
      <Routes>
        <Route path="/" element={<ProjectList />} />
        <Route path="/projects/:id" element={<ProjectDetail />} />
        <Route path="/projects" element={<Navigate to="/" replace />} />
        <Route path="*" element={<NotFound />} />
      </Routes>
    </div>
  );
}
