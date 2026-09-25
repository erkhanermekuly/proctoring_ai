/**
 * Каркас приложения: орнаментальная шапка, боковая навигация по ролям (ТЗ §4),
 * командная палитра Ctrl+K, переключатели темы и языка (ТЗ §27).
 * Навигация строится по permissions пользователя — на клиенте это только удобство,
 * границей доверия остаётся backend.
 */
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { NavLink, Link, Outlet, useNavigate, useLocation } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useAuth } from '@/app/auth/store';
import { useIdleLogout } from '@/app/auth/useIdleLogout';
import { LanguageSwitcher } from '@/shared/ui/LanguageSwitcher';
import { ThemeSwitcher } from '@/shared/ui/ThemeSwitcher';
import { Button } from '@/shared/ui/Button';
import { Icon, type IconName } from '@/shared/ui/Icon';
import { BrandMark } from '@/shared/ui/BrandMark';
import { CommandPalette, useCommandPalette, type Command } from '@/shared/ui/CommandPalette';
import { serverNow } from '@/shared/api/client';
import { fmtTime } from '@/shared/utils/format';

interface NavItem { to: string; label: string; icon: IconName; perms?: string[]; end?: boolean }
interface NavGroup { label: string; items: NavItem[] }

function useNav(): NavGroup[] {
  const { t } = useTranslation();
  const has = useAuth((s) => s.hasAny);
  const groups: NavGroup[] = useMemo(
    () => [
      {
        label: t('roles.student'),
        items: [
          { to: '/student', label: t('nav.myExams'), icon: 'exam', perms: ['sessions:take'], end: true },
          { to: '/student/results', label: t('nav.results'), icon: 'results', perms: ['results:read_own'] },
          { to: '/student/appeals', label: t('nav.appeals'), icon: 'appeal', perms: ['appeals:submit'] },
        ],
      },
      {
        label: t('roles.teacher'),
        items: [
          { to: '/teacher', label: t('nav.exams'), icon: 'exam', perms: ['exams:write'], end: true },
          { to: '/teacher/courses', label: t('nav.courses'), icon: 'course', perms: ['courses:write'] },
          { to: '/teacher/questions', label: t('nav.questions'), icon: 'question', perms: ['questions:write'] },
          { to: '/teacher/grading', label: t('nav.grading'), icon: 'grading', perms: ['results:grade'] },
          { to: '/teacher/reports', label: t('nav.reports'), icon: 'report', perms: ['reports:read'] },
        ],
      },
      {
        label: t('roles.proctor'),
        items: [
          { to: '/proctor', label: t('nav.proctor'), icon: 'proctor', perms: ['proctor:live'], end: true },
          { to: '/proctor/incidents', label: t('nav.incidents'), icon: 'incident', perms: ['incidents:review'] },
        ],
      },
      {
        label: t('roles.committee'),
        items: [
          { to: '/committee', label: t('nav.committee'), icon: 'committee', perms: ['incidents:final'], end: true },
          { to: '/committee/appeals', label: t('nav.appeals'), icon: 'appeal', perms: ['appeals:decide'] },
        ],
      },
      {
        label: t('nav.admin'),
        items: [
          { to: '/admin', label: t('nav.monitoring'), icon: 'monitoring', perms: ['monitoring:read'], end: true },
          { to: '/admin/users', label: t('nav.users'), icon: 'users', perms: ['users:write'] },
          { to: '/admin/groups', label: t('nav.groups'), icon: 'groups', perms: ['groups:manage'] },
          { to: '/admin/policies', label: t('nav.policies'), icon: 'policy', perms: ['policies:manage'] },
          { to: '/admin/ai', label: t('nav.ai'), icon: 'ai', perms: ['ai:manage'] },
          { to: '/admin/integrations', label: t('nav.integrations'), icon: 'integration', perms: ['integrations:manage'] },
          { to: '/admin/audit', label: t('nav.audit'), icon: 'audit', perms: ['audit:read'] },
          { to: '/admin/settings', label: t('nav.settings'), icon: 'settings', perms: ['settings:manage'] },
          { to: '/admin/localization', label: t('nav.localization'), icon: 'localization', perms: ['localization:manage'] },
        ],
      },
    ],
    [t],
  );
  return groups.map((g) => ({ ...g, items: g.items.filter((i) => !i.perms || has(...i.perms)) })).filter((g) => g.items.length > 0);
}

function initials(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]?.toUpperCase() ?? '')
    .join('');
}

