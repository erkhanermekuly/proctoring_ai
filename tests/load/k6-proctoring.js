/**
 * k6 load scenario for the online proctoring platform.
 *
 * Follows docs/api/contracts.md: one VU = one student who logs in, opens a proctored session,
 * passes consent / system check / (identity check) / start, then keeps the session alive with
 * heartbeats, versioned autosaves, monotonically numbered proctoring events and periodic
 * sync-state reconciliation, and finally submits. A second scenario probes readiness.
 *
 * Environment (see tests/load/README.md):
 *   BASE_URL           API prefix through the web gateway (default https://127.0.0.1/api/v1).
 *                      Trust a local CA with SSL_CERT_FILE=/path/ca.crt (Go TLS), not with
 *                      --insecure-skip-tls-verify.
 *   PROFILE            pilot | medium | medium_high | large  (500 / 1000 / 5000 / 10000 VUs)
 *   VUS, DURATION      override the VU count and the hold duration (default profile value / 2m)
 *   RAMP_UP, RAMP_DOWN ramp stages of the exam scenario (default 1m / 30s)
 *   SCENARIO           all | exam | readiness (default: all when credentials are set, else readiness)
 *   STUDENT_ORG        organization_slug (default university)
 *   STUDENT_EMAIL      e-mail pattern, `{vu}` is replaced by the VU number (load-{vu}@example.edu)
 *   STUDENT_PASSWORD   password of the seeded load accounts
 *   STUDENT_COUNT      wrap VU numbers onto this many accounts (default: VUS + READINESS_VUS,
 *                      because k6 numbers VUs across both scenarios)
 *   STUDENT_OFFSET     first account index minus one (default 0). Several load generators (one per
 *                      source IP, see the login rate limits in tests/load/README.md) use disjoint
 *                      ranges: generator 1 OFFSET=0, generator 2 OFFSET=<VUS of generator 1>, ...
 *   EXAM_SECONDS       time each VU spends inside the exam loop (default: hold duration)
 *   AUTOSAVE_SECONDS   autosave period (default 15)
 *   SUBMIT             0 leaves sessions open for the worker to finalize (default 1)
 *   READINESS_VUS      VUs of the readiness scenario (default VUs/100, min 1)
 *
 *   MFA_SECRET         base32 TOTP secret shared by the load accounts (seed.py load-hybrid): the
 *                      local profiles make MFA mandatory for students
 *   PROBE_IMAGE        path of the JPEG sent to the identity check of HYBRID_IDENTITY attempts
 *   SUBMIT_TOGETHER=1  every student submits at the end of the hold stage (mass submit) and then
 *                      stops; without it each one works EXAM_SECONDS and may take another attempt
 *
 * The script defines `scenarios`, so use `-e VUS=1 -e DURATION=10s` instead of --vus/--duration.
 */
import http from "k6/http";
import { check, fail, sleep } from "k6";
import { Counter, Rate, Trend } from "k6/metrics";
import crypto from "k6/crypto";
import encoding from "k6/encoding";

// ---------------------------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------------------------
const PROFILES = { pilot: 500, medium: 1000, medium_high: 5000, large: 10000 };
const profile = __ENV.PROFILE || "pilot";
if (!Object.prototype.hasOwnProperty.call(PROFILES, profile)) {
  throw new Error(`Unknown PROFILE "${profile}"; expected one of ${Object.keys(PROFILES).join(", ")}`);
}
const vus = positiveInt(__ENV.VUS, PROFILES[profile], "VUS");
const duration = __ENV.DURATION || "2m";
const rampUp = __ENV.RAMP_UP || "1m";
const rampDown = __ENV.RAMP_DOWN || "30s";
const base = (__ENV.BASE_URL || "https://127.0.0.1/api/v1").replace(/\/+$/, "");
const organization = __ENV.STUDENT_ORG || "university";
const emailPattern = __ENV.STUDENT_EMAIL || "";
const studentPassword = __ENV.STUDENT_PASSWORD || "";
// k6 numbers VUs globally across scenarios (exam + readiness), so by default every VU id gets its
// own account: seed at least VUS + READINESS_VUS students (two VUs on one account conflict).
const readinessVusDefault = Math.max(1, Math.ceil(vus / 100));
const studentCount = positiveInt(__ENV.STUDENT_COUNT, vus + readinessVusDefault, "STUDENT_COUNT");
const studentOffset = __ENV.STUDENT_OFFSET ? Number(__ENV.STUDENT_OFFSET) : 0;
if (!Number.isInteger(studentOffset) || studentOffset < 0) throw new Error("STUDENT_OFFSET must be an integer >= 0");
const hasCredentials = Boolean(emailPattern && studentPassword);
const requestedScenario = (__ENV.SCENARIO || (hasCredentials ? "all" : "readiness")).toLowerCase();
const examSeconds = positiveInt(__ENV.EXAM_SECONDS, toSeconds(duration), "EXAM_SECONDS");
const autosaveSeconds = positiveInt(__ENV.AUTOSAVE_SECONDS, 15, "AUTOSAVE_SECONDS");
const mfaSecret = __ENV.MFA_SECRET || "";
const probeImage = __ENV.PROBE_IMAGE ? open(__ENV.PROBE_IMAGE, "b") : null;
const submitTogether = __ENV.SUBMIT_TOGETHER === "1";
const submitAtEnd = (__ENV.SUBMIT || "1") !== "0";
const readinessVus = positiveInt(__ENV.READINESS_VUS, readinessVusDefault, "READINESS_VUS");

