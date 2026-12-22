// Launched by apps/api/tests/browser_voice.py. An offline Chromium with a spoken answer in its
// microphone goes through the dialogue of a voice trial: every request to the API is recorded and
// passed over stdin/stdout to the real application. The model of the browser recognizes speech.
const { chromium } = require("playwright");
const fs = require("node:fs");
const http = require("node:http");
const assert = require("node:assert/strict");
const replies = require("node:readline").createInterface({ input: process.stdin })[Symbol.asyncIterator]();

// A real server for the files: an audio worklet is loaded past the routes of Playwright. Localhost
// is a secure context, and the container has no other network.
const ORIGIN = "http://localhost:8080";
const TYPES = { html: "text/html", js: "text/javascript", css: "text/css", wasm: "application/wasm", json: "application/json", wav: "audio/wav", svg: "image/svg+xml" };
const files = http.createServer((request, response) => {
  const path = new URL(request.url, ORIGIN).pathname;
  if (path.startsWith("/audio/")) played.push(path);
  let file = path.startsWith("/audio/prompts/") ? "/prompts" + path.slice(14) : "/dist" + path;
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
    if (/\.[a-z0-9]+$/i.test(path)) return response.writeHead(404).end();
    file = "/dist/index.html";
  }
  response.writeHead(200, { "content-type": TYPES[file.split(".").pop()] || "application/octet-stream" });
  fs.createReadStream(file).pipe(response);
});
const requests = [];
const played = [];
const uses = [];
let tail = Promise.resolve();
let who = "teacher";

function call(message) {
  const reply = tail.then(async () => {
    console.log(JSON.stringify(message));
    const line = await replies.next();
    if (line.done) throw new Error("the API side closed the channel");
    return JSON.parse(line.value);
  });
  tail = reply.catch(() => undefined);
  return reply;
}

async function serve(route) {
  const request = route.request();
  const url = new URL(request.url());
  const path = url.pathname;
  const body = request.postDataBuffer();
  const headers = request.headers();
  requests.push({
    who,
    method: request.method(),
    path,
    type: headers["content-type"] || "",
    length: Number(headers["content-length"] || 0),
    body: body ? body.toString("utf8") : "",
  });
  if (path.endsWith("/auth/refresh"))
    return route.fulfill({
      json: {
        access_token: "fixture",
        token_type: "bearer",
        access_expires_at: new Date(Date.now() + 900000).toISOString(),
      },
    });
  const reply = await call({
    op: "api",
    who,
    method: request.method(),
    path: path + url.search,
    type: headers["content-type"] || "",
    body: body ? body.toString("base64") : "",
  });
  return route.fulfill({ status: reply.status, headers: reply.headers, body: Buffer.from(reply.body, "base64") });
}

// Interfaces that could carry sound out of the page, and requests with a Blob or a buffer.
function instrument() {
  const report = (kind) => window.__report(kind);
  for (const name of ["RTCPeerConnection", "MediaRecorder", "WebTransport", "webkitSpeechRecognition"]) {
    const Native = window[name];
    if (typeof Native !== "function") continue;
    window[name] = new Proxy(Native, {
      construct(target, args, fresh) {
        report(name);
        return Reflect.construct(target, args, fresh);
      },
    });
  }
  const fetched = window.fetch;
  window.fetch = function (input, init) {
    if (init && init.body && typeof init.body !== "string") report("binary-body");
    return fetched.apply(this, arguments);
  };
  const beacon = navigator.sendBeacon.bind(navigator);
  navigator.sendBeacon = (...args) => (report("sendBeacon"), beacon(...args));
}

async function open(browser, user) {
  who = user;
  const context = await browser.newContext({ locale: "ru-RU", viewport: { width: 1280, height: 900 } });
  context.setDefaultTimeout(20000);
  await context.exposeBinding("__report", (_source, kind) => void uses.push(kind));
  await context.addInitScript(instrument);
  await context.addInitScript(() => localStorage.setItem("proctoring.language", "ru"));
  await context.addCookies([{ name: "proctoring_session", value: "1", url: ORIGIN + "/" }]);
  // Only the API is intercepted; other hosts are noted here and cannot be reached anyway.
  await context.route((url) => url.pathname.startsWith("/api/"), serve);
  context.on("request", (request) => {
    const url = new URL(request.url());
    if (/^https?:$/.test(url.protocol) && url.origin !== ORIGIN)
      requests.push({ who, method: request.method(), path: url.href, foreign: true });
  });
  await context.routeWebSocket(/.*/, () => undefined);
  const page = await context.newPage();
  page.on("pageerror", (error) => console.error("page error:", error.message.slice(0, 200)));
  await page.goto(ORIGIN + "/");
  await page.locator("aside.sidebar nav").getByRole("button", { name: "Исследование", exact: true }).click();
  return { context, page };
}

