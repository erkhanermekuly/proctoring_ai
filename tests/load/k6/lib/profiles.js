// Профили нагрузки (ТЗ §24: k6 сценарии 500, 1k, 5k, 10k). PROFILE=smoke|500|1k|5k|10k
export const PROFILES = {
  smoke: { vus: 50, rampUp: '1m', hold: '3m', rampDown: '30s', wsVus: 50 },
  '500': { vus: 500, rampUp: '5m', hold: '20m', rampDown: '2m', wsVus: 500 },
  '1k': { vus: 1000, rampUp: '8m', hold: '30m', rampDown: '3m', wsVus: 1000 },
  '5k': { vus: 5000, rampUp: '15m', hold: '40m', rampDown: '5m', wsVus: 5000 },
  '10k': { vus: 10000, rampUp: '25m', hold: '60m', rampDown: '5m', wsVus: 10000 },
};

export function profile() {
  const name = __ENV.PROFILE || 'smoke';
  const p = PROFILES[name];
  if (!p) throw new Error(`unknown PROFILE=${name} (smoke|500|1k|5k|10k)`);
  return { name, ...p };
}

export function stagesFor(p, key = 'vus') {
  return [
    { duration: p.rampUp, target: p[key] },
    { duration: p.hold, target: p[key] },
    { duration: p.rampDown, target: 0 },
  ];
}

// Демо-пользователи: student{N}@example.edu / Demo-Pass-123! (создаются tests/load/seed_users.py)
export function studentCredentials(vu) {
  const n = ((vu - 1) % Number(__ENV.USER_COUNT || 500)) + 1;
  const email = n === 1 && (__ENV.USE_DEMO_STUDENT || 'false') === 'true' ? 'student@example.edu' : `student${n}@example.edu`;
  return { email, password: __ENV.STUDENT_PASSWORD || 'Demo-Pass-123!', organization: __ENV.ORG_SLUG || 'university' };
}

export function uuid() {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}
