import { useEffect } from 'react';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useAuth } from '@/app/auth/store';
import { RequireAuth, HomeRedirect } from '@/app/auth/guards';
import { LoginPage } from '@/app/auth/LoginPage';
import { MfaVerifyPage, MfaSetupPage, SsoCallbackPage, LdapLoginPage } from '@/app/auth/MfaPage';
import { AppShell } from '@/app/layout/AppShell';
import { ProfilePage } from '@/app/pages/ProfilePage';
import { NotificationsPage } from '@/app/pages/NotificationsPage';
import { studentRoutes } from '@/features/student/routes';
import { teacherRoutes } from '@/features/teacher/routes';
import { proctorRoutes } from '@/features/proctor/routes';
import { committeeRoutes } from '@/features/committee/routes';
import { adminRoutes } from '@/features/admin/routes';
import { api } from '@/shared/api/client';
import { ToastProvider } from '@/shared/ui/Toast';
import { applyTheme, readTheme } from '@/shared/ui/ThemeSwitcher';
import { applyOverrides, type Locale } from '@/shared/i18n';

export default function App() {
  const bootstrap = useAuth((s) => s.bootstrap);
  const { i18n } = useTranslation();
  useEffect(() => {
    applyTheme(readTheme());
    void bootstrap();
  }, [bootstrap]);
  useEffect(() => {
    // переопределения строк организации (ТЗ §10) — best effort
    api
      .get<{ strings?: Record<string, string> } | Record<string, string>>(`/localization/${i18n.language}`)
      .then((o) => applyOverrides(i18n.language as Locale, ((o as { strings?: Record<string, string> }).strings ?? (o as Record<string, string>))))
      .catch(() => undefined);
    document.documentElement.lang = i18n.language;
  }, [i18n.language]);

  return (
    <ToastProvider>
    <BrowserRouter>
      <Routes>
        <Route path="/login" element={<LoginPage />} />
        <Route path="/login/mfa" element={<MfaVerifyPage />} />
        <Route path="/login/ldap" element={<LdapLoginPage />} />
        <Route path="/auth/sso/callback" element={<SsoCallbackPage />} />
        <Route
          element={
            <RequireAuth>
              <AppShell />
            </RequireAuth>
          }
        >
          <Route index element={<HomeRedirect />} />
          <Route path="/profile" element={<ProfilePage />} />
          <Route path="/profile/mfa" element={<MfaSetupPage />} />
          <Route path="/notifications" element={<NotificationsPage />} />
          {studentRoutes.shell}
          {teacherRoutes}
          {proctorRoutes}
          {committeeRoutes}
          {adminRoutes}
        </Route>
        {/* полноэкранный режим экзамена — без навигации (ТЗ §14 fullscreen) */}
        <Route
          element={
            <RequireAuth>
              <AppShell focus />
            </RequireAuth>
          }
        >
          {studentRoutes.focus}
        </Route>
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </BrowserRouter>
    </ToastProvider>
  );
}
