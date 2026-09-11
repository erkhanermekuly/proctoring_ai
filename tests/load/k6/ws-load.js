// ---------------------------------------------------------------------------
// k6: WebSocket-нагрузка (ТЗ §18, §24 «WS replicas / dedicated realtime tier»).
//   login → POST /sessions → start → WS /api/v1/ws/sessions/{id}: auth первым сообщением → heartbeat каждые 10 с,
//   ping каждые 20 с, замер задержки exam.time_sync (server_time vs локальное время) и heartbeat.ack.
// Запуск: docker run --rm -i --network host -v $PWD/tests/load/k6:/scripts:ro grafana/k6:0.54.0 run \
//           -e BASE_URL=http://localhost:8080 -e PROFILE=500 /scripts/ws-load.js
// ---------------------------------------------------------------------------
import http from 'k6/http';
import ws from 'k6/ws';
import { check, sleep } from 'k6';
import { Trend, Rate, Counter, Gauge } from 'k6/metrics';
import { profile, stagesFor, studentCredentials, uuid } from './lib/profiles.js';

const P = profile();
const BASE = (__ENV.BASE_URL || 'http://localhost:8080').replace(/\/$/, '');
const API = `${BASE}${__ENV.API_PREFIX || '/api/v1'}`;
const WS_BASE = (__ENV.WS_URL || BASE.replace(/^http/, 'ws')) + (__ENV.API_PREFIX || '/api/v1') + '/ws';
const HOLD_SECONDS = Number(__ENV.WS_HOLD_SECONDS || 300);

export const wsConnectTime = new Trend('ws_connect_time', true);
export const wsAuthTime = new Trend('ws_auth_time', true);
export const timeSyncDrift = new Trend('exam_time_sync_drift_ms', true);
export const timeSyncInterval = new Trend('exam_time_sync_interval_ms', true);
export const heartbeatAck = new Trend('ws_heartbeat_ack_ms', true);
export const wsErrors = new Rate('ws_errors');
export const wsClosedUnexpected = new Counter('ws_closed_unexpected');
export const wsMessages = new Counter('ws_messages_received');
export const wsOpen = new Gauge('ws_open_connections');

export const options = {
  scenarios: {
    websocket: { executor: 'ramping-vus', startVUs: 0, stages: stagesFor(P, 'wsVus'), gracefulRampDown: '1m', gracefulStop: '1m' },
  },
  thresholds: {
    ws_connect_time: ['p(95)<1000'],
    ws_auth_time: ['p(95)<1000'],
    ws_heartbeat_ack_ms: ['p(95)<500'],
    exam_time_sync_drift_ms: ['p(95)<2000'],       // сервер — источник истины; дрейф > 2 с = проблема доставки
    ws_errors: ['rate<0.01'],
    'http_req_failed{kind:rest}': ['rate<0.01'],
  },
  summaryTrendStats: ['avg', 'med', 'p(95)', 'p(99)', 'max'],
};

function rest(method, url, body, token, extra = {}) {
  const params = { headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...extra }, tags: { kind: 'rest' } };
  return method === 'GET' ? http.get(url, params) : http.request(method, url, body === null ? null : JSON.stringify(body), params);
}

function prepareSession() {
  const creds = studentCredentials(__VU);
  let res = rest('POST', `${API}/auth/login`, creds);
  if (res.status !== 200) return null;
  const token = res.json('access_token');
  res = rest('GET', `${API}/exams/available`, null, token);
  if (res.status !== 200) return null;
  const list = res.json();
  const items = Array.isArray(list) ? list : (list.items || list.data || []);
  const e = items[0];
  if (!e) return null;
  const examId = e.exam_id || e.id;
  res = rest('POST', `${API}/sessions`, { exam_id: examId }, token, { 'Idempotency-Key': uuid() });
  if (![200, 201, 409].includes(res.status)) return null;
  const sid = res.json('id');
  rest('POST', `${API}/sessions/${sid}/system-check`, { camera: { ok: true }, mic: { ok: true }, screen: { ok: true }, browser: { ok: true, name: 'Chrome' }, network: { ok: true }, performance: { ok: true }, ai_backend: 'webgpu', ai_fallback: false, passed: true }, token);
  rest('POST', `${API}/sessions/${sid}/consent`, { accepted: true, notice_version: '2026-09', scopes: ['camera', 'mic', 'screen', 'biometric'] }, token);
  // экзамены для нагрузочного стенда создаются без идентификации (seed_users.py --no-identity)
  res = rest('POST', `${API}/sessions/${sid}/start`, null, token);
  if (![200, 201].includes(res.status)) return null;
  return { token, sid };
}

