import type { Browser, BrowserContext, BrowserType, TestInfo } from "@playwright/test";

import { CONTEXT_OPTIONS, fakeMediaArgs } from "./env";
import { CSP_LISTENER_SCRIPT } from "./monitor";

async function prepare(context: BrowserContext, language: string): Promise<BrowserContext> {
  await context.addInitScript(CSP_LISTENER_SCRIPT);
  await context.addInitScript((value: string) => {
    try {
      if (!localStorage.getItem("proctoring.language")) localStorage.setItem("proctoring.language", value);
    } catch {
      /* storage unavailable */
    }
  }, language);
  return context;
}

/**
 * Launches a separate Chromium whose fake camera plays `videoFile` (the default project browser
 * plays face.y4m). Same TLS/locale/permission options as the config.
 */
export async function launchWithCamera(
  browserType: BrowserType,
  videoFile: string,
  testInfo: TestInfo,
  language = "en",
): Promise<{ browser: Browser; context: BrowserContext; close: () => Promise<void> }> {
  const browser = await browserType.launch({ args: fakeMediaArgs(videoFile) });
  const context = await prepare(await browser.newContext({ ...CONTEXT_OPTIONS }), language);
  void testInfo;
  const close = async () => {
    await context.close().catch(() => undefined);
    await browser.close().catch(() => undefined);
  };
  return { browser, context, close };
}

/** A second context of the default browser with the same init scripts as the fixture context. */
export async function newAppContext(browser: Browser, language = "en"): Promise<BrowserContext> {
  return prepare(await browser.newContext({ ...CONTEXT_OPTIONS }), language);
}
