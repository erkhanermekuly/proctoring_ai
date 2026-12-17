import fs from "node:fs";
import path from "node:path";

/**
 * Runtime configuration of the E2E suite. Everything can be overridden with env variables so the
 * same specs run against any stack. Default: the TLS gateway of compose project `proctoring-e2e`
 * (https://localhost:19443, dev CA trusted through tests/e2e/.nssdb — see README).
 */
export const E2E_DIR = path.resolve(__dirname, "..");
export const BASE_URL = (process.env.E2E_BASE_URL ?? "https://localhost:19443").replace(/\/$/, "");
export const API_URL = `${BASE_URL}/api/v1`;
/** Plain-HTTP entry of the gateway (expected to redirect to HTTPS); empty = not checked. */
export const HTTP_URL = (process.env.E2E_HTTP_URL ?? "http://127.0.0.1:19080").replace(/\/$/, "");
export const ORG_SLUG = process.env.E2E_ORG ?? "university";
export const ADMIN_EMAIL = process.env.E2E_ADMIN_EMAIL ?? "admin@example.edu";
/** Password every user seeded by the suite ends up with (policy: 12+ chars, not common). */
export const USER_PASSWORD = process.env.E2E_USER_PASSWORD ?? "E2e-Strong-Passw0rd!";
/**
 * Browser TLS: by default the dev CA must be trusted by Chromium (NSS db mounted at
 * $HOME/.pki/nssdb). E2E_IGNORE_HTTPS_ERRORS=1 switches to Playwright's ignoreHTTPSErrors.
 */
export const IGNORE_HTTPS_ERRORS = process.env.E2E_IGNORE_HTTPS_ERRORS === "1";

export const STATE_DIR = path.join(E2E_DIR, ".state");
export const MEDIA_DIR = path.join(E2E_DIR, "media");
export const ARTIFACTS_DIR = path.join(E2E_DIR, "artifacts");
export const IMAGES_DIR = path.join(E2E_DIR, "fixtures-data");

export const FACE_Y4M = path.join(MEDIA_DIR, "face.y4m");
export const PHONE_Y4M = path.join(MEDIA_DIR, "phone1.y4m");
/** A real WebM clip recorded by Chromium in 00-setup (API fallbacks upload it as evidence). */
export const CLIP_WEBM = path.join(MEDIA_DIR, "clip.webm");

/**
 * Initial password of the bootstrap administrator. Read from E2E_ADMIN_PASSWORD_FILE (never
 * printed); E2E_ADMIN_PASSWORD is accepted for stacks without a password file.
 */
export function bootstrapAdminPassword(): string {
  const file = process.env.E2E_ADMIN_PASSWORD_FILE;
  if (file) {
    if (!fs.existsSync(file)) throw new Error(`E2E_ADMIN_PASSWORD_FILE does not exist: ${file}`);
    return fs.readFileSync(file, "utf8").replace(/\r?\n$/, "").trim();
  }
  if (process.env.E2E_ADMIN_PASSWORD) return process.env.E2E_ADMIN_PASSWORD;
  throw new Error("set E2E_ADMIN_PASSWORD_FILE (or E2E_ADMIN_PASSWORD) for the bootstrap administrator");
}

/** Chromium flags for a fake camera/microphone fed from a Y4M file. */
export function fakeMediaArgs(videoFile: string): string[] {
  return [
    "--use-fake-ui-for-media-stream",
    "--use-fake-device-for-media-stream",
    `--use-file-for-fake-video-capture=${videoFile}`,
    "--autoplay-policy=no-user-gesture-required",
  ];
}

/** Context options shared by the config and by browsers launched inside specs. */
export const CONTEXT_OPTIONS = {
  baseURL: BASE_URL,
  ignoreHTTPSErrors: IGNORE_HTTPS_ERRORS,
  viewport: { width: 1440, height: 960 },
  permissions: ["camera", "microphone"],
  locale: "en-GB",
  timezoneId: "Asia/Almaty",
};