export default function () {
  const s = prepareSession();
  if (!s) { wsErrors.add(1); sleep(5); return; }
  const url = `${WS_BASE}/sessions/${s.sid}`;
  const t0 = Date.now();
  let authed = false, lastSync = 0, seq = 0, hbSent = 0, closedByUs = false;

  const res = ws.connect(url, { tags: { kind: 'ws' } }, (socket) => {
    socket.on('open', () => {
      wsConnectTime.add(Date.now() - t0);
      wsOpen.add(1);
      // Аутентификация первым сообщением (токен не в query — не попадает в логи), packages/contracts/ws-events.md
      socket.send(JSON.stringify({ type: 'auth', token: s.token }));
    });

    socket.on('message', (raw) => {
      wsMessages.add(1);
      let msg; try { msg = JSON.parse(raw); } catch (e) { return; }
      const now = Date.now();
      switch (msg.type) {
        case 'auth.ok':
          authed = true; wsAuthTime.add(now - t0);
          break;
        case 'exam.time_sync': {
          const st = Date.parse((msg.data && msg.data.server_time) || msg.ts);
          if (!Number.isNaN(st)) timeSyncDrift.add(Math.abs(now - st));
          if (lastSync) timeSyncInterval.add(now - lastSync);
          lastSync = now;
          break;
        }
        case 'heartbeat.ack':
          if (hbSent) heartbeatAck.add(now - hbSent);
          break;
        case 'session.terminated':
          closedByUs = true; socket.close();
          break;
        case 'error':
          wsErrors.add(1);
          break;
        default:
          break;
      }
    });

    socket.setTimeout(() => { if (!authed) { wsErrors.add(1); socket.close(); } }, 5000);

    socket.setInterval(() => {
      if (!authed) return;
      seq += 1; hbSent = Date.now();
      socket.send(JSON.stringify({ type: 'heartbeat', data: { seq, last_event_seq: 0, client_time: new Date().toISOString() } }));
    }, 10000);
    socket.setInterval(() => { if (authed) socket.send(JSON.stringify({ type: 'ping' })); }, 20000);
    socket.setInterval(() => { if (authed) socket.send(JSON.stringify({ type: 'time.request', data: {} })); }, 30000);
    socket.setInterval(() => {
      if (authed) socket.send(JSON.stringify({ type: 'sensor.status', data: { camera: 'ok', mic: 'ok', screen_share: 'ok', network: 'ok', fullscreen: 'ok', ai_backend: 'webgpu', ai_fps: 8, ai_fallback: false, quality: { lighting: 'ok', blur: 'ok', fps: 8 } } }));
    }, 60000);

    socket.setTimeout(() => { closedByUs = true; socket.close(); }, HOLD_SECONDS * 1000);
    socket.on('close', () => { wsOpen.add(-1); if (!closedByUs) wsClosedUnexpected.add(1); });
    socket.on('error', () => wsErrors.add(1));
  });

  const good = check(res, { 'ws status 101': (r) => r && r.status === 101 });
  wsErrors.add(good ? 0 : 1);
  if (good) check(authed, { 'ws authenticated': (a) => a === true });
  rest('POST', `${API}/sessions/${s.sid}/submit`, { confirm: true }, s.token, { 'Idempotency-Key': uuid() });
  sleep(1);
}
