import fs from "node:fs";
import path from "node:path";

import type { Page, TestInfo } from "@playwright/test";

import { ARTIFACTS_DIR } from "./env";

export interface HttpIssue {
  page: string;
  status: number;
  method: string;
  url: string;
  body?: string;
}

export interface IssueLog {
  consoleErrors: string[];
  consoleWarnings: string[];
  pageErrors: string[];
  requestFailed: string[];
  http: HttpIssue[];
  csp: string[];
}

/** Injected into every page: CSP violations are reported through the console with a marker. */
export const CSP_LISTENER_SCRIPT = `
(() => {
  const report = (e) => {
    try {
      console.error('CSP-VIOLATION directive=' + e.violatedDirective + ' blocked=' + e.blockedURI +
        ' source=' + (e.sourceFile || '') + ':' + (e.lineNumber || 0));
    } catch (_) {}
  };
  document.addEventListener('securitypolicyviolation', report);
})();
`;

function slug(value: string): string {
  return value.replace(/[^a-zA-Z0-9а-яА-Я_-]+/g, "-").replace(/-+/g, "-").slice(0, 120);
}

/**
 * Collects console errors, uncaught page errors, failed requests, HTTP >= 400 responses and CSP
 * violations for every watched page of a test. `finish()` writes them to artifacts/issues and
 * attaches them to the report.
 */
export class IssueCollector {
  readonly log: IssueLog = {
    consoleErrors: [],
    consoleWarnings: [],
    pageErrors: [],
    requestFailed: [],
    http: [],
    csp: [],
  };

  watch(page: Page, label = "page"): void {
    page.on("console", (message) => {
      const text = `[${label}] ${message.text()} @ ${message.location().url}:${message.location().lineNumber}`;
      if (message.text().includes("CSP-VIOLATION") || /Content Security Policy/i.test(message.text())) {
        this.log.csp.push(text);
      }
      if (message.type() === "error") this.log.consoleErrors.push(text);
      else if (message.type() === "warning") this.log.consoleWarnings.push(text);
    });
    page.on("pageerror", (error) => {
      this.log.pageErrors.push(`[${label}] ${error.stack ?? error.message}`);
    });
    page.on("requestfailed", (request) => {
      const failure = request.failure()?.errorText ?? "unknown";
      this.log.requestFailed.push(`[${label}] ${request.method()} ${request.url()} → ${failure}`);
    });
    page.on("response", async (response) => {
      if (response.status() < 400) return;
      const issue: HttpIssue = {
        page: label,
        status: response.status(),
        method: response.request().method(),
        url: response.url(),
      };
      try {
        issue.body = (await response.text()).slice(0, 300);
      } catch {
        /* body unavailable (redirect / aborted) */
      }
      this.log.http.push(issue);
    });
  }

  summary(): string {
    const { consoleErrors, pageErrors, requestFailed, http, csp } = this.log;
    return `console errors: ${consoleErrors.length}, page errors: ${pageErrors.length}, failed requests: ${requestFailed.length}, HTTP>=400: ${http.length}, CSP: ${csp.length}`;
  }

  async finish(testInfo: TestInfo): Promise<void> {
    const dir = path.join(ARTIFACTS_DIR, "issues");
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${slug(testInfo.titlePath.slice(1).join("__"))}.json`);
    fs.writeFileSync(file, JSON.stringify(this.log, null, 2));
    await testInfo.attach("browser-issues.json", { path: file, contentType: "application/json" });
  }
}
