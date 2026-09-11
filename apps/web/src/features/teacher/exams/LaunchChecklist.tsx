/**
 * Путь экзамена от черновика до сдачи (ТЗ §8, §35): настройки → вопросы → студенты → публикация.
 * Показывает, что уже готово, чего не хватает и куда нажать дальше, — вместо разрозненных подсказок.
 */
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import type { Exam } from '../api';
import { Button } from '@/shared/ui/Button';
import { Icon } from '@/shared/ui/Icon';

interface Props {
  exam: Exam;
  assignmentCount: number | null;
  canPublish: boolean;
  canWatch: boolean;
  onTab: (tab: string) => void;
  onPublish: () => void;
}

export function LaunchChecklist({ exam, assignmentCount, canPublish, canWatch, onTab, onPublish }: Props) {
  const { t } = useTranslation(['teacher', 'common']);
  const questions = exam.question_count;
  const assigned = assignmentCount ?? 0;

  if (exam.status === 'PUBLISHED') {
    return (
      <div className="launch launch--live" role="status">
        <Icon name="success" size={20} />
        <div className="launch__text">
          <strong>{t('launch.liveTitle')}</strong>
          <span className="small">{assigned > 0 ? t('launch.liveText', { count: assigned }) : t('launch.liveNoStudents')}</span>
        </div>
        <span className="row gap-sm wrap">
          <Button size="sm" icon="users" onClick={() => onTab('assignments')}>
            {t('launch.assign')}
          </Button>
          {canWatch && (
            <Link className="btn btn--sm btn--primary" to={`/proctor/live/${exam.id}`}>
              <Icon name="eye" size={15} className="btn__icon" />
              {t('launch.watch')}
            </Link>
          )}
        </span>
      </div>
    );
  }
  if (exam.status !== 'DRAFT') return null;

  const steps = [
    { key: 'settings', done: true, text: t('launch.settings'), action: null },
    { key: 'questions', done: questions > 0, text: questions > 0 ? t('launch.questionsDone', { count: questions }) : t('launch.questions'), action: { label: questions > 0 ? t('launch.edit') : t('launch.addQuestions'), onClick: () => onTab('questions') } },
    { key: 'assignments', done: assigned > 0, text: assigned > 0 ? t('launch.assignedDone', { count: assigned }) : t('launch.assignments'), action: { label: assigned > 0 ? t('launch.edit') : t('launch.assign'), onClick: () => onTab('assignments') } },
  ];
  const ready = questions > 0;
  const firstTodo = steps.findIndex((s) => !s.done);

  return (
    <section className="launch" aria-labelledby="launch-title">
      <div className="launch__head">
        <h2 id="launch-title">{t('launch.title')}</h2>
        <span className="small muted">{t('launch.progress', { done: steps.filter((s) => s.done).length, total: steps.length + 1 })}</span>
      </div>
      <ol className="launch__steps">
        {steps.map((s, i) => (
          <li key={s.key} className={`launch__step ${s.done ? 'launch__step--done' : i === firstTodo ? 'launch__step--next' : ''}`}>
            <span className="launch__mark" aria-hidden="true">{s.done ? <Icon name="check" size={14} /> : i + 1}</span>
            <span className="launch__label">{s.text}</span>
            {s.action && (
              <Button size="sm" variant={i === firstTodo ? 'primary' : 'ghost'} onClick={s.action.onClick}>
                {s.action.label}
              </Button>
            )}
          </li>
        ))}
        <li className={`launch__step ${ready && firstTodo < 0 ? 'launch__step--next' : ''}`}>
          <span className="launch__mark" aria-hidden="true">{steps.length + 1}</span>
          <span className="launch__label">
            {t('launch.publish')}
            {!ready && <span className="xs muted launch__why">{t('launch.publishNeedsQuestions')}</span>}
            {ready && assigned === 0 && <span className="xs muted launch__why">{t('launch.publishNoStudents')}</span>}
          </span>
          {canPublish && (
            <Button size="sm" variant={ready && firstTodo < 0 ? 'primary' : 'ghost'} icon="send" onClick={onPublish} disabled={!ready}>
              {t('examDetail.publish')}
            </Button>
          )}
        </li>
      </ol>
    </section>
  );
}
