import { useTranslation } from 'react-i18next';
import { api } from '@/shared/api/client';
import { useApi } from '@/shared/hooks/useApi';
import { Card, PageHeader, EmptyState } from '@/shared/ui/Card';
import { Button } from '@/shared/ui/Button';
import { Badge } from '@/shared/ui/Badge';
import { CardsSkeleton } from '@/shared/ui/Skeleton';
import { Icon } from '@/shared/ui/Icon';
import { useToast } from '@/shared/ui/Toast';
import { fmtDateTime } from '@/shared/utils/format';

interface Notification { id: string; channel: string; subject: string | null; body: string; status: string; created_at: string; read_at: string | null }

export function NotificationsPage() {
  const { t } = useTranslation();
  const toast = useToast();
  const { data, reload, loading } = useApi(() => api.get<{ items: Notification[] } | Notification[]>('/notifications'), [], { intervalMs: 60000 });
  const items = Array.isArray(data) ? data : (data?.items ?? []);
  const unread = items.filter((n) => !n.read_at);

  async function readAll() {
    try {
      await api.post('/notifications/read-all');
    } catch {
      await Promise.allSettled(unread.map((n) => api.post(`/notifications/${n.id}/read`)));
    }
    toast.success(t('common.save'));
    await reload();
  }

  return (
    <div className="page narrow">
      <PageHeader
        title={t('nav.notifications')}
        subtitle={unread.length ? `${t('common.total')}: ${unread.length}` : undefined}
        actions={unread.length > 0 && <Button icon="check" onClick={readAll}>{t('common.confirm')}</Button>}
      />
      {loading && !data && <CardsSkeleton count={2} />}
      {data && items.length === 0 && <EmptyState title={t('common.empty')} />}
      {items.map((n) => (
        <Card
          key={n.id}
          icon={n.channel === 'email' ? 'mail' : n.channel === 'sms' ? 'phone' : 'bell'}
          title={n.subject ?? t('nav.notifications')}
          tone={n.read_at ? undefined : 'warning'}
          actions={
            <div className="row gap-sm">
              {!n.read_at && <Badge tone="warning" dot>{t('common.yes')}</Badge>}
              {!n.read_at && (
                <Button size="sm" variant="ghost" icon="check" aria-label={t('common.confirm')} onClick={() => void api.post(`/notifications/${n.id}/read`).then(reload)} />
              )}
            </div>
          }
        >
          <p style={{ whiteSpace: 'pre-line' }}>{n.body}</p>
          <p className="muted xs row gap-sm">
            <Icon name="clock" size={13} />
            {fmtDateTime(n.created_at)}
          </p>
        </Card>
      ))}
    </div>
  );
}
