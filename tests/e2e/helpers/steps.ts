import { expect, test } from "@playwright/test";

import { record } from "./findings";

/**
 * A test.step that never aborts the test: any error is turned into a soft failure (and a BUG
 * finding when `bugId` is given) so the scenario continues and collects further findings.
 */
export async function softStep(title: string, body: () => Promise<void>, bugId?: string): Promise<boolean> {
  return test.step(title, async () => {
    try {
      await body();
      return true;
    } catch (error) {
      const raw = error instanceof Error ? error.message.split("\n").slice(0, 12).join("\n") : String(error);
      // eslint-disable-next-line no-control-regex
      const message = raw.replace(/\u001b\[[0-9;]*m/g, "");
      if (bugId) {
        let screenshot: string | undefined;
        try {
          const info = test.info();
          screenshot = info.outputPath(`step-${bugId}.png`);
          const page = (info as unknown as { _e2ePage?: import("@playwright/test").Page })._e2ePage;
          if (page && !page.isClosed()) await page.screenshot({ path: screenshot }).catch(() => (screenshot = undefined));
          else screenshot = undefined;
        } catch {
          screenshot = undefined;
        }
        record("FAIL", bugId, `step failed: ${title}`, { error: message, screenshot });
      }
      expect.soft(message, `step failed: ${title}`).toBe("<no error>");
      return false;
    }
  });
}