const TICK_SECONDS = 5; // loop granularity
const HEARTBEAT_EVERY = 2; // 10 s (contract: heartbeat every 10 s)
const AUTOSAVE_EVERY = Math.max(1, Math.round(autosaveSeconds / TICK_SECONDS));
const EVENTS_EVERY = 4; // 20 s
const SYNC_EVERY = 12; // 60 s
const ACCESS_REFRESH_MARGIN_MS = 60 * 1000;
const MAX_ANSWER_BYTES = 60 * 1024; // contract: value <= 64 KB JSON

if (!["all", "exam", "readiness"].includes(requestedScenario)) {
  throw new Error(`Unknown SCENARIO "${requestedScenario}"; expected all, exam or readiness`);
}
if (requestedScenario !== "readiness" && !hasCredentials) {
  throw new Error("STUDENT_EMAIL and STUDENT_PASSWORD are required for the exam scenario");
}

// ---------------------------------------------------------------------------------------------
// Metrics
// ---------------------------------------------------------------------------------------------
const failures = new Rate("application_failures");
const readinessLatency = new Trend("readiness_latency", true);
const autosaveLatency = new Trend("autosave_latency", true);
const answerConflicts = new Counter("answer_version_conflicts");
const eventConflicts = new Counter("event_sequence_conflicts");
const loginRateLimited = new Counter("login_rate_limited");
const sessionsStarted = new Counter("sessions_started");
const sessionsSubmitted = new Counter("sessions_submitted");
// Answers and events the server confirmed: compare them with the database after the run.
const answersConfirmed = new Counter("answers_confirmed");
const eventsConfirmed = new Counter("events_confirmed");
const identityLatency = new Trend("identity_latency", true);
const identityVerified = new Counter("identity_verified");
const identityToStaff = new Rate("identity_to_staff");
const submitLatency = new Trend("submit_latency", true);
const idleIterations = new Counter("idle_iterations_no_assignment");

// ---------------------------------------------------------------------------------------------
// Scenarios and thresholds
// ---------------------------------------------------------------------------------------------
const scenarios = {};
if (requestedScenario === "all" || requestedScenario === "readiness") {
  scenarios.readiness = {
    executor: "constant-vus",
    exec: "readiness",
    vus: readinessVus,
    duration:
      requestedScenario === "readiness" ? duration : `${toSeconds(rampUp) + toSeconds(duration) + toSeconds(rampDown)}s`,
    tags: { scenario: "readiness" },
  };
}
if (requestedScenario === "all" || requestedScenario === "exam") {
  scenarios.exam = {
    executor: "ramping-vus",
    exec: "examSession",
    startVUs: 0,
    stages: [
      { duration: rampUp, target: vus },
      { duration, target: vus },
      { duration: rampDown, target: 0 },
    ],
    gracefulRampDown: "60s",
    gracefulStop: "60s",
    tags: { scenario: "exam" },
  };
}

// Thresholds must not pass on empty metrics: a run in which no session starts or no answer is
// saved is a failed run, not a green one.
const thresholds = {
  http_req_failed: ["rate<0.01"],
  "http_req_duration{kind:rest}": ["p(95)<500"],
  "http_req_duration{kind:readiness}": ["p(95)<500"],
  readiness_latency: ["p(95)<500"],
  application_failures: ["rate<0.01"],
  checks: ["rate>0.99"],
};
if (scenarios.exam) {
  Object.assign(thresholds, {
    "http_req_duration{kind:autosave}": ["p(95)<800"],
    autosave_latency: ["p(95)<800"],
    sessions_started: ["count>0"],
    "http_reqs{kind:autosave}": ["count>0"],
  });
  if (probeImage) {
    Object.assign(thresholds, {
      identity_latency: ["p(95)<5000"],
      identity_to_staff: ["rate<0.01"],
      identity_verified: ["count>0"],
    });
  }
}

