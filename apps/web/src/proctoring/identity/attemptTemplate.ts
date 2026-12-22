/**
 * Опорный шаблон непрерывности попытки HYBRID_IDENTITY (ADR-013, HYB-04). Он живёт только в
 * памяти отдельного воркера этой вкладки: не сохраняется, не отправляется и привязан к одной
 * попытке. Стирается при завершении попытки, выходе, потере политики и при начале другой
 * попытки; перезагрузка вкладки уничтожает его вместе с воркером.
 */
import { LocalIdentity } from "./localIdentity";

export interface AttemptTemplate {
  readonly sessionId: string;
  readonly identity: Pick<LocalIdentity, "remember" | "verifyRemembered" | "stop">;
  /** Шаблон построен; false — кадры не согласованы или модель недоступна. */
  readonly ready: Promise<boolean>;
}

let current: AttemptTemplate | null = null;

/** Строит шаблон попытки из согласованных кадров; прежний шаблон (любой попытки) стирается. */
export function holdAttemptTemplate(
  sessionId: string,
  crops: ArrayBuffer[],
  create: () => AttemptTemplate["identity"] = () => new LocalIdentity(),
): AttemptTemplate {
  releaseAttemptTemplate();
  const identity = create();
  const ready = identity.remember(sessionId, crops).then(
    (result) => result.ok,
    () => false,
  );
  const held: AttemptTemplate = { sessionId, identity, ready };
  current = held;
  void ready.then((ok) => {
    if (!ok && current === held) releaseAttemptTemplate();
  });
  return held;
}

export function attemptTemplate(sessionId: string): AttemptTemplate | null {
  return current?.sessionId === sessionId ? current : null;
}

/** Без аргумента стирает шаблон любой попытки (выход из учётной записи). */
export function releaseAttemptTemplate(sessionId?: string): void {
  if (!current || (sessionId !== undefined && current.sessionId !== sessionId)) return;
  const { identity } = current;
  current = null;
  identity.stop();
}
