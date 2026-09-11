import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { studentApi, type SessionOut } from '../../api';
import { Card } from '@/shared/ui/Card';
import { Button } from '@/shared/ui/Button';
import { Alert } from '@/shared/ui/Alert';
import { Icon, type IconName } from '@/shared/ui/Icon';
import { api } from '@/shared/api/client';
import { useToast } from '@/shared/ui/Toast';

interface CheckItem { key: string; state: 'ok' | 'warn' | 'fail'; detail?: string; icon: IconName }

const ICONS: Record<string, IconName> = { camera: 'camera', mic: 'mic', browser: 'globe', screen: 'screen', network: 'network', performance: 'zap', ai: 'ai' };

async function fallbackSystemCheck(): Promise<Record<string, unknown>> {
  const ua = navigator.userAgent;
  const chrome = /Chrome\/(\d+)/.exec(ua);
  const edge = /Edg\/(\d+)/.exec(ua);
  const firefox = /Firefox\/(\d+)/.exec(ua);
  const browser = {
    ok: Boolean(chrome || edge),
    name: edge ? 'Edge' : chrome ? 'Chrome' : firefox ? 'Firefox' : 'other',
    version: (edge ?? chrome ?? firefox)?.[1] ?? null,
    warning: firefox ? 'firefox' : !(chrome || edge) ? 'unsupported' : null,
  };
  let camera = { ok: false, error: 'no_media' as string | null };
  let mic = { ok: false, error: 'no_media' as string | null };
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 640 }, height: { ideal: 480 } }, audio: true });
    camera = { ok: stream.getVideoTracks().length > 0, error: null };
    mic = { ok: stream.getAudioTracks().length > 0, error: null };
    stream.getTracks().forEach((tr) => tr.stop());
  } catch (e) {
    camera = { ok: false, error: (e as Error).name };
    mic = { ok: false, error: (e as Error).name };
  }
  const started = performance.now();
  let rtt: number | null = null;
  try {
    await api.get('/time');
    rtt = Math.round(performance.now() - started);
  } catch {
    rtt = null;
  }
  const t0 = performance.now();
  let acc = 0;
  for (let i = 0; i < 2e6; i++) acc += Math.sqrt(i);
  const bench = performance.now() - t0;
  const gpu = 'gpu' in navigator;
  return {
    camera,
    mic,
    browser,
    screen: { ok: typeof navigator.mediaDevices?.getDisplayMedia === 'function', width: screen.width, height: screen.height, displayMediaSupported: typeof navigator.mediaDevices?.getDisplayMedia === 'function' },
    network: { ok: rtt !== null, rtt_ms: rtt, online: navigator.onLine },
    performance: { ok: bench < 400, bench_ms: Math.round(bench), cores: navigator.hardwareConcurrency ?? null },
    ai_backend: gpu ? 'webgpu' : 'wasm',
    ai_fallback: !gpu,
    passed: camera.ok && mic.ok && browser.ok && rtt !== null,
    client_info: { user_agent: ua, language: navigator.language, platform: navigator.platform, screen: `${screen.width}x${screen.height}`, acc },
  };
}

