import fs from "node:fs";

import type { Page } from "@playwright/test";

import { expect, test } from "../fixtures";
import { ApiClient, adminCredentials, sleep } from "../helpers/api";
import { newAppContext } from "../helpers/browsers";
import { USER_PASSWORD } from "../helpers/env";
import { record } from "../helpers/findings";
import { ensureUser, findUserByEmail, rememberUser, temporaryPassword, updateUser, userSpec } from "../helpers/seed";
import { loadWorld, updateWorld } from "../helpers/state";
import { softStep } from "../helpers/steps";
import { EN, goTo, navLabels, uiLogin, bodyText } from "../helpers/ui";

async function adminLogin(page: Page): Promise<void> {
  const creds = adminCredentials();
  await uiLogin(page, creds.email, creds.password, { totpSecret: creds.totpSecret });
}

async function openTab(page: Page, name: "Users" | "Groups" | "CSV import"): Promise<void> {
  await page.getByRole("tab", { name, exact: true }).click();
  await expect(page.getByRole("tab", { name, exact: true })).toHaveAttribute("aria-selected", "true");
}

function userRow(page: Page, email: string) {
  return page.locator("table tbody tr").filter({ hasText: email });
}

/**
 * Account actions live in the row's "⋯" menu ("Actions: <name>"); the items keep their names. The
 * search field holds a whole e-mail here: losing focus scrolls its text, which once closed the menu.
 */
async function rowAction(page: Page, email: string, fullName: string, action: string): Promise<void> {
  const row = userRow(page, email);
  await row.getByRole("button", { name: `Actions: ${fullName}`, exact: true }).click();
  await row.getByRole("button", { name: `${action}: ${fullName}`, exact: true }).click();
}

async function searchUser(page: Page, email: string): Promise<void> {
  const [response] = await Promise.all([
    page.waitForResponse((r) => r.url().includes("/api/v1/admin/users?") && decodeURIComponent(r.url()).includes(email) && r.request().method() === "GET"),
    page.getByLabel("Search by name or email", { exact: true }).fill(email),
  ]);
  expect(response.status()).toBe(200);
  await expect(userRow(page, email)).toHaveCount(1);
}

/**
 * Creates a user through the "New user" form (opened by "Add user" in the page header; the form
 * stays open after a creation); returns the API response body.
 */
async function createUserUi(page: Page, key: string, groupName?: string): Promise<any> {
  const spec = userSpec(key);
  const form = page.locator("form").filter({ has: page.getByRole("button", { name: "Create", exact: true }) });
  if (!(await form.isVisible().catch(() => false))) {
    await page.getByRole("button", { name: "Add user", exact: true }).click();
    await expect(page.getByRole("heading", { name: "New user" })).toBeVisible();
  }
  await form.getByLabel("Full name", { exact: true }).fill(spec.full_name);
  await form.getByLabel("Email", { exact: true }).fill(spec.email);
  await form.getByLabel("Role", { exact: true }).selectOption(spec.role);
  if (groupName) await form.getByLabel("Group", { exact: true }).selectOption({ label: groupName });
  await form.getByLabel("Temporary password", { exact: true }).fill(temporaryPassword());
  await expect(form.getByRole("checkbox", { name: "Require a password change at first sign-in" }), "must-change is the default").toBeChecked();
  const [response] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith("/api/v1/admin/users") && r.request().method() === "POST"),
    form.getByRole("button", { name: "Create", exact: true }).click(),
  ]);
  expect(response.status(), `POST /admin/users: ${await bodyText(response)}`).toBe(201);
  const created = await response.json();
  rememberUser(key, created, "ui", { password: temporaryPassword(), mustChangePassword: true });
  await expect(page.getByText(`${spec.full_name}: account created`)).toBeVisible();
  const body = JSON.parse(response.request().postData() ?? "{}");
  expect.soft(body.must_change_password, "request carries must_change_password=true").toBe(true);
  return created;
}

