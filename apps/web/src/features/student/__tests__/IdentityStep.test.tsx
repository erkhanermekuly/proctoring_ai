import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { registerBundle } from '@/shared/i18n';
import ru from '../locales/ru.json';
import kk from '../locales/kk.json';
import en from '../locales/en.json';
import { IdentityStep } from '../exam/steps/IdentityStep';
import type { SessionOut } from '../api';
import type { EngineHandle } from '../exam/proctoringAdapter';

vi.mock('../api', async () => {
  const actual = await vi.importActual<typeof import('../api')>('../api');
  return { ...actual, studentApi: { ...actual.studentApi, identity: vi.fn(), identityReference: vi.fn() } };
});
import { studentApi } from '../api';

registerBundle('student', { ru, kk, en });

function session(identity: Record<string, unknown>): SessionOut {
  return { id: 's1', requirements: { identity, model_versions: {} } } as unknown as SessionOut;
}

function engine(): EngineHandle & { runIdentityCheck: ReturnType<typeof vi.fn> } {
  return { runIdentityCheck: vi.fn() } as unknown as EngineHandle & { runIdentityCheck: ReturnType<typeof vi.fn> };
}

const passed = { check: { result: 'passed', quality_score: 0.9, confidence: 0.9 }, identity_status: 'VERIFIED', session_status: 'READY', attempts: 1, max_attempts: 5, next_challenge: null, message: 'Проверка пройдена' };
const faceOkWaitLiveness = { ...passed, identity_status: 'RETRY', session_status: 'IDENTITY_CHECK', message: 'Лицо подтверждено. Выполните проверку liveness' };
const faceResult = { result: 'passed', confidence: 0.62, quality_score: 0.9, model_version: 'face_api-0.22.2', challenge: null };
const presenceResult = { result: 'passed', confidence: 0.95, quality_score: 0.9, model_version: 'face_api-0.22.2', challenge: null };

