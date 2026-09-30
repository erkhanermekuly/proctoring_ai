import fs from "node:fs";
import path from "node:path";

import { test } from "@playwright/test";

import { ARTIFACTS_DIR } from "./env";

/** BUG = product defect (with repro); GAP = missing function; FAIL = a scenario step failed (triage); INFO = observation. */
export type FindingKind = "BUG" | "GAP" | "FAIL" | "INFO";

export interface Finding {
  kind: FindingKind;
  id: string;
  title: string;
  details?: unknown;
  test?: string;
  at: string;
}

const FINDINGS_FILE = path.join(ARTIFACTS_DIR, "findings.jsonl");

/**
 * Records a structured observation (bug / functional gap / info) in artifacts/findings.jsonl and
 * as a test annotation. Assertions still fail the test (soft) — this is the machine-readable log
 * the report is built from.
 */
export function record(kind: FindingKind, id: string, title: string, details?: unknown): void {
  fs.mkdirSync(ARTIFACTS_DIR, { recursive: true });
  let testTitle: string | undefined;
  try {
    const info = test.info();
    testTitle = info.titlePath.join(" › ");
    info.annotations.push({ type: kind, description: `${id}: ${title}` });
  } catch {
    /* outside of a test */
  }
  const finding: Finding = { kind, id, title, details, test: testTitle, at: new Date().toISOString() };
  fs.appendFileSync(FINDINGS_FILE, `${JSON.stringify(finding)}\n`);
}