export const options = {
  scenarios,
  thresholds,
  summaryTrendStats: ["avg", "med", "p(90)", "p(95)", "p(99)", "max"],
  tags: { profile },
  userAgent: "proctoring-k6/1.0",
};

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------
function positiveInt(raw, fallback, name) {
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer`);
  return value;
}

function toSeconds(text) {
  const match = /^(\d+)(ms|s|m|h)?$/.exec(String(text).trim());
  if (!match) throw new Error(`Unsupported duration "${text}" (use e.g. 30s, 5m, 1h)`);
  const value = Number(match[1]);
  switch (match[2]) {
    case "ms":
      return Math.max(1, Math.round(value / 1000));
    case "m":
      return value * 60;
    case "h":
      return value * 3600;
    default:
      return value;
  }
}

function studentEmail() {
  const index = studentOffset + ((__VU - 1) % studentCount) + 1;
  return emailPattern.replace(/\{vu\}/g, String(index));
}

let requestCounter = 0;
function correlationId(tag) {
  requestCounter += 1;
  // Contract: [A-Za-z0-9._-]{1,64}
  return `k6-${__VU}-${__ITER}-${tag}-${requestCounter}`.slice(0, 64);
}

function idempotencyKey() {
  // Contract: 8..64 characters, unique per revision.
  return `k6-${__VU}-${__ITER}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

// Per-VU state (module scope is per VU in k6).
const state = {
  accessToken: null,
  accessExpiresAt: 0,
  refreshToken: null,
  clockOffsetMs: 0, // server_time - local time
};

function serverNow() {
  return Date.now() + state.clockOffsetMs;
}

function serverNowIso(deltaMs = 0) {
  return new Date(serverNow() + deltaMs).toISOString();
}

function observeServerTime(body) {
  if (body && typeof body.server_time === "string") {
    const parsed = Date.parse(body.server_time);
    if (!Number.isNaN(parsed)) state.clockOffsetMs = parsed - Date.now();
  }
}

function safeJson(response) {
  try {
    return response.json();
  } catch (_error) {
    return null;
  }
}

function errorCode(body) {
  if (!body || body.detail === undefined) return null;
  return typeof body.detail === "object" && body.detail !== null ? body.detail.code || null : String(body.detail);
}

function setTokens(body) {
  state.accessToken = body.access_token;
  state.accessExpiresAt = Date.parse(body.access_expires_at) || Date.now() + 10 * 60 * 1000;
  if (body.refresh_token) state.refreshToken = body.refresh_token;
}

/**
 * JSON request through the gateway. `expected` lists the statuses that are NOT HTTP failures
 * (business 409/429 are handled by the caller). Retries once after refreshing an expired token.
 */
function request(method, path, body, opts = {}) {
  const kind = opts.kind || "rest";
  const expected = opts.expected || [200];
  const headers = Object.assign(
    {
      Accept: "application/json",
      "X-Correlation-Id": correlationId(opts.tag || method.toLowerCase()),
    },
    opts.headers || {},
  );
  let payload = null;
  if (body !== null && body !== undefined) {
    if (opts.raw) {
      payload = body;
    } else {
      payload = JSON.stringify(body);
      headers["Content-Type"] = "application/json";
    }
  }
  const params = {
    headers,
    tags: { kind, name: opts.name || `${method} ${path}` },
    responseCallback: http.expectedStatuses(...expected),
    timeout: opts.timeout || "30s",
  };
  const send = () => {
    if (opts.auth !== false && state.accessToken) headers.Authorization = `Bearer ${state.accessToken}`;
    return http.request(method, `${base}${path}`, payload, params);
  };
  let response = send();
  if (response.status === 401 && opts.auth !== false && refreshAccessToken()) {
    headers["X-Correlation-Id"] = correlationId(`${opts.tag || method.toLowerCase()}-retry`);
    response = send();
  }
  const parsed = safeJson(response);
  observeServerTime(parsed);
  return response;
}

function base32(text) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const bytes = [];
  let bits = 0;
  let value = 0;
  for (const letter of text.toUpperCase()) {
    value = (value << 5) | alphabet.indexOf(letter);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((value >>> bits) & 0xff);
      value &= (1 << bits) - 1;
    }
  }
  return new Uint8Array(bytes).buffer;
}

