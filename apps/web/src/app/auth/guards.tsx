import type { ReactNode } from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useAuth, homeFor } from './store';
import { Spinner } from '@/shared/ui/Spinner';
import { Alert } from '@/shared/ui/Alert';

export function RequireAuth({ children }: { children: ReactNode }) {
  const status = useAuth((s) => s.status);
  const location = useLocation();
  if (status === 'idle' || status === 'loading') return <Spinner fullscreen />;
  if (status !== 'authenticated') return <Navigate to="/login" state={{ from: location.pathname + location.search }} replace />;
  return <>{children}</>;
}

export function RequirePermission({ perms, anyOf = false, roles, children }: { perms?: string[]; anyOf?: boolean; roles?: string[]; children: ReactNode }) {
  const { t } = useTranslation();
  const me = useAuth((s) => s.me);
  const has = useAuth((s) => s.has);
  const hasAny = useAuth((s) => s.hasAny);
  const hasRole = useAuth((s) => s.hasRole);
  if (!me) return <Navigate to="/login" replace />;
  const permOk = !perms || perms.length === 0 || (anyOf ? hasAny(...perms) : has(...perms));
  const roleOk = !roles || hasRole(...roles);
  if (!permOk || !roleOk) {
    return (
      <div className="page">
        <Alert kind="error" title={t('errors.forbidden')} />
      </div>
    );
  }
  return <>{children}</>;
}

export function HomeRedirect() {
  const me = useAuth((s) => s.me);
  return <Navigate to={me ? homeFor(me.roles) : '/login'} replace />;
}
