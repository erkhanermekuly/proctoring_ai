// Synthetic API, built DEV bundle mounted at /dist. Chromium stays offline.
const { chromium } = require("playwright"),
  fs = require("fs"),
  assert = require("assert");
(async () => {
  const browser = await chromium.launch();
  try {
    for (const fault of ["before", "after", "manual", "quota", "validation"]) {
      const page = await browser.newPage({ locale: "ru-RU" });
      page.setDefaultTimeout(4500);
      if (fault === "quota")
        await page.addInitScript(() => {
          IDBObjectStore.prototype.put = () => {
            throw new DOMException("Quota", "QuotaExceededError");
          };
        });
      let attempts = 0;
      const rows = new Set();
      await page.route("**/*", async (r) => {
        const url = new URL(r.request().url()),
          p = url.pathname;
        const json = (obj) => r.fulfill({ json: obj });
        if (p.endsWith("/auth/refresh") || p.endsWith("/auth/dev-login"))
          return json({
            access_token: "synthetic-test",
            token_type: "bearer",
            access_expires_at: new Date(Date.now() + 300000).toISOString(),
          });
        if (p.endsWith("/auth/me"))
          return json({
            id: "fixture",
            organization_id: "demo",
            full_name: "DEV",
            email: "fixture@example.invalid",
            roles: [{ code: "STUDENT" }],
            status: "ACTIVE",
          });
        if (p.endsWith("/studies"))
          return json({
            role: "STUDENT",
            server_time: new Date().toISOString(),
            protocols: [],
            tasks: [
              rows.size
                ? { id: "demo", version: 2, state: "SCORE", receipts: ["ack"] }
                : {
                    id: "demo",
                    version: 1,
                    state: "DIALOGUE",
                    turn_id: "q1",
                    prompt: "SQL?",
                    deadline_at: new Date(Date.now() + 120000).toISOString(),
                    receipts: [],
                  },
            ],
          });
        if (p.endsWith("/studies/commands")) {
          attempts++;
          const d = r.request().postDataJSON();
          assert.equal(d.text, "LEFT JOIN");
          if (fault == "before" && attempts === 1) return r.abort();
          if (fault === "validation" && attempts === 1)
            return r.fulfill({ status: 422, json: { detail: { code: "SQL_ONLY" } } });
          if (rows.size && !rows.has(d.idempotency_key))
            return r.fulfill({ status: 409, json: { detail: { code: "VERSION_CONFLICT" } } });
          rows.add(d.idempotency_key);
          if (["after", "manual"].includes(fault) && attempts === 1) return r.abort();
          return json({ receipt_id: "ack" });
        }
        // The client confirms the processing policy of the origin before anything else.
        if (p.endsWith("/processing-policy"))
          return json({ profile: "SERVER_ASSISTED", policy_version: "server-1" });
        if (p.startsWith("/api/")) return json([]);
        if (p == "/") return r.fulfill({ path: "/dist/index.html" });
        if (fs.existsSync("/dist" + p)) return r.fulfill({ path: "/dist" + p });
        return r.abort();
      });
      const open = async () => {
        await page.goto("https://local.test/");
        const nav = page.getByText("Исследование", { exact: true }).first();
        await nav.or(page.locator(".demo-login button").first()).first().waitFor();
        if (!(await nav.isVisible())) await page.locator(".demo-login button").first().click();
        await nav.click();
      };
      await open();
      await page.locator(".pilot textarea").fill("LEFT JOIN");
      if (fault === "quota") {
        await page.getByText(/Локальная запись/).waitFor();
        console.log("quota visible");
        await page.close();
        continue;
      }
      await page.getByText(/Сохранено на устройстве/).waitFor();
      await page.getByText("Отправить ответ", { exact: true }).click();
      await page.locator(".pilot [role=alert]").waitFor();
      if (fault === "manual" || fault === "validation") {
        if (fault === "validation") {
          assert(await page.locator(".pilot textarea").isEditable());
          await page.locator(".pilot textarea").fill("LEFT JOIN");
        }
        await page.getByText("Отправить ответ", { exact: true }).click();
        await page
          .getByText(/Принято сервером/)
          .first()
          .waitFor();
        await open();
        await page.getByText(/Квитанции/).waitFor();
      } else {
        await open();
        await page
          .getByText(/Принято сервером/)
          .first()
          .waitFor();
      }
      assert.equal(attempts, 2);
      assert.equal(rows.size, 1);
      console.log(fault, "one receipt, same key");
      await page.close();
    }
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e.message.slice(0, 280));
  process.exitCode = 1;
});