/** RFC 6238; the server accepts each 30-second step once per account. */
function totp() {
  const message = new Uint8Array(8);
  let step = Math.floor(serverNow() / 30000);
  for (let index = 7; index >= 0; index--) {
    message[index] = step & 0xff;
    step = Math.floor(step / 256);
  }
  const digest = new Uint8Array(crypto.hmac("sha1", base32(mfaSecret), message.buffer, "binary"));
  const offset = digest[19] & 0x0f;
  const code = ((digest[offset] & 0x7f) << 24) | (digest[offset + 1] << 16) | (digest[offset + 2] << 8) | digest[offset + 3];
  return String(code % 1000000).padStart(6, "0");
}

function secondFactor(mfaToken) {
  if (!mfaSecret) throw new Error("the accounts use MFA: set MFA_SECRET");
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = request(
      "POST",
      "/auth/mfa/verify",
      { mfa_token: mfaToken, code: totp() },
      { name: "POST /auth/mfa/verify", tag: "mfa", auth: false, expected: [200, 401] },
    );
    if (response.status === 200) {
      setTokens(response.json());
      return true;
    }
    sleep(30); // the code of this step was already used by a previous sign-in
  }
  failures.add(1);
  return false;
}

function login() {
  const email = studentEmail();
  for (let attempt = 0; attempt < 6; attempt++) {
    const response = request(
      "POST",
      "/auth/login",
      { organization_slug: organization, email, password: studentPassword },
      { name: "POST /auth/login", tag: "login", auth: false, expected: [200, 429] },
    );
    if (response.status === 200) {
      const body = response.json();
      if (body.mfa_token) return secondFactor(body.mfa_token);
      setTokens(body);
      return true;
    }
    if (response.status === 429) {
      loginRateLimited.add(1);
      const retryAfter = Number(response.headers["Retry-After"] || 5);
      sleep(Math.min(Number.isFinite(retryAfter) ? retryAfter : 5, 60) + Math.random());
      continue;
    }
    failures.add(1);
    return false;
  }
  failures.add(1);
  return false;
}

function refreshAccessToken() {
  // Contract: cookie flow requires X-Requested-With; the refresh cookie lives in the VU cookie jar.
  const headers = { "X-Requested-With": "XMLHttpRequest" };
  let response = request("POST", "/auth/refresh", null, {
    name: "POST /auth/refresh",
    tag: "refresh",
    auth: false,
    headers,
    expected: [200, 401, 422],
  });
  if (response.status !== 200 && state.refreshToken) {
    response = request(
      "POST",
      "/auth/refresh",
      { refresh_token: state.refreshToken },
      { name: "POST /auth/refresh", tag: "refresh-body", auth: false, headers, expected: [200, 401] },
    );
  }
  if (response.status === 200) {
    setTokens(response.json());
    return true;
  }
  state.accessToken = null;
  return false;
}

function ensureAccessToken() {
  if (!state.accessToken) return login();
  if (state.accessExpiresAt - serverNow() < ACCESS_REFRESH_MARGIN_MS) {
    return refreshAccessToken() || login();
  }
  return true;
}

// 1x1 baseline JPEG (159 bytes) used for the identity snapshot upload.
const IDENTITY_JPEG = encoding.b64decode(
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQH/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAAAP/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AP//Z",
);
const IDENTITY_JPEG_SHA256 = crypto.sha256(IDENTITY_JPEG, "hex");

const EVENT_CATALOG = [
  // [event_type, source, model_version, weight] - mostly benign/technical events, as in a real exam.
  ["TAB_HIDDEN", "browser", null, 30],
  ["WINDOW_BLUR", "browser", null, 30],
  ["FULLSCREEN_EXIT", "browser", null, 10],
  ["NETWORK_LOST", "browser", null, 8],
  ["COPY_PASTE", "browser", null, 6],
  ["FACE_MISSING", "client_ai", "face-v1", 10],
  ["MULTIPLE_FACES", "client_ai", "face-v1", 3],
  ["VOICE_ACTIVITY", "client_ai", "audio-v1", 3],
];
const EVENT_TOTAL_WEIGHT = EVENT_CATALOG.reduce((sum, item) => sum + item[3], 0);

function round4(value) {
  return Math.round(value * 10000) / 10000;
}

