/**
 * Автовыход по бездействию (ТЗ §22): если пользователь ничего не делает дольше лимита,
 * сеанс закрывается и он возвращается на страницу входа с объяснением причины.
 *
 * Активностью считается только ввод — указатель, клавиши, прокрутка, касание. Фоновые
 * запросы приложения (списки обновляются сами каждые 10–20 с) намеренно не продлевают
 * сеанс: иначе открытая вкладка на пустом рабочем месте оставалась бы авторизованной вечно.
 *
 * На экране экзамена хук отключается: студент может долго думать над заданием, не касаясь
 * мыши и клавиатуры, а время там ограничивает дедлайн сессии, а не простой.
 */
import { useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from './store';

/** 30 минут бездействия — после этого сеанс закрывается. */
export const IDLE_LIMIT_MS = 30 * 60_000;

const EVENTS = ['pointerdown', 'keydown', 'wheel', 'touchstart', 'scroll'] as const;
/** События ввода идут потоком; отметку активности обновляем не чаще раза в секунду. */
const MARK_THROTTLE_MS = 1000;

export function useIdleLogout({ disabled = false, limitMs = IDLE_LIMIT_MS }: { disabled?: boolean; limitMs?: number } = {}): void {
  const status = useAuth((s) => s.status);
  const logout = useAuth((s) => s.logout);
  const navigate = useNavigate();
  const lastRef = useRef(Date.now());

  useEffect(() => {
    if (disabled || status !== 'authenticated') return;
    lastRef.current = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let done = false;

    const expire = () => {
      if (done) return;
      done = true;
      void logout().finally(() => navigate('/login', { replace: true, state: { reason: 'idle' } }));
    };

    const arm = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(expire, limitMs);
    };

    const mark = () => {
      const now = Date.now();
      if (now - lastRef.current < MARK_THROTTLE_MS) return;
      lastRef.current = now;
      arm();
    };

    // в скрытой вкладке браузер замедляет таймеры, поэтому при возврате сверяем фактическое время
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return;
      if (Date.now() - lastRef.current >= limitMs) expire();
      else arm();
    };

    arm();
    EVENTS.forEach((e) => window.addEventListener(e, mark, { passive: true }));
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      if (timer) clearTimeout(timer);
      EVENTS.forEach((e) => window.removeEventListener(e, mark));
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [disabled, status, limitMs, logout, navigate]);
}
