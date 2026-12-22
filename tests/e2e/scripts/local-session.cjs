// Launched by apps/api/tests/browser_local_only.py and browser_hybrid.py (SCENARIO=hybrid, hybrid-staff, hybrid-expired). An offline Chromium with a simulated camera
// and microphone runs the built bundle; every API request goes to the real application over
// stdin/stdout and is recorded together with WebSocket frames, WebRTC use and browser storage.
// The access token never enters the browser: the API side adds it.
//
// STAND_ORIGIN (apps/api/tests/stand_network.py) runs the same steps against a real stand: nothing
// is intercepted or mocked, the student signs in with a password and a code, the network is cut
// outside the browser, and the traffic is kept in HAR files next to this record.
const { chromium } = require("playwright");
const fs = require("node:fs");
const replies = require("node:readline")
  .createInterface({ input: process.stdin })
  [Symbol.asyncIterator]();

const STAND = process.env.STAND_ORIGIN || "";
const ORIGIN = STAND || "https://local.test";
const TITLE = process.env.EXAM_TITLE || "Mathematics Exam";
const HYBRID = (process.env.SCENARIO || "").startsWith("hybrid");
const STAFF = process.env.SCENARIO === "hybrid-staff";
const EXPIRED = process.env.SCENARIO === "hybrid-expired";
const FORWARDED = /^(content-type|accept|if-match|x-[a-z0-9-]+)$/;
const capture = { http: [], statics: 0, ws: [], page: [], steps: [], storage: null };
let offline = false;
let down = false; // the stand: the network of the participant is cut
let sessions = 0;
let tail = Promise.resolve();

function call(message) {
  const reply = tail.then(async () => {
    console.log(JSON.stringify(message));
    const line = await replies.next();
    if (line.done) throw new Error("the API side closed the channel");
    return JSON.parse(line.value);
  });
  tail = reply.then(
    () => undefined,
    () => undefined,
  );
  return reply;
}

// Runs in every document before the application: reports each use of an interface that can
// carry media out of the page. Requests and WebSocket frames are recorded by the routes below.
function instrument() {
  const report = (kind, detail) => {
    try {
      window.__report({ kind, detail, at: Date.now() });
    } catch {
      /* the binding is gone while the page unloads */
    }
  };
  for (const name of [
    "RTCPeerConnection",
    "webkitRTCPeerConnection",
    "MediaRecorder",
    "WebTransport",
    "EventSource",
  ]) {
    const Native = window[name];
    if (typeof Native !== "function") continue;
    window[name] = new Proxy(Native, {
      construct(target, args, fresh) {
        report(name, typeof args[0] === "string" ? args[0] : null);
        return Reflect.construct(target, args, fresh);
      },
    });
  }
  // Decisions of the on-device comparison (never the features): proof that it really ran.
  const NativeWorker = window.Worker;
  window.Worker = new Proxy(NativeWorker, {
    construct(target, args, fresh) {
      const worker = Reflect.construct(target, args, fresh);
      worker.addEventListener("message", ({ data }) => {
        if (data && data.type === "remembered") report("template", { ok: data.result.ok });
        if (data && data.type === "verified") report("compared", { decision: data.result.decision });
      });
      return worker;
    },
  });
  const devices = navigator.mediaDevices;
  for (const method of ["getUserMedia", "getDisplayMedia"]) {
    const native = devices && devices[method] && devices[method].bind(devices);
    if (!native) continue;
    devices[method] = (constraints) => {
      report(method, { audio: !!(constraints && constraints.audio), video: !!(constraints && constraints.video) });
      return native(constraints);
    };
  }
  // Browsers keep the body of a Blob out of their records: its bytes are read here, so that the
  // stand can look for them on the server. The request itself is not changed.
  const nativeFetch = window.fetch;
  window.fetch = function (input, init) {
    const body = init && init.body;
    if (body instanceof Blob)
      void body.arrayBuffer().then((buffer) => {
        let binary = "";
        for (const byte of new Uint8Array(buffer)) binary += String.fromCharCode(byte);
        report("blob", { url: String(input), type: body.type, base64: btoa(binary) });
      });
    return nativeFetch.apply(this, arguments);
  };
  const beacon = navigator.sendBeacon && navigator.sendBeacon.bind(navigator);
  if (beacon)
    navigator.sendBeacon = (url, data) => {
      const size = data ? (data.size ?? data.byteLength ?? data.length ?? 0) : 0;
      report("sendBeacon", { url: String(url), size, type: (data && data.type) || typeof data });
      return beacon(url, data);
    };
}