test.describe("01 — administrator: users, groups, CSV import, audit", () => {
  test("create a group and users with temporary passwords in the UI; seed the other roles", async ({ page }) => {
    const world = loadWorld();
    const groupName = `E2E Group ${world.runId}`;
    await adminLogin(page);
    await goTo(page, EN.nav.users);

    await softStep("Groups tab: create the group of the run", async () => {
      await openTab(page, "Groups");
      await page.getByLabel("Group name", { exact: true }).fill(groupName);
      await page.getByLabel("Code (optional)", { exact: true }).fill(`E2E-${world.runId}`);
      const [response] = await Promise.all([
        page.waitForResponse((r) => r.url().endsWith("/api/v1/admin/groups") && r.request().method() === "POST"),
        page.getByRole("button", { name: "Create group" }).click(),
      ]);
      expect(response.status(), await bodyText(response)).toBe(201);
      const group = await response.json();
      updateWorld((w) => {
        w.groups.main = { id: group.id, name: groupName };
      });
      await expect(page.getByRole("button", { name: `Members of group ${groupName}` })).toBeVisible();
    }, "UI-GROUP-CREATE");

    await softStep("Users tab: create the teacher and the student (must change the password at first sign-in)", async () => {
      await openTab(page, "Users");
      await createUserUi(page, "teacher");
      await createUserUi(page, "student", loadWorld().groups.main?.name);
    }, "UI-USER-CREATE");

    await softStep("server state of the UI-created users", async () => {
      const admin = ApiClient.admin();
      const student = await findUserByEmail(admin, userSpec("student").email);
      expect(student.must_change_password).toBe(true);
      expect(student.roles.map((role: any) => role.code ?? role)).toContain("STUDENT");
      expect.soft(student.groups.map((group: any) => group.name), "student is in the group chosen in the form").toContain(groupName);
      const teacher = await findUserByEmail(admin, userSpec("teacher").email);
      expect(teacher.must_change_password).toBe(true);
    });

    await test.step("seed the other users through the API (must_change_password=false)", async () => {
      for (const key of ["teacher2", "proctor", "student2", "student3", "committee", "resetme"]) await ensureUser(key);
      for (const key of ["teacher", "student"]) await ensureUser(key);
    });

    await softStep("a user created with must_change_password gets 403 PASSWORD_CHANGE_REQUIRED outside /auth and /account", async () => {
      const student = loadWorld().users.student;
      if (!student.mustChangePassword) return;
      const login = await ApiClient.rawLogin(student.email, student.password);
      expect(login.status).toBe(200);
      const tokens = await login.json();
      expect(tokens.setup_required).toBe("PASSWORD_CHANGE_REQUIRED");
      expect(tokens.refresh_token, "refresh token never in the JSON body").toBeUndefined();
      const blocked = await fetch(`${new URL(login.url).origin}/api/v1/me/assignments`, { headers: { Authorization: `Bearer ${tokens.access_token}` } });
      expect(blocked.status).toBe(403);
      expect(((await blocked.json()) as any).detail?.code).toBe("PASSWORD_CHANGE_REQUIRED");
      const me = await fetch(`${new URL(login.url).origin}/api/v1/auth/me`, { headers: { Authorization: `Bearer ${tokens.access_token}` } });
      expect(me.status, "/auth/me stays available").toBe(200);
    });

    await softStep("Groups tab: members of the group; add student2 through the search", async () => {
      const student2 = loadWorld().users.student2;
      await openTab(page, "Groups");
      await page.getByRole("button", { name: `Members of group ${groupName}` }).click();
      const panel = page.locator("section.content-card").filter({ has: page.getByRole("heading", { name: `Members of “${groupName}”` }) });
      await expect(panel).toBeVisible();
      await expect.soft(panel.getByRole("button", { name: `Remove ${userSpec("student").full_name} from the group` })).toBeVisible();
      await panel.getByLabel("Find users to add (at least 2 characters)").fill(student2.email);
      const candidate = panel.getByRole("checkbox", { name: new RegExp(student2.full_name) });
      await candidate.check();
      const [response] = await Promise.all([
        page.waitForResponse((r) => /\/admin\/groups\/[^/]+\/members$/.test(r.url()) && r.request().method() === "POST"),
        panel.getByRole("button", { name: "Add selected (1)" }).click(),
      ]);
      expect(response.status(), await bodyText(response)).toBe(200);
      await expect(panel.getByRole("button", { name: `Remove ${student2.full_name} from the group` })).toBeVisible();
      const groups = await ApiClient.admin().must("GET", `/admin/groups?q=${encodeURIComponent(groupName)}`);
      expect(groups.items.find((item: any) => item.name === groupName)?.member_count).toBe(2);
    }, "UI-GROUP-MEMBERS");

    await softStep("Groups tab: create, rename and delete a temporary group", async () => {
      const temp = `E2E Temp ${world.runId}`;
      await page.getByLabel("Group name", { exact: true }).fill(temp);
      await page.getByLabel("Code (optional)", { exact: true }).fill("");
      await Promise.all([
        page.waitForResponse((r) => r.url().endsWith("/api/v1/admin/groups") && r.request().method() === "POST" && r.status() === 201),
        page.getByRole("button", { name: "Create group" }).click(),
      ]);
      await page.getByRole("button", { name: `Rename group ${temp}` }).click();
      await page.getByLabel(`New name of group “${temp}”`).fill(`${temp} renamed`);
      await Promise.all([
        page.waitForResponse((r) => /\/admin\/groups\/[^/]+$/.test(r.url()) && r.request().method() === "PATCH" && r.status() === 200),
        page.getByRole("button", { name: "Save", exact: true }).click(),
      ]);
      await page.getByRole("button", { name: `Delete group ${temp} renamed` }).click();
      const dialog = page.getByRole("dialog", { name: `Delete group “${temp} renamed”?` });
      await expect(dialog).toBeVisible();
      await Promise.all([
        page.waitForResponse((r) => /\/admin\/groups\/[^/]+$/.test(r.url()) && r.request().method() === "DELETE" && r.status() === 204),
        dialog.getByRole("button", { name: "Delete", exact: true }).click(),
      ]);
      await expect(page.getByRole("button", { name: `Members of group ${temp} renamed` })).toHaveCount(0);
    }, "UI-GROUP-RENAME-DELETE");
  });

  test("account actions: block/unblock, role change, password reset with the temporary-password dialog", async ({ page, browser }) => {
    const target = await ensureUser("resetme");
    await adminLogin(page);
    await goTo(page, EN.nav.users);
    await searchUser(page, target.email);
    const row = userRow(page, target.email);

    await softStep("block: confirmation dialog, status Disabled, sign-in refused", async () => {
      await rowAction(page, target.email, target.full_name, "Block");
      const dialog = page.getByRole("dialog", { name: `Block ${target.full_name}?` });
      await expect(dialog).toBeVisible();
      await expect.soft(dialog, "focus starts inside the dialog").toContainText(target.email);
      await Promise.all([
        page.waitForResponse((r) => r.url().endsWith(`/admin/users/${target.id}/disable`) && r.status() === 200),
        dialog.getByRole("button", { name: "Block", exact: true }).click(),
      ]);
      await expect(page.getByText(`The account of ${target.full_name} has been blocked.`)).toBeVisible();
      await expect(row).toContainText("Disabled");
      const login = await ApiClient.rawLogin(target.email, target.password);
      expect(login.status, "blocked user cannot sign in").toBe(401);
    }, "UI-USER-BLOCK");

    await softStep("unblock: sign-in works again", async () => {
      await rowAction(page, target.email, target.full_name, "Unblock");
      const dialog = page.getByRole("dialog", { name: `Unblock ${target.full_name}?` });
      await Promise.all([
        page.waitForResponse((r) => r.url().endsWith(`/admin/users/${target.id}/enable`) && r.status() === 200),
        dialog.getByRole("button", { name: "Unblock", exact: true }).click(),
      ]);
      await expect(row).toContainText("Active");
      const login = await ApiClient.rawLogin(target.email, target.password);
      expect(login.status).toBe(200);
    }, "UI-USER-UNBLOCK");

    await softStep("role change: add Proctor; the server stores both roles", async () => {
      await rowAction(page, target.email, target.full_name, "Change roles");
      const dialog = page.getByRole("dialog", { name: `Roles of ${target.full_name}` });
      await expect(dialog.getByRole("checkbox", { name: "Student" })).toBeChecked();
      await dialog.getByRole("checkbox", { name: "Proctor" }).check();
      await Promise.all([
        page.waitForResponse((r) => r.url().includes(`/admin/users/${target.id}`) && ["PUT", "PATCH"].includes(r.request().method()) && r.status() === 200),
        dialog.getByRole("button", { name: "Save roles" }).click(),
      ]);
      await expect(page.getByText(`Roles of ${target.full_name} have been changed.`)).toBeVisible();
      const user = await findUserByEmail(ApiClient.admin(), target.email);
      expect(user.roles.map((role: any) => role.code ?? role).sort()).toEqual(["PROCTOR", "STUDENT"]);
    }, "UI-USER-ROLES");

    let temporary = "";
    await softStep("password reset: the temporary password is shown once", async () => {
      await rowAction(page, target.email, target.full_name, "Reset password");
      const dialog = page.getByRole("dialog", { name: `Reset the password of ${target.full_name}?` });
      const [response] = await Promise.all([
        page.waitForResponse((r) => r.url().endsWith(`/admin/users/${target.id}/password-reset`)),
        dialog.getByRole("button", { name: "Reset password", exact: true }).click(),
      ]);
      expect(response.status()).toBe(200);
      const shown = page.getByRole("dialog", { name: "Temporary password" });
      await expect(shown).toBeVisible();
      temporary = (await shown.locator("code.temporary-password").innerText()).trim();
      expect(temporary).toBe((await response.json()).temporary_password);
      await shown.getByRole("button", { name: "Done" }).click();
      await expect(shown).toBeHidden();
      updateUser("resetme", { password: temporary, mustChangePassword: true });
      const old = await ApiClient.rawLogin(target.email, USER_PASSWORD);
      expect(old.status, "the previous password is revoked").toBe(401);
    }, "UI-USER-PASSWORD-RESET");

    await softStep("the user signs in with the temporary password and must set a new one (UI)", async () => {
      expect(temporary).not.toBe("");
      const context = await newAppContext(browser);
      try {
        const other = await context.newPage();
        const result = await uiLogin(other, target.email, temporary, { setup: { newPassword: USER_PASSWORD } });
        // A student account without a reference photo also takes it right after the password.
        expect(result.setup?.steps.filter((step) => step !== "face")).toEqual(["password"]);
        updateUser("resetme", { password: USER_PASSWORD, mustChangePassword: false });
        const labels = await navLabels(other);
        expect.soft(labels, "student + proctor navigation").toEqual(expect.arrayContaining([EN.nav.exam, EN.nav.monitoring]));
      } finally {
        await context.close();
      }
    }, "UI-FIRST-LOGIN-AFTER-RESET");
  });

  test("CSV import: dry run shows the plan and errors, import creates users with temporary passwords", async ({ page }) => {
    const world = loadWorld();
    const csvGroup = `E2E CSV ${world.runId}`;
    const emails = [`e2e.csv1.${world.runId}@example.edu`, `e2e.csv2.${world.runId}@example.edu`];
    const csv = [
      "email;full_name;role;group",
      `${emails[0]};E2E Csv One ${world.runId};STUDENT;${csvGroup}`,
      `${emails[1]};E2E Csv Two ${world.runId};;${csvGroup}`,
      `not-an-email;Broken Row;STUDENT;${csvGroup}`,
      `${loadWorld().users.student2?.email ?? userSpec("student2").email};Existing;STUDENT;${csvGroup}`,
    ].join("\n");
    await adminLogin(page);
    await goTo(page, EN.nav.users);
    await openTab(page, "CSV import");
    await page.getByLabel("Excel (.xlsx) or CSV file", { exact: true }).setInputFiles({ name: "users.csv", mimeType: "text/csv", buffer: Buffer.from(`﻿${csv}`, "utf8") });

    await softStep("dry run: plan and per-line errors; nothing is created", async () => {
      const [response] = await Promise.all([
        page.waitForResponse((r) => r.url().includes("/admin/users/import") && r.url().includes("dry_run=true")),
        page.getByRole("button", { name: "Check file" }).click(),
      ]);
      expect(response.status(), await bodyText(response)).toBe(200);
      const summary = page.locator(".import-summary");
      await expect(summary.getByRole("heading", { name: "Check result" })).toBeVisible();
      const values = Object.fromEntries(
        await summary.locator("dl dt").evaluateAll((dts) => dts.map((dt) => [dt.textContent?.trim() ?? "", dt.nextElementSibling?.textContent?.trim() ?? ""])),
      );
      expect.soft(values["Will be created"]).toBe("2");
      expect.soft(values["Already exist"]).toBe("1");
      expect.soft(values["New groups"]).toBe("1");
      expect.soft(values["Lines with errors"]).toBe("1");
      await expect.soft(summary.locator("table")).toContainText("Invalid email address.");
      expect(await findUserByEmail(ApiClient.admin(), emails[0]), "dry run creates nothing").toBeNull();
    }, "UI-CSV-DRY-RUN");

    await softStep("import: users created, credentials downloadable once", async () => {
      const [response] = await Promise.all([
        page.waitForResponse((r) => r.url().includes("/admin/users/import") && r.url().includes("dry_run=false")),
        page.getByRole("button", { name: "Import", exact: true }).click(),
      ]);
      expect(response.status(), await bodyText(response)).toBe(200);
      const result = await response.json();
      expect(result.created).toBe(2);
      await expect(page.locator(".import-summary").getByRole("heading", { name: "Import completed" })).toBeVisible();
      await expect(page.getByText(/^One-time passwords: 2\./)).toBeVisible();
      const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Download credentials (Excel)" }).click()]);
      expect(download.suggestedFilename()).toBe("credentials.xlsx");
      // The workbook is a zip without compression: the cells are readable as text.
      const text = fs.readFileSync((await download.path())!, "utf8");
      for (const email of emails) expect(text).toContain(email);
      const credential = result.credentials.find((item: any) => item.email === emails[0]);
      expect(text).toContain(credential.temporary_password);
      const login = await ApiClient.rawLogin(emails[0], credential.temporary_password);
      expect(login.status).toBe(200);
      expect((await login.json()).setup_required, "imported users must change the password").toBe("PASSWORD_CHANGE_REQUIRED");
      const imported = await findUserByEmail(ApiClient.admin(), emails[1]);
      expect.soft(imported.roles.map((role: any) => role.code ?? role), "role defaults to STUDENT").toEqual(["STUDENT"]);
      expect.soft(imported.groups.map((group: any) => group.name)).toContain(csvGroup);
    }, "UI-CSV-IMPORT");
  });

  test("audit log: filters by action family, object type and actor", async ({ page }) => {
    const admin = adminCredentials();
    await adminLogin(page);
    await goTo(page, EN.nav.audit);
    const rows = page.locator("main table tbody tr");
    // The filters are used once the page has shown its first entries, as a person would.
    await expect(rows.first()).toBeVisible();

    await softStep("action family “Users”: user.created entries of this run", async () => {
      // The action filter offers action families ("Users" → prefix user.) and, in newer builds,
      // per-action options grouped by section: pick the family when present, else user.created.
      const actionSelect = page.getByLabel("Action", { exact: true });
      const values = await actionSelect.locator("option").evaluateAll((options) => options.map((option) => (option as HTMLOptionElement).value));
      const choice = values.includes("user.") ? "user." : values.includes("user.created") ? "user.created" : values.find((value) => value.startsWith("user")) ?? "user.";
      await Promise.all([
        page.waitForResponse((r) => r.url().includes("/admin/audit-logs") && decodeURIComponent(r.url()).includes(`action=${choice}`)),
        actionSelect.selectOption(choice),
      ]);
      await expect(rows.filter({ hasText: "user.created" }).first()).toBeVisible();
      const codes = await rows.locator("code").allInnerTexts();
      expect(codes.length).toBeGreaterThan(0);
      expect(codes.every((code) => code.startsWith("user.")), `only user.* actions: ${codes.join(", ")}`).toBe(true);
      await expect.soft(rows.filter({ hasText: "User created" }).first()).toBeVisible();
    }, "UI-AUDIT-FILTER-ACTION");

    await softStep("object type “Group” + actor filter", async () => {
      await page.getByLabel("Action", { exact: true }).selectOption("");
      await Promise.all([
        page.waitForResponse((r) => r.url().includes("/admin/audit-logs") && r.url().includes("object_type=group")),
        page.getByLabel("Object", { exact: true }).selectOption({ label: "Group" }),
      ]);
      await expect(rows.filter({ hasText: "group.created" }).first()).toBeVisible();
      await Promise.all([
        page.waitForResponse((r) => r.url().includes("/admin/audit-logs") && r.url().includes("actor=")),
        page.getByLabel("Actor (name or email)", { exact: true }).fill(admin.email),
      ]);
      await sleep(500);
      const actors = await rows.locator("td:nth-child(4)").allInnerTexts();
      expect(actors.length).toBeGreaterThan(0);
      expect(actors.every((text) => text.includes(admin.email)), "every row by the administrator").toBe(true);
    }, "UI-AUDIT-FILTER-OBJECT-ACTOR");

    await softStep("security events of the setup are audited (password change, MFA, CSV import)", async () => {
      const api = ApiClient.admin();
      for (const action of ["account.password_changed", "account.mfa_enabled", "users.imported", "user.password_reset", "user.disabled"]) {
        const result = await api.get<any[]>(`/admin/audit-logs?action=${action}&limit=5`);
        expect.soft(result.status).toBe(200);
        if ((result.json ?? []).length === 0) record("BUG", `AUDIT-MISSING-${action}`, `no audit entry for ${action}`);
        expect.soft((result.json ?? []).length, `audit has ${action}`).toBeGreaterThan(0);
      }
    });
  });
});
