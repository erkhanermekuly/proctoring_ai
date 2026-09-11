/** Маршруты преподавателя (ТЗ §8): экзамены, курсы, банки вопросов, проверка, обзор сессии, отчёты. */
import { Route } from 'react-router-dom';
import { RequirePermission } from '@/app/auth/guards';
import { registerBundle } from '@/shared/i18n';
import ru from './locales/ru.json';
import kk from './locales/kk.json';
import en from './locales/en.json';
import { ExamListPage } from './exams/ExamListPage';
import { ExamDetailPage } from './exams/ExamDetailPage';
import { ExamCreatePage } from './exams/ExamCreatePage';
import { CoursesPage } from './courses/CoursesPage';
import { QuestionBanksPage } from './questions/QuestionBanksPage';
import { GradingPage } from './grading/GradingPage';
import { SessionReviewPage } from './sessions/SessionReviewPage';
import { ReportsPage } from './reports/ReportsPage';

registerBundle('teacher', { ru, kk, en });

const guard = (perms: string[], el: JSX.Element) => <RequirePermission perms={perms}>{el}</RequirePermission>;

export const teacherRoutes = (
  <>
    <Route path="/teacher" element={guard(['exams:read'], <ExamListPage />)} />
    <Route path="/teacher/exams/new" element={guard(['exams:write'], <ExamCreatePage />)} />
    <Route path="/teacher/exams/:examId" element={guard(['exams:read'], <ExamDetailPage />)} />
    <Route path="/teacher/courses" element={guard(['courses:read'], <CoursesPage />)} />
    <Route path="/teacher/questions" element={guard(['questions:read'], <QuestionBanksPage />)} />
    <Route path="/teacher/grading" element={guard(['results:grade'], <GradingPage />)} />
    <Route path="/teacher/sessions/:sessionId" element={guard(['sessions:read'], <SessionReviewPage />)} />
    <Route path="/teacher/reports" element={guard(['reports:read'], <ReportsPage />)} />
  </>
);