export function SystemCheckStep({ session, onDone }: { session: SessionOut; onDone: (s: SessionOut) => void }) {
  const { t } = useTranslation(['student', 'common']);
  const toast = useToast();
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<Record<string, unknown> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const req = session.requirements;

  async function run() {
    setRunning(true);
    setError(null);
    try {
      let res: Record<string, unknown>;
      try {
        const mod = (await import('@proctoring/client-ai')) as unknown as { runSystemCheck?: (o: Record<string, unknown>) => Promise<Record<string, unknown>> };
        res = mod.runSystemCheck
          ? await mod.runSystemCheck({
              ping: async () => {
                const s = performance.now();
                await api.get('/time');
                return performance.now() - s;
              },
            })
          : await fallbackSystemCheck();
      } catch {
        res = await fallbackSystemCheck();
      }
      const cam = res.camera as { ok: boolean };
      const mic = res.mic as { ok: boolean };
      const scr = res.screen as { ok: boolean };
      const passed = (!req.require_camera || cam.ok) && (!req.require_mic || mic.ok) && (!req.require_screen_share || scr.ok) && Boolean((res.browser as { ok: boolean }).ok);
      const payload = { ...res, passed };
      setResult(payload);
      const s = await studentApi.systemCheck(session.id, payload);
      if (passed) {
        toast.success(t('system.passed'));
        onDone(s);
      } else {
        toast.warning(t('system.notPassed'), t('system.fixHint'));
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setRunning(false);
    }
  }

  const items: CheckItem[] = result
    ? [
        { key: 'camera', state: (result.camera as { ok: boolean }).ok ? 'ok' : req.require_camera ? 'fail' : 'warn', detail: (result.camera as { error?: string | null }).error ?? undefined, icon: ICONS.camera! },
        { key: 'mic', state: (result.mic as { ok: boolean }).ok ? 'ok' : req.require_mic ? 'fail' : 'warn', icon: ICONS.mic! },
        {
          key: 'browser',
          state: (result.browser as { ok: boolean }).ok ? 'ok' : (result.browser as { warning?: string | null }).warning === 'firefox' ? 'warn' : 'fail',
          detail: `${(result.browser as { name: string }).name} ${(result.browser as { version: string | null }).version ?? ''}`,
          icon: ICONS.browser!,
        },
        { key: 'screen', state: (result.screen as { ok: boolean }).ok ? 'ok' : req.require_screen_share ? 'fail' : 'warn', icon: ICONS.screen! },
        { key: 'network', state: (result.network as { ok: boolean }).ok ? 'ok' : 'fail', detail: (result.network as { rtt_ms?: number | null }).rtt_ms ? `${(result.network as { rtt_ms: number }).rtt_ms} ms` : undefined, icon: ICONS.network! },
        { key: 'performance', state: (result.performance as { ok: boolean }).ok ? 'ok' : 'warn', detail: `${(result.performance as { bench_ms?: number }).bench_ms ?? ''} ms`, icon: ICONS.performance! },
        { key: 'ai', state: result.ai_fallback ? 'warn' : 'ok', detail: t('system.backend', { backend: String(result.ai_backend) }), icon: ICONS.ai! },
      ]
    : [];

  const browserWarning = result ? (result.browser as { warning?: string | null }).warning : null;

  return (
    <Card title={t('system.title')} icon="monitor" ornament>
      <p className="muted">{t('system.hint')}</p>
      <Alert kind="info" title={t('system.allowAccess')} />
      {error && <Alert kind="error" title={error} />}

      {items.length > 0 && (
        <ul className="check-list">
          {items.map((i) => (
            <li key={i.key} className={`check-list__item check-list__item--${i.state}`}>
              <span className="check-list__icon">
                <Icon name={i.icon} size={18} />
              </span>
              <span className="check-list__body">
                <span className="check-list__name">{t(`system.${i.key}`)}</span>
                {i.detail && <span className="check-list__detail"> — {i.detail}</span>}
              </span>
              <Icon name={i.state === 'ok' ? 'success' : i.state === 'warn' ? 'warning' : 'error'} size={18} />
            </li>
          ))}
        </ul>
      )}

      {result?.ai_fallback ? <Alert kind="info" title={t('system.fallback')} /> : null}
      {browserWarning === 'unsupported' && <Alert kind="error" title={t('system.unsupported')} />}
      {browserWarning === 'firefox' && <Alert kind="warning" title={t('system.firefox')} />}

      <div className="row gap" style={{ marginTop: 'var(--s-4)' }}>
        <Button variant="primary" size="lg" icon="refresh" onClick={run} loading={running}>
          {running ? t('system.running') : result ? t('common:common.retry') : t('system.run')}
        </Button>
      </div>
    </Card>
  );
}
