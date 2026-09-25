import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../api', async () => {
  const actual = await vi.importActual<typeof import('../api')>('../api');
  return { ...actual, studentApi: { ...actual.studentApi, presign: vi.fn(), complete: vi.fn(), streamUpload: vi.fn() } };
});
import { studentApi } from '../api';
import { EvidenceUploader, type EvidenceClipLike } from '../exam/proctoringAdapter';

const clip = (): EvidenceClipLike => ({
  blob: new Blob(['clip'], { type: 'video/webm' }),
  mimeType: 'video/webm',
  codec: 'vp8',
  durationMs: 18000,
  startedAt: '2026-09-25T07:00:00.000Z',
  endedAt: '2026-09-25T07:00:18.000Z',
  triggerAt: '2026-09-25T07:00:10.000Z',
  preSeconds: 10,
  postSeconds: 8,
  sha256: 'a'.repeat(64),
  clientEventIds: ['ev-1', 'ev-2'],
});

const presigned = { media_id: 'm1', upload_mode: 'presigned' as const, upload: { url: 'http://localhost:9010/evidence/x', method: 'PUT', headers: {} }, stream_upload_path: '/media/m1/upload' };

/** Дать очереди догнать: внутри run() только промисы, таймеры включаются лишь при полном провале. */
const settle = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
};

describe('EvidenceUploader — доказательство доезжает даже без прямого доступа к хранилищу (ТЗ §16, ADR-025)', () => {
  beforeEach(() => {
    vi.mocked(studentApi.presign).mockReset();
    vi.mocked(studentApi.complete).mockReset();
    vi.mocked(studentApi.streamUpload).mockReset();
    vi.mocked(studentApi.presign).mockResolvedValue(presigned as never);
    vi.mocked(studentApi.complete).mockResolvedValue({} as never);
    vi.mocked(studentApi.streamUpload).mockResolvedValue({} as never);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('прямая загрузка в хранилище недоступна (смешанное содержимое) → клип уходит через backend с id событий', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
    new EvidenceUploader('s1').enqueue(clip());
    await settle();

    expect(studentApi.streamUpload).toHaveBeenCalledTimes(1);
    const [path, blob, filename, ids] = vi.mocked(studentApi.streamUpload).mock.calls[0]!;
    expect(path).toBe('/media/m1/upload');
    expect(blob).toBeInstanceOf(Blob);
    expect(filename).toBe('m1.webm');
    // без id событий сервер не свяжет клип с инцидентом
    expect(ids).toEqual(['ev-1', 'ev-2']);
  });

  it('хранилище ответило ошибкой (не 2xx) → тоже backend, клип не теряется', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 403, headers: { get: () => null } }));
    new EvidenceUploader('s1').enqueue(clip());
    await settle();

    expect(studentApi.streamUpload).toHaveBeenCalledTimes(1);
    expect(studentApi.complete).not.toHaveBeenCalled();
  });

  it('прямая загрузка прошла → завершение через complete, backend не задействован', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, status: 200, headers: { get: () => '"etag1"' } }));
    new EvidenceUploader('s1').enqueue(clip());
    await settle();

    expect(studentApi.complete).toHaveBeenCalledTimes(1);
    const [mediaId, body] = vi.mocked(studentApi.complete).mock.calls[0]!;
    expect(mediaId).toBe('m1');
    expect(body).toMatchObject({ sha256: 'a'.repeat(64), client_event_ids: ['ev-1', 'ev-2'] });
    expect(studentApi.streamUpload).not.toHaveBeenCalled();
  });

  it('сервер сам выбрал backend → id событий всё равно передаются', async () => {
    vi.mocked(studentApi.presign).mockResolvedValue({ ...presigned, upload_mode: 'backend_stream', upload: { url: null, method: 'PUT', headers: {} } } as never);
    vi.stubGlobal('fetch', vi.fn());
    new EvidenceUploader('s1').enqueue(clip());
    await settle();

    expect(fetch).not.toHaveBeenCalled();
    expect(vi.mocked(studentApi.streamUpload).mock.calls[0]![3]).toEqual(['ev-1', 'ev-2']);
  });

  it('окно записи из политики уходит в presign как есть', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, status: 200, headers: { get: () => null } }));
    new EvidenceUploader('s1').enqueue(clip());
    await settle();

    expect(studentApi.presign).toHaveBeenCalledWith(expect.objectContaining({ pre_seconds: 10, post_seconds: 8, client_event_ids: ['ev-1', 'ev-2'] }));
  });
});
