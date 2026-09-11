/** Маршруты администратора (ТЗ §10). */
import { Route } from 'react-router-dom';
import { RequirePermission } from '@/app/auth/guards';
import { registerBundle } from '@/shared/i18n';
import ru from './locales/ru.json';
import kk from './locales/kk.json';
import en from './locales/en.json';
import { AdminDashboardPage } from './DashboardPage';
import { UsersPage } from './UsersPage';
import { GroupsPage } from './GroupsPage';
import { PoliciesPage } from './PoliciesPage';
import { AiPage } from './AiPage';
import { IntegrationsPage } from './IntegrationsPage';
import { AuditPage } from './AuditPage';
import { SettingsPage } from './SettingsPage';
import { LocalizationPage } from './LocalizationPage';

registerBundle('admin', { ru, kk, en });

const g = (perm: string, el: JSX.Element) => <RequirePermission perms={[perm]}>{el}</RequirePermission>;

export const adminRoutes = (
  <>
    <Route path="/admin" element={g('monitoring:read', <AdminDashboardPage />)} />
    <Route path="/admin/users" element={g('users:write', <UsersPage />)} />
    <Route path="/admin/groups" element={g('groups:manage', <GroupsPage />)} />
    <Route path="/admin/policies" element={g('policies:manage', <PoliciesPage />)} />
    <Route path="/admin/ai" element={g('ai:manage', <AiPage />)} />
    <Route path="/admin/integrations" element={g('integrations:manage', <IntegrationsPage />)} />
    <Route path="/admin/audit" element={g('audit:read', <AuditPage />)} />
    <Route path="/admin/settings" element={g('settings:manage', <SettingsPage />)} />
    <Route path="/admin/localization" element={g('localization:manage', <LocalizationPage />)} />
  </>
);
