/** Маршруты студента (ТЗ §7): экзамены, результаты, апелляции — в оболочке; экзаменационный поток — focus-режим. */
import { Route } from 'react-router-dom';
import { RequirePermission } from '@/app/auth/guards';
import { registerBundle } from '@/shared/i18n';
import ru from './locales/ru.json';
import kk from './locales/kk.json';
import en from './locales/en.json';
import { ExamListPage } from './ExamListPage';
import { ResultsListPage, ResultDetailPage } from './ResultsPage';
import { AppealsListPage, NewAppealPage } from './AppealsPage';
import { ExamFlowPage } from './exam/ExamFlowPage';

registerBundle('student', { ru, kk, en });

const guard = (el: JSX.Element) => <RequirePermission perms={['sessions:take']}>{el}</RequirePermission>;

export const studentRoutes = {
  shell: (
    <>
      <Route path="/student" element={guard(<ExamListPage />)} />
      <Route path="/student/results" element={guard(<ResultsListPage />)} />
      <Route path="/student/results/:sessionId" element={guard(<ResultDetailPage />)} />
      <Route path="/student/appeals" element={guard(<AppealsListPage />)} />
      <Route path="/student/appeals/new/:sessionId" element={guard(<NewAppealPage />)} />
    </>
  ),
  focus: <Route path="/student/exam/:sessionId" element={guard(<ExamFlowPage />)} />,
};
