import { describe, it, expect, vi, beforeEach } from 'vitest';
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

describe('IdentityStep — эталонное фото «если оно доступно» (ТЗ §12)', () => {
  beforeEach(() => {
    vi.mocked(studentApi.identity).mockReset();
    vi.mocked(studentApi.identityReference).mockReset();
  });

  it('эталона нет → сразу liveness и пояснение, что это не нарушение; эталон не запрашивается', async () => {
    const eng = engine();
    eng.runIdentityCheck.mockResolvedValue({ result: 'passed', confidence: 0.9, quality_score: 0.9, model_version: 'fl', challenge: { kind: 'blink' } });
    vi.mocked(studentApi.identity).mockResolvedValue(passed as never);
    render(<IdentityStep session={session({ face_verification: true, reference_available: false })} engine={eng} stream={null} onUpdate={vi.fn()} />);

    expect(screen.getByText(/Эталонное фото не загружено/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^Проверить$/ }));
    await waitFor(() => expect(eng.runIdentityCheck).toHaveBeenCalled());
    expect(eng.runIdentityCheck.mock.calls[0]![0]).toBe('liveness_active');
    expect(studentApi.identityReference).not.toHaveBeenCalled();
  });

  it('эталон есть → face_verify получает фото с сервера и сверяет его локально', async () => {
    const photo = new Blob(['png'], { type: 'image/png' });
    vi.mocked(studentApi.identityReference).mockResolvedValue(photo);
    vi.mocked(studentApi.identity).mockResolvedValue(passed as never);
    const eng = engine();
    eng.runIdentityCheck.mockResolvedValue({ result: 'passed', confidence: 0.82, quality_score: 0.9, model_version: 'face_embedder-1.0', challenge: null });
    render(<IdentityStep session={session({ face_verification: true, reference_available: true })} engine={eng} stream={null} onUpdate={vi.fn()} />);

    expect(screen.queryByText(/Эталонное фото не загружено/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^Проверить$/ }));
    await waitFor(() => expect(eng.runIdentityCheck).toHaveBeenCalled());
    const [kind, opts] = eng.runIdentityCheck.mock.calls[0]!;
    expect(kind).toBe('face_verify');
    expect((opts as { referenceImage: Blob }).referenceImage).toBe(photo);
    await waitFor(() => expect(studentApi.identity).toHaveBeenCalledWith('s1', expect.objectContaining({ check_type: 'face_verify', confidence: 0.82 })));
  });

  it('эталон удалили после старта (404) → попытка не засчитывается, шаг переходит в liveness', async () => {
    const { ApiError } = await import('@/shared/api/client');
    vi.mocked(studentApi.identityReference).mockRejectedValue(new ApiError(404, { error: { code: 'not_found', message: 'нет' } } as never, 'Not Found'));
    const eng = engine();
    render(<IdentityStep session={session({ face_verification: true, reference_available: true })} engine={eng} stream={null} onUpdate={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: /^Проверить$/ }));
    await waitFor(() => expect(screen.getByText(/Эталонное фото не загружено/)).toBeInTheDocument());
    expect(studentApi.identity).not.toHaveBeenCalled();
    expect(eng.runIdentityCheck).not.toHaveBeenCalled();
  });

  it('пока модели грузятся, проверку запустить нельзя — иначе ушла бы пустая попытка', () => {
    render(<IdentityStep session={session({ face_verification: true, reference_available: true })} engine={null} engineLoading stream={null} onUpdate={vi.fn()} />);
    const btn = screen.getByRole('button', { name: /Готовим проверку/ });
    expect(btn).toBeDisabled();
    fireEvent.click(btn);
    expect(studentApi.identity).not.toHaveBeenCalled();
    expect(studentApi.identityReference).not.toHaveBeenCalled();
  });
});