function pickEvent() {
  let roll = Math.random() * EVENT_TOTAL_WEIGHT;
  for (const item of EVENT_CATALOG) {
    roll -= item[3];
    if (roll <= 0) return item;
  }
  return EVENT_CATALOG[0];
}

function randomText(length) {
  const words = ["exam", "answer", "theorem", "because", "therefore", "function", "system", "value", "проверка", "ответ"];
  let text = "";
  while (text.length < length) text += `${words[Math.floor(Math.random() * words.length)]} `;
  return text.slice(0, length);
}

function answerFor(question) {
  const options = Array.isArray(question.options) ? question.options.map((option) => option.id) : [];
  const pick = () => options[Math.floor(Math.random() * options.length)];
  switch (question.question_type) {
    case "SINGLE_CHOICE":
      return options.length ? pick() : "A";
    case "MULTIPLE_CHOICE":
      return options.length ? options.filter(() => Math.random() < 0.5).slice(0, 3) : ["A"];
    case "TRUE_FALSE":
      return Math.random() < 0.5;
    case "NUMERIC":
      return Math.round(Math.random() * 1000) / 10;
    case "SHORT_TEXT":
    case "FILL_IN_THE_BLANK":
      return randomText(40);
    case "ESSAY":
      return randomText(Math.min(MAX_ANSWER_BYTES, 600 + Math.floor(Math.random() * 1200)));
    case "ORDERING":
      return options.slice().sort(() => Math.random() - 0.5);
    case "MATCHING": {
      // Contract: {left option id: target index}; targets are content.targets.
      const targets = question.content && Array.isArray(question.content.targets) ? question.content.targets.length : options.length;
      const value = {};
      options.forEach((id) => {
        value[id] = Math.floor(Math.random() * Math.max(1, targets));
      });
      return value;
    }
    default:
      return randomText(40);
  }
}

// ---------------------------------------------------------------------------------------------
// Exam lifecycle
// ---------------------------------------------------------------------------------------------
function sessionDetail(sessionId) {
  const response = request("GET", `/sessions/${sessionId}`, null, { name: "GET /sessions/{id}", tag: "detail" });
  if (response.status !== 200) {
    failures.add(1);
    return null;
  }
  return response.json();
}

/**
 * HYBRID_IDENTITY: a one-time challenge and one picture, at most three times. Returns the next
 * status, or null when a staff member has to confirm the identity (the attempt stays there).
 */
function hybridIdentity(session) {
  if (!probeImage) throw new Error("HYBRID_IDENTITY attempts need PROBE_IMAGE");
  for (let probe = 0; probe < 3; probe++) {
    const issued = request("POST", `/sessions/${session.id}/identity-hybrid/challenge`, null, {
      name: "POST /sessions/{id}/identity-hybrid/challenge",
      tag: "challenge",
      expected: [200, 409],
    });
    if (issued.status !== 200) break;
    const response = request("POST", `/sessions/${session.id}/identity-hybrid/verify`, probeImage, {
      raw: true,
      kind: "identity",
      headers: { "Content-Type": "image/jpeg", "X-Identity-Challenge": issued.json().challenge },
      name: "POST /sessions/{id}/identity-hybrid/verify",
      tag: "probe",
    });
    identityLatency.add(response.timings.duration);
    if (response.status !== 200) break;
    const body = response.json();
    if (body.outcome === "VERIFIED") {
      identityVerified.add(1);
      identityToStaff.add(false);
      return body.status;
    }
    if (body.outcome !== "RETRY") break;
  }
  identityToStaff.add(true);
  return null;
}

