import { useEffect, useRef, useState } from 'react';
import { getSavedProject, normalizeProject, isValidProject } from '../ee/auth';

/**
 * Asks for the user's own Earth Engine project before Google sign-in.
 * Earth Engine runs every request inside a Cloud project, and an account can
 * only use projects it has access to, so the app cannot supply one for everyone.
 */
export default function ProjectDialog({ open, onClose, onSubmit, signingIn, error }) {
  const [value, setValue] = useState(getSavedProject);
  const [touched, setTouched] = useState(false);
  const inputRef = useRef(null);

  useEffect(() => {
    if (open) inputRef.current?.focus();
  }, [open]);

  if (!open) return null;

  const project = normalizeProject(value);
  const valid = isValidProject(project);

  return (
    <div
      className="csv-modal-backdrop ee-project-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !signingIn) onClose();
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && !signingIn) onClose();
      }}
    >
      <form
        className="csv-modal ee-project-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="ee-project-title"
        onSubmit={(e) => {
          e.preventDefault();
          setTouched(true);
          if (valid && !signingIn) onSubmit(project);
        }}
      >
        <header className="csv-modal-header">
          <div>
            <h2 id="ee-project-title">Connect your Earth Engine project</h2>
            <p className="csv-modal-sub">
              Live queries run in your own Google Cloud project, under your own Earth Engine quota.
            </p>
          </div>
          <button type="button" className="csv-modal-close" onClick={onClose} disabled={signingIn} aria-label="Close">
            ×
          </button>
        </header>

        <div className="csv-modal-body">
          <label className="ee-project-label" htmlFor="ee-project-input">Project ID</label>
          <input
            id="ee-project-input"
            ref={inputRef}
            className="ee-project-input"
            type="text"
            value={value}
            onChange={(e) => setValue(e.target.value)}
            placeholder="ee-yourname"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
          />
          {touched && !valid && (
            <p className="ee-project-error" role="alert">
              Enter a project ID such as ee-yourname (lowercase letters, digits and hyphens).
            </p>
          )}
          {error && <p className="ee-project-error" role="alert">{error}</p>}
          <p className="csv-hint">
            To find it, open the{' '}
            <a href="https://code.earthengine.google.com/" target="_blank" rel="noreferrer noopener">
              Earth Engine Code Editor
            </a>
            ; the ID is shown at the top right, beside your picture. No project yet?{' '}
            <a href="https://code.earthengine.google.com/register" target="_blank" rel="noreferrer noopener">
              Register one
            </a>{' '}
            first. The ID is saved only in this browser.
          </p>
        </div>

        <footer className="csv-modal-footer">
          <div className="csv-footer-actions">
            <button type="button" className="csv-btn csv-btn-ghost" onClick={onClose} disabled={signingIn}>
              Cancel
            </button>
            <button type="submit" className="csv-btn csv-btn-primary" disabled={signingIn}>
              {signingIn ? 'Connecting…' : 'Continue with Google'}
            </button>
          </div>
        </footer>
      </form>
    </div>
  );
}
