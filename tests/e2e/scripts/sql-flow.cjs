// pytest browser_phd.py connects this offline Chromium to the actual studies router.
const { chromium } = require("playwright");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { createInterface } = require("node:readline");
const replies = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
const role = {
  author: "TEACHER",
  peer: "TEACHER",
  admin: "ADMINISTRATOR",
  operator: "PROCTOR",
  student: "STUDENT",
  judge1: "EXAM_COMMITTEE",
  judge2: "EXAM_COMMITTEE",
};
let tail = Promise.resolve();
const call = (msg) => {
  const response = tail.then(async () => {
    console.log(JSON.stringify(msg));
    return JSON.parse((await replies.next()).value);
  });
  tail = response.then(() => {});
  return response;
};
(async () => {
  const browser = await chromium.launch();
  let actor,
    p,
    box,
    seen = [],
    lost = false;
  const button = (name) => box.getByRole("button", { name, exact: true });
  const wait = async (name) => box.getByText(name, { exact: true }).first().waitFor();
  const click = async (name) => {
    await button(name).click();
    await box.locator("header button:enabled").waitFor();
  };
  try {
    const open = async (as) => {
      if (p) await p.context().close();
      actor = as;
      console.error("opening", as);
      p = await browser.newPage({ locale: "ru-RU" });
      p.setDefaultTimeout(6500);
      box = p.locator(".pilot");
      p.on("pageerror", (e) => console.error("Page error", e.message.slice(0, 140)));
      if (as === "student")
        await p.addInitScript(() => {
          Object.defineProperty(navigator.mediaDevices, "getUserMedia", {
            value: async () => {
              throw new DOMException("denied", "NotAllowedError");
            },
          });
        });
      await p.route("**/*", async (r) => {
        const req = r.request(),
          path = new URL(req.url()).pathname;
        const json = (obj) => r.fulfill({ json: obj });
        if (path.endsWith("/auth/refresh") || path.endsWith("/auth/dev-login"))
          return json({
            access_token: "test",
            token_type: "bearer",
            access_expires_at: new Date(Date.now() + 300000).toISOString(),
          });
        if (path.endsWith("/auth/me"))
          return json({
            id: as,
            organization_id: "org-a",
            full_name: "DEV",
            email: "test@example.invalid",
            roles: [{ code: role[as] }],
            status: "ACTIVE",
          });
        if (path.includes("/studies")) {
          const body = req.postData() ? req.postDataJSON() : null;
          const response = await call({
            actor: as,
            method: req.method(),
            path: path.slice(path.indexOf("/studies")),
            body,
          });
          if (response.status !== 200)
            console.error("API", body?.action, response.status, response.json.detail);
          // The receipt of the first test answer is lost once: the retry repeats the same command.
          if (body?.action === "answer" && body.text === "LEFT JOIN") {
            seen.push([body.idempotency_key, response.json.receipt_id]);
            if (!lost) {
              lost = true;
              return r.abort();
            }
          }
          return r.fulfill(response);
        }
        // The client confirms the processing policy of the origin before anything else.
        if (path.endsWith("/processing-policy"))
          return json({ profile: "SERVER_ASSISTED", policy_version: "server-1" });
        if (path.startsWith("/api/")) return json([]);
        if (path === "/") return r.fulfill({ path: "/dist/index.html" });
        if (fs.existsSync("/dist" + path)) return r.fulfill({ path: "/dist" + path });
        return r.abort();
      });
      await p.goto("https://local.test/");
      const nav = p.getByText("Исследование", { exact: true }).first();
      const demo = p.locator(".demo-login button").first();
      await nav.or(demo).first().waitFor();
      if (!(await nav.isVisible())) await demo.click();
      await nav.click();
      await box.locator("header button:enabled").waitFor();
    };
    await open("author");
    await click("T01");
    const kk = box.getByLabel(/^T01 · KK/);
    const original = await kk.inputValue();
    await kk.fill("");
    await box.getByText(/T01.kk/).waitFor();
    assert(await button("Сохранить черновик").isDisabled());
    await kk.fill(original);
    const rubric = await box.getByLabel(/^E · RU/).inputValue();
    await click("E01");
    const prompt = await box.getByLabel(/^E01 · RU/).inputValue();
    await click("Сохранить черновик");
    await click("K01");
    await box.getByText(/Источник и черновик задания/).click();
    await click("Найти фрагмент");
    await box.getByLabel(/Подтверждаю источник/).check();
    await click("Предложить вариант");
    await click("Перенести в черновик");
    assert(await button("На рецензию").isDisabled());
    const alternatives = box.getByLabel(/^Варианты ответа по одному на строке/);
    assert((await alternatives.inputValue()).includes("LEFT JOIN"));
    await alternatives.fill("LEFT JOIN\nLEFT OUTER JOIN\nINNER JOIN");
    await click("Сохранить черновик");
    await box.getByText(/оставьте один верный вариант/).waitFor();
    assert(await button("На рецензию").isDisabled());
    await click("K01");
    await alternatives.fill("INNER JOIN\nLEFT JOIN");
    await click("Сохранить черновик");
    await click("На рецензию");
    console.error("A01-A04 source, generated draft and ambiguity gate OK");
    await wait("На проверке");
    await open("peer");
    await click("Подтвердить");
    await open("admin");
    await click("Подтвердить");
    await click("Зафиксировать");
    await click("Открыть пилот");
    await wait("Пилот открыт");
    console.error("M02 translation, review and freeze OK");
    await open("student");
    await box.getByRole("checkbox").check();
    await click("Начать");
    await wait("Тест");
    await click("Проверить камеру без записи");
    await box.getByText(/оператор уведомлён/).waitFor();
    await open("author");
    await box.getByText("Новая версия методики", { exact: true }).click();
    const draft = box.locator("form:visible").first();
    await draft.getByLabel(/^E01 · RU/).fill("Modified question");
    await draft.getByLabel(/^E · RU/).fill("Modified rubric");
    await draft.getByLabel("Этап исследования").selectOption("MAIN");
    await click("Сохранить черновик");
    await wait("SQL.JOIN.01 v2");
    await open("student");
    const answer = async (value) => {
      const field = await box.locator("textarea").elementHandle();
      await box.locator("textarea").fill(value);
      await click("Отправить ответ");
      await field.waitForElementState("hidden");
    };
    // The knowledge set: closed questions in the approved order, one option each.
    const question = (n) => box.getByText(new RegExp("Вопрос " + n + " из " + keys.length)).waitFor();
    const choose = async (option) => {
      await box.getByRole("radio", { name: option, exact: true }).check();
      await click("Отправить ответ");
    };
    const keys = ["LEFT JOIN", "NULL", "3", "0", "COUNT(w.id)", "0", "1", "INNER JOIN", "ON", "4"];
    await question(1);
    assert.equal(await box.locator("textarea").count(), 0);
    await choose(keys[0]);
    await box.getByRole("alert").waitFor();
    await click("Отправить ответ");
    await question(2);
    assert.equal(seen.length, 2);
    assert.deepEqual(seen[0], seen[1]);
    for (let n = 2; n <= keys.length; n++) {
      await choose(keys[n - 1]);
      if (n < keys.length) await question(n + 1);
    }
    await wait("Диалог");
    assert.equal(await box.locator("textarea").evaluate((el) => el.labels[0].textContent.trim()), prompt);
    await answer("потому что LEFT");
    await answer("всегда одна строка");
    assert.match(await box.locator("textarea").evaluate((el) => el.labels[0].textContent), /три/);
    await answer("4");
    await p.evaluate(() => {
      IDBObjectStore.prototype.put = () => {
        throw new DOMException("quota", "QuotaExceededError");
      };
    });
    const reported = p.waitForResponse(
      (resp) => resp.url().endsWith("/studies/storage") && resp.status() === 200,
    );
    await box.locator("textarea").fill("SELECT");
    await box.getByText(/Локальная запись недоступна/).waitFor();
    await reported;
    await click("Отправить ответ");
    await wait("Оценка диалога");
    await open("operator");
    await box.getByText(/Доступ к камере запрещён/).waitFor();
    await box.getByText(/Локальное хранилище недоступно/).waitFor();
    console.error("M03 and M04 branch, lost receipt, denied camera, failed storage OK");
    await open("author");
    const rating = box.locator(".criterion:visible");
    assert((await rating.first().textContent()).includes(rubric));
    assert((await rating.first().textContent()).includes(prompt));
    for (const [stage, value, fragment] of [
      ["E", "2", "LEFT"],
      ["A", "2", "4"],
      ["T", "missing", ""],
    ]) {
      await box.locator("select[name=" + stage + "]").selectOption(value);
      if (fragment) await box.locator("input[name=" + stage + "f]").fill(fragment);
    }
    assert(!(await box.innerText()).includes("Сравнение после оценки"));
    await click("Зафиксировать прогноз");
    await wait("Прогноз зафиксирован");
    await box.getByText(/Сравнение после оценки/).waitFor();
    console.error("A07-A09 no shadow comparison until rating OK");
    console.error("M01 active attempt kept original question and rubric OK");
    await open("student");
    await click("Начать практическую работу");
    const sql = "SELECT b.id FROM books b";
    const raw = "-- Иванов ИС 251/2\nSELECT\n b.id FROM books b";
    await answer(raw);
    await wait("На проверке");
    const download = async (name, file) => {
      const waiting = p.waitForEvent("download");
      await click(name);
      const d = await waiting;
      assert.equal(d.suggestedFilename(), file);
      return fs.readFileSync(await d.path(), "utf8");
    };
    for (const name of ["judge1", "judge2"]) {
      await open(name);
      await box.getByText(/Ожидают проверки · 1/).waitFor();
      assert(!/Иванов|251|Пилот открыт|Оригиналы работ|Технические события/.test(await box.innerText()));
      assert.equal(await download("Скачать обезличенный ответ", "solution.txt"), sql);
      for (const s of ["E", "A", "T"]) await box.locator("select[name=" + s + "]").selectOption("2");
      await box.locator("textarea").fill("OK");
      await click("Подписать оценку");
      await box.getByText(/Ожидают проверки · 0/).waitFor();
    }
    await open("admin");
    await box.getByText(/Оригиналы работ/).click();
    await box.locator("select[name=reason]").selectOption("VERIFY_REDACTION");
    await click("Открыть оригинал");
    await box.getByText(/Иванов ИС/).waitFor();
    await click("Скрыть");
    assert(!(await box.innerText()).includes("Иванов"));
    await click("Опубликовать материалы");
    console.error("M07 M08 blinded view, notification, downloaded text and audited access OK");
    await open("student");
    p.once("dialog", (d) => d.accept());
    await click("Прекратить участие");
    await wait("Участие прекращено");
    await open("admin");
    await click("Закрыть пилот");
    const exportBoth = async () => {
      await click("Сформировать отчёт");
      const data = await download("JSON", "sql-pilot.json");
      const csv = await download("CSV", "sql-pilot.csv");
      assert(!/Иванов|251\/2|student-a|LEFT OUTER|@example|SELECT/.test(csv + data));
      // The participant withdrew: nothing they answered is exported (docs/research/study-protocol.md).
      assert(!csv.includes("TECHNICAL_T"));
      assert.equal(JSON.parse(data).explanation[3].state, "NO_DATA");
      await box.getByText(/Пояснение к таблицам/).waitFor();
      const row = JSON.parse(data).rows[0];
      assert.equal(row.status, "WITHDRAWN");
      assert.equal(row.K ?? null, null);
      assert.equal(row.prediction ?? null, null);
      return [data, csv];
    };
    assert.deepEqual(await exportBoth(), await exportBoth());
    console.error("M10 identical statistics, JSON and CSV OK");
  } catch (e) {
    console.error(actor, e.message.slice(0, 480), (await box.innerText().catch(() => "")).slice(-420));
    throw e;
  } finally {
    await browser.close();
  }
})()
  .then(() => process.exit(0))
  .catch(() => process.exit(1));