/** Drive the session to IN_PROGRESS following the contract lifecycle. */
function bringToInProgress(session, exam) {
  let status = session.status;
  for (let step = 0; step < 8; step++) {
    switch (status) {
      case "CREATED": {
        const response = request(
          "POST",
          `/sessions/${session.id}/consent`,
          { accepted: true, policy_version: (exam && exam.consent_version) || "v1" },
          { name: "POST /sessions/{id}/consent", tag: "consent", expected: [204, 409] },
        );
        if (response.status !== 204) {
          failures.add(response.status !== 409);
          return false;
        }
        // Contract: consent does not change the status (the session stays CREATED); the next
        // step is the system check, which moves it to IDENTITY_CHECK or READY.
        status = "SYSTEM_CHECK";
        break;
      }
      case "SYSTEM_CHECK": {
        const response = request(
          "POST",
          `/sessions/${session.id}/system-check`,
          {
            camera: true,
            microphone: true,
            screen_share: true,
            browser_supported: true,
            network_ok: true,
            performance_ok: true,
            details: { user_agent: "proctoring-k6", vu: __VU },
          },
          { name: "POST /sessions/{id}/system-check", tag: "syscheck", expected: [200, 409] },
        );
        if (response.status !== 200) {
          failures.add(response.status !== 409);
          return false;
        }
        status = response.json().status;
        break;
      }
      case "IDENTITY_CHECK": {
        if (session.processing_profile === "HYBRID_IDENTITY") {
          status = hybridIdentity(session);
          if (status === null) return false;
          break;
        }
        const response = request("PUT", `/sessions/${session.id}/identity-check`, IDENTITY_JPEG, {
          raw: true,
          headers: { "Content-Type": "image/jpeg", "X-Content-Sha256": IDENTITY_JPEG_SHA256 },
          name: "PUT /sessions/{id}/identity-check",
          tag: "identity",
          expected: [200, 409],
        });
        if (response.status !== 200) {
          failures.add(response.status !== 409);
          return false;
        }
        status = response.json().status;
        break;
      }
      case "READY": {
        const response = request("POST", `/sessions/${session.id}/start`, null, {
          name: "POST /sessions/{id}/start",
          tag: "start",
          expected: [200, 409],
        });
        if (response.status !== 200) {
          failures.add(response.status !== 409);
          return false;
        }
        const body = response.json();
        status = body.status;
        session.server_deadline = body.server_deadline;
        sessionsStarted.add(1);
        break;
      }
      case "IN_PROGRESS":
      case "TEMP_OFFLINE":
        return true;
      default:
        // COMPLETED / TERMINATED / SUBMITTING: nothing to do for this VU.
        return false;
    }
  }
  return false;
}

// Contract (F3): heartbeat carries the device snapshot shown to the proctor.
const SENSORS = {
  camera: "active",
  microphone: "active",
  screen: "not_required",
  ai: "active",
  ai_engine: "mediapipe",
  fps: 5,
  fullscreen: true,
  visible: true,
};

function heartbeat(session) {
  const response = request("POST", `/sessions/${session.id}/heartbeat`, { sensors: SENSORS }, {
    name: "POST /sessions/{id}/heartbeat",
    tag: "heartbeat",
    expected: [200, 409],
  });
  if (response.status === 200) {
    const body = response.json();
    session.server_deadline = body.server_deadline;
    return body.status;
  }
  if (response.status !== 409) failures.add(1);
  return null;
}

function autosave(session, questions, versions) {
  // IMAGE_FILE answers reference an uploaded file (PUT .../file); the load test does not upload.
  const candidates = questions.filter((item) => item.question_type !== "IMAGE_FILE");
  if (!candidates.length) return "ok";
  const question = candidates[Math.floor(Math.random() * candidates.length)];
  const expectedVersion = versions[question.id] || 0;
  const response = request(
    "PATCH",
    `/sessions/${session.id}/answers`,
    {
      question_id: question.id,
      value: answerFor(question),
      expected_version: expectedVersion,
      idempotency_key: idempotencyKey(),
      client_timestamp: serverNowIso(),
    },
    { kind: "autosave", name: "PATCH /sessions/{id}/answers", tag: "autosave", expected: [200, 409] },
  );
  autosaveLatency.add(response.timings.duration);
  if (response.status === 200) {
    versions[question.id] = response.json().version;
    answersConfirmed.add(1);
    return "ok";
  }
  const body = safeJson(response);
  const code = errorCode(body);
  if (response.status === 409 && code === "ANSWER_VERSION_CONFLICT") {
    answerConflicts.add(1);
    if (body.detail && typeof body.detail.current_version === "number") versions[question.id] = body.detail.current_version;
    return "conflict";
  }
  if (response.status === 409 && code === "SESSION_DEADLINE_PASSED") return "deadline";
  failures.add(1);
  return "error";
}

/** Closed event of the local profiles: one JSON object per request, no source or payload. */
function sendLocalEvent(session, cursor) {
  const types = ["TAB_HIDDEN", "WINDOW_BLUR", "FULLSCREEN_EXIT", "NETWORK_LOST"];
  const response = request(
    "POST",
    `/sessions/${session.id}/events`,
    {
      client_id: `evt-${cursor.next}`,
      seq: cursor.next,
      event_type: types[Math.floor(Math.random() * types.length)],
      offset_ms: Date.now() - cursor.startedAt,
      duration_ms: Math.floor(Math.random() * 2000),
      model_version: "browser-1",
      policy_version: session.processing_profile === "HYBRID_IDENTITY" ? "hybrid-1" : "local-1",
    },
    { name: "POST /sessions/{id}/events", tag: "events", expected: [200] },
  );
  if (response.status !== 200) {
    failures.add(1); // the same event is sent again on the next turn: the server keeps one
    return false;
  }
  eventsConfirmed.add(1);
  cursor.next += 1;
  return true;
}

