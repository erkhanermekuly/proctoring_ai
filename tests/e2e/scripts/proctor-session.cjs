// Launched by apps/api/tests/browser_proctor.py. An offline Chromium runs the built bundle as a
// proctor; every API request goes to the real application over stdin/stdout. The access token
// never enters the browser: the API side adds it.
const { chromium } = require("playwright");
const fs = require("node:fs");
const replies = require("node:readline")
  .createInterface({ input: process.stdin })
  [Symbol.asyncIterator]();

const ORIGIN = "https://local.test";
const TITLE = process.env.EXAM_TITLE;
const FORWARDED = /^(content-type|accept|x-[a-z0-9-]+)$/;
const capture = { http: [], steps: [], texts: {}, media: [] };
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

async function serve(route) {
  const request = route.request();
  const url = new URL(request.url());
  if (url.origin !== ORIGIN) return route.abort();
  const path = url.pathname;
  if (!path.startsWith("/api/")) {
    const file = "/dist" + path;
    if (path !== "/" && fs.existsSync(file) && fs.statSync(file).isFile()) return route.fulfill({ path: file });
    if (/\.[a-z0-9]+$/i.test(path)) return route.fulfill({ status: 404, body: "" });
    return route.fulfill({ path: "/dist/index.html" });
  }
  if (path.endsWith("/auth/refresh"))
    return route.fulfill({
      json: { access_token: "fixture", token_type: "bearer", access_expires_at: new Date(Date.now() + 900000).toISOString() },
    });
  const body = request.postDataBuffer();
  const reply = await call({
    op: "api",
    method: request.method(),
    path: path + url.search,
    headers: Object.fromEntries(Object.entries(request.headers()).filter(([name]) => FORWARDED.test(name))),
    body: body ? body.toString("base64") : "",
  });
  capture.http.push({ method: request.method(), path, status: reply.status });
  return route.fulfill({ status: reply.status, headers: reply.headers, body: Buffer.from(reply.body, "base64") });
}

(async () => {
  let page = null;
  let context = null;
  let current = "start";
  const step = async (name, action) => {
    current = name;
    console.error("step:", name);
    await action();
    capture.steps.push(name);
  };
  const shot = (name) => page.screenshot({ path: `/out/${name}.png`, fullPage: true });
  try {
    context = await chromium.launchPersistentContext("/tmp/profile", {
      locale: "en-US",
      viewport: { width: 1366, height: 900 },
    });
    context.setDefaultTimeout(20000);
    await context.exposeBinding("__media", (_source, name) => capture.media.push(name));
    await context.addInitScript(() => {
      if (!localStorage.getItem("proctoring.language")) localStorage.setItem("proctoring.language", "en");
      const devices = navigator.mediaDevices;
      for (const method of ["getUserMedia", "getDisplayMedia"])
        if (devices && devices[method]) devices[method] = () => (window.__media(method), Promise.reject(new Error("off")));
      window.RTCPeerConnection = class {
        constructor() {
          window.__media("RTCPeerConnection");
          throw new Error("off");
        }
      };
    });
    await context.addCookies([{ name: "proctoring_session", value: "1", url: ORIGIN + "/" }]);
    await context.route("**/*", serve);
    await context.routeWebSocket(/.*/, (ws) =>
      ws.onMessage((message) => {
        if (String(message).includes('"auth"')) ws.send(JSON.stringify({ type: "auth.ok", server_time: new Date().toISOString() }));
      }),
    );
    page = context.pages()[0] || (await context.newPage());
    page.on("pageerror", (error) => console.error("page error:", error.message.slice(0, 200)));

    const panel = page.locator("section.in-person-identity", { hasText: "ID check needed" });
    await step("monitoring", async () => {
      await page.goto(ORIGIN + "/");
      await page.locator("aside.sidebar").getByRole("button", { name: "Monitoring", exact: true }).click();
      const option = page.locator(".live-page select option", { hasText: TITLE });
      await option.waitFor({ state: "attached" });
      await page.locator(".live-page select").selectOption(await option.getAttribute("value"));
      await panel.waitFor();
      capture.texts.panel = await panel.innerText();
      await shot("monitoring");
    });
    await step("document-check", async () => {
      await panel.getByRole("button").first().click();
      const dialog = page.getByRole("dialog");
      const confirm = dialog.getByRole("button", { name: "ID checked", exact: true });
      capture.texts.locked = String(await confirm.isDisabled());
      await dialog.getByRole("checkbox").check();
      await shot("dialog");
      await confirm.click();
      await panel.waitFor({ state: "detached" });
    });
    await step("review", async () => {
      await page.getByRole("button", { name: /^List/ }).click().catch(() => undefined);
      await page.locator("button[data-session-id]").first().click();
      await page.locator(".review-header").waitFor();
      capture.texts.header = await page.locator(".review-header").innerText();
      capture.texts.player = await page.locator(".player-card").innerText();
      capture.texts.live = String(await page.locator(".player-mode").count());
    });
    await step("assistant", async () => {
      const card = page.locator("details.review-card");
      await card.locator("summary").click();
      await card.getByRole("button", { name: "Build timeline" }).click();
      await card.locator("ol li").first().waitFor();
      capture.texts.assistant = await card.innerText();
      await shot("review-en");
    });
    for (const language of ["ru", "kk"])
      await step(language, async () => {
        await page.evaluate((value) => localStorage.setItem("proctoring.language", value), language);
        await page.reload();
        await page.locator("aside.sidebar").getByRole("button", { name: language === "ru" ? "Разбор сессий" : "Сессияларды талдау" }).click();
        await page.locator("main .btn.btn-primary, .review-page .btn.btn-primary").first().click();
        await page.locator(".review-header").waitFor();
        const card = page.locator("details.review-card");
        await card.locator("summary").click();
        await card.locator("button").first().click();
        await card.locator("ol li").first().waitFor();
        await shot("review-" + language);
      });
    await call({ op: "capture", capture });
  } catch (error) {
    console.error("failed at", current + ":", String(error.message).slice(0, 400));
    if (page) {
      console.error((await page.locator("body").innerText().catch(() => "")).slice(0, 900));
      await page.screenshot({ path: "/out/failure.png", fullPage: true }).catch(() => undefined);
    }
    await call({ op: "capture", capture, failed: current }).catch(() => undefined);
    throw error;
  } finally {
    if (context) await context.close().catch(() => undefined);
  }
})()
  .then(() => process.exit(0))
  .catch(() => process.exit(1));