export function AppShell({ focus, children }: { focus?: boolean; children?: ReactNode }) {
  const { t } = useTranslation();
  const me = useAuth((s) => s.me);
  const logout = useAuth((s) => s.logout);
  const navigate = useNavigate();
  const location = useLocation();
  const nav = useNav();
  const [open, setOpen] = useState(false);
  const [collapsed, setCollapsed] = useState(() => {
    try {
      return localStorage.getItem('proctoring.nav.collapsed') === '1';
    } catch {
      return false;
    }
  });
  const palette = useCommandPalette();
  const [clock, setClock] = useState(() => fmtTime(serverNow().toISOString()));

  useEffect(() => {
    const id = setInterval(() => setClock(fmtTime(serverNow().toISOString())), 1000);
    return () => clearInterval(id);
  }, []);

  useEffect(() => {
    setOpen(false);
  }, [location.pathname]);

  useEffect(() => {
    try {
      localStorage.setItem('proctoring.nav.collapsed', collapsed ? '1' : '0');
    } catch {
      /* приватный режим */
    }
  }, [collapsed]);

  const commands = useMemo<Command[]>(() => {
    const list: Command[] = nav.flatMap((g) =>
      g.items.map((i) => ({ id: `nav-${i.to}`, label: i.label, group: g.label, icon: i.icon, keywords: i.to, run: () => navigate(i.to) })),
    );
    list.push({ id: 'notifications', label: t('nav.notifications'), group: t('cmdk.hint'), icon: 'bell', run: () => navigate('/notifications') });
    list.push({ id: 'profile', label: t('nav.profile'), group: t('cmdk.hint'), icon: 'user', run: () => navigate('/profile') });
    list.push({ id: 'logout', label: t('nav.logout'), group: t('cmdk.hint'), icon: 'logout', run: () => void logout().then(() => navigate('/login')) });
    return list;
  }, [nav, navigate, t, logout]);

  // автовыход по бездействию; на экзамене (focus) отключён — там время держит дедлайн сессии
  useIdleLogout({ disabled: focus });

  const productName = String(me?.organization.branding?.product_name ?? t('shell.product'));

  return (
    <div className={`shell ${focus ? 'shell--focus' : ''} ${collapsed && !focus ? 'shell--collapsed' : ''}`}>
      <a href="#main" className="skip-link">
        {t('a11y.skipToContent')}
      </a>

      <header className="shell__top">
        <div className="row gap">
          {!focus && (
            <button type="button" className="icon-btn nav-toggle" aria-label={t('shell.openNav')} aria-expanded={open} onClick={() => setOpen((v) => !v)}>
              <Icon name="menu" />
            </button>
          )}
          <Link to="/" className="brand">
            <BrandMark size={30} className="brand__mark" />
            <span className="brand__text">
              <span>{productName}</span>
              <span className="brand__sub">{me?.organization.name ?? t('shell.productSub')}</span>
            </span>
          </Link>
        </div>

        <div className="row gap wrap">
          {!focus && (
            <Button size="sm" variant="ghost" icon="search" onClick={() => palette.setOpen(true)} title={t('shell.quickSearch')}>
              <span className="hide-sm">{t('shell.quickSearch')}</span>
              <span className="kbd">Ctrl K</span>
            </Button>
          )}
          <span className="chip" title={t('common.serverTime')}>
            <Icon name="clock" size={13} />
            <span className="mono">{clock}</span>
          </span>
          <ThemeSwitcher compact />
          <LanguageSwitcher />
          {me && (
            <div className="row gap-sm" aria-label={t('a11y.userMenu')}>
              <Link to="/profile" className="row gap-sm" style={{ textDecoration: 'none', border: 0 }} title={me.user.email}>
                <span className="avatar" aria-hidden="true">{initials(me.user.full_name)}</span>
                <span className="small hide-sm" style={{ color: 'var(--text)' }}>{me.user.full_name}</span>
              </Link>
              <Button size="sm" variant="ghost" icon="logout" onClick={() => void logout().then(() => navigate('/login'))} title={t('nav.logout')} aria-label={t('nav.logout')} />
            </div>
          )}
        </div>
      </header>

      {!focus && (
        <nav className={`shell__nav ${open ? 'open' : ''}`} aria-label={t('a11y.mainNav')}>
          {nav.map((g) => (
            <div key={g.label}>
              <div className="nav-group">{g.label}</div>
              <ul className="nav-list">
                {g.items.map((i) => (
                  <li key={i.to}>
                    <NavLink to={i.to} end={i.end} className={({ isActive }) => `nav-link ${isActive ? 'active' : ''}`} title={collapsed ? i.label : undefined}>
                      <Icon name={i.icon} className="nav-link__icon" />
                      <span className="nav-link__label">{i.label}</span>
                    </NavLink>
                  </li>
                ))}
              </ul>
            </div>
          ))}

          <div className="nav-group">{t('nav.notifications')}</div>
          <ul className="nav-list">
            <li>
              <NavLink to="/notifications" className={({ isActive }) => `nav-link ${isActive ? 'active' : ''}`}>
                <Icon name="bell" className="nav-link__icon" />
                <span className="nav-link__label">{t('nav.notifications')}</span>
              </NavLink>
            </li>
          </ul>

          <div className="nav-foot">
            <button type="button" className="nav-collapse" onClick={() => setCollapsed((v) => !v)} aria-label={collapsed ? t('shell.expand') : t('shell.collapse')}>
              <Icon name={collapsed ? 'chevron-right' : 'chevron-left'} size={16} />
              {!collapsed && <span>{t('shell.collapse')}</span>}
            </button>
          </div>
        </nav>
      )}

      <main className="shell__main" id="main">
        {children ?? <Outlet />}
      </main>

      <CommandPalette commands={commands} open={palette.open} onClose={() => palette.setOpen(false)} />
    </div>
  );
}
