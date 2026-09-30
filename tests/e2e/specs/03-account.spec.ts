import type { Browser, Page } from "@playwright/test";

import { expect, test } from "../fixtures";
import { ApiClient, sleep, throttleLogin } from "../helpers/api";
import { newAppContext } from "../helpers/browsers";
import { API_URL, USER_PASSWORD } from "../helpers/env";
import { record } from "../helpers/findings";
import { apiAs, ensureUser, updateUser } from "../helpers/seed";
import { loadWorld } from "../helpers/state";
import { softStep } from "../helpers/steps";
import { nextTotp } from "../helpers/totp";
import { EN, bodyText, enrollFaceUi, enrollMfaUi, fillOrganization, goTo, navLabels, uiLogin, uiLogout } from "../helpers/ui";

const SECOND_PASSWORD = "E2e-Second-Passw0rd#";

async function withPage<T>(browser: Browser, body: (page: Page) => Promise<T>): Promise<T> {
  const context = await newAppContext(browser);
  try {
    return await body(await context.newPage());
  } finally {
    await context.close();
  }
}

test.describe("03 — accounts: first sign-in, MFA, account page", () => {
  test("first sign-in of the UI-created teacher and student: the temporary password is replaced in the UI", async ({ page, browser }) => {
    const world = loadWorld();
    for (const key of ["teacher", "student"] as const) {
      const user = world.users[key] ?? (await ensureUser(key));
      if (!user.mustChangePassword) {
        record("INFO", `FIRST-LOGIN-${key.toUpperCase()}-SKIPPED`, `${key} has no temporary password (created through the API fallback)`);
        continue;
      }
      await softStep(`${key}: weak and mismatching passwords are refused, then the new password is accepted`, async () => {
        await withPage(browser, async (other) => {
          const target = key === "student" ? page : other;
          const login = await uiLogin(target, user.email, user.password, { expectSuccess: false });
          expect(login.response.status()).toBe(200);
          await expect(target.getByRole("heading", { name: "Change your temporary password" })).toBeVisible();
          if (key === "student") {
            await target.getByLabel("Temporary password", { exact: true }).fill(user.password);
            await target.getByLabel("New password", { exact: true }).fill("Password2026!");
            await target.getByLabel("Repeat the new password", { exact: true }).fill("Password2026?");
            await target.getByRole("button", { name: "Change password", exact: true }).click();
            await expect(target.getByText("The passwords do not match.")).toBeVisible();
            await target.getByLabel("Repeat the new password", { exact: true }).fill("Password2026!");
            const [weak] = await Promise.all([
              target.waitForResponse((r) => r.url().endsWith("/account/password")),
              target.getByRole("button", { name: "Change password", exact: true }).click(),
            ]);
            expect(weak.status()).toBe(422);
            expect((await weak.json()).detail?.reasons).toContain("TOO_COMMON");
            await expect(target.getByText("The password is too simple or too common.")).toBeVisible();
          }
          await target.getByLabel("Temporary password", { exact: true }).fill(user.password);
          await target.getByLabel("New password", { exact: true }).fill(USER_PASSWORD);
          await target.getByLabel("Repeat the new password", { exact: true }).fill(USER_PASSWORD);
          const [changed] = await Promise.all([
            target.waitForResponse((r) => r.url().endsWith("/account/password")),
            target.getByRole("button", { name: "Change password", exact: true }).click(),
          ]);
          expect(changed.status(), await bodyText(changed)).toBe(200);
          expect((await changed.json()).refresh_token, "no refresh token in the JSON body").toBeUndefined();
          updateUser(key, { password: USER_PASSWORD, mustChangePassword: false });
          apiAs(user).forget();
          // Students then take the reference face photo (setup step "Reference face photo").
          const faceStep = target.getByRole("heading", { name: "Reference face photo" });
          await expect(target.locator(".app-shell").or(faceStep).first()).toBeVisible({ timeout: 30_000 });
          if (await faceStep.isVisible().catch(() => false)) {
            expect.soft(key, "only students are asked for a reference face photo").toBe("student");
            await enrollFaceUi(target);
          }
          await expect(target.locator(".app-shell")).toBeVisible({ timeout: 30_000 });
          const labels = await navLabels(target);
          if (key === "teacher") expect.soft(labels).toEqual(expect.arrayContaining([EN.nav.questions, EN.nav.exams, EN.nav.grading, EN.nav.monitoring]));
          else expect.soft(labels).toEqual(expect.arrayContaining([EN.nav.exam, EN.nav.results, EN.nav.account]));
          const temporary = await ApiClient.rawLogin(user.email, user.password);
          expect(temporary.status, "the temporary password stops working").toBe(401);
        });
      }, `FIRST-LOGIN-${key.toUpperCase()}`);
    }
  });

  test("committee member: MFA enrollment is forced at first sign-in; TOTP and recovery-code sign-in", async ({ page }) => {
    const committee = await ensureUser("committee");
    const alreadyEnrolled = Boolean(loadWorld().users.committee?.totpSecret);
    if (alreadyEnrolled) record("INFO", "COMMITTEE-MFA-REUSED", "committee MFA was enrolled by an earlier run of this world; enrollment steps skipped");
    if (!alreadyEnrolled) await softStep("before enrollment: API access outside /auth and /account is refused (403 MFA_ENROLLMENT_REQUIRED)", async () => {
      const login = await ApiClient.rawLogin(committee.email, committee.password);
      expect(login.status).toBe(200);
      const tokens = await login.json();
      expect(tokens.setup_required).toBe("MFA_ENROLLMENT_REQUIRED");
      const appeals = await fetch(`${API_URL}/appeals`, { headers: { Authorization: `Bearer ${tokens.access_token}` } });
      expect(appeals.status).toBe(403);
      expect(((await appeals.json()) as any).detail?.code).toBe("MFA_ENROLLMENT_REQUIRED");
      const status = await fetch(`${API_URL}/account/mfa`, { headers: { Authorization: `Bearer ${tokens.access_token}` } });
      expect(status.status).toBe(200);
      expect(((await status.json()) as any).required).toBe(true);
    });

    if (!alreadyEnrolled) await softStep("UI: sign-in leads to the MFA setup; the secret, code and recovery codes complete it", async () => {
      const result = await uiLogin(page, committee.email, committee.password, { setup: {
        onSecret: (secret) => updateUser("committee", { totpSecret: secret }),
        onRecoveryCodes: (codes) => updateUser("committee", { recoveryCodes: codes }),
      } });
      expect(result.setup?.steps).toEqual(["mfa"]);
      updateUser("committee", { totpSecret: result.setup!.totpSecret, recoveryCodes: result.setup!.recoveryCodes });
      const labels = await navLabels(page);
      expect.soft(labels).toEqual(expect.arrayContaining([EN.nav.appeals, EN.nav.monitoring]));
      apiAs(committee).forget();
    }, "UI-MFA-ENROLL-COMMITTEE");

    await softStep("sign-in with a wrong code is refused with a readable message; the right code works", async () => {
      const user = loadWorld().users.committee;
      if (alreadyEnrolled) await page.goto("/");
      else await uiLogout(page);
      const form = page.locator("form").filter({ has: page.locator('input[name="password"]') });
      await fillOrganization(form, "university");
      await form.locator('input[name="email"]').fill(user.email);
      await form.locator('input[name="password"]').fill(user.password);
      await throttleLogin(user.email, "ui");
      await Promise.all([page.waitForResponse((r) => r.url().endsWith("/auth/login")), form.locator('button[type="submit"]').click()]);
      await expect(page.getByRole("heading", { name: "Confirm sign-in" })).toBeVisible();
      await page.getByLabel("Code from the app", { exact: true }).fill("000000");
      const [wrong] = await Promise.all([
        page.waitForResponse((r) => r.url().endsWith("/auth/mfa/verify")),
        page.getByRole("button", { name: "Confirm", exact: true }).click(),
      ]);
      expect(wrong.status()).toBe(401);
      await expect(page.getByText("The code did not match. Check the time on your phone and enter a new code.")).toBeVisible();
      const { code } = await nextTotp(user.totpSecret!, "committee");
      await page.getByLabel("Code from the app", { exact: true }).fill(code);
      const [right] = await Promise.all([
        page.waitForResponse((r) => r.url().endsWith("/auth/mfa/verify")),
        page.getByRole("button", { name: "Confirm", exact: true }).click(),
      ]);
      expect(right.status()).toBe(200);
      await expect(page.locator(".app-shell")).toBeVisible();
    }, "UI-MFA-WRONG-CODE");

    await softStep("sign-in with a recovery code (UI); the code cannot be used twice", async () => {
      const user = loadWorld().users.committee;
      const recovery = user.recoveryCodes![0];
      await uiLogout(page);
      const result = await uiLogin(page, user.email, user.password, { recoveryCode: recovery });
      expect(result.mfa).toBe(true);
      updateUser("committee", { recoveryCodes: user.recoveryCodes!.slice(1) });
      const again = await ApiClient.rawLogin(user.email, user.password);
      const challenge = await again.json();
      expect(challenge.mfa_required).toBe(true);
      const reuse = await fetch(`${API_URL}/auth/mfa/verify`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mfa_token: challenge.mfa_token, code: recovery }),
      });
      expect(reuse.status, "a used recovery code is refused").toBe(401);
    }, "UI-MFA-RECOVERY-LOGIN");
  });

  test("account page: password change, optional MFA on/off, new recovery codes", async ({ page }) => {
    const user = await ensureUser("student3");
    await uiLogin(page, user.email, user.password);
    await goTo(page, EN.nav.account);
    const passwordSection = page.locator("section").filter({ has: page.getByRole("heading", { name: "Change password" }) });
    const mfaSection = page.locator("section").filter({ has: page.getByRole("heading", { name: "Two-factor authentication" }) });

    await softStep("profile shows the account data", async () => {
      await expect(page.locator("main")).toContainText(user.email);
      await expect(page.locator("main")).toContainText(user.full_name);
    });

    await softStep("password change: wrong current password is refused; success ends other sessions", async () => {
      const newPassword = user.password === SECOND_PASSWORD ? USER_PASSWORD : SECOND_PASSWORD;
      const api = apiAs(user);
      api.forget();
      const otherSessionToken = await api.token();
      await passwordSection.getByLabel("Current password", { exact: true }).fill("Not-the-password-1!");
      await passwordSection.getByLabel("New password", { exact: true }).fill(newPassword);
      await passwordSection.getByLabel("Repeat the new password", { exact: true }).fill(newPassword);
      const [wrong] = await Promise.all([
        page.waitForResponse((r) => r.url().endsWith("/account/password")),
        passwordSection.getByRole("button", { name: "Change password" }).click(),
      ]);
      // 401 in the tested build (see ACCOUNT-WRONG-PASSWORD-LOGOUT); the source now answers 422.
      expect([401, 422]).toContain(wrong.status());
      expect((await wrong.json()).detail?.code).toBe("CURRENT_PASSWORD_INVALID");
      const loggedOut = await page
        .getByText("Your session has ended. Please sign in again.")
        .waitFor({ state: "visible", timeout: 5_000 })
        .then(() => true, () => false);
      if (loggedOut) {
        const screenshot = test.info().outputPath("bug-ACCOUNT-WRONG-PASSWORD-LOGOUT.png");
        await page.screenshot({ path: screenshot }).catch(() => undefined);
        record("BUG", "ACCOUNT-WRONG-PASSWORD-LOGOUT", "A wrong current password on the Account page signs the user out", {
          screenshot,
          repro: "Account → Change password → wrong current password → Change password",
          response: "POST /api/v1/account/password → 401 CURRENT_PASSWORD_INVALID",
          observed: "the SPA treats the 401 as an expired token: refresh → retries the password change → 401 again → clearAccess(): login form with 'Your session has ended'",
          rootCause: "apps/web/src/api.ts apiFetch (401 on a non-/auth endpoint → refresh + retry → clearAccess on the second 401); apps/api/app/account_api.py invalid_password() uses 401 for a validation error",
        });
        await uiLogin(page, user.email, user.password, { navigate: false });
        await goTo(page, EN.nav.account);
      }
      expect.soft(loggedOut, "a wrong current password must not sign the user out").toBe(false);
      if (!loggedOut) await expect.soft(passwordSection.getByText("The current password is wrong.")).toBeVisible();
      await passwordSection.getByLabel("Current password", { exact: true }).fill(user.password);
      await passwordSection.getByLabel("New password", { exact: true }).fill(newPassword);
      await passwordSection.getByLabel("Repeat the new password", { exact: true }).fill(newPassword);
      const [ok] = await Promise.all([
        page.waitForResponse((r) => r.url().endsWith("/account/password")),
        passwordSection.getByRole("button", { name: "Change password" }).click(),
      ]);
      expect(ok.status(), await bodyText(ok)).toBe(200);
      await expect(page.getByText("Password changed. Sessions on other devices have been ended.")).toBeVisible();
      updateUser("student3", { password: newPassword });
      // The API client's session (another "device") is revoked: its access token no longer works.
      const stale = await fetch(`${API_URL}/auth/me`, { headers: { Authorization: `Bearer ${otherSessionToken}` } });
      expect(stale.status, "access token of the other session is revoked (token_version)").toBe(401);
      api.forget();
      await page.reload();
      await expect(page.locator(".app-shell"), "this tab keeps its session after the change").toBeVisible();
    }, "UI-ACCOUNT-PASSWORD");

    await softStep("optional MFA: enable from the account page", async () => {
      await goTo(page, EN.nav.account);
      await expect(mfaSection).toContainText("Recommended to protect your account.");
      await expect(mfaSection).toContainText("Off");
      const enrolled = await enrollMfaUi(page, mfaSection, {
        onSecret: (secret) => updateUser("student3", { totpSecret: secret }),
      });
      updateUser("student3", { totpSecret: enrolled.totpSecret, recoveryCodes: enrolled.recoveryCodes });
      await expect(mfaSection).toContainText("On", { timeout: 10_000 });
      const me = await apiAs(loadWorld().users.student3).must("GET", "/auth/me");
      expect(me.mfa_enabled).toBe(true);
    }, "UI-ACCOUNT-MFA-ENABLE");

    await softStep("new recovery codes: the old ones stop working", async () => {
      const current = loadWorld().users.student3;
      await mfaSection.getByRole("button", { name: "Issue new recovery codes" }).click();
      const { code } = await nextTotp(current.totpSecret!, "regenerate");
      await mfaSection.getByLabel("Code from the app", { exact: true }).fill(code);
      const [response] = await Promise.all([
        page.waitForResponse((r) => r.url().endsWith("/account/mfa/recovery-codes")),
        mfaSection.getByRole("button", { name: "Issue codes" }).click(),
      ]);
      expect(response.status(), await bodyText(response)).toBe(200);
      const list = page.getByRole("list", { name: "List of recovery codes" });
      await expect(list.locator("code")).toHaveCount(10);
      const fresh = (await list.locator("code").allInnerTexts()).map((text) => text.trim());
      expect(fresh).not.toContain(current.recoveryCodes![0]);
      updateUser("student3", { recoveryCodes: fresh });
      await page.getByRole("checkbox", { name: "I have saved the recovery codes" }).check();
      await page.getByRole("button", { name: "Continue", exact: true }).click();
      const login = await ApiClient.rawLogin(current.email, current.password);
      const challenge = await login.json();
      const old = await fetch(`${API_URL}/auth/mfa/verify`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mfa_token: challenge.mfa_token, code: current.recoveryCodes![0] }),
      });
      expect(old.status, "old recovery code refused").toBe(401);
    }, "UI-ACCOUNT-MFA-RECOVERY-CODES");

    await softStep("turn MFA off with the password and a code", async () => {
      const current = loadWorld().users.student3;
      await mfaSection.getByRole("button", { name: "Turn off two-factor authentication" }).click();
      // A wrong password first: an error in the form, the user stays signed in.
      await mfaSection.getByLabel("Password", { exact: true }).fill("Not-the-password-1!");
      await mfaSection.getByLabel("Code from the app or a recovery code", { exact: true }).fill("000000");
      const [wrongDisable] = await Promise.all([
        page.waitForResponse((r) => r.url().endsWith("/account/mfa/disable")),
        mfaSection.getByRole("button", { name: "Turn off", exact: true }).click(),
      ]);
      expect([401, 422]).toContain(wrongDisable.status());
      const signedOut = await page.getByText("Your session has ended. Please sign in again.").waitFor({ state: "visible", timeout: 4_000 }).then(() => true, () => false);
      if (signedOut) {
        record("BUG", "MFA-DISABLE-WRONG-PASSWORD-LOGOUT", "A wrong password in “Turn off two-factor authentication” signs the user out", { response: `${wrongDisable.status()} ${await bodyText(wrongDisable)}` });
        await uiLogin(page, current.email, current.password, { navigate: false, totpSecret: current.totpSecret });
        await goTo(page, EN.nav.account);
        await mfaSection.getByRole("button", { name: "Turn off two-factor authentication" }).click();
      }
      expect.soft(signedOut, "a wrong password must not sign the user out").toBe(false);
      await expect.soft(mfaSection.getByText("The current password is wrong.")).toBeVisible();
      await mfaSection.getByLabel("Password", { exact: true }).fill(current.password);
      const { code } = await nextTotp(current.totpSecret!, "disable");
      await mfaSection.getByLabel("Code from the app or a recovery code", { exact: true }).fill(code);
      const [response] = await Promise.all([
        page.waitForResponse((r) => r.url().endsWith("/account/mfa/disable")),
        mfaSection.getByRole("button", { name: "Turn off", exact: true }).click(),
      ]);
      expect(response.status(), await response.text().catch(() => "")).toBe(204);
      await expect(page.getByText("Two-factor authentication is turned off.")).toBeVisible();
      await expect(mfaSection).toContainText("Off");
      updateUser("student3", { totpSecret: null, recoveryCodes: [] });
      await sleep(500);
      const login = await ApiClient.rawLogin(current.email, current.password);
      expect((await login.json()).mfa_required, "no second factor after turning it off").toBeUndefined();
    }, "UI-ACCOUNT-MFA-DISABLE");
  });
});
