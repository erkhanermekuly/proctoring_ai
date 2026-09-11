import { describe, it, expect } from 'vitest';
import { mergeStatus, isNewerOrSameStatus } from '../exam/statusOrder';

describe('порядок статусов сессии (ТЗ §35) — защита от устаревших WS-сообщений', () => {
  it('устаревший READY не откатывает IN_PROGRESS', () => {
    expect(mergeStatus('IN_PROGRESS', 'READY')).toBe('IN_PROGRESS');
    expect(mergeStatus('IN_PROGRESS', 'SYSTEM_CHECK')).toBe('IN_PROGRESS');
  });
  it('прямые переходы применяются, offline/online равнозначны', () => {
    expect(mergeStatus('READY', 'IN_PROGRESS')).toBe('IN_PROGRESS');
    expect(mergeStatus('IN_PROGRESS', 'TEMP_OFFLINE')).toBe('TEMP_OFFLINE');
    expect(mergeStatus('TEMP_OFFLINE', 'IN_PROGRESS')).toBe('IN_PROGRESS');
    expect(mergeStatus('IN_PROGRESS', 'COMPLETED')).toBe('COMPLETED');
    expect(isNewerOrSameStatus('SUBMITTING', 'TERMINATED')).toBe(true);
  });
});
