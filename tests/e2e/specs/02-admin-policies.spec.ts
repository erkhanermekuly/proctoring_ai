import type { Page } from "@playwright/test";

import { expect, test } from "../fixtures";
import { ApiClient, adminCredentials } from "../helpers/api";
import { record } from "../helpers/findings";
import { apiAs, ensureUser } from "../helpers/seed";
import { loadWorld, updateWorld } from "../helpers/state";
import { softStep } from "../helpers/steps";
import { EN, goTo, uiLogin, bodyText } from "../helpers/ui";

async function adminLogin(page: Page): Promise<void> {
  const creds = adminCredentials();
  await uiLogin(page, creds.email, creds.password, { totpSecret: creds.totpSecret });
}

const form = (page: Page) => page.locator("form").filter({ has: page.getByRole("button", { name: "Create version" }) });

async function submitPolicy(page: Page): Promise<any> {
  const [response] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith("/api/v1/policies") && r.request().method() === "POST"),
    form(page).getByRole("button", { name: "Create version" }).click(),
  ]);
  expect(response.status(), `POST /policies: ${await bodyText(response)}`).toBe(201);
  await expect(page.getByText("Policy version created")).toBeVisible();
  return response.json();
}

/** Remounts the policy page so the next form starts from the default settings. */
async function freshForm(page: Page): Promise<void> {
  await goTo(page, EN.nav.overview);
  await goTo(page, EN.nav.policies);
  await expect(form(page).getByLabel("Policy name", { exact: true })).toHaveValue("");
}

async function policies(): Promise<any[]> {
  return ApiClient.admin().must("GET", "/policies");
}

