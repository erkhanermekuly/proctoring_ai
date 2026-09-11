/** Назначения экзамена студентам и группам: окно, попытки, дополнительное время, accommodations, прокторы (ТЗ §8, §27). */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { teacherApi, type Assignment, type AssignmentInput, type Exam, type Group, type UserBrief, DETECTORS } from '../api';
import { Checkbox, ConfirmDialog, ErrorAlert, fromLocalInput, lines, numOrNull, PickList, short, useHas } from '../common';
import { useApi } from '@/shared/hooks/useApi';
import { Card, EmptyState } from '@/shared/ui/Card';
import { Button } from '@/shared/ui/Button';
import { Badge } from '@/shared/ui/Badge';
import { Table } from '@/shared/ui/Table';
import { Modal } from '@/shared/ui/Modal';
import { Field } from '@/shared/ui/Field';
import { TableSkeleton } from '@/shared/ui/Skeleton';
import { Alert } from '@/shared/ui/Alert';
import { useToast } from '@/shared/ui/Toast';
import { fmtDateTime } from '@/shared/utils/format';

export function AssignmentsTab({ exam }: { exam: Exam }) {
  const { t } = useTranslation(['teacher', 'common']);
  const has = useHas();
  const toast = useToast();
  const { data: rows, loading, error, reload } = useApi(() => teacherApi.assignments(exam.id), [exam.id]);
  const { data: students } = useApi(() => teacherApi.users('student'), []);
  const { data: proctors } = useApi(() => teacherApi.users('proctor'), []);
  const { data: groups } = useApi(() => teacherApi.groups(), []);
  const [open, setOpen] = useState(false);
  const [del, setDel] = useState<Assignment | null>(null);
  const userName = (id: string | null) => (id ? (students?.find((u) => u.id === id)?.full_name ?? short(id)) : null);
  const groupName = (id: string | null) => (id ? (groups?.find((g) => g.id === id)?.name ?? short(id)) : null);
  const proctorName = (id: string) => proctors?.find((u) => u.id === id)?.full_name ?? short(id);
  const disabledDetectors = (a: Assignment) => ((a.accommodations?.disabled_detectors as string[] | undefined) ?? []).map((d) => t(`detectors.${d}`, { defaultValue: d }));

  return (
    <div className="stack">
      <div className="row gap wrap between">
        <span className="muted small">{t('assignments.hint')}</span>
        {has('exams:assign') && exam.status !== 'ARCHIVED' && (
          <Button variant="primary" icon="plus" onClick={() => setOpen(true)}>
            {t('assignments.add')}
          </Button>
        )}
      </div>
      {loading && !rows && <TableSkeleton rows={4} />}
      <ErrorAlert error={error} />
      {rows && rows.length === 0 && <EmptyState title={t('assignments.empty')} />}
      {rows && rows.length > 0 && (
        <Table
          rows={rows}
          caption={t('examTabs.assignments')}
          columns={[
            { key: 'target', title: t('assignments.target'), render: (a) => (a.user_id ? <span>👤 {userName(a.user_id)}</span> : <span>👥 {groupName(a.group_id)}</span>) },
            { key: 'window', title: t('exams.window'), render: (a) => (a.window_start || a.window_end ? `${fmtDateTime(a.window_start)} — ${fmtDateTime(a.window_end)}` : t('assignments.examWindow')) },
            { key: 'attempts', title: t('examForm.maxAttempts'), render: (a) => (a.max_attempts ?? t('assignments.examDefault')).toString(), align: 'center' },
            { key: 'extra', title: t('assignments.extraTime'), render: (a) => (a.extra_time_minutes ? `+${a.extra_time_minutes} ${t('common:common.minutes')}` : '—'), align: 'center' },
            { key: 'acc', title: t('assignments.accommodations'), render: (a) => disabledDetectors(a).join(', ') || '—' },
            { key: 'proctors', title: t('assignments.proctors'), render: (a) => (a.proctor_ids ?? []).map(proctorName).join(', ') || '—' },
            { key: 'active', title: t('common:common.status'), render: (a) => <Badge tone={a.is_active ? 'success' : 'neutral'}>{a.is_active ? t('assignments.active') : t('assignments.inactive')}</Badge> },
            {
              key: 'actions',
              title: t('common:common.actions'),
              render: (a) =>
                a.is_active && has('exams:assign') ? (
                  <Button size="sm" variant="danger" icon="close" onClick={() => setDel(a)}>
                    {t('assignments.deactivate')}
                  </Button>
                ) : null,
            },
          ]}
        />
      )}
      {open && (
        <AssignDialog
          exam={exam}
          students={students ?? null}
          proctors={proctors ?? null}
          groups={groups ?? null}
          onClose={() => setOpen(false)}
          onSaved={() => {
            setOpen(false);
            void reload();
            toast.success(t('assignments.created'));
          }}
        />
      )}
      <ConfirmDialog
        open={!!del}
        title={t('assignments.deactivateTitle')}
        onClose={() => setDel(null)}
        danger
        onConfirm={async () => {
          if (del) await teacherApi.deleteAssignment(exam.id, del.id);
          void reload();
          toast.success(t('assignments.deactivated'));
        }}
      />
    </div>
  );
}

