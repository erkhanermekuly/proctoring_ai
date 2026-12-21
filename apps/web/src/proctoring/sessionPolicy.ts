/**
 * Замороженная политика обработки попытки (план, P0-01): профиль, версия политики и хэш
 * конфигурации. Сервер фиксирует её при создании попытки и возвращает при старте и
 * восстановлении; браузер запоминает её здесь и сверяет каждый следующий ответ.
 *
 * Неизвестный профиль не запоминается: без известной политики устройства не открываются,
 * события не ставятся в очередь и ничего не отправляется. Расхождение с ранее запомненной
 * политикой («политика потеряна») обрабатывается так же — интерфейс предлагает восстановление.
 */
export type ProcessingProfile = "SERVER_ASSISTED" | "LOCAL_ONLY" | "HYBRID_IDENTITY";

/**
 * Профили с обработкой на устройстве (ADR-013): после допуска HYBRID_IDENTITY ведёт себя как
 * LOCAL_ONLY — ни записи, ни Live View, ни медиа на сервер, только закрытая схема событий.
 */
export function isLocalProfile(profile: string | null | undefined): profile is "LOCAL_ONLY" | "HYBRID_IDENTITY" {
  return profile === "LOCAL_ONLY" || profile === "HYBRID_IDENTITY";
}

export interface AttemptPolicy {
  profile: ProcessingProfile;
  policyVersion: string | null;
  configHash: string | null;
}

/** Поля политики в ответах сервера (GET /sessions/{id}, /start, /sync-state). */
export interface PolicyFields {
  processing_profile?: string | null;
  policy_version?: string | null;
  config_hash?: string | null;
}

/** Версии политики, которые понимает эта сборка клиента. */
export const POLICY_VERSIONS: Readonly<Record<ProcessingProfile, string>> = {
  SERVER_ASSISTED: "server-1",
  LOCAL_ONLY: "local-1",
  HYBRID_IDENTITY: "hybrid-1",
};

const policies = new Map<string, AttemptPolicy>();
/** Попытки, которые в этой вкладке уже были локальными: обратно в серверный режим они не идут. */
const localAttempts = new Set<string>();
let deployment: ProcessingProfile | null = null;
const watchers = new Map<string, Set<(policy: AttemptPolicy | null) => void>>();

function store(sessionId: string, policy: AttemptPolicy | null): void {
  const known = policies.get(sessionId) ?? null;
  if (policy) policies.set(sessionId, policy);
  else policies.delete(sessionId);
  if (known === policy || (known && policy && samePolicy(known, policy))) return;
  watchers.get(sessionId)?.forEach((notify) => notify(policy));
}

/** Подписка на политику попытки: интерфейс узнаёт о её потере и предлагает восстановление. */
export function watchAttemptPolicy(sessionId: string, notify: (policy: AttemptPolicy | null) => void): () => void {
  const set = watchers.get(sessionId) ?? new Set();
  watchers.set(sessionId, set);
  set.add(notify);
  return () => {
    set.delete(notify);
    if (set.size === 0) watchers.delete(sessionId);
  };
}

/** Профиль развёртывания из `GET /processing-policy` (main.tsx узнаёт его до загрузки App). */
export function setDeploymentProfile(profile: ProcessingProfile | null): void {
  deployment = profile;
}

export function deploymentProfile(): ProcessingProfile | null {
  return deployment;
}

/**
 * Другая вкладка этого origin узнала, что развёртывание работает в режиме LOCAL_ONLY (план,
 * P0-03: старая вкладка осталась открытой после смены режима). Профиль только ужесточается;
 * запомненные серверные политики стираются — фоновые отправки этой вкладки прекращаются, а
 * интерфейс попытки предлагает восстановление.
 */
export function restrictDeploymentToLocal(): void {
  if (isLocalProfile(deployment)) return;
  deployment = "LOCAL_ONLY";
  for (const [sessionId, policy] of [...policies]) {
    if (policy.profile === "SERVER_ASSISTED") store(sessionId, null);
  }
}

/**
 * Разрешена ли этому origin серверная обработка медиа вообще. На развёртывании LOCAL_ONLY и при
 * неизвестном профиле — нет: старые очереди, клипы и запись не отправляются и не возобновляются.
 */
export function serverMediaAllowed(): boolean {
  return deployment === "SERVER_ASSISTED";
}

export function parseProfile(value: unknown): ProcessingProfile | null {
  return value === "SERVER_ASSISTED" || value === "LOCAL_ONLY" || value === "HYBRID_IDENTITY" ? value : null;
}

/**
 * Политика из ответа сервера или null, если профиль или его версия этой сборке неизвестны.
 * Попытки, созданные до появления политики, приходят без версии — это SERVER_ASSISTED.
 */
export function parsePolicy(fields: PolicyFields | null | undefined): AttemptPolicy | null {
  const profile = parseProfile(fields?.processing_profile);
  if (!profile) return null;
  const policyVersion = fields?.policy_version ?? null;
  if (isLocalProfile(profile) ? policyVersion !== POLICY_VERSIONS[profile] : policyVersion !== null && policyVersion !== POLICY_VERSIONS.SERVER_ASSISTED) {
    return null;
  }
  return { profile, policyVersion, configHash: fields?.config_hash ?? null };
}

export function samePolicy(left: AttemptPolicy, right: AttemptPolicy): boolean {
  return left.profile === right.profile && left.policyVersion === right.policyVersion && left.configHash === right.configHash;
}

/**
 * Запоминает политику попытки. Возвращает её, либо null, если ответ не содержит известной
 * политики или она расходится с уже запомненной: в обоих случаях запись удаляется (потеря).
 */
export function rememberAttemptPolicy(sessionId: string, fields: PolicyFields | null | undefined): AttemptPolicy | null {
  const next = parsePolicy(fields);
  const known = policies.get(sessionId);
  const downgraded = next?.profile === "SERVER_ASSISTED" && (localAttempts.has(sessionId) || isLocalProfile(deployment));
  if (!next || downgraded || (known && !samePolicy(known, next))) {
    store(sessionId, null);
    return null;
  }
  if (isLocalProfile(next.profile)) localAttempts.add(sessionId);
  store(sessionId, next);
  return policies.get(sessionId) ?? null;
}

/** Сверяет ответ восстановления с запомненной политикой; расхождение стирает её. */
export function confirmAttemptPolicy(sessionId: string, fields: PolicyFields | null | undefined): boolean {
  if (!policies.has(sessionId)) return false;
  return rememberAttemptPolicy(sessionId, fields) !== null;
}

export function attemptPolicy(sessionId: string): AttemptPolicy | null {
  return policies.get(sessionId) ?? null;
}

/** Попытка с обработкой на устройстве: LOCAL_ONLY или HYBRID_IDENTITY (закрытая схема событий). */
export function isLocalAttempt(sessionId: string): boolean {
  return isLocalProfile(policies.get(sessionId)?.profile);
}

/** Серверный канал (пакеты событий, клипы, запись, Live View) — только при известной политике. */
export function isServerAssisted(sessionId: string): boolean {
  return policies.get(sessionId)?.profile === "SERVER_ASSISTED" && serverMediaAllowed();
}

export function forgetAttemptPolicy(sessionId: string): void {
  store(sessionId, null);
}

/** Только для тестов. */
export function resetAttemptPolicies(): void {
  policies.clear();
  localAttempts.clear();
  watchers.clear();
  deployment = null;
}