// What the browser keeps: names, sizes and the shape of values, never the values themselves.
async function storage() {
  const text = (store) =>
    Object.keys(store).map((key) => ({ key, size: (store.getItem(key) || "").length }));
  const shape = (value, found) => {
    if (value instanceof Blob) found.binary += 1;
    else if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) found.binary += 1;
    else if (typeof CryptoKey !== "undefined" && value instanceof CryptoKey) found.keys += 1;
    else if (typeof value === "string") {
      found.longest = Math.max(found.longest, value.length);
      if (/^(data|blob):/.test(value)) found.binary += 1;
    } else if (Array.isArray(value)) {
      if (value.length >= 32 && value.every((item) => typeof item === "number")) found.vectors += 1;
      value.forEach((item) => shape(item, found));
    } else if (value && typeof value === "object")
      for (const [key, item] of Object.entries(value)) {
        found.fields.add(key);
        shape(item, found);
      }
  };
  const databases = [];
  for (const info of await indexedDB.databases()) {
    const db = await new Promise((resolve, reject) => {
      const open = indexedDB.open(info.name);
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    for (const name of Array.from(db.objectStoreNames)) {
      const rows = await new Promise((resolve, reject) => {
        const all = db.transaction(name).objectStore(name).getAll();
        all.onsuccess = () => resolve(all.result);
        all.onerror = () => reject(all.error);
      });
      const found = { binary: 0, keys: 0, vectors: 0, longest: 0, fields: new Set() };
      rows.forEach((row) => shape(row, found));
      databases.push({
        database: info.name,
        store: name,
        rows: rows.length,
        binary: found.binary,
        keys: found.keys,
        vectors: found.vectors,
        longest: found.longest,
        fields: Array.from(found.fields).sort(),
      });
    }
    db.close();
  }
  return {
    local: text(localStorage),
    session: text(sessionStorage),
    databases,
    caches: window.caches ? await caches.keys() : [],
    cookies: document.cookie
      .split(";")
      .map((part) => part.trim().split("=")[0])
      .filter(Boolean),
  };
}

// The upload queue of a client from before the local profiles: one encrypted clip that waits for
// this attempt (src/proctoring/evidenceUpload.ts). It must stay where it is.
async function oldQueue(sessionId) {
  const db = await new Promise((resolve, reject) => {
    const open = indexedDB.open("proctoring-evidence", 2);
    open.onupgradeneeded = () => {
      open.result.createObjectStore("upload-queue", { keyPath: "id" });
      open.result.createObjectStore("keys", { keyPath: "id" });
    };
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const clip = new Uint8Array(48 * 1024);
  clip.set([0x1a, 0x45, 0xdf, 0xa3]);
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, clip);
  const write = db.transaction(["upload-queue", "keys"], "readwrite");
  write.objectStore("keys").put({ id: "evidence-upload", key });
  write.objectStore("upload-queue").put({
    id: "old-client-clip",
    sessionId,
    contentType: "video/webm",
    startedAt: new Date(Date.now() - 60000).toISOString(),
    endedAt: new Date(Date.now() - 50000).toISOString(),
    triggerIds: ["1"],
    attempts: 0,
    nextAttemptAt: 0,
    sizeBytes: clip.byteLength,
    createdAt: Date.now(),
    iv,
    ciphertext,
  });
  await new Promise((resolve, reject) => {
    write.oncomplete = resolve;
    write.onerror = () => reject(write.error);
  });
  db.close();
}

async function serve(route) {
  const request = route.request();
  const url = new URL(request.url());
  if (url.origin !== ORIGIN) {
    // No third party is part of the application: such a request is recorded and refused.
    capture.http.push({ method: request.method(), host: url.host, path: url.pathname, outcome: "foreign" });
    return route.abort();
  }
  const path = url.pathname;
  if (!path.startsWith("/api/") && !path.startsWith("/studies")) {
    capture.statics += 1;
    if (request.method() !== "GET")
      capture.http.push({ method: request.method(), host: url.host, path, outcome: "static-write" });
    const file = "/dist" + path;
    if (path !== "/" && fs.existsSync(file) && fs.statSync(file).isFile())
      return route.fulfill({ path: file });
    if (/\.[a-z0-9]+$/i.test(path)) return route.fulfill({ status: 404, body: "" });
    return route.fulfill({ path: "/dist/index.html" });
  }
  const body = request.postDataBuffer();
  const headers = request.headers();
  const record = {
    method: request.method(),
    host: url.host,
    path,
    type: request.resourceType(),
    content_type: headers["content-type"] || "",
    body: body ? body.toString("base64") : "",
  };
  capture.http.push(record);
  if (offline) {
    record.outcome = "offline";
    return route.abort("internetdisconnected");
  }
  if (path.endsWith("/auth/refresh")) {
    record.outcome = "mocked";
    return route.fulfill({
      json: {
        access_token: "fixture",
        token_type: "bearer",
        access_expires_at: new Date(Date.now() + 900000).toISOString(),
      },
    });
  }
  const reply = await call({
    op: "api",
    method: record.method,
    path: path + url.search,
    headers: Object.fromEntries(Object.entries(headers).filter(([name]) => FORWARDED.test(name))),
    body: record.body,
  });
  record.status = reply.status;
  return route.fulfill({
    status: reply.status,
    headers: reply.headers,
    body: Buffer.from(reply.body, "base64"),
  });
}

// The stand: requests are observed, never touched.
function observe(context) {
  const records = new WeakMap();
  context.on("request", (request) => {
    const url = new URL(request.url());
    if (!/^https?:$/.test(url.protocol)) return;
    const record = { method: request.method(), host: url.host, path: url.pathname, at: Date.now() };
    if (url.origin !== ORIGIN) return void capture.http.push({ ...record, outcome: "foreign" });
    if (!url.pathname.startsWith("/api/") && !url.pathname.startsWith("/studies")) {
      capture.statics += 1;
      if (record.method !== "GET") capture.http.push({ ...record, outcome: "static-write" });
      return;
    }
    const body = request.postDataBuffer();
    Object.assign(record, {
      type: request.resourceType(),
      content_type: request.headers()["content-type"] || "",
      body: body ? body.toString("base64") : "",
    });
    records.set(request, record);
    capture.http.push(record);
  });
  context.on("response", (response) => {
    const record = records.get(response.request());
    if (record) record.status = response.status();
  });
  context.on("requestfailed", (request) => {
    const record = records.get(request);
    if (record && !record.status) record.outcome = down ? "offline" : "failed";
  });
}

function watchSockets(page) {
  page.on("websocket", (ws) => {
    const path = new URL(ws.url()).pathname;
    capture.ws.push({ event: "open", path, at: Date.now() });
    ws.on("framesent", ({ payload }) => {
      const binary = typeof payload !== "string";
      // The token of the frame is a real one here: only the shape of the frame is kept.
      let text = "";
      if (!binary) {
        try {
          text = JSON.stringify(JSON.parse(payload), (key, value) => (key === "access_token" ? "…" : value));
        } catch {
          text = JSON.stringify({ unreadable: payload.length });
        }
      }
      capture.ws.push({ event: "sent", path, binary, size: payload.length, text, at: Date.now() });
    });
    ws.on("close", () => capture.ws.push({ event: "close", path, at: Date.now() }));
  });
}

function socket(ws) {
  const path = new URL(ws.url()).pathname;
  capture.ws.push({ event: "open", path });
  let authorised = false;
  ws.onMessage((message) => {
    const binary = typeof message !== "string";
    capture.ws.push({
      event: "sent",
      path,
      binary,
      size: message.length,
      text: binary ? "" : message.slice(0, 4096),
    });
    if (!authorised && !binary && message.includes('"auth"')) {
      authorised = true;
      ws.send(JSON.stringify({ type: "auth.ok", server_time: new Date().toISOString() }));
    }
  });
  ws.onClose(() => capture.ws.push({ event: "close", path }));
}

// A still image becomes the picture of the simulated camera: it is decoded in a page, cropped to
// 4:3 and written as a Y4M clip (BT.601), the format Chromium plays as a camera.
async function clip(browser, image, file) {
  const width = 640;
  const height = 480;
  const page = await browser.newPage();
  const planes = await page.evaluate(
    async ({ base64, width, height }) => {
      const picture = new Image();
      picture.src = "data:image/jpeg;base64," + base64;
      await picture.decode();
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext("2d");
      const wide = picture.naturalWidth / picture.naturalHeight > width / height;
      const cw = wide ? (picture.naturalHeight * width) / height : picture.naturalWidth;
      const ch = wide ? picture.naturalHeight : (picture.naturalWidth * height) / width;
      const cx = wide ? (picture.naturalWidth - cw) / 2 : 0;
      const cy = wide ? 0 : (picture.naturalHeight - ch) * 0.42;
      context.drawImage(picture, cx, cy, cw, ch, 0, 0, width, height);
      const rgba = context.getImageData(0, 0, width, height).data;
      const clamp = (value) => Math.max(0, Math.min(255, Math.round(value)));
      const y = new Uint8Array(width * height);
      const u = new Uint8Array((width * height) / 4);
      const v = new Uint8Array((width * height) / 4);
      for (let row = 0; row < height; row += 1)
        for (let col = 0; col < width; col += 1) {
          const i = (row * width + col) * 4;
          y[row * width + col] = clamp(
            16 + (65.481 * rgba[i] + 128.553 * rgba[i + 1] + 24.966 * rgba[i + 2]) / 255,
          );
          if (row % 2 || col % 2) continue;
          const at = (dy, dx, channel) => rgba[((row + dy) * width + col + dx) * 4 + channel];
          const mean = (channel) =>
            (at(0, 0, channel) + at(0, 1, channel) + at(1, 0, channel) + at(1, 1, channel)) / 4;
          const [r, g, b] = [mean(0), mean(1), mean(2)];
          const index = (row / 2) * (width / 2) + col / 2;
          u[index] = clamp(128 + (-37.797 * r - 74.203 * g + 112.0 * b) / 255);
          v[index] = clamp(128 + (112.0 * r - 93.786 * g - 18.214 * b) / 255);
        }
      const text = (bytes) => {
        let binary = "";
        for (let offset = 0; offset < bytes.length; offset += 0x8000)
          binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
        return btoa(binary);
      };
      return [text(y), text(u), text(v)];
    },
    { base64: fs.readFileSync(image).toString("base64"), width, height },
  );
  await page.close();
  const frame = Buffer.concat([Buffer.from("FRAME\n"), ...planes.map((plane) => Buffer.from(plane, "base64"))]);
  const header = Buffer.from(`YUV4MPEG2 W${width} H${height} F15:1 Ip A1:1 C420jpeg\n`);
  fs.writeFileSync(file, Buffer.concat([header, ...Array(15).fill(frame)]));
}

// The same browser profile is opened twice: the second start is a browser that was closed in
// the middle of the attempt, with another picture in front of the camera.
async function open(camera) {
  sessions += 1;
  const context = await chromium.launchPersistentContext("/tmp/profile", {
    ...(STAND
      ? { recordHar: { path: `/out/session-${sessions}.har`, content: "attach", mode: "full" } }
      : {}),
    args: [
      "--use-fake-ui-for-media-stream",
      "--use-fake-device-for-media-stream",
      "--use-file-for-fake-video-capture=" + camera,
      "--autoplay-policy=no-user-gesture-required",
    ],
    locale: "en-US",
    viewport: { width: 1366, height: 820 },
  });
  context.setDefaultTimeout(20000);
  await context.exposeBinding("__report", (_source, record) => {
    capture.page.push(record);
  });
  await context.addInitScript(instrument);
  await context.addInitScript(() => {
    try {
      localStorage.setItem("proctoring.language", "en");
    } catch {
      /* storage unavailable */
    }
  });
  if (STAND) observe(context);
  else {
    await context.addCookies([{ name: "proctoring_session", value: "1", url: ORIGIN + "/" }]);
    await context.route("**/*", serve);
    await context.routeWebSocket(/.*/, socket);
  }
  const page = context.pages()[0] || (await context.newPage());
  if (STAND) watchSockets(page);
  page.on("pageerror", (error) => console.error("page error:", error.message.slice(0, 200)));
  page.on("console", (message) => {
    if (message.type() === "error") console.error("console:", message.text().slice(0, 200));
  });
  return { context, page };
}

(async () => {
  let context = null;
  let page = null;
  let current = "start";
  const step = async (name, action) => {
    current = name;
    console.error("step:", name);
    await action();
    capture.steps.push(name);
    // The stand tries an old client's requests between the steps.
    if (STAND) await call({ op: "step", name, at: Date.now() });
  };
  // The stand: password and code, as a student does. A code works once: the stand waits for the
  // next one.
  const signIn = async () => {
    await page.locator('input[name="email"]').fill(process.env.STAND_LOGIN);
    await page.locator('input[name="password"]').fill(process.env.STAND_PASSWORD);
    await page.locator("form.auth-form button[type=submit]").click();
    const code = page.locator("input.otp-input");
    await code.waitFor();
    await code.fill((await call({ op: "code" })).code);
    await button("Confirm").click();
  };
  const button = (name) => page.getByRole("button", { name, exact: true });
  const section = (name) =>
    page.locator("aside.sidebar nav").getByRole("button", { name, exact: true }).click();
  const runner = () => page.locator(".exam-runner");
  const choose = async (option) => {
    await page.locator("article.question-card").getByRole("radio", { name: option, exact: true }).check();
    await page
      .locator("article.question-card .question-meta .badge")
      .filter({ hasText: /Saved on the server/ })
      .waitFor({ timeout: 30000 });
  };
  const answered = (item) => item.status >= 200 && item.status < 300;
  const sent = (pattern, from = 0) =>
    capture.http.slice(from).filter((item) => answered(item) && pattern.test(item.path)).length;
  const reported = (kind) =>
    capture.http.some(
      (item) =>
        answered(item) &&
        /\/events$/.test(item.path) &&
        Buffer.from(item.body, "base64").toString().includes(kind),
    );
  const until = async (check, timeout, what) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      if (await check()) return;
      await page.waitForTimeout(250);
    }
    throw new Error("timeout: " + what);
  };
  // The application opens on the overview: the attempt in progress is offered there and is
  // resumed from the list of exams.
  const resume = async () => {
    const overview = page.getByRole("button", { name: /Go to the exam/ });
    const row = page.locator("main table tbody tr").filter({ hasText: TITLE }).getByRole("button");
    const ready = page.getByTestId("exam-start");
    for (const next of [overview, row, ready]) {
      await runner().or(overview).or(row).or(ready).first().waitFor({ timeout: 40000 });
      if (await runner().isVisible()) break;
      if (await next.isVisible()) await next.click();
    }
    await runner().waitFor({ timeout: 40000 });
  };

  try {
    if (STAND) await call({ op: "ready" }); // the packet trace is listening
    const plain = await chromium.launch();
    await clip(plain, "/work/face.jpg", "/tmp/face.y4m");
    await clip(plain, "/work/phone.jpg", "/tmp/phone.y4m");
    await plain.close();

    ({ context, page } = await open("/tmp/face.y4m"));
    await step("sign-in", async () => {
      await page.goto(ORIGIN + "/");
      if (STAND) await signIn();
      await page.locator("aside.sidebar nav").waitFor();
    });
    if (!HYBRID) await step("device-registration", async () => {
      // The template is built and sealed on the device; a staff member confirms the code.
      await section("Account");
      await page
        .locator("label.consent-choice")
        .filter({ hasText: /face image being processed on this device/ })
        .locator("input")
        .check();
      await button("Turn on the camera").click();
      const enroll = page.getByTestId("device-enrollment-start");
      await enroll.waitFor({ timeout: 60000 });
      await enroll.click();
      const code = page.getByTestId("device-enrollment-code");
      await code.waitFor({ timeout: 90000 });
      const confirmed = await call({ op: "confirm", code: (await code.innerText()).trim() });
      if (confirmed.status !== 200) throw new Error("the staff member could not confirm the code");
      await page.getByText(/The device is enrolled and confirmed/).waitFor({ timeout: 30000 });
    });
    await step("rules", async () => {
      await section("Exams");
      await button(`Start: ${TITLE}`).click();
      await page.getByRole("heading", { name: "Exam rules" }).waitFor();
      await button("Continue to preparation").click();
      await page.locator(".flow-header h3").waitFor();
    });
    await step("consent", async () => {
      await page.getByRole("checkbox", { name: /I have read the terms/ }).check();
      await button("Accept and continue").click();
    });
    await step("system-check", async () => {
      await button("Run the check").click();
      const list = page.locator("ul.check-list");
      await list.locator("li").first().waitFor();
      await until(
        async () => (await list.locator('li[data-state="checking"]').count()) === 0,
        40000,
        "the system check",
      );
      // The simulated microphone beeps with pauses: a check that fell into one is run again.
      for (let again = 0; STAND && again < 4 && !(await button("Continue").isEnabled({ timeout: 1000 }).catch(() => false)); again += 1) {
        await button("Run the check again").click();
        await page.waitForTimeout(1500);
        await until(
          async () => (await list.locator('li[data-state="checking"]').count()) === 0,
          40000,
          "the repeated system check",
        );
      }
      await button("Continue").click();
    });
    if (HYBRID) await step("server-check", async () => {
      // The camera is closed until the student asks for the check and the server can do it.
      const begin = page.getByTestId("hybrid-identity-begin");
      await begin.waitFor({ timeout: 40000 });
      const cameras = () => capture.page.filter((item) => item.kind === "getUserMedia").length;
      const before = cameras();
      if (STAND) await call({ op: "reference" }); // a teacher registers the reference in person
      await page.waitForTimeout(3000);
      capture.before_check = { cameras: cameras() - before, identity: sent(/\/identity-hybrid/) };
      await begin.click();
      if (STAFF) {
        // The server cannot check the face: no camera and no probe, a staff member decides.
        await page.getByText(/a staff member will confirm it/).waitFor();
        capture.before_send = { probes: sent(/\/verify$/), cameras: cameras() - before };
        const confirmed = await call({ op: "confirm", code: "" });
        if (confirmed.status !== 200) throw new Error("the staff member could not confirm");
        await page.getByTestId("exam-start").waitFor({ timeout: 40000 });
        // The template is built on the ready step, before the exam starts.
        await until(() => capture.page.some((item) => item.kind === "template"), 60000, "the template");
        return;
      }
      await button("Turn on the camera").click();
      const send = page.getByTestId("hybrid-identity-send");
      await send.waitFor({ timeout: 60000 });
      await page.waitForTimeout(3000);
      capture.before_send = { probes: sent(/\/verify$/), cameras: cameras() - before - 1 };
      await send.click();
      await page.getByTestId("exam-start").waitFor({ timeout: 90000 });
    });
    else await step("face-check", async () => {
      // The face is compared with the template in the page; the server gets a signature.
      const check = page.getByTestId("local-identity-check");
      const camera = button("Turn on the camera");
      await check.or(camera).first().waitFor({ timeout: 40000 });
      if (!(await check.isVisible())) await camera.click();
      await check.click();
      await until(() => sent(/\/identity-local$/) > 0, 90000, "the signed result");
      await page.getByTestId("exam-start").waitFor({ timeout: 30000 });
    });
    if (EXPIRED) {
      // The template of the first check exists, so its replacement can be seen later.
      await until(() => capture.page.some((item) => item.kind === "template"), 60000, "the first template");
      await call({ op: "confirm", code: "expire" });
    }
    await step("start", async () => {
      await page.getByTestId("exam-start").click();
      if (EXPIRED) {
        // The student waited too long: the identity step opens again and says why.
        await page.getByText(/Too much time passed/).waitFor({ timeout: 40000 });
        await page.waitForTimeout(1000);
        await page.screenshot({ path: "/out/expired.png", fullPage: true });
        if (await page.locator("video").count()) throw new Error("the camera opened by itself");
        await page.getByTestId("hybrid-identity-begin").click();
        await button("Turn on the camera").click();
        await page.getByTestId("hybrid-identity-send").click({ timeout: 60000 });
        await page.getByTestId("exam-start").click({ timeout: 90000 });
      }
      await runner().waitFor({ timeout: 40000 });
    });
    await step("answer", () => choose("4"));
    if (HYBRID) await step("same-face", async () => {
      // Several comparisons on the device with the template of the check: nothing is reported.
      const matches = () =>
        capture.page.filter((item) => item.kind === "compared" && item.detail.decision === "MATCH").length;
      await until(() => matches() >= 3, 60000, "three comparisons of the same face");
      if (reported("IDENTITY_")) throw new Error("an identity event for the same face");
    });
    await step("browser-closed", async () => {
      await context.close();
      ({ context, page } = await open("/tmp/phone.y4m"));
    });
    await step("sign-in-again", async () => {
      if (STAND) {
        // A new sign-in, not a restored one, with the clip queue of an old client on the device.
        await context.clearCookies();
        await page.goto(ORIGIN + "/");
        await page.evaluate(oldQueue, (await call({ op: "session" })).id);
        await signIn();
      } else await page.goto(ORIGIN + "/");
      await resume();
    });
    await step("phone-in-view", async () => {
      // The camera now shows a phone; the detector runs in the page and reports an event.
      await until(() => reported("PHONE_DETECTED"), 90000, "the phone event");
    });
    await step("network-loss", async () => {
      const before = capture.http.length;
      if (STAND) {
        down = true;
        await call({ op: "network", up: false });
      } else {
        offline = true;
        await context.setOffline(true);
      }
      await page.locator("article.question-card").getByRole("radio", { name: "3", exact: true }).check();
      await page.waitForTimeout(STAND ? 15000 : 4000);
      if (STAND) {
        await call({ op: "network", up: true });
        down = false;
      } else {
        offline = false;
        await context.setOffline(false);
      }
      await until(() => sent(/\/answers$/, before) > 0, 60000, "the answer after the network returned");
    });
    await step("restored-tab", async () => {
      await page.reload();
      await resume();
      await choose("4");
    });
    await step("submit", async () => {
      await page.locator(".runner-side").getByRole("button", { name: "Finish the exam" }).click();
      const dialog = page.getByRole("dialog", { name: "Finish the exam?" });
      await dialog.getByRole("button", { name: "Finish the exam" }).click();
      await until(() => sent(/\/submit$/) > 0, 60000, "the submission");
      await runner().waitFor({ state: "detached", timeout: 30000 });
    });
    await step("after-the-exam", async () => {
      // Whatever a detector or a queue still held must not leave after the end.
      await page.waitForTimeout(5000);
      capture.storage = { finished: await page.evaluate(storage) };
    });
    await step("sign-out", async () => {
      const back = page
        .locator(".app-shell.immersive .flow-header")
        .getByRole("button", { name: "Back to exams", exact: true });
      if (await back.isVisible().catch(() => false)) await back.click();
      await page.locator("aside.sidebar").getByRole("button", { name: "Sign out", exact: true }).click();
      await until(() => sent(/\/auth\/logout$/) > 0, 30000, "the sign-out");
      await page.waitForTimeout(1500);
      capture.storage.signed_out = await page.evaluate(storage);
    });
    await call({ op: "capture", capture });
  } catch (error) {
    console.error("failed at", current + ":", String(error.message).slice(0, 400));
    if (page) {
      console.error((await page.locator("body").innerText().catch(() => "")).slice(-900));
      await page.screenshot({ path: "/out/failure.png", fullPage: true }).catch(() => undefined);
    }
    await call({ op: "capture", capture, failed: current }).catch(() => undefined);
    throw error;
  } finally {
    if (context) await context.close().catch(() => undefined);
    if (STAND) await call({ op: "closed" }).catch(() => undefined); // the last HAR is on the disk
  }
})()
  .then(() => process.exit(0))
  .catch(() => process.exit(1));
