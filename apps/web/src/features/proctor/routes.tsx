/** Маршруты проктора (ТЗ §9). */
import { Route } from 'react-router-dom';
import { RequirePermission } from '@/app/auth/guards';
import { registerBundle } from '@/shared/i18n';
import ru from './locales/ru.json';
import kk from './locales/kk.json';
import en from './locales/en.json';
import { ProctorDashboardPage } from './DashboardPage';
import { LivePage } from './LivePage';
import { SessionCardPage } from './SessionCardPage';
import { IncidentsQueuePage } from './IncidentsQueuePage';

registerBundle('proctor', { ru, kk, en });

export const proctorRoutes = (
  <>
    <Route path="/proctor" element={<RequirePermission perms={['proctor:live', 'incidents:review']} anyOf><ProctorDashboardPage /></RequirePermission>} />
    <Route path="/proctor/live/:examId" element={<RequirePermission perms={['proctor:live', 'incidents:review']} anyOf><LivePage /></RequirePermission>} />
    <Route path="/proctor/sessions/:sessionId" element={<RequirePermission perms={['proctor:live', 'incidents:review', 'sessions:read']} anyOf><SessionCardPage /></RequirePermission>} />
    <Route path="/proctor/incidents" element={<RequirePermission perms={['incidents:review']}><IncidentsQueuePage /></RequirePermission>} />
  </>
);