function sendEvents(session, cursor) {
  if (session.processing_profile && session.processing_profile !== "SERVER_ASSISTED") return sendLocalEvent(session, cursor);
  const count = 1 + Math.floor(Math.random() * 3);
  const events = [];
  for (let i = 0; i < count; i++) {
    const [eventType, source, modelVersion] = pickEvent();
    const startedAt = serverNow() - Math.floor(Math.random() * 4000) - 500;
    const closed = Math.random() < 0.7;
    events.push({
      sequence_number: cursor.next++,
      event_type: eventType,
      source,
      started_at: new Date(startedAt).toISOString(),
      ended_at: closed ? new Date(startedAt + 300 + Math.floor(Math.random() * 2000)).toISOString() : null,
      // DECIMAL(5,4) in MySQL: send at most four decimals like the browser client.
      confidence: source === "client_ai" ? round4(0.75 + Math.random() * 0.2) : 1,
      quality_score: round4(0.7 + Math.random() * 0.3),
      // The server derives severity from event_type and ignores the client value; kept for
      // compatibility with clients that still send it.
      severity: source === "client_ai" ? "low" : "technical",
      model_version: modelVersion,
      payload: { vu: __VU, iteration: __ITER },
    });
  }
  const response = request(
    "POST",
    `/sessions/${session.id}/events`,
    { events },
    { name: "POST /sessions/{id}/events", tag: "events", expected: [200, 409] },
  );
  if (response.status === 200) {
    const body = response.json();
    eventsConfirmed.add(count);
    if (typeof body.last_confirmed_sequence === "number") cursor.next = Math.max(cursor.next, body.last_confirmed_sequence + 1);
    return true;
  }
  const body = safeJson(response);
  if (response.status === 409 && errorCode(body) === "EVENT_SEQUENCE_CONFLICT") {
    eventConflicts.add(1);
    // Contract: renumber the queue starting from last_confirmed_sequence + 1.
    const last = body.detail && typeof body.detail.last_confirmed_sequence === "number" ? body.detail.last_confirmed_sequence : cursor.next;
    cursor.next = last + 1;
    return true;
  }
  if (response.status !== 409) failures.add(1);
  return false;
}

function syncState(session, cursor, versions) {
  const response = request("GET", `/sessions/${session.id}/sync-state`, null, {
    name: "GET /sessions/{id}/sync-state",
    tag: "sync",
    expected: [200, 409],
  });
  if (response.status !== 200) {
    if (response.status !== 409) failures.add(1);
    return null;
  }
  const body = response.json();
  if (typeof body.last_confirmed_event_sequence === "number") {
    cursor.next = Math.max(cursor.next, body.last_confirmed_event_sequence + 1);
  }
  if (body.answer_versions && typeof body.answer_versions === "object") {
    for (const [questionId, version] of Object.entries(body.answer_versions)) versions[questionId] = version;
  }
  if (body.server_deadline) session.server_deadline = body.server_deadline;
  return body.status;
}

function submit(session) {
  const response = request("POST", `/sessions/${session.id}/submit`, null, {
    name: "POST /sessions/{id}/submit",
    tag: "submit",
    expected: [200, 409],
  });
  submitLatency.add(response.timings.duration);
  if (response.status === 200) {
    sessionsSubmitted.add(1);
    return true;
  }
  if (response.status !== 409) failures.add(1);
  return false;
}

