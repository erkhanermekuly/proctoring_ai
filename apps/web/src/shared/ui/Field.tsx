import type { ReactNode } from 'react';

export function Field({ label, htmlFor, hint, error, required, children }: { label: string; htmlFor?: string; hint?: string; error?: string | null; required?: boolean; children: ReactNode }) {
  return (
    <div className={`field ${error ? 'field--error' : ''}`}>
      <label htmlFor={htmlFor} className="field__label">
        {label}
        {required && <span aria-hidden="true"> *</span>}
      </label>
      {children}
      {hint && !error && <div className="field__hint">{hint}</div>}
      {error && (
        <div className="field__error" role="alert">
          {error}
        </div>
      )}
    </div>
  );
}
