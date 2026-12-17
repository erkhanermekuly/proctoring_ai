import { test as base, expect } from "@playwright/test";

import { CSP_LISTENER_SCRIPT, IssueCollector } from "./helpers/monitor";

export interface E2EFixtures {
  /** Language forced into localStorage before the app boots (null = application default). */
  uiLanguage: string | null;
  /** Browser issue collector; the default `page` is watched automatically. */
  issues: IssueCollector;
}

export const test = base.extend<E2EFixtures>({
  uiLanguage: ["en", { option: true }],

  context: async ({ context, uiLanguage }, use) => {
    await context.addInitScript(CSP_LISTENER_SCRIPT);
    if (uiLanguage) {
      await context.addInitScript((language: string) => {
        try {
          if (!localStorage.getItem("proctoring.language")) localStorage.setItem("proctoring.language", language);
        } catch {
          /* storage unavailable */
        }
      }, uiLanguage);
    }
    await use(context);
  },

  issues: [
    async ({ page }, use, testInfo) => {
      const collector = new IssueCollector();
      collector.watch(page, "page");
      // softStep() takes a screenshot of this page when a step fails (evidence for findings).
      (testInfo as unknown as { _e2ePage?: unknown })._e2ePage = page;
      await use(collector);
      await collector.finish(testInfo);
      // Uncaught exceptions and CSP violations are always defects of the UI.
      expect.soft(collector.log.pageErrors, "uncaught page errors (pageerror)").toEqual([]);
      expect.soft(collector.log.csp, "CSP violations").toEqual([]);
    },
    { auto: true },
  ],
});

export { expect };
