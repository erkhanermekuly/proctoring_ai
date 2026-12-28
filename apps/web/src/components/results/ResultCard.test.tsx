import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

// Ключи вместо текстов: проверяется, что показано, а не формулировка. Остальное — настоящее (lib/format).
vi.mock("react-i18next", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react-i18next")>()),
  useTranslation: () => ({
    t: (key: string, values?: { earned?: string; possible?: string }) =>
      values?.earned !== undefined ? `${key}:${values.earned}/${values.possible}` : key,
    i18n: { language: "en" },
  }),
}));
// Апелляции и анкета грузят свои данные; к показу балла они не относятся.
vi.mock("../appeals/StudentAppeals", () => ({ StudentAppeals: () => null }));
vi.mock("./PostTest", () => ({ PostTest: () => null }));

import type { SessionDetail } from "../../lib/types";
import type { MyResult } from "../../lib/types/exams";
import { ResultView } from "../exam/ResultView";
import { ResultCard } from "./ResultCard";

const result = (change: Partial<MyResult>): MyResult => ({
  session_id: "s1", exam_id: "e1", exam_title: "Algebra", attempt_number: 1, status: "COMPLETED",
  started_at: "2026-12-28T05:54:00Z", submitted_at: "2026-12-28T05:56:00Z", grading_status: "GRADED",
  results_visibility: "AFTER_GRADING", score_visible: true, visibility_state: "FINAL", score_earned: 7, score_possible: 10,
  ...change,
});
const card = (change: Partial<MyResult>) => renderToStaticMarkup(<ResultCard result={result(change)} />);

const session = (change: Partial<SessionDetail>) =>
  ({
    id: "s1", status: "COMPLETED", submitted_at: "2026-12-28T05:56:00Z", grading_status: "GRADED",
    score_earned: 7, score_possible: 10, exam: { results_visibility: "AFTER_GRADING" },
    ...change,
  }) as SessionDetail;
const finish = (change: Partial<SessionDetail>) =>
  renderToStaticMarkup(<ResultView session={session(change)} status="COMPLETED" onExit={() => undefined} />);

describe("the student's result right after the exam", () => {
  it("shows the score in «My results» while a proctor still reviews episodes", () => {
    const html = card({ awaiting_proctor_review: true });
    expect(html).toContain("results.scoreValue:7/10");
    expect(html).toContain("results.state.FINAL");
    // О проверке эпизодов сообщается рядом с баллом, а не вместо него.
    expect(html).toContain("results.proctorReview");
    expect(html).toContain("results.review.open");
  });

  it("says nothing about a review when no episode waits for one", () => {
    const html = card({});
    expect(html).toContain("results.scoreValue:7/10");
    expect(html).not.toContain("results.proctorReview");
  });

  it("keeps the teacher's setting: no score while answers are being checked or when it is hidden", () => {
    const pending = card({ visibility_state: "AWAITING_GRADING", score_visible: false, score_earned: null, score_possible: null, awaiting_proctor_review: true });
    expect(pending).toContain("results.state.AWAITING_GRADING");
    expect(pending).not.toContain("results.scoreValue");
    expect(card({ visibility_state: "HIDDEN", score_visible: false, score_earned: null, score_possible: null })).toContain("results.state.HIDDEN");
  });

  it("shows the score on the finish screen together with the notice about the review", () => {
    const html = finish({ awaiting_proctor_review: true });
    expect(html).toContain("70%");
    expect(html).toContain("delivery.result.scoreValue:7/10");
    expect(html).toContain("delivery.result.awaitingProctor");
    expect(finish({})).not.toContain("delivery.result.awaitingProctor");
  });

  it("explains a score that is not shown yet by the exam's setting only", () => {
    const html = finish({ score_earned: null, score_possible: null, grading_status: "PENDING_MANUAL" });
    expect(html).toContain("delivery.result.pending");
    expect(finish({ score_earned: null, score_possible: null, exam: { results_visibility: "HIDDEN" } as SessionDetail["exam"] })).toContain("delivery.result.hidden");
  });
});