(async () => {
  await new Promise((ready) => files.listen(8080, "127.0.0.1", ready));
  const browser = await chromium.launch({
    args: [
      "--use-fake-device-for-media-stream",
      "--use-fake-ui-for-media-stream",
      "--use-file-for-fake-audio-capture=/work/mic.wav",
      "--autoplay-policy=no-user-gesture-required",
      // A container has no sound card: the pooled thread of audio worklets never starts in it.
      "--disable-features=AudioWorkletThreadPool",
    ],
  });
  let page;
  const result = { steps: [] };
  try {
    // 1. The reviewer hears exactly the approved files; an altered one is not played.
    let session = await open(browser, "reviewer");
    page = session.page;
    await page.getByText("Методика и задания").first().click();
    await page.getByText(/^Голосовые реплики/).click();
    const lines = page.locator(".voice-lines li");
    await lines.first().waitFor();
    result.lines = await lines.count();
    result.recorded = await page.locator('.voice-lines li[data-recorded="true"]').count();
    await page.locator(".voice-lines").scrollIntoViewIfNeeded();
    await page.screenshot({ path: "/out/reviewer.png" });
    await lines.filter({ hasText: "E01 · RU" }).getByRole("button", { name: "Прослушать" }).click();
    await lines.filter({ hasText: "E01 · RU" }).getByRole("button", { name: "Остановить" }).waitFor();
    const altered = lines.filter({ hasText: "A01 · RU" });
    await altered.getByRole("button", { name: "Прослушать" }).click();
    await altered.getByText("файл недоступен или изменён").waitFor();
    result.steps.push("reviewer");
    await session.context.close();

    // 2. The participant: the approved recording, a local transcript, an explicit confirmation.
    session = await open(browser, "student");
    page = session.page;
    const send = page.getByRole("button", { name: "Отправить ответ" });
    const turn = async () => (await page.locator(".pilot textarea").first().waitFor(), page.locator(".pilot"));
    await turn();
    await page.getByRole("button", { name: "Проверить микрофон и распознавание" }).click();
    // The first worklet of a browser without a sound card still times out: the application says
    // so and offers the check again, as it would to a student whose microphone was busy.
    const verdict = page.getByText(/Устройство готово|Голосовой ввод на этом устройстве недоступен/);
    await verdict.waitFor({ timeout: 180000 });
    for (result.checks = 1; result.checks < 4 && !(await page.getByText(/Устройство готово/).isVisible()); result.checks += 1) {
      await page.getByRole("button", { name: "Проверить ещё раз" }).click();
      await page.getByText("Проверяем устройство…").waitFor();
      await verdict.waitFor({ timeout: 180000 });
    }
    assert(await page.getByText(/Устройство готово/).isVisible(), "the device check failed");
    result.steps.push("device check");
    await page.getByRole("button", { name: "Прослушать вопрос" }).click();
    await page.getByRole("button", { name: "Остановить", exact: true }).waitFor();
    await page.getByRole("button", { name: "Остановить", exact: true }).click();
    result.steps.push("approved recording");
    const before = requests.length;
    await page.getByRole("button", { name: "Ответить голосом" }).click();
    await page.getByRole("button", { name: "Закончить запись" }).waitFor();
    await page.waitForTimeout(4500);
    await page.getByRole("button", { name: "Закончить запись" }).click();
    const transcript = page.locator("label", { hasText: "Проверьте расшифровку" }).locator("textarea");
    await transcript.waitFor({ timeout: 60000 });
    result.heard = await transcript.inputValue();
    await transcript.fill(result.heard + " исправлено");
    await page.waitForTimeout(3000);
    await page.screenshot({ path: "/out/transcript.png", fullPage: true });
    // Nothing about the answer has left the page yet.
    result.beforeConfirmation = requests.slice(before);
    await page.getByRole("button", { name: "Подтвердить и отправить" }).click();
    result.steps.push("spoken answer");

    // 3. The recording of this question was altered after the approval: only text remains.
    await page.getByText("Озвучка недоступна. Вопрос можно прочитать.").waitFor();
    await page.screenshot({ path: "/out/altered.png", fullPage: true });
    await page.locator(".pilot textarea").last().fill("Три строки");
    await send.click();
    result.steps.push("altered recording");

    // 4. The microphone fails: the participant types, nothing is lost.
    await page.getByRole("button", { name: "Прослушать вопрос" }).waitFor();
    await page.evaluate(() => {
      navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException("denied", "NotAllowedError"));
    });
    await page.getByRole("button", { name: "Ответить голосом" }).click();
    await page.getByText("Введите ответ текстом в поле ниже.").waitFor();
    await page.locator(".pilot textarea").last().fill("Соединю таблицы и посчитаю курсы");
    await send.click();
    await page.getByText("Оценка диалога").waitFor();
    result.steps.push("microphone refused");
    result.left = await page.evaluate(async () => {
      const found = {};
      for (const info of await indexedDB.databases()) {
        const db = await new Promise((done) => (indexedDB.open(info.name).onsuccess = (e) => done(e.target.result)));
        for (const name of db.objectStoreNames)
          found[`${info.name}/${name}`] = await new Promise(
            (done) => (db.transaction(name).objectStore(name).count().onsuccess = (e) => done(e.target.result)),
          );
        db.close();
      }
      return { databases: found, caches: await caches.keys(), session: Object.keys(sessionStorage) };
    });
    await call({ op: "result", result: { ...result, requests, played, uses } });
  } catch (error) {
    console.error("failed after", result.steps.join(", "), String(error.message).slice(0, 500));
    if (page) {
      console.error((await page.locator("body").innerText().catch(() => "")).slice(-900));
      await page.screenshot({ path: "/out/failure.png", fullPage: true }).catch(() => undefined);
    }
    throw error;
  } finally {
    await browser.close();
  }
  assert(result.steps.length === 6);
})()
  .then(() => process.exit(0))
  .catch(() => process.exit(1));
