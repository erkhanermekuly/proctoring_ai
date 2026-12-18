// Launched by browser_post_test.py, with only the local Vite bundle mounted.
const { chromium } = require("playwright");
const fs = require("node:fs");
const assert = require("node:assert/strict");
const replies = require("node:readline").createInterface({ input: process.stdin })[Symbol.asyncIterator]();
let chain = Promise.resolve();
(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage({ locale: "ru-RU" });
  page.setDefaultTimeout(10000);
  const voices = new Set();
  try {
    await page.route("**/*", async (route) => {
      const request = route.request(),
        path = new URL(request.url()).pathname;
      const json = (value) => route.fulfill({ json: value });
      if (path.endsWith("/auth/refresh") || path.endsWith("/auth/login"))
        return json({
          access_token: "fixture",
          token_type: "bearer",
          access_expires_at: new Date(Date.now() + 300000).toISOString(),
        });
      if (path.endsWith("/auth/me"))
        return json({
          id: "student-a",
          organization_id: "org-a",
          full_name: "Synthetic",
          roles: [{ code: "STUDENT" }],
          status: "ACTIVE",
        });
      if (
        path.endsWith("/me/assignments") ||
        /\/sessions\/[^/]+$/.test(path) ||
        path.endsWith("/me/results") ||
        path.includes("/post-test")
      ) {
        chain = chain.then(async () => {
          console.log(
            JSON.stringify({
              method: request.method(),
              path: path.replace("/api/v1", ""),
              body: request.postData() ? request.postDataJSON() : null,
            }),
          );
          const result = JSON.parse((await replies.next()).value);
          if (result.wav) {
            voices.add(path);
            return route.fulfill({ body: Buffer.from(result.wav, "base64"), contentType: "audio/wav" });
          }
          return route.fulfill(result);
        });
        return chain;
      }
      if (path.startsWith("/api/")) return json([]);
      if (path === "/") return route.fulfill({ path: "/dist/index.html" });
      if (fs.existsSync("/dist" + path)) return route.fulfill({ path: "/dist" + path });
      return route.abort();
    });
    const exact = (name) => page.getByText(name, { exact: true }).first();
    async function open(first = false) {
      await page.goto("https://local.test/");
      const nav = page
          .locator(".sidebar nav button")
          .filter({ hasText: first ? /^Экзамены$/ : "Мои результаты" }),
        login = page.locator(".auth-form button[type=submit]").first();
      await nav.or(login).first().waitFor();
      if (!(await nav.isVisible())) {
        await page.locator('input[name="email"]').fill("student-a@example.edu");
        await page.locator('input[name="password"]').fill("offline-test-fixture");
        await login.click();
      }
      await nav.click();
      if (first) await exact("Продолжить").click();
      else await exact("Дополнительные вопросы").click();
    }
    await open(true);
    const box = page.locator(".post-test");
    const questions = new Set();
    for (let i = 1; i <= 3; i++) {
      if (i === 2) {
        await page.setViewportSize({ width: 390, height: 844 });
        await open();
      }
      await exact("Вопрос " + i + " из 3").waitFor();
      const question = await box.locator(".post-test-question").innerText();
      assert(/join/i.test(question));
      questions.add(question);
      await exact("Остановить").waitFor();
      await exact("Остановить").click();
      await exact("Прослушать вопрос").click();
      await exact("Остановить").waitFor();
      assert(await box.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
      await box.locator("textarea").fill("Ответ " + i);
      await exact(i === 3 ? "Завершить" : "Ответить и продолжить").click();
    }
    await exact("Ответы на все три вопроса сохранены").waitFor();
    await box.locator("summary").click();
    await exact("Ответ 1").waitFor();
    assert.equal(voices.size, 3);
    assert.deepEqual(
      [...voices].map((p) => p.split("/").at(-1)),
      ["1", "2", "3"],
    );
    assert.equal(questions.size, 3);
    assert.equal(await box.locator("textarea").count(), 0);
    console.error("Three unique prompts, 3 real WAVs played twice, 3 answers, resume at 2, mobile layout OK");
  } catch (e) {
    console.error(e.message.slice(0, 320), (await page.locator("body").innerText()).slice(-340));
    throw e;
  } finally {
    await browser.close();
  }
})()
  .then(() => process.exit(0))
  .catch(() => process.exit(1));