test.describe("02 — administrator: proctoring policies and integrations", () => {
  test("policies: full settings form, versions, activate and deactivate", async ({ page }) => {
    const world = loadWorld();
    const name = `E2E Policy ${world.runId}`;
    await adminLogin(page);
    await goTo(page, EN.nav.policies);
    let v1: any = null;

    await softStep("create version 1 with non-default settings", async () => {
      const f = form(page);
      await f.getByLabel("Policy name", { exact: true }).fill(name);
      // Mode ("When the AI notices a violation") and sensitivity ("AI sensitivity") are radio groups.
      await f.getByRole("radio", { name: /^Hybrid/ }).check();
      await f.getByRole("radio", { name: "Strict", exact: true }).check();
      await expect(f.getByRole("checkbox", { name: /Face in frame/ })).toBeChecked();
      await f.getByRole("checkbox", { name: /Head turn/ }).uncheck();
      await expect(f.getByRole("checkbox", { name: /Require full screen/ }), "full screen required by default").toBeChecked();
      await f.getByRole("checkbox", { name: /Require full screen/ }).uncheck();
      await f.getByRole("checkbox", { name: /Allow copy and paste/ }).check();
      const minutes = f.getByLabel("Minutes without connection before ending (1–240)");
      await expect(minutes, "minutes only editable for TERMINATE").toBeDisabled();
      await f.getByRole("radio", { name: "End the session after a long disconnection" }).check();
      await minutes.fill("5");
      await f.getByLabel("Recording retention, days", { exact: true }).fill("14");
      v1 = await submitPolicy(page);
      expect(v1.version).toBe(1);
      expect(v1.mode).toBe("HYBRID");
      expect(v1.risk_profile).toBe("STRICT");
      expect(v1.settings_json).toMatchObject({
        detectors: { face: true, objects: true, audio: true, head_pose: false, browser: true },
        require_fullscreen: false,
        allow_copy_paste: true,
        offline_action: "TERMINATE",
        offline_terminate_minutes: 5,
        retention_days: 14,
      });
      expect(v1.is_active).toBe(false);
    }, "UI-POLICY-CREATE");

    await softStep("activate version 1", async () => {
      const button = page.getByRole("button", { name: `Activate: ${name}, version 1` });
      await Promise.all([
        page.waitForResponse((r) => r.url().endsWith(`/policies/${v1.id}/activate`) && r.status() === 200),
        button.click(),
      ]);
      await expect(page.getByText("Policy activated")).toBeVisible();
      const all = await policies();
      expect(all.filter((policy) => policy.is_active).map((policy) => policy.id)).toEqual([v1.id]);
    }, "UI-POLICY-ACTIVATE");

    let v2: any = null;
    await softStep("new version based on version 1 keeps its settings; activate version 2", async () => {
      await page.getByRole("button", { name: `Create a new version based on: ${name}, version 1` }).click();
      await expect(page.getByRole("heading", { name: `New version of policy “${name}”` })).toBeVisible();
      const f = form(page);
      await expect(f.getByLabel("Policy name", { exact: true })).toHaveValue(name);
      await expect(f.getByRole("checkbox", { name: /Require full screen/ })).not.toBeChecked();
      await expect(f.getByRole("checkbox", { name: /Head turn/ })).not.toBeChecked();
      await expect(f.getByRole("radio", { name: "End the session after a long disconnection" })).toBeChecked();
      await f.getByLabel("Recording retention, days", { exact: true }).fill("21");
      v2 = await submitPolicy(page);
      expect(v2.version).toBe(2);
      expect(v2.settings_json.retention_days).toBe(21);
      expect(v2.settings_json.detectors.head_pose).toBe(false);
      await Promise.all([
        page.waitForResponse((r) => r.url().endsWith(`/policies/${v2.id}/activate`) && r.status() === 200),
        page.getByRole("button", { name: `Activate: ${name}, version 2` }).click(),
      ]);
      const active = (await policies()).filter((policy) => policy.is_active);
      expect(active.map((policy) => policy.version)).toEqual([2]);
      updateWorld((w) => {
        w.notes.policyV2Id = v2.id;
      });
    }, "UI-POLICY-VERSION");

    await softStep("deactivate: new sessions get the default settings", async () => {
      await Promise.all([
        page.waitForResponse((r) => /\/policies\/[^/]+\/deactivate$/.test(r.url()) && r.status() === 200),
        page.getByRole("button", { name: `Deactivate the active policy: ${name}, version 2` }).click(),
      ]);
      await expect(page.getByText("The active policy was deactivated: new sessions get the default settings.")).toBeVisible();
      expect((await policies()).filter((policy) => policy.is_active)).toEqual([]);
    }, "UI-POLICY-DEACTIVATE");

    await softStep("CUSTOM risk profile: default weights from GET /policies/risk-defaults, own weights saved", async () => {
      await freshForm(page);
      const defaults = await ApiClient.admin().must("GET", "/policies/risk-defaults");
      expect(defaults.rule_version).toBeTruthy();
      expect(defaults.weights.TAB_HIDDEN).toBeGreaterThan(0);
      expect(defaults.weights.WINDOW_BLUR).toBeGreaterThan(0);
      const f = form(page);
      await f.getByLabel("Policy name", { exact: true }).fill(`E2E Custom weights ${world.runId}`);
      await f.getByRole("radio", { name: "Custom", exact: true }).check();
      const weights = f.getByRole("group", { name: "Risk signal weights" });
      await expect(weights).toBeVisible();
      await expect(weights).toContainText(String(defaults.rule_version));
      await expect(f.getByRole("spinbutton", { name: "Exam tab hidden" })).toHaveAttribute("placeholder", String(defaults.weights.TAB_HIDDEN));
      await f.getByRole("spinbutton", { name: "Exam tab hidden" }).fill("0");
      await f.getByRole("spinbutton", { name: "Exam window lost focus" }).fill("0.9");
      await f.getByRole("checkbox", { name: /Require full screen/ }).uncheck();
      const created = await submitPolicy(page);
      expect(created.risk_profile).toBe("CUSTOM");
      expect(created.settings_json.risk_weights).toEqual({ TAB_HIDDEN: 0, WINDOW_BLUR: 0.9 });
      updateWorld((w) => {
        w.notes.customPolicyId = created.id;
        w.notes.riskDefaults = defaults.weights;
      });
      // A teacher sets the weights in the rules of an own exam (exams.manage); a proctor does not.
      // teacher2: the first sign-in of "teacher" is left to 03, in the UI.
      const teacherView = await apiAs(await ensureUser("teacher2")).get("/policies/risk-defaults");
      expect.soft(teacherView.status, "risk defaults: policies.manage or exams.manage").toBe(200);
      const proctorView = await apiAs(await ensureUser("proctor")).get("/policies/risk-defaults");
      expect.soft(proctorView.status, "risk defaults without these rights").toBe(403);
    }, "UI-POLICY-CUSTOM");

    await softStep("an inactive policy that ends sessions after 1 minute offline (used by 07-student-edge)", async () => {
      await freshForm(page);
      const f = form(page);
      await f.getByLabel("Policy name", { exact: true }).fill(`E2E Offline terminate ${world.runId}`);
      await f.getByRole("checkbox", { name: /Require full screen/ }).uncheck();
      await f.getByRole("radio", { name: "End the session after a long disconnection" }).check();
      await f.getByLabel("Minutes without connection before ending (1–240)").fill("1");
      const created = await submitPolicy(page);
      expect(created.settings_json.offline_action).toBe("TERMINATE");
      expect(created.settings_json.offline_terminate_minutes).toBe(1);
      updateWorld((w) => {
        w.notes.offlinePolicyId = created.id;
      });
    }, "UI-POLICY-OFFLINE");

    await softStep("offline action PAUSE: the attempt's time stops while there is no connection (used by 07)", async () => {
      await freshForm(page);
      const f = form(page);
      await f.getByLabel("Policy name", { exact: true }).fill(`E2E Offline pause ${world.runId}`);
      await f.getByRole("checkbox", { name: /Require full screen/ }).uncheck();
      await f.getByRole("radio", { name: "Pause the attempt's time while there is no connection" }).check();
      await expect(f.getByLabel("Minutes without connection before ending (1–240)"), "minutes only for TERMINATE").toBeDisabled();
      const created = await submitPolicy(page);
      expect(created.settings_json.offline_action).toBe("PAUSE");
      updateWorld((w) => {
        w.notes.pausePolicyId = created.id;
      });
    }, "UI-POLICY-PAUSE");

    await softStep("mode “Review of recordings” (RECORDED_REVIEW, used by 08)", async () => {
      await freshForm(page);
      const f = form(page);
      await f.getByLabel("Policy name", { exact: true }).fill(`E2E Recorded review ${world.runId}`);
      await f.getByRole("radio", { name: /^Review of recordings/ }).check();
      await f.getByRole("checkbox", { name: /Require full screen/ }).uncheck();
      const created = await submitPolicy(page);
      expect(created.mode).toBe("RECORDED_REVIEW");
      expect(created.settings_json.detectors.browser).toBe(true);
      updateWorld((w) => {
        w.notes.recordedPolicyId = created.id;
      });
    }, "UI-POLICY-RECORDED");

    await softStep("detector “Browser and screen” off (used by 07)", async () => {
      await freshForm(page);
      const f = form(page);
      await f.getByLabel("Policy name", { exact: true }).fill(`E2E No browser detector ${world.runId}`);
      await f.getByRole("checkbox", { name: /Browser and screen/ }).uncheck();
      await f.getByRole("checkbox", { name: /Require full screen/ }).uncheck();
      const created = await submitPolicy(page);
      expect(created.settings_json.detectors.browser).toBe(false);
      updateWorld((w) => {
        w.notes.noBrowserPolicyId = created.id;
      });
    }, "UI-POLICY-NO-BROWSER");

    await softStep("server validation: out-of-range values → 422 POLICY_SETTINGS_INVALID", async () => {
      const api = ApiClient.admin();
      const bad = await api.post("/policies", {
        name: `E2E invalid ${world.runId}`,
        mode: "HYBRID",
        risk_profile: "BALANCED",
        settings: { retention_days: 0, offline_action: "SOMETIMES" },
      });
      expect(bad.status).toBe(422);
      expect(bad.json?.detail?.code).toBe("POLICY_SETTINGS_INVALID");
    });
  });

  test("integrations: add a connection, SSRF validation, the UI creates no entities", async ({ page }) => {
    const world = loadWorld();
    await adminLogin(page);
    await goTo(page, EN.nav.integrations);
    const f = page.locator("form").filter({ has: page.getByRole("button", { name: "Add connection" }) });

    await softStep("SSRF-unsafe endpoint (loopback) is rejected with a readable error", async () => {
      await f.getByLabel("Provider", { exact: true }).selectOption("PLATONUS");
      await f.getByLabel("Name", { exact: true }).fill(`E2E loopback ${world.runId}`);
      await f.getByLabel("Endpoint", { exact: true }).fill("https://127.0.0.1:8443/api");
      const [response] = await Promise.all([
        page.waitForResponse((r) => r.url().endsWith("/api/v1/integrations") && r.request().method() === "POST"),
        f.getByRole("button", { name: "Add connection" }).click(),
      ]);
      expect(response.status()).toBe(422);
      await expect(page.locator(".alert.error, [role=alert]").first()).toBeVisible();
    }, "UI-INTEGRATION-SSRF");

    await softStep("Platonus connection with a secret; the secret is never returned", async () => {
      await f.getByLabel("Name", { exact: true }).fill(`E2E Platonus ${world.runId}`);
      await f.getByLabel("Endpoint", { exact: true }).fill("https://platonus.example.edu/api");
      await f.getByLabel("Secret (API secret / client secret)").fill("e2e-secret-value-123");
      const [response] = await Promise.all([
        page.waitForResponse((r) => r.url().endsWith("/api/v1/integrations") && r.request().method() === "POST"),
        f.getByRole("button", { name: "Add connection" }).click(),
      ]);
      expect(response.status(), await bodyText(response)).toBe(201);
      const body = await bodyText(response);
      expect(body).not.toContain("e2e-secret-value-123");
      await expect(page.getByText("Connection saved, the secret is encrypted")).toBeVisible();
      const list = await ApiClient.admin().must("GET", "/integrations");
      expect(JSON.stringify(list)).not.toContain("e2e-secret-value-123");
    }, "UI-INTEGRATION-CREATE");

    await softStep("regression BUG-16 (Phase A): no fake 'Run sync' — delivery history of the connector instead", async () => {
      const runSync = page.getByRole("button", { name: "Run sync" });
      if ((await runSync.count()) > 0) record("BUG", "UI-PLATONUS-SYNC-FAKE", "'Run sync' button is still present");
      await expect(runSync).toHaveCount(0);
      const history = page.getByRole("button", { name: `Data delivery history: E2E Platonus ${world.runId}` });
      await history.click();
      await expect(page.getByText("No data has arrived from the connector yet.")).toBeVisible();
    }, "UI-PLATONUS-SYNC-FAKE");
  });
});