describe('IdentityStep — проверка одним снимком, без действий студента (ТЗ §12, ADR-024)', () => {
  beforeEach(() => {
    vi.mocked(studentApi.identity).mockReset();
    vi.mocked(studentApi.identityReference).mockReset();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('эталон есть → за один прогон сверка с фото и присутствие; второго нажатия нет, задания «моргните» нет', async () => {
    const photo = new Blob(['png'], { type: 'image/png' });
    vi.mocked(studentApi.identityReference).mockResolvedValue(photo);
    vi.mocked(studentApi.identity).mockResolvedValueOnce(faceOkWaitLiveness as never).mockResolvedValueOnce(passed as never);
    const eng = engine();
    eng.runIdentityCheck.mockResolvedValueOnce(faceResult).mockResolvedValueOnce(presenceResult);
    const onUpdate = vi.fn();
    render(<IdentityStep session={session({ face_verification: true, reference_available: true, liveness: 'passive' })} engine={eng} stream={null} onUpdate={onUpdate} />);

    expect(screen.queryByText(/Моргните/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^Проверить$/ }));
    await waitFor(() => expect(studentApi.identity).toHaveBeenCalledTimes(2));

    const [k1, opts] = eng.runIdentityCheck.mock.calls[0]!;
    expect(k1).toBe('face_verify');
    expect((opts as { referenceImage: Blob }).referenceImage).toBe(photo);
    expect(eng.runIdentityCheck.mock.calls[1]![0]).toBe('liveness_passive');
    expect(studentApi.identity).toHaveBeenNthCalledWith(1, 's1', expect.objectContaining({ check_type: 'face_verify', confidence: 0.62, model_version: 'face_api-0.22.2' }));
    expect(studentApi.identity).toHaveBeenNthCalledWith(2, 's1', expect.objectContaining({ check_type: 'liveness_passive', client_result: 'passed' }));
    expect(onUpdate).toHaveBeenLastCalledWith({ identity_status: 'VERIFIED', status: 'READY' });
  });

  it('эталона нет → только присутствие; эталон не запрашивается, студенту объяснено, что это не нарушение', async () => {
    const eng = engine();
    eng.runIdentityCheck.mockResolvedValue(presenceResult);
    vi.mocked(studentApi.identity).mockResolvedValue(passed as never);
    render(<IdentityStep session={session({ face_verification: true, reference_available: false, liveness: 'passive' })} engine={eng} stream={null} onUpdate={vi.fn()} />);

    expect(screen.getByText(/Эталонное фото не загружено/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^Проверить$/ }));
    await waitFor(() => expect(studentApi.identity).toHaveBeenCalledTimes(1));
    expect(eng.runIdentityCheck).toHaveBeenCalledTimes(1);
    expect(eng.runIdentityCheck.mock.calls[0]![0]).toBe('liveness_passive');
    expect(studentApi.identityReference).not.toHaveBeenCalled();
  });

  it('сверка не пройдена → прогон останавливается, присутствие не проверяется, кнопка предлагает повторить', async () => {
    vi.mocked(studentApi.identityReference).mockResolvedValue(new Blob(['png']));
    const retry = { ...passed, check: { result: 'retry', quality_score: 0.2, confidence: null }, identity_status: 'RETRY', session_status: 'IDENTITY_CHECK', message: 'Не удалось выполнить проверку' };
    vi.mocked(studentApi.identity).mockResolvedValue(retry as never);
    const eng = engine();
    eng.runIdentityCheck.mockResolvedValue({ result: 'retry', confidence: null, quality_score: 0.2, model_version: 'face_api-0.22.2', challenge: null, reason: 'no_face' });
    render(<IdentityStep session={session({ face_verification: true, reference_available: true, liveness: 'passive' })} engine={eng} stream={null} onUpdate={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: /^Проверить$/ }));
    await waitFor(() => expect(studentApi.identity).toHaveBeenCalledTimes(1));
    expect(eng.runIdentityCheck).toHaveBeenCalledTimes(1);
    expect(await screen.findByRole('button', { name: /Повторить/ })).toBeInTheDocument();
  });

  it('liveness = active в политике → задание «моргните» показывается и выполняется активная проверка', async () => {
    vi.mocked(studentApi.identityReference).mockResolvedValue(new Blob(['png']));
    vi.mocked(studentApi.identity).mockResolvedValueOnce(faceOkWaitLiveness as never).mockResolvedValueOnce(passed as never);
    const eng = engine();
    eng.runIdentityCheck.mockResolvedValueOnce(faceResult).mockResolvedValueOnce({ ...presenceResult, challenge: { kind: 'blink' } });
    render(<IdentityStep session={session({ face_verification: true, reference_available: true, liveness: 'active' })} engine={eng} stream={null} onUpdate={vi.fn()} />);

    expect(screen.getByText(/Моргните/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^Проверить$/ }));
    await waitFor(() => expect(studentApi.identity).toHaveBeenCalledTimes(2));
    expect(eng.runIdentityCheck.mock.calls[1]![0]).toBe('liveness_active');
    expect(studentApi.identity).toHaveBeenLastCalledWith('s1', expect.objectContaining({ check_type: 'liveness_active', challenge: expect.objectContaining({ kind: 'blink' }) }));
  });

  it('камера и модели готовы → проверка запускается сама, без нажатия', async () => {
    vi.useFakeTimers();
    const eng = engine();
    eng.runIdentityCheck.mockResolvedValue(presenceResult);
    vi.mocked(studentApi.identity).mockResolvedValue(passed as never);
    render(<IdentityStep session={session({ face_verification: false, liveness: 'passive' })} engine={eng} stream={null} onUpdate={vi.fn()} />);

    expect(eng.runIdentityCheck).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1300);
    expect(eng.runIdentityCheck).toHaveBeenCalledTimes(1);
    expect(eng.runIdentityCheck.mock.calls[0]![0]).toBe('liveness_passive');
  });

  it('пока модели грузятся, проверка не запускается ни сама, ни по кнопке — иначе ушла бы пустая попытка', async () => {
    vi.useFakeTimers();
    render(<IdentityStep session={session({ face_verification: true, reference_available: true })} engine={null} engineLoading stream={null} onUpdate={vi.fn()} />);
    const btn = screen.getByRole('button', { name: /Готовим проверку/ });
    expect(btn).toBeDisabled();
    fireEvent.click(btn);
    await vi.advanceTimersByTimeAsync(3000);
    expect(studentApi.identity).not.toHaveBeenCalled();
    expect(studentApi.identityReference).not.toHaveBeenCalled();
  });
});
