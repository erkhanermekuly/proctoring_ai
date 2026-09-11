// ---------------------------------------------------------------------------
// k6: полный REST-сценарий экзамена (ТЗ §18, §24, §29 «Load 500→10 000»).
//   login → GET /exams/available → POST /sessions → system-check → consent → identity (если требуется) → start →
//   цикл: PATCH answers (5 с), POST heartbeat (10 с), POST events батч ×5 (15 с) → POST submit.
// Запуск: docker run --rm -i --network host -v $PWD/tests/load/k6:/scripts:ro grafana/k6:0.54.0 run \
//           -e BASE_URL=http://localhost:8080 -e PROFILE=500 /scripts/exam-flow.js
// Thresholds (ТЗ §24): REST p95 < 500 мс, autosave p95 < 800 мс, ошибки < 1 %.
// ---------------------------------------------------------------------------
import http from 'k6/http';
import { check, sleep, group } from 'k6';
import { Trend, Rate, Counter } from 'k6/metrics';
import { profile, stagesFor, studentCredentials, uuid } from './lib/profiles.js';

const P = profile();
const BASE = (__ENV.BASE_URL || 'http://localhost:8080').replace(/\/$/, '');
const API = `${BASE}${__ENV.API_PREFIX || '/api/v1'}`;
const EXAM_MINUTES = Number(__ENV.EXAM_MINUTES || 10);   // длительность «экзамена» одного VU
const ANSWER_EVERY = 5, HEARTBEAT_EVERY = 10, EVENTS_EVERY = 15;

export const autosaveLatency = new Trend('autosave_latency', true);
export const heartbeatLatency = new Trend('heartbeat_latency', true);
export const eventsLatency = new Trend('events_batch_latency', true);
export const loginLatency = new Trend('login_latency', true);
export const sessionStartLatency = new Trend('session_start_latency', true);
export const flowErrors = new Rate('flow_errors');
export const answersLost = new Counter('answers_rejected');
export const sessionsCompleted = new Counter('sessions_completed');

export const options = {
  scenarios: {
    exam: {
      executor: 'ramping-vus',
      startVUs: 0,
      stages: stagesFor(P, 'vus'),
      gracefulRampDown: '2m',
      gracefulStop: '2m',
    },
  },
  thresholds: {
    'http_req_duration{kind:rest}': ['p(95)<500'],
    'http_req_failed{kind:rest}': ['rate<0.01'],
    autosave_latency: ['p(95)<800'],
    heartbeat_latency: ['p(95)<500'],
    events_batch_latency: ['p(95)<500'],
    flow_errors: ['rate<0.01'],
    checks: ['rate>0.99'],
  },
  summaryTrendStats: ['avg', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
  tags: { profile: P.name },
};

function hdr(token, extra = {}) {
  return { headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'X-Correlation-Id': uuid(), ...extra }, tags: { kind: 'rest' } };
}

function ok(res, name, expected = [200, 201]) {
  const good = check(res, { [`${name} status`]: (r) => expected.includes(r.status) });
  if (!good) {
    flowErrors.add(1);
    if (__ENV.DEBUG) console.log(`${name} -> ${res.status} ${String(res.body).slice(0, 200)}`);
  } else {
    flowErrors.add(0);
  }
  return good;
}

function jsonOrNull(res) {
  try { return res.json(); } catch (e) { return null; }
}

// Ищем экзамен: доступные назначения студента (assignments) → exam_id
function pickExam(list) {
  const items = Array.isArray(list) ? list : (list && (list.items || list.data || list.results)) || [];
  const wanted = __ENV.EXAM_ID;
  const cand = items.find((e) => !wanted || e.exam_id === wanted || e.id === wanted) || items[0];
  if (!cand) return null;
  return cand.exam_id || (cand.exam && cand.exam.id) || cand.id;
}