export function examSession(data) {
  if (state.finished) {
    sleep(5);
    return;
  }
  const submitAt = data.startedAt + (toSeconds(rampUp) + toSeconds(duration)) * 1000;
  if (!ensureAccessToken()) {
    sleep(15 + Math.random() * 15);
    return;
  }

  const assignmentsResponse = request("GET", "/me/assignments", null, { name: "GET /me/assignments", tag: "assignments" });
  if (assignmentsResponse.status !== 200) {
    failures.add(1);
    sleep(5);
    return;
  }
  const assignments = assignmentsResponse.json();
  if (!Array.isArray(assignments)) {
    failures.add(1);
    sleep(5);
    return;
  }

  let session = null;
  let assignment = assignments.find((item) => item.active_session);
  if (assignment) {
    // Resume the unfinished attempt (reconnect behaviour).
    session = Object.assign({}, assignment.active_session);
  } else {
    assignment = assignments.find((item) => item.can_start);
    if (!assignment) {
      // All attempts used or nothing scheduled: this student is done for the run.
      idleIterations.add(1);
      sleep(30);
      return;
    }
    const created = request(
      "POST",
      "/sessions",
      { assignment_id: assignment.id },
      { name: "POST /sessions", tag: "create", expected: [201, 409] },
    );
    if (created.status !== 201) {
      failures.add(created.status !== 409);
      sleep(10);
      return;
    }
    session = created.json();
  }

  if (!session.processing_profile) {
    const known = sessionDetail(session.id);
    if (!known) return;
    session.processing_profile = known.processing_profile;
  }

  if (!bringToInProgress(session, assignment.exam)) {
    sleep(10);
    return;
  }

  const detail = sessionDetail(session.id);
  if (!detail) return;
  const questions = detail.exam && Array.isArray(detail.exam.questions) ? detail.exam.questions : [];
  const versions = {};
  for (const answer of detail.answers || []) {
    if (answer && answer.question_id !== undefined) versions[answer.question_id] = answer.version || 0;
  }
  const cursor = { next: 1, startedAt: Date.now() };
  syncState(session, cursor, versions); // contract: next = max(local_next, last_confirmed + 1)

  check(questions, { "session exposes questions": (list) => list.length > 0 });

  const loopStartedAt = Date.now();
  let tick = 0;
  let stop = false;
  while (!stop && (submitTogether ? Date.now() < submitAt : Date.now() - loopStartedAt < examSeconds * 1000)) {
    if (!ensureAccessToken()) break;
    if (tick % HEARTBEAT_EVERY === 0) {
      const status = heartbeat(session);
      if (status && status !== "IN_PROGRESS" && status !== "TEMP_OFFLINE") break;
    }
    if (questions.length && tick % AUTOSAVE_EVERY === 1) {
      if (autosave(session, questions, versions) === "deadline") break;
    }
    if (tick % EVENTS_EVERY === 2) sendEvents(session, cursor);
    if (tick % SYNC_EVERY === 3) {
      const status = syncState(session, cursor, versions);
      if (status && status !== "IN_PROGRESS" && status !== "TEMP_OFFLINE") break;
    }
    if (session.server_deadline && Date.parse(session.server_deadline) - serverNow() < 15 * 1000) {
      stop = true; // submit before the server deadline like a real client
    }
    tick += 1;
    const pause = TICK_SECONDS * (0.8 + Math.random() * 0.4);
    sleep(submitTogether ? Math.max(0, Math.min(pause, (submitAt - Date.now()) / 1000)) : pause);
  }

  if (submitAtEnd) submit(session);
  state.finished = submitTogether;
  sleep(1 + Math.random() * 2);
}

// ---------------------------------------------------------------------------------------------
// Readiness scenario
// ---------------------------------------------------------------------------------------------
export function readiness() {
  const ready = http.get(`${base}/ready`, {
    headers: { Accept: "application/json", "X-Correlation-Id": correlationId("ready") },
    tags: { kind: "readiness", name: "GET /ready" },
  });
  readinessLatency.add(ready.timings.duration);
  const readyOk = check(ready, {
    "ready 200": (response) => response.status === 200,
    "ready status field": (response) => {
      const body = safeJson(response);
      return Boolean(body && body.status === "ready");
    },
  });
  const health = http.get(`${base}/health`, {
    headers: { Accept: "application/json", "X-Correlation-Id": correlationId("health") },
    tags: { kind: "readiness", name: "GET /health" },
  });
  const healthOk = check(health, { "health 200": (response) => response.status === 200 });
  failures.add(!(readyOk && healthOk));
  sleep(1 + Math.random() * 2);
}

// ---------------------------------------------------------------------------------------------
// Lifecycle hooks
// ---------------------------------------------------------------------------------------------
export function setup() {
  const response = http.get(`${base}/health`, { tags: { kind: "readiness", name: "GET /health (setup)" } });
  if (response.status !== 200) {
    fail(`API is not reachable at ${base} (GET /health returned ${response.status})`);
  }
  console.log(
    `profile=${profile} vus=${vus} duration=${duration} scenario=${requestedScenario} base=${base} students=${hasCredentials ? studentCount : 0} offset=${studentOffset}`,
  );
  return { startedAt: Date.now() };
}
