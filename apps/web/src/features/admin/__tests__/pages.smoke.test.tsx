import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { registerBundle } from '@/shared/i18n';
import ru from '../locales/ru.json';
import kk from '../locales/kk.json';
import en from '../locales/en.json';

registerBundle('admin', { ru, kk, en });

const page = <T,>(items: T[]) => Promise.resolve({ items, total: items.length });

vi.mock('../api', () => ({
  OBSERVABILITY_DEFAULTS: { grafana: 'http://localhost:3031', prometheus: 'http://localhost:9091' },
  adminApi: {
    status: () => Promise.resolve({ status: 'ok', version: '1.0.0', environment: 'test', server_time: '2026-09-09T10:00:00Z', components: [{ name: 'database', status: 'ok', latency_ms: 1.2 }], active_sessions: 3, ws_connections: 5, sessions_by_status: { IN_PROGRESS: 3 } }),
    queues: () => Promise.resolve({ broker: 'ok', queues: [{ queue: 'celery', depth: 2 }], backlog: { sync_jobs_queued: 1 } }),
    storage: () => Promise.resolve({ storage: 'ok', buckets: [{ name: 'evidence', bucket: 'evidence', used_bytes: 1048576, status: 'ok' }], media: {} }),
    summary: () => Promise.resolve({ users: { active: 10, total: 12 }, exams: { total: 4 }, sessions: { total: 20 } }),
    groups: () => page([{ id: 'g1', code: 'ИС-21', name: 'Информсистемы', source: 'manual', department_id: null, member_count: 2 }]),
    departments: () => page([{ id: 'd1', code: 'IT', name: 'Кафедра ИТ', parent_id: null }]),
    members: () => page([]),
    users: () => page([]),
    addMembers: vi.fn(),
    removeMember: vi.fn(),
    createGroup: vi.fn(),
    createDepartment: vi.fn(),
    policies: () => page([{ id: 'p1', name: 'Базовая', version: 'policy-1.0.0', mode: 'HYBRID', is_template: false, is_default: true, is_active: true, organization_id: 'o', detectors: { face_presence: true }, thresholds: {}, identity: {}, evidence: { pre_seconds: 8, post_seconds: 8 }, offline: {}, browser: {}, privacy: {}, inference: { min_fps: 2, max_fps: 10, backend_preference: ['webgpu'] }, ai_profile_id: null, created_at: '2026-01-01T00:00:00Z' }]),
    profiles: () => page([]),
    policyHistory: () => page([]),
    connections: () => page([{ id: 'c1', provider: 'platonus', name: 'Platonus KazTBU', config: {}, secret_ref: 'env:TOKEN', has_secret: true, is_enabled: true, status: 'ok', status_message: null, last_sync_at: '2026-09-01T08:00:00Z' }]),
    syncJobs: () => page([{ id: 'j1', job_type: 'platonus.students', status: 'done', started_at: '2026-09-01T08:00:00Z', finished_at: '2026-09-01T08:02:00Z', stats: { created: 3 }, error: null, created_at: '2026-09-01T08:00:00Z' }]),
    audit: () => page([{ seq: 1, actor_id: 'u1', actor_role: 'admin', action: 'policy.update', object_type: 'policy', object_id: 'p1', old_values: { mode: 'MANUAL' }, new_values: { mode: 'HYBRID' }, ip: '127.0.0.1', created_at: '2026-09-01T08:00:00Z', entry_hash: 'abc123def456abc1' }]),
    auditVerify: vi.fn(),
    auditExport: vi.fn(),
    settings: () => Promise.resolve([{ key: 'proctoring.default_mode', value: 'HYBRID', is_secret: false }, { key: 'smtp.password', value: null, is_secret: true }]),
    retention: () => Promise.resolve([{ target: 'evidence', days: 90, keep_confirmed_incidents: true }]),
    consent: () => Promise.resolve({ version: '2026-09', text: { ru: 'Экзамен проходит с прокторингом.', kk: '', en: '' } }),
    putSettings: vi.fn(),
    putRetention: vi.fn(),
    putConsent: vi.fn(),
    localeStrings: () => Promise.resolve({ 'admin:users.title': 'Пользователи организации' }),
    putLocaleStrings: vi.fn(),
    deleteLocaleString: vi.fn(),
  },
}));

import { AdminDashboardPage } from '../DashboardPage';
import { GroupsPage } from '../GroupsPage';
import { PoliciesPage } from '../PoliciesPage';
import { IntegrationsPage } from '../IntegrationsPage';
import { AuditPage } from '../AuditPage';
import { SettingsPage } from '../SettingsPage';
import { LocalizationPage } from '../LocalizationPage';

const draw = (el: React.ReactElement) => render(<MemoryRouter>{el}</MemoryRouter>);

describe('Страницы администратора отрисовываются с данными', () => {
  it('мониторинг показывает общее состояние и компоненты', async () => {
    draw(<AdminDashboardPage />);
    expect(await screen.findByText('Все системы работают')).toBeInTheDocument();
    expect(await screen.findByText('База данных')).toBeInTheDocument();
  });

  it('группы и подразделения', async () => {
    draw(<GroupsPage />);
    expect(await screen.findByText('Информсистемы')).toBeInTheDocument();
    expect(await screen.findByText('Кафедра ИТ')).toBeInTheDocument();
  });

  it('политики показывают список и бейдж «по умолчанию»', async () => {
    draw(<PoliciesPage />);
    expect(await screen.findByText('Базовая')).toBeInTheDocument();
    expect(await screen.findByText('По умолчанию')).toBeInTheDocument();
  });

  it('интеграции показывают карточки провайдеров и журнал синхронизаций', async () => {
    draw(<IntegrationsPage />);
    expect(await screen.findByText('Platonus KazTBU')).toBeInTheDocument();
    expect((await screen.findAllByText('Журнал синхронизаций')).length).toBeGreaterThan(0);
  });

  it('аудит раскрывает изменения записи', async () => {
    draw(<AuditPage />);
    expect(await screen.findByText('Изменение политики')).toBeInTheDocument();
    (await screen.findByLabelText('Показать изменения записи 1')).click();
    expect(await screen.findByText('MANUAL')).toBeInTheDocument();
  });

  it('настройки скрывают значения секретов', async () => {
    draw(<SettingsPage />);
    expect(await screen.findByText('proctoring.default_mode')).toBeInTheDocument();
    expect(await screen.findByText('Секрет скрыт')).toBeInTheDocument();
  });

  it('локализация показывает переопределения', async () => {
    draw(<LocalizationPage />);
    expect(await screen.findByText('admin:users.title')).toBeInTheDocument();
  });
});