function useSet(): [Set<string>, (id: string, on: boolean) => void] {
  const [s, setS] = useState<Set<string>>(new Set());
  const toggle = (id: string, on: boolean) =>
    setS((prev) => {
      const next = new Set(prev);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  return [s, toggle];
}

function AssignDialog({ exam, students, proctors, groups, onClose, onSaved }: { exam: Exam; students: UserBrief[] | null; proctors: UserBrief[] | null; groups: Group[] | null; onClose: () => void; onSaved: () => void }) {
  const { t } = useTranslation(['teacher', 'common']);
  const [users, toggleUser] = useSet();
  const [groupIds, toggleGroup] = useSet();
  const [proctorIds, toggleProctor] = useSet();
  const [manualUsers, setManualUsers] = useState('');
  const [manualGroups, setManualGroups] = useState('');
  const [manualProctors, setManualProctors] = useState('');
  const [windowStart, setWindowStart] = useState('');
  const [windowEnd, setWindowEnd] = useState('');
  const [maxAttempts, setMaxAttempts] = useState('');
  const [extra, setExtra] = useState('0');
  const [disabled, toggleDisabled] = useSet();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  async function save() {
    const body: AssignmentInput = {
      user_ids: [...users, ...lines(manualUsers)], group_ids: [...groupIds, ...lines(manualGroups)],
      window_start: fromLocalInput(windowStart), window_end: fromLocalInput(windowEnd), max_attempts: numOrNull(maxAttempts), extra_time_minutes: Number(extra) || 0,
      accommodations: disabled.size > 0 ? { disabled_detectors: [...disabled] } : null,
      proctor_ids: [...proctorIds, ...lines(manualProctors)].length > 0 ? [...proctorIds, ...lines(manualProctors)] : null,
    };
    if (body.user_ids.length === 0 && body.group_ids.length === 0) {
      setError(new Error(t('assignments.errors.target')));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await teacherApi.createAssignments(exam.id, body);
      onSaved();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open
      title={t('assignments.add')}
      onClose={onClose}
      size="lg"
      footer={
        <>
          <Button onClick={onClose}>{t('common:common.cancel')}</Button>
          <Button variant="primary" loading={busy} onClick={save}>
            {t('assignments.assign')}
          </Button>
        </>
      }
    >
      <div className="stack">
        <Card title={t('assignments.panel.targets')} icon="users">
        <div className="grid grid--2">
          <div>
            <div className="field__label">{t('assignments.students')}</div>
            {students ? (
              <PickList items={students.map((u) => ({ id: u.id, label: u.full_name, hint: u.student_id ?? u.email }))} selected={users} onToggle={toggleUser} placeholder={t('assignments.searchStudents')} />
            ) : (
              <Field label={t('assignments.manualIds')} htmlFor="as-users" hint={t('assignments.manualHint')}>
                <textarea id="as-users" rows={4} value={manualUsers} onChange={(e) => setManualUsers(e.target.value)} />
              </Field>
            )}
          </div>
          <div>
            <div className="field__label">{t('assignments.groups')}</div>
            {groups ? (
              <PickList items={groups.map((g) => ({ id: g.id, label: g.name, hint: `${g.code} · ${g.member_count}` }))} selected={groupIds} onToggle={toggleGroup} placeholder={t('assignments.searchGroups')} />
            ) : (
              <Field label={t('assignments.manualGroupIds')} htmlFor="as-groups" hint={t('assignments.manualHint')}>
                <textarea id="as-groups" rows={4} value={manualGroups} onChange={(e) => setManualGroups(e.target.value)} />
              </Field>
            )}
          </div>
        </div>
        </Card>
        <Card title={t('assignments.panel.schedule')} icon="clock">
        <div className="grid grid--3">
          <Field label={t('examForm.windowStart')} htmlFor="as-ws" hint={t('assignments.windowHint')}>
            <input id="as-ws" type="datetime-local" value={windowStart} onChange={(e) => setWindowStart(e.target.value)} />
          </Field>
          <Field label={t('examForm.windowEnd')} htmlFor="as-we">
            <input id="as-we" type="datetime-local" value={windowEnd} onChange={(e) => setWindowEnd(e.target.value)} />
          </Field>
          <Field label={t('examForm.maxAttempts')} htmlFor="as-att" hint={t('assignments.examDefault')}>
            <input id="as-att" type="number" min={1} max={20} value={maxAttempts} onChange={(e) => setMaxAttempts(e.target.value)} />
          </Field>
          <Field label={t('assignments.extraTime')} htmlFor="as-extra" hint={t('assignments.extraTimeHint')}>
            <input id="as-extra" type="number" min={0} max={600} value={extra} onChange={(e) => setExtra(e.target.value)} />
          </Field>
        </div>
        </Card>
        <Card title={t('assignments.panel.accommodations')} icon="policy">
        <div>
          <div className="field__label">{t('assignments.disabledDetectors')}</div>
          <Alert kind="info">{t('assignments.accommodationsNote')}</Alert>
          <div className="grid grid--3">
            {DETECTORS.map((d) => (
              <Checkbox key={d} checked={disabled.has(d)} onChange={(on) => toggleDisabled(d, on)} label={t(`detectors.${d}`)} />
            ))}
          </div>
        </div>
        </Card>
        <Card title={t('assignments.panel.proctors')} icon="proctor">
        <div>
          <div className="field__label">{t('assignments.proctors')}</div>
          {proctors ? (
            <PickList items={proctors.map((u) => ({ id: u.id, label: u.full_name, hint: u.email }))} selected={proctorIds} onToggle={toggleProctor} placeholder={t('assignments.searchProctors')} maxHeight={160} />
          ) : (
            <Field label={t('assignments.manualIds')} htmlFor="as-proc" hint={t('assignments.manualHint')}>
              <textarea id="as-proc" rows={2} value={manualProctors} onChange={(e) => setManualProctors(e.target.value)} />
            </Field>
          )}
        </div>
        </Card>
        <ErrorAlert error={error} onClose={() => setError(null)} />
      </div>
    </Modal>
  );
}
