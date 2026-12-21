/**
 * Область хранения и фоновые операции origin (план, P0-03).
 *
 * Данные режима LOCAL_ONLY лежат в собственных базах IndexedDB (`LOCAL_SCOPE_DATABASES`).
 * Очереди серверного режима (`LEGACY_MEDIA_DATABASES`: клипы и запись, пакеты событий) в новый
 * профиль не импортируются: на origin LOCAL_ONLY клиент их не открывает, не отправляет и не
 * удаляет — они остаются на устройстве как есть.
 *
 * При загрузке приложения и при входе:
 *  - снимаются service worker'ы origin — прежняя сборка или другое приложение на том же адресе
 *    не смогут выполнять фоновую синхронизацию и отдавать старый клиент из кэша;
 *  - остальным вкладкам сообщается профиль развёртывания. Вкладка, открытая до перехода на
 *    LOCAL_ONLY, ужесточает свой профиль: её отправки прекращаются, а попытка предлагает
 *    восстановление. Обратного перехода (LOCAL_ONLY → SERVER_ASSISTED) по сообщению нет.
 *
 * Вкладку со старой сборкой клиент остановить не может — её запросы закрывает сервер
 * (`403 MEDIA_DISABLED`, `app.middleware.LocalOnlyMediaMiddleware`).
 */
import { deploymentProfile, isLocalProfile, restrictDeploymentToLocal, type ProcessingProfile } from "./sessionPolicy";

/** Базы режима LOCAL_ONLY: журнал неподтверждённых событий и защищённый шаблон устройства. */
export const LOCAL_SCOPE_DATABASES = ["proctoring-local-events", "proctoring-identity"] as const;
/** Очереди серверного режима с медиа и пакетами событий: в LOCAL_ONLY не используются. */
export const LEGACY_MEDIA_DATABASES = ["proctoring-evidence", "proctoring-events"] as const;

const CHANNEL = "proctoring-processing-profile";

export interface ScopeReport {
  /** Сколько service worker'ов снято. */
  serviceWorkers: number;
  /** Имена старых очередей, которые есть на устройстве (не открывались и не менялись). */
  legacyQueues: string[];
}

interface ProfileMessage {
  type: "profile";
  profile: ProcessingProfile;
}

async function unregisterServiceWorkers(): Promise<number> {
  const container = typeof navigator === "undefined" ? undefined : navigator.serviceWorker;
  if (!container || typeof container.getRegistrations !== "function") return 0;
  try {
    const registrations = await container.getRegistrations();
    const results = await Promise.all(registrations.map((registration) => registration.unregister().catch(() => false)));
    return results.filter(Boolean).length;
  } catch {
    return 0;
  }
}

async function legacyQueues(): Promise<string[]> {
  if (typeof indexedDB === "undefined" || typeof indexedDB.databases !== "function") return [];
  try {
    const names = new Set((await indexedDB.databases()).map((database) => database.name));
    return LEGACY_MEDIA_DATABASES.filter((name) => names.has(name));
  } catch {
    return [];
  }
}

/**
 * Изолирует origin LOCAL_ONLY от фоновых операций прежних версий. На origin серверной
 * обработки ничего не делает. Старые очереди только перечисляются по имени.
 */
export async function isolateLocalOrigin(): Promise<ScopeReport> {
  if (!isLocalProfile(deploymentProfile())) return { serviceWorkers: 0, legacyQueues: [] };
  const [serviceWorkers, queues] = await Promise.all([unregisterServiceWorkers(), legacyQueues()]);
  return { serviceWorkers, legacyQueues: queues };
}

/**
 * Сообщает профиль развёртывания остальным вкладкам origin и слушает их. Возвращает функцию
 * отключения. Сообщение только ужесточает профиль получателя.
 */
export function shareDeploymentProfile(): () => void {
  if (typeof BroadcastChannel === "undefined") return () => undefined;
  let channel: BroadcastChannel;
  try {
    channel = new BroadcastChannel(CHANNEL);
  } catch {
    return () => undefined;
  }
  channel.onmessage = (event: MessageEvent<ProfileMessage>) => {
    if (event.data?.type === "profile" && isLocalProfile(event.data.profile)) restrictDeploymentToLocal();
  };
  const profile = deploymentProfile();
  if (profile) channel.postMessage({ type: "profile", profile } satisfies ProfileMessage);
  return () => channel.close();
}