export default function () {
  const creds = studentCredentials(__VU);
  let token;

  group('login', () => {
    const res = http.post(`${API}/auth/login`, JSON.stringify(creds), { headers: { 'Content-Type': 'application/json' }, tags: { kind: 'rest', name: 'login' } });
    loginLatency.add(res.timings.duration);
    if (!ok(res, 'login')) return;
    token = (jsonOrNull(res) || {}).access_token;
  });
  if (!token) { sleep(5); return; }

  let examId;
  group('exams', () => {
    const res = http.get(`${API}/exams/available`, hdr(token, { }));
    if (!ok(res, 'exams/available')) return;
    examId = pickExam(jsonOrNull(res));
    check(examId, { 'exam available': (v) => !!v });
  });
  if (!examId) { flowErrors.add(1); sleep(5); return; }

  let session;
  group('session-setup', () => {
    const t0 = Date.now();
    let res = http.post(`${API}/sessions`, JSON.stringify({ exam_id: examId, idempotency_key: uuid() }), hdr(token, { 'Idempotency-Key': uuid() }));
    if (!ok(res, 'POST /sessions', [200, 201, 409])) return;
    session = jsonOrNull(res);
    if (!session || !session.id) return;
    const sid = session.id;

    // SystemCheckIn (apps/api/app/schemas/sessions.py)
    res = http.post(`${API}/sessions/${sid}/system-check`, JSON.stringify({
      browser: { ok: true, name: 'Chrome', version: '128' }, camera: { ok: true }, mic: { ok: true }, screen: { ok: true }, network: { ok: true, rtt_ms: 40 },
      performance: { ok: true, bench_ms: 120 }, ai_backend: __VU % 5 === 0 ? 'wasm' : 'webgpu', ai_fallback: __VU % 5 === 0, passed: true,
      client_info: { user_agent: 'k6', platform: 'load-test' },
    }), hdr(token));
    ok(res, 'system-check', [200, 201, 204]);

    res = http.post(`${API}/sessions/${sid}/consent`, JSON.stringify({ accepted: true, notice_version: (session.requirements && session.requirements.consent_notice_version) || '2026-09', scopes: ['camera', 'mic', 'screen', 'biometric'] }), hdr(token));
    ok(res, 'consent', [200, 201, 204]);

    const after = jsonOrNull(res) || {};
    if ((after.status === 'IDENTITY_CHECK') || (session.requirements && session.requirements.require_identity) || __ENV.IDENTITY === 'true') {
      // IdentityCheckIn: face_verify + liveness_active (ТЗ §12)
      res = http.post(`${API}/sessions/${sid}/identity`, JSON.stringify({ check_type: 'face_verify', confidence: 0.93, quality_score: 0.9, model_version: 'face_embedder-1.0', client_result: 'passed' }), hdr(token));
      ok(res, 'identity face', [200]);
      res = http.post(`${API}/sessions/${sid}/identity`, JSON.stringify({ check_type: 'liveness_active', confidence: 0.95, quality_score: 0.9, challenge: { kind: 'blink' }, client_result: 'passed' }), hdr(token));
      ok(res, 'identity liveness', [200]);
    }

    res = http.post(`${API}/sessions/${sid}/start`, null, hdr(token));
    sessionStartLatency.add(Date.now() - t0);
    if (!ok(res, 'start', [200, 201])) { session = null; return; }
    session = Object.assign(session, jsonOrNull(res) || {});
  });
  if (!session || !session.id) { sleep(5); return; }
  const sid = session.id;

  // Экзаменационный цикл
  const started = Date.now();
  const deadline = started + EXAM_MINUTES * 60 * 1000;
  let tick = 0, seq = 0, eventSeq = 0;
  const questions = (session.questions || []).map((q) => ({ id: q.question_id, type: q.question_type, options: q.options || [] }));
  const answerFor = (q, tick) => {
    if (!q) return { text: `answer-${tick}` };
    if (q.type === 'single_choice' || q.type === 'true_false') return { option_id: q.options.length ? q.options[tick % q.options.length].id : null };
    if (q.type === 'multiple_choice') return { option_ids: q.options.slice(0, 1 + (tick % 2)).map((o) => o.id) };
    if (q.type === 'numeric') return { value: String(tick % 10) };
    return { text: `answer-${tick}` };
  };
  while (Date.now() < deadline) {
    tick += 1;
    const now = new Date().toISOString();
    if (tick % ANSWER_EVERY === 0) {
      const q = questions.length ? questions[tick % questions.length] : null;
      const qid = q ? q.id : `q-${(tick / ANSWER_EVERY) % 20}`;
      // AnswerBatchIn: answer — JSON по типу вопроса, idempotency_key — уникален на ревизию (ТЗ §11, §23)
      const body = { answers: [{ question_id: qid, answer: answerFor(q, tick), idempotency_key: uuid().replace(/-/g, ''), client_timestamp: now }], source: 'online' };
      const res = http.patch(`${API}/sessions/${sid}/answers`, JSON.stringify(body), hdr(token, { 'Idempotency-Key': uuid() }));
      autosaveLatency.add(res.timings.duration);
      if (!ok(res, 'answers', [200, 202, 204])) answersLost.add(1);
    }
    if (tick % HEARTBEAT_EVERY === 0) {
      seq += 1;
      const res = http.post(`${API}/sessions/${sid}/heartbeat`, JSON.stringify({ seq, last_event_seq: eventSeq, client_time: now, sensor_status: { camera: 'ok', mic: 'ok', screen_share: 'ok', network: 'ok', fullscreen: 'ok', ai_backend: 'wasm', ai_fps: 6, ai_fallback: false } }), hdr(token));
      heartbeatLatency.add(res.timings.duration);
      ok(res, 'heartbeat', [200, 204]);
    }
    if (tick % EVENTS_EVERY === 0) {
      const events = [];
      for (let i = 0; i < 5; i++) {
        eventSeq += 1;
        // event_type из каталога ТЗ §34 (packages/contracts/events.json); severity по умолчанию — из каталога
        const types = [['TAB_HIDDEN', 'client_browser'], ['FACE_MISSING', 'client_ai'], ['HEAD_AWAY', 'client_ai'], ['GAZE_AWAY', 'client_ai'], ['VOICE_ACTIVITY', 'client_ai']];
        const [etype, esource] = types[(eventSeq + __VU) % types.length];
        const startedAt = new Date(Date.now() - 6000).toISOString();
        events.push({ client_event_id: uuid(), seq: eventSeq, event_type: etype, source: esource, detector: null, model_version: 'k6',
          confidence: 0.6 + (eventSeq % 4) / 10, quality_score: 0.85, started_at: startedAt, ended_at: now, payload: { tick } });
      }
      const res = http.post(`${API}/sessions/${sid}/events`, JSON.stringify({ events, client_time: now }), hdr(token));
      eventsLatency.add(res.timings.duration);
      ok(res, 'events batch', [200, 202, 207]);
    }
    sleep(1);
  }

  group('submit', () => {
    const res = http.post(`${API}/sessions/${sid}/submit`, JSON.stringify({ confirm: true }), hdr(token, { 'Idempotency-Key': uuid() }));
    if (ok(res, 'submit', [200, 202])) sessionsCompleted.add(1);
  });
  sleep(2);
}

export function handleSummary(data) {
  const m = data.metrics;
  const g = (name, stat) => (m[name] && m[name].values && m[name].values[stat] !== undefined ? m[name].values[stat].toFixed(1) : 'n/a');
  const lines = [
    `profile=${P.name} vus=${P.vus}`,
    `REST p95=${g('http_req_duration{kind:rest}', 'p(95)')}ms (SLO<500) failed=${g('http_req_failed{kind:rest}', 'rate')}`,
    `autosave p95=${g('autosave_latency', 'p(95)')}ms (SLO<800)  heartbeat p95=${g('heartbeat_latency', 'p(95)')}ms  events p95=${g('events_batch_latency', 'p(95)')}ms`,
    `sessions_completed=${g('sessions_completed', 'count')} answers_rejected=${g('answers_rejected', 'count')} flow_errors=${g('flow_errors', 'rate')}`,
  ];
  return { stdout: lines.join('\n') + '\n', [`summary-exam-flow-${P.name}.json`]: JSON.stringify(data, null, 2) };
}
