import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { expect, test } from "../fixtures";

import { ApiClient, adminCredentials, loadAdminState, saveAdminState, type AdminState } from "../helpers/api";
import { launchWithCamera } from "../helpers/browsers";
import {
  ADMIN_EMAIL,
  API_URL,
  BASE_URL,
  CLIP_WEBM,
  FACE_Y4M,
  HTTP_URL,
  IGNORE_HTTPS_ERRORS,
  IMAGES_DIR,
  MEDIA_DIR,
  PHONE_Y4M,
  STATE_DIR,
  bootstrapAdminPassword,
} from "../helpers/env";
import { record } from "../helpers/findings";
import { loadWorld, newWorld } from "../helpers/state";
import { EN, navLabels, uiLogin } from "../helpers/ui";
import { imageToY4m, previewY4m } from "../helpers/y4m";

/** Strong random password for the administrator (never printed). */
function generatedPassword(): string {
  return `Adm-${crypto.randomBytes(9).toString("base64url")}-9k!`;
}

test.describe("setup", () => {
  test("stack is reachable over TLS; a new run starts", async () => {
    let health: Response;
    try {
      health = await fetch(`${API_URL}/health`);
    } catch (error) {
      throw new Error(`${API_URL}/health unreachable (${String((error as Error).cause ?? error)}); is NODE_EXTRA_CA_CERTS set to the dev CA?`);
    }
    expect(health.status).toBe(200);
    const ready = await fetch(`${API_URL}/ready`);
    expect(ready.status, await ready.clone().text()).toBe(200);
    expect(((await ready.json()) as { status: string }).status).toBe("ready");
    // A new run gets its own users/exams unless E2E_REUSE_WORLD=1 (partial re-runs of later specs).
    const world = process.env.E2E_REUSE_WORLD === "1" ? loadWorld() : newWorld();
    console.log(`E2E run id: ${world.runId}`);
  });

  test("fake camera clips (Y4M) and a WebM evidence clip are generated", async ({ page }, testInfo) => {
    const clips: Array<[string, string]> = [
      [path.join(IMAGES_DIR, "face.jpg"), FACE_Y4M],
      [path.join(IMAGES_DIR, "phone1.jpg"), PHONE_Y4M],
      [path.join(IMAGES_DIR, "phone2.jpg"), path.join(MEDIA_DIR, "phone2.y4m")],
      [path.join(IMAGES_DIR, "empty.png"), path.join(MEDIA_DIR, "empty.y4m")],
    ];
    fs.mkdirSync(MEDIA_DIR, { recursive: true });
    for (const [image, clip] of clips) {
      const fresh = fs.existsSync(clip) && fs.statSync(clip).mtimeMs > fs.statSync(image).mtimeMs;
      if (!fresh) await imageToY4m(page, image, clip, { frames: 30, fps: 15 });
      expect(fs.statSync(clip).size).toBeGreaterThan(640 * 480 * 1.5 * 10);
      expect(fs.readFileSync(clip).subarray(0, 44).toString("ascii")).toContain("YUV4MPEG2 W640 H480 F15:1 Ip A1:1 C420jpeg");
      await testInfo.attach(`${path.basename(clip)}-first-frame.png`, { body: await previewY4m(page, clip), contentType: "image/png" });
    }
    if (!fs.existsSync(CLIP_WEBM) || fs.statSync(CLIP_WEBM).size < 1000) {
      await page.setContent("<!doctype html><title>webm</title><body></body>");
      const base64 = await page.evaluate(async () => {
        const canvas = document.createElement("canvas");
        canvas.width = 320;
        canvas.height = 240;
        const context = canvas.getContext("2d")!;
        const stream = canvas.captureStream(15);
        const recorder = new MediaRecorder(stream, { mimeType: "video/webm;codecs=vp8" });
        const chunks: Blob[] = [];
        recorder.ondataavailable = (event) => chunks.push(event.data);
        let frame = 0;
        const timer = setInterval(() => {
          context.fillStyle = `hsl(${(frame * 12) % 360}, 60%, 45%)`;
          context.fillRect(0, 0, 320, 240);
          context.fillStyle = "#fff";
          context.font = "28px sans-serif";
          context.fillText(`E2E evidence ${frame}`, 20, 125);
          frame += 1;
        }, 66);
        recorder.start(500);
        await new Promise((resolve) => setTimeout(resolve, 2_500));
        const stopped = new Promise((resolve) => (recorder.onstop = resolve));
        recorder.stop();
        await stopped;
        clearInterval(timer);
        const bytes = new Uint8Array(await new Blob(chunks, { type: "video/webm" }).arrayBuffer());
        let binary = "";
        bytes.forEach((byte) => (binary += String.fromCharCode(byte)));
        return btoa(binary);
      });
      fs.writeFileSync(CLIP_WEBM, Buffer.from(base64, "base64"));
    }
    const head = fs.readFileSync(CLIP_WEBM).subarray(0, 4);
    expect(head.equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3])), "clip.webm starts with the EBML magic").toBe(true);
  });

  test("TLS gateway: trusted certificate, HTTP → HTTPS, HSTS, secure context with camera", async ({ playwright }, testInfo) => {
    await test.step("plain HTTP redirects to HTTPS", async () => {
      if (!HTTP_URL) return;
      const response = await fetch(`${HTTP_URL}/`, { redirect: "manual" });
      expect(response.status).toBe(301);
      expect(response.headers.get("location") ?? "").toMatch(/^https:\/\//);
    });
    const { context, close } = await launchWithCamera(playwright.chromium, FACE_Y4M, testInfo);
    try {
      const page = await context.newPage();
      const response = await page.goto("/");
      expect(response?.status()).toBe(200);
      const details = await response!.securityDetails();
      const headers = response!.headers();
      record("INFO", "TLS-MODE", IGNORE_HTTPS_ERRORS ? "browser: ignoreHTTPSErrors (E2E_IGNORE_HTTPS_ERRORS=1)" : "browser: dev CA trusted through the NSS db ($HOME/.pki/nssdb)", {
        protocol: details?.protocol,
        issuer: details?.issuer,
        subject: details?.subjectName,
      });
      expect.soft(details?.protocol).toMatch(/TLS 1\.[23]/);
      expect.soft(details?.subjectName).toBe(new URL(BASE_URL).hostname);
      expect.soft(headers["strict-transport-security"] ?? "", "HSTS").toMatch(/max-age=\d+/);
      expect.soft(headers["content-security-policy"] ?? "", "CSP").toContain("default-src");
      expect(await page.evaluate(() => window.isSecureContext), "window.isSecureContext").toBe(true);
      const media = await page.evaluate(async () => {
        const stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
        const tracks = stream.getTracks().map((track) => `${track.kind}:${track.readyState}`);
        stream.getTracks().forEach((track) => track.stop());
        return tracks.sort();
      });
      expect(media, "getUserMedia returns live camera + microphone tracks").toEqual(["audio:live", "video:live"]);
      const cookieFlags = await page.evaluate(() => document.cookie);
      expect.soft(cookieFlags, "no cookies before sign-in").toBe("");
    } finally {
      await close();
    }
  });

  test("bootstrap administrator: first sign-in changes the password and enrolls MFA in the UI", async ({ page }) => {
    test.setTimeout(6 * 60_000);
    let state: AdminState | null = loadAdminState();
    if (state?.password && state.totpSecret) {
      // A recreated stack (new database) invalidates the stored credentials while the bootstrap
      // password works again: keep the old file aside and run the first-login flow once more.
      const stored = await ApiClient.rawLogin(ADMIN_EMAIL, state.password);
      if (stored.status === 401) {
        const bootstrap = await ApiClient.rawLogin(ADMIN_EMAIL, bootstrapAdminPassword());
        if (bootstrap.status === 200) {
          fs.renameSync(path.join(STATE_DIR, "admin.json"), path.join(STATE_DIR, `admin.stale-${Date.now()}.json`));
          record("INFO", "ADMIN-STATE-STALE", "stored administrator credentials rejected, bootstrap password accepted: new stack, first-login flow runs again");
          state = null;
        }
      }
    }
    if (state?.password && state.totpSecret) {
      await test.step("administrator already set up by an earlier run: sign in with password + TOTP", async () => {
        const result = await uiLogin(page, ADMIN_EMAIL, state!.password, { totpSecret: state!.totpSecret });
        expect(result.mfa, "administrator sign-in asks for the second factor").toBe(true);
        record("INFO", "ADMIN-SETUP-REUSED", "administrator credentials from .state/admin.json (first-login flow ran in an earlier run)");
      });
    } else {
      const bootstrap = bootstrapAdminPassword();
      let current = bootstrap;
      if (state?.pendingPassword) {
        // A previous run died after submitting the new password: find out which one is valid.
        const probe = await ApiClient.rawLogin(ADMIN_EMAIL, state.pendingPassword);
        if (probe.status === 200) current = state.pendingPassword;
      }
      const newPassword = current === bootstrap ? (state?.pendingPassword ?? generatedPassword()) : undefined;
      state = { email: ADMIN_EMAIL, password: current, pendingPassword: newPassword, pendingTotpSecret: state?.pendingTotpSecret, recoveryCodes: state?.recoveryCodes };
      saveAdminState(state);
      const result = await uiLogin(page, ADMIN_EMAIL, current, {
        totpSecret: state.pendingTotpSecret,
        setup: {
          newPassword,
          onPassword: (password) => saveAdminState({ ...state!, pendingPassword: password }),
          onSecret: (secret) => {
            state = { ...state!, pendingTotpSecret: secret };
            saveAdminState(state);
          },
          onRecoveryCodes: (codes) => {
            state = { ...state!, recoveryCodes: codes };
            saveAdminState(state);
          },
        },
      });
      await test.step("forced setup: temporary password → MFA enrollment → recovery codes", async () => {
        if (current === bootstrap) {
          expect(result.mfa, "bootstrap sign-in has no MFA challenge yet").toBe(false);
          expect(result.setup?.steps).toEqual(["password", "mfa"]);
        } else {
          record("INFO", "ADMIN-SETUP-RESUMED", "administrator setup resumed after an interrupted run", { steps: result.setup?.steps ?? [] });
        }
        state = {
          email: ADMIN_EMAIL,
          password: result.setup?.password ?? current,
          totpSecret: result.setup?.totpSecret ?? state!.pendingTotpSecret,
          recoveryCodes: result.setup?.recoveryCodes ?? state!.recoveryCodes,
          changedAt: new Date().toISOString(),
        };
        expect(state.totpSecret, "TOTP secret known").toBeTruthy();
        saveAdminState(state);
      });
    }
    await test.step("administrator navigation is available after setup", async () => {
      const labels = await navLabels(page);
      for (const label of [EN.nav.users, EN.nav.audit, EN.nav.policies, EN.nav.account]) expect.soft(labels).toContain(label);
    });
    await test.step("API: MFA sign-in of the administrator; account state", async () => {
      const admin = ApiClient.admin();
      admin.forget();
      const me = await admin.must("GET", "/auth/me");
      expect(me.roles.map((role: { code: string }) => role.code)).toContain("ADMINISTRATOR");
      expect.soft(me.mfa_enabled).toBe(true);
      expect.soft(me.mfa_required).toBe(true);
      expect.soft(me.must_change_password).toBe(false);
    });
    await test.step("the bootstrap password no longer works", async () => {
      const old = await ApiClient.rawLogin(ADMIN_EMAIL, bootstrapAdminPassword());
      if (adminCredentials().password !== bootstrapAdminPassword()) expect(old.status).toBe(401);
    });
  });
});
