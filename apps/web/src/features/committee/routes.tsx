/** Маршруты экзаменационной комиссии (ТЗ §4): спорные случаи, итоговые решения, апелляции. */
import { Route } from 'react-router-dom';
import { RequirePermission } from '@/app/auth/guards';
import { CommitteePage } from '@/features/proctor/CommitteePage';
import { CommitteeAppealsPage } from './AppealsPage';

export const committeeRoutes = (
  <>
    <Route
      path="/committee"
      element={
        <RequirePermission perms={['incidents:final']}>
          <CommitteePage />
        </RequirePermission>
      }
    />
    <Route
      path="/committee/appeals"
      element={
        <RequirePermission perms={['appeals:decide']}>
          <CommitteeAppealsPage />
        </RequirePermission>
      }
    />
  </>
);
